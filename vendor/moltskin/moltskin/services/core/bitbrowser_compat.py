"""BitBrowser Local API compatibility layer and opt-in loopback bridge (127.0.0.1:54345).

Translates standard BitBrowser local HTTP API calls (``/browser/open``,
``/browser/close``, ``/browser/list``, ``/browser/detail``, ``/browser/update``,
``/browser/update/partial``, ``/browser/delete``, ``/browser/pids``,
``/browser/pids/alive``, ``/windowbounds``, ``/health``) onto Moltskin's native
profile database, Chromium launcher, CDP endpoint reader, and window arranger.

Security invariants:
- The authenticated routes under ``/api/v1/compat/bitbrowser/*`` on the main
  daemon port are always available and governed by Moltskin Bearer tokens and
  explicit RBAC scopes (``browser-control`` / ``admin``).
- The legacy unauthenticated port bridge (default ``127.0.0.1:54345``) is
  STRICTLY opt-in (default OFF), binds exclusively to ``127.0.0.1``, validates
  loopback ``Host`` headers (anti-DNS-rebinding), and blocks cross-site browser
  requests (``Origin`` / ``Sec-Fetch-Site``) so web pages cannot drive local
  profiles.
"""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import sqlite3
from threading import Lock, Thread
from typing import Any
from urllib.parse import urlparse
import uuid

from moltskin._chromium import native as chromium_native

from . import (
    cdp,
    chromium_presets,
    config,
    cookies as cookie_store,
    db,
    default_browser,
    geoip,
    launcher,
    live_view,
    proxy_settings,
    recycle,
    security,
    window_manager,
)
from .secret_store import decrypt, encrypt

BRIDGE_SETTING_KEY = "bitbrowser_compat_bridge"
DEFAULT_BRIDGE_PORT = 54345
MAX_BRIDGE_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB

_DIRECT_PROXY_TYPES = frozenset({"", "noproxy", "none", "no_proxy", "direct", "local"})
_BROWSER_LANG_BY_LOWER = {lang.lower(): lang for lang in config.CHROMIUM_BROWSER_LANGUAGES}


def _parse_bitbrowser_fingerprint_config(
    raw_bfp: Any,
) -> tuple[dict[str, Any], dict[str, Any], str | None]:
    """Parse BitBrowser ``browserFingerPrint`` into ``(profile_fields, hints, error)``.

    Maps real Chromium-backed fields onto native Moltskin profile columns (UA,
    5-mode WebRTC + custom public IP, DNT, GPU mode, hardware concurrency &
    device memory, language, timezone, Canvas/Audio noise, WebGL debug info,
    local fonts, geolocation, window size, and installed-kernel coreVersion).
    """
    if raw_bfp is None or raw_bfp == {}:
        return {}, {}, None
    if not isinstance(raw_bfp, dict):
        return {}, {}, "browserFingerPrint 必须是对象"

    updates: dict[str, Any] = {}
    hints: dict[str, Any] = {}

    # 1. Explicit User-Agent
    if "userAgent" in raw_bfp and raw_bfp.get("userAgent") is not None:
        custom_ua = str(raw_bfp.get("userAgent") or "").strip()
        if custom_ua:
            try:
                updates["chromium_user_agent"] = config.validate_chromium_user_agent(custom_ua)
            except ValueError as exc:
                return {}, {}, f"User-Agent 无效：{exc}"
        else:
            updates["chromium_user_agent"] = ""

    # 2. Target OS family hint & coreVersion / uaVersion pool (restricted to installed kernels)
    os_fam = chromium_presets.infer_os_family(str(raw_bfp.get("ostype") or raw_bfp.get("os") or ""))
    if os_fam:
        hints["os_family"] = os_fam
    raw_core_ver = raw_bfp.get("uaVersion") if raw_bfp.get("uaVersion") not in (None, "", []) else raw_bfp.get("coreVersion")
    if raw_core_ver not in (None, "", []):
        try:
            ua_versions = config.normalize_ua_versions(raw_core_ver)
        except ValueError as exc:
            return {}, {}, f"coreVersion / uaVersion 无效：{exc}"
        if ua_versions:
            hints["ua_versions"] = ua_versions

    # 3. 5-mode WebRTC policy & custom public IP
    raw_webrtc = raw_bfp.get("webRTC") if "webRTC" in raw_bfp else raw_bfp.get("webrtc")
    if raw_webrtc not in (None, ""):
        w_low = str(raw_webrtc).strip().lower()
        if w_low in ("0", "replace", "proxy", "alter"):
            updates["webrtc_policy"] = "proxy"
        elif w_low in ("1", "allow", "local", "real"):
            updates["webrtc_policy"] = "local"
        elif w_low in ("2", "disabled", "disable", "ban", "block"):
            updates["webrtc_policy"] = "disabled"
        elif w_low in ("3", "forward"):
            updates["webrtc_policy"] = "forward"
        elif w_low in ("standard", "default"):
            updates["webrtc_policy"] = "standard"
        else:
            return {}, {}, f"不支持的 webRTC 模式：{raw_webrtc}"

    for ip_key in ("webrtcPublicIp", "webrtc_public_ip", "publicIp"):
        if ip_key in raw_bfp and raw_bfp.get(ip_key) is not None:
            raw_ip = str(raw_bfp.get(ip_key) or "").strip()
            try:
                updates["webrtc_public_ip"] = config.validate_webrtc_public_ip(raw_ip) if raw_ip else ""
            except ValueError as exc:
                return {}, {}, f"webrtcPublicIp 无效：{exc}"
            break

    # 4. Do Not Track (DNT)
    raw_dnt = raw_bfp.get("doNotTrack") if "doNotTrack" in raw_bfp else raw_bfp.get("do_not_track")
    if raw_dnt is not None:
        if isinstance(raw_dnt, bool):
            updates["chromium_do_not_track"] = "on" if raw_dnt else "off"
        else:
            dnt_s = str(raw_dnt).strip().lower()
            if dnt_s in ("", "2", "default", "auto"):
                updates["chromium_do_not_track"] = "default"
            elif dnt_s in ("1", "true", "on", "open", "enable", "enabled"):
                updates["chromium_do_not_track"] = "on"
            elif dnt_s in ("0", "false", "off", "close", "disable", "disabled"):
                updates["chromium_do_not_track"] = "off"
            else:
                return {}, {}, f"doNotTrack 无效：{raw_dnt}"

    # 5. GPU hardware acceleration switch
    gpu_present = False
    raw_gpu = None
    for g_key in ("gpu", "hardwareAcceleration", "gpuMode"):
        if g_key in raw_bfp and raw_bfp.get(g_key) is not None:
            gpu_present = True
            raw_gpu = raw_bfp[g_key]
            break
    if gpu_present:
        if isinstance(raw_gpu, bool):
            updates["chromium_gpu_mode"] = "enabled" if raw_gpu else "disabled"
        else:
            gpu_s = str(raw_gpu).strip().lower()
            if gpu_s in ("", "0", "default", "auto"):
                updates["chromium_gpu_mode"] = "default"
            elif gpu_s in ("1", "true", "on", "enable", "enabled"):
                updates["chromium_gpu_mode"] = "enabled"
            elif gpu_s in ("2", "false", "off", "disable", "disabled"):
                updates["chromium_gpu_mode"] = "disabled"
            else:
                return {}, {}, f"gpu 模式无效：{raw_gpu}"

    # 6. Hardware concurrency & device memory
    raw_cpu = raw_bfp.get("hardwareConcurrency") if "hardwareConcurrency" in raw_bfp else raw_bfp.get("cpu")
    if raw_cpu not in (None, "", "default"):
        try:
            cores = int(raw_cpu)
        except (TypeError, ValueError):
            return {}, {}, f"hardwareConcurrency 无效：{raw_cpu}"
        if cores in config.CHROMIUM_HARDWARE_CONCURRENCY_VALUES:
            updates["chromium_hardware_concurrency"] = cores

    raw_mem = raw_bfp.get("deviceMemory") if "deviceMemory" in raw_bfp else raw_bfp.get("memory")
    if raw_mem not in (None, "", "default"):
        try:
            mem = int(raw_mem)
        except (TypeError, ValueError):
            return {}, {}, f"deviceMemory 无效：{raw_mem}"
        if mem in config.CHROMIUM_DEVICE_MEMORY_VALUES:
            updates["chromium_device_memory"] = mem

    # 7. Language & timezone
    ip_lang = raw_bfp.get("isIpCreateLanguage")
    raw_langs = raw_bfp.get("languages") if "languages" in raw_bfp else raw_bfp.get("language")
    if ip_lang is True or str(ip_lang or "").strip().lower() in ("true", "1"):
        updates["locale_auto"] = 1
    elif raw_langs not in (None, "", []):
        lang_items = (
            raw_langs
            if isinstance(raw_langs, list)
            else [p.strip() for p in re.split(r"[,;]+", str(raw_langs)) if p.strip()]
        )
        for cand in lang_items:
            c_low = str(cand or "").strip().lower()
            if c_low in _BROWSER_LANG_BY_LOWER:
                updates["browser_language"] = _BROWSER_LANG_BY_LOWER[c_low]
                updates["locale_auto"] = 0
                break

    ip_tz = raw_bfp.get("isIpCreateTimeZone")
    raw_tz = raw_bfp.get("timeZone") if "timeZone" in raw_bfp else raw_bfp.get("timezone")
    if ip_tz is True or str(ip_tz or "").strip().lower() in ("true", "1"):
        updates["locale_auto"] = 1
    elif raw_tz not in (None, ""):
        tz = str(raw_tz).strip()
        if not config.valid_browser_timezone(tz):
            return {}, {}, f"timeZone 无效：{tz}"
        updates["browser_timezone"] = tz
        updates["locale_auto"] = 0

    # 8. Canvas / Audio noise, WebGL debug info, local fonts
    if "canvas" in raw_bfp and raw_bfp.get("canvas") is not None:
        cv = str(raw_bfp["canvas"]).strip().lower()
        if cv in ("1", "true", "noise"):
            updates["chromium_canvas_noise"] = 1
        elif cv in ("0", "false", "real", "off"):
            updates["chromium_canvas_noise"] = 0

    raw_audio = raw_bfp.get("audio") if "audio" in raw_bfp else raw_bfp.get("audioContext")
    if raw_audio is not None:
        av = str(raw_audio).strip().lower()
        if av in ("1", "true", "noise"):
            updates["chromium_audio_noise"] = 1
        elif av in ("0", "false", "real", "off"):
            updates["chromium_audio_noise"] = 0

    raw_webgl = raw_bfp.get("webGL") if "webGL" in raw_bfp else raw_bfp.get("webgl")
    if raw_webgl is not None:
        wv = str(raw_webgl).strip().lower()
        if wv in ("0", "false", "blocked", "off"):
            updates["webgl_debug_info"] = "blocked"
        elif wv in ("1", "2", "3", "true", "standard", "real", "noise"):
            updates["webgl_debug_info"] = "standard"

    if "fonts" in raw_bfp and raw_bfp.get("fonts") is not None:
        fv = raw_bfp["fonts"]
        if isinstance(fv, str) and fv.strip().lower() in ("all", "standard", "0"):
            updates["local_fonts"] = "standard"
        elif fv == 0:
            updates["local_fonts"] = "standard"
        else:
            updates["local_fonts"] = "restricted"

    # 9. Geolocation
    raw_pos = str(raw_bfp.get("position") if "position" in raw_bfp else raw_bfp.get("location") or "").strip().lower()
    raw_lat = raw_bfp.get("lat") if "lat" in raw_bfp else raw_bfp.get("latitude")
    raw_lon = raw_bfp.get("lng") if "lng" in raw_bfp else raw_bfp.get("longitude")
    if raw_pos in ("disable", "block", "blocked", "2"):
        updates["geolocation"] = "blocked"
    elif raw_pos in ("ask", "standard", "0"):
        updates["geolocation"] = "standard"
    elif raw_lat not in (None, "") and raw_lon not in (None, ""):
        try:
            lat = float(raw_lat)
            lon = float(raw_lon)
            if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
                raise ValueError("out of range")
        except (TypeError, ValueError):
            return {}, {}, "地理位置经纬度无效"
        updates["geolocation"] = "custom"
        updates["geolocation_latitude"] = lat
        updates["geolocation_longitude"] = lon
    elif raw_pos in ("allow", "auto", "1") or str(raw_bfp.get("isIpCreatePosition") or "").strip().lower() in ("true", "1"):
        updates["geolocation"] = "auto"

    # 10. Optional startup window size (apply when matching supported presets)
    size_cand = ""
    if raw_bfp.get("openWidth") and raw_bfp.get("openHeight"):
        try:
            size_cand = f"{int(raw_bfp['openWidth'])}x{int(raw_bfp['openHeight'])}"
        except (TypeError, ValueError):
            size_cand = ""
    elif raw_bfp.get("resolution"):
        m_res = re.match(r"^\s*(\d+)\s*[xX×*]\s*(\d+)\s*$", str(raw_bfp["resolution"]))
        if m_res:
            size_cand = f"{m_res.group(1)}x{m_res.group(2)}"
    if size_cand and size_cand in config.CHROMIUM_BROWSER_WINDOW_SIZES:
        updates["browser_window_size"] = size_cand

    return updates, hints, None


def _ok(data: Any = None) -> dict[str, Any]:
    return {"success": True, "data": data}


def _err(msg: str, data: Any = None) -> dict[str, Any]:
    return {"success": False, "msg": str(msg), "data": data}


def _core_major_version(version_str: str = "") -> str:
    raw = (version_str or "").strip()
    if not raw:
        try:
            _, default_ver, _ = chromium_native.build_catalog()
            raw = str(default_ver or "")
        except Exception:  # noqa: BLE001
            raw = ""
    m = re.match(r"(\d+)", raw)
    return m.group(1) if m else "159"


def _ostype_from_platform(chromium_platform: str) -> str:
    low = (chromium_platform or "").lower()
    if low.startswith("windows"):
        return "Win32"
    if low.startswith("macos"):
        return "MacIntel"
    if low.startswith("linux"):
        return "Linux x86_64"
    return "PC"


def _profile_base_query() -> str:
    return """
        SELECT p.*,
               g.name AS group_name,
               px.protocol AS px_protocol,
               px.host AS px_host,
               px.port AS px_port,
               px.username AS px_username
        FROM profiles p
        LEFT JOIN groups g ON g.id = p.group_id
        LEFT JOIN proxies px ON px.id = p.proxy_id
    """


def _profile_seq_map(conn: sqlite3.Connection) -> dict[str, int]:
    rows = conn.execute(
        "SELECT id FROM profiles WHERE id != ? ORDER BY created_at ASC, id ASC",
        (default_browser.DEFAULT_BROWSER_ID,),
    ).fetchall()
    return {str(r["id"]): idx for idx, r in enumerate(rows, start=1)}


def _resolve_profile(conn: sqlite3.Connection, ref: Any) -> sqlite3.Row | None:
    """Resolve a profile by Moltskin ID, 1-based seq integer, or exact/case-insensitive name."""
    if ref is None:
        return None
    raw = str(ref).strip()
    if not raw:
        return None
    row = conn.execute(_profile_base_query() + " WHERE p.id = ?", (raw,)).fetchone()
    if row is not None:
        return row
    if raw.isdigit():
        seq_num = int(raw)
        if seq_num >= 1:
            seq_row = conn.execute(
                _profile_base_query() + " WHERE p.id != ? ORDER BY p.created_at ASC, p.id ASC LIMIT 1 OFFSET ?",
                (default_browser.DEFAULT_BROWSER_ID, seq_num - 1),
            ).fetchone()
            if seq_row is not None:
                return seq_row
    row = conn.execute(_profile_base_query() + " WHERE LOWER(p.name) = LOWER(?) LIMIT 1", (raw,)).fetchone()
    return row


def serialize_bitbrowser_profile(row: sqlite3.Row, *, seq: int = 1) -> dict[str, Any]:
    """Serialize a Moltskin profile row into BitBrowser's standard JSON profile schema (no plaintext secrets)."""
    keys = set(row.keys())
    px_host = row["px_host"] if "px_host" in keys else ""
    px_proto = row["px_protocol"] if "px_protocol" in keys else ""
    px_port = row["px_port"] if "px_port" in keys else ""
    px_user = row["px_username"] if "px_username" in keys else ""
    group_name = row["group_name"] if "group_name" in keys else ""

    startup_urls: list[str] = []
    try:
        parsed_urls = json.loads(row["startup_urls"] or "[]")
        if isinstance(parsed_urls, list):
            startup_urls = [str(u) for u in parsed_urls if u]
    except (TypeError, ValueError):
        startup_urls = []

    webrtc_val = str(row["webrtc_policy"] or "standard") if "webrtc_policy" in keys else "standard"
    webrtc_enum = {"proxy": "0", "local": "1", "disabled": "2", "forward": "3"}.get(webrtc_val, "standard")
    dnt_val = str(row["chromium_do_not_track"] or "default") if "chromium_do_not_track" in keys else "default"
    gpu_val = str(row["chromium_gpu_mode"] or "default") if "chromium_gpu_mode" in keys else "default"
    geo_val = str(row["geolocation"] or "standard") if "geolocation" in keys else "standard"

    return {
        "id": row["id"],
        "seq": int(seq),
        "name": row["name"] or "",
        "groupId": row["group_id"] or "",
        "groupName": group_name or "",
        "remark": row["remark"] or "",
        "userName": row["account_username"] or "",
        "proxyMethod": 2,
        "proxyType": (px_proto or "noproxy") if px_host else "noproxy",
        "host": px_host or "",
        "port": str(px_port) if px_port else "",
        "proxyUserName": px_user or "",
        "url": startup_urls[0] if startup_urls else "",
        "extraUrl": startup_urls[1:] if len(startup_urls) > 1 else [],
        "status": 1 if row["status"] == "running" else 0,
        "createdTime": row["created_at"] or "",
        "browserFingerPrint": {
            "coreVersion": _core_major_version(row["chromium_version"] or ""),
            "ostype": _ostype_from_platform(row["chromium_platform"] or ""),
            "userAgent": row["chromium_user_agent"] or "",
            "webRTC": webrtc_enum,
            "webrtcPublicIp": (row["webrtc_public_ip"] or "") if "webrtc_public_ip" in keys else "",
            "doNotTrack": {"on": "1", "off": "0"}.get(dnt_val, ""),
            "gpu": {"enabled": "1", "disabled": "2"}.get(gpu_val, "0"),
            "hardwareConcurrency": int(row["chromium_hardware_concurrency"] or 0) if "chromium_hardware_concurrency" in keys else 0,
            "deviceMemory": int(row["chromium_device_memory"] or 0) if "chromium_device_memory" in keys else 0,
            "languages": (row["browser_language"] or "") if "browser_language" in keys else "",
            "timeZone": (row["browser_timezone"] or "") if "browser_timezone" in keys else "",
            "canvas": "1" if ("chromium_canvas_noise" in keys and row["chromium_canvas_noise"]) else "0",
            "audio": "1" if ("chromium_audio_noise" in keys and row["chromium_audio_noise"]) else "0",
            "fonts": "all" if ("local_fonts" in keys and row["local_fonts"] == "standard") else "restricted",
            "position": "disable" if geo_val == "blocked" else ("allow" if geo_val in ("auto", "custom") else "ask"),
        },
    }


def _resolve_or_create_group(conn: sqlite3.Connection, group_id: str, group_name: str, ts: str) -> str | None:
    if group_id:
        found = conn.execute("SELECT id FROM groups WHERE id=?", (group_id,)).fetchone()
        if found is not None:
            return str(found["id"])
    if group_name:
        clean = group_name.strip()[:80]
        found = conn.execute("SELECT id FROM groups WHERE LOWER(name)=LOWER(?)", (clean,)).fetchone()
        if found is not None:
            return str(found["id"])
        new_gid = f"gp_{uuid.uuid4().hex[:12]}"
        conn.execute("INSERT INTO groups(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", (new_gid, clean, ts, ts))
        return new_gid
    return None


def _resolve_or_create_proxy(conn: sqlite3.Connection, body: dict[str, Any], ts: str) -> tuple[str | None, bool, str | None]:
    """Parse BitBrowser proxy fields. Returns (proxy_id, should_update_proxy_col, error_message)."""
    has_proxy_fields = any(
        k in body for k in ("proxyType", "host", "port", "proxyUserName", "proxyPassword")
    )
    if not has_proxy_fields:
        return None, False, None

    ptype = str(body.get("proxyType") or "").strip().lower()
    host = str(body.get("host") or "").strip()
    raw_port = body.get("port")
    username = str(body.get("proxyUserName") or "").strip()
    password = str(body.get("proxyPassword") or "").strip()

    if ptype in _DIRECT_PROXY_TYPES and not host:
        return None, True, None
    if ptype in _DIRECT_PROXY_TYPES and ptype != "":
        return None, True, None
    if not host:
        return None, True, None

    proto = "socks5" if ptype in ("socks5", "socks5h") else (ptype or "http")
    if proto not in ("http", "https", "socks5"):
        return None, False, f"不支持的 proxyType：{proto}（支持 noproxy / http / https / socks5）"
    try:
        host = proxy_settings.normalize_host(host)
    except ValueError as exc:
        return None, False, f"代理主机无效：{exc}"
    try:
        port = int(str(raw_port).strip())
    except (TypeError, ValueError):
        return None, False, "代理端口必须是 1-65535 的整数"
    if not (1 <= port <= 65535):
        return None, False, "代理端口必须是 1-65535 的整数"

    candidates = conn.execute(
        "SELECT id, password FROM proxies WHERE LOWER(protocol)=? AND LOWER(host)=? AND port=? AND COALESCE(username,'')=?",
        (proto, host.lower(), port, username),
    ).fetchall()
    for cand in candidates:
        cand_pwd = ""
        if cand["password"]:
            try:
                cand_pwd = decrypt(cand["password"]) or ""
            except Exception:  # noqa: BLE001
                cand_pwd = ""
        if cand_pwd == (password or ""):
            return str(cand["id"]), True, None

    px_id = f"px_{uuid.uuid4().hex[:12]}"
    conn.execute(
        "INSERT INTO proxies(id, name, protocol, host, port, username, password, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            px_id,
            f"{host}:{port}",
            proto,
            host,
            port,
            username or None,
            encrypt(password) if password else None,
            ts,
            ts,
        ),
    )
    return px_id, True, None


def _extract_startup_urls(body: dict[str, Any]) -> tuple[list[str] | None, str | None]:
    if "url" not in body and "extraUrl" not in body and "openTabs" not in body:
        return None, None
    raw_urls: list[str] = []
    if body.get("url"):
        raw_urls.append(str(body["url"]).strip())
    for key in ("extraUrl", "openTabs"):
        val = body.get(key)
        if isinstance(val, list):
            raw_urls.extend(str(x).strip() for x in val if x and str(x).strip())
        elif isinstance(val, str) and val.strip():
            raw_urls.extend(p.strip() for p in re.split(r"[\s,，;；]+", val) if p.strip())
    normalized = []
    for u in raw_urls:
        if not u:
            continue
        if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", u):
            u = "https://" + u
        if u not in normalized:
            normalized.append(u)
    try:
        return config.validate_startup_urls(normalized), None
    except ValueError as exc:
        return None, f"起始页网址无效：{exc}"


# ---------------------------------------------------------------------------
# BitBrowser Local API Operations
# ---------------------------------------------------------------------------


class ProfileACLDeniedError(PermissionError):
    """Raised when a scoped token with a profile allowlist targets a disallowed profile."""

    def __init__(self, profile_id: str, message: str) -> None:
        super().__init__(message)
        self.profile_id = profile_id


def _assert_profile_allowed(profile_id: str, allowed_profile_ids: frozenset[str] | None) -> None:
    if allowed_profile_ids is not None and profile_id not in allowed_profile_ids:
        raise ProfileACLDeniedError(
            profile_id,
            f"当前 token 无权访问环境 {profile_id}（受限范围：{len(allowed_profile_ids)} 个指定环境）",
        )


def op_health(_payload: dict[str, Any] | None = None) -> dict[str, Any]:
    return _ok({"status": "ok", "engine": "moltskin", "compat": "bitbrowser"})


def op_browser_list(
    payload: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    try:
        page = max(0, int(body.get("page", 0) or 0))
    except (TypeError, ValueError):
        page = 0
    try:
        page_size = max(1, min(200, int(body.get("pageSize", 20) or 20)))
    except (TypeError, ValueError):
        page_size = 20

    name_q = str(body.get("name") or "").strip().lower()
    group_id = str(body.get("groupId") or "").strip()
    seq_filter = body.get("seq")

    with db.session() as conn:
        seq_map = _profile_seq_map(conn)
        rows = conn.execute(
            _profile_base_query() + " WHERE p.id != ? ORDER BY p.created_at DESC, p.id DESC",
            (default_browser.DEFAULT_BROWSER_ID,),
        ).fetchall()

    filtered = []
    for r in rows:
        if allowed_profile_ids is not None and str(r["id"]) not in allowed_profile_ids:
            continue
        seq = seq_map.get(str(r["id"]), 0)
        if name_q and name_q not in str(r["name"] or "").lower():
            continue
        if group_id and str(r["group_id"] or "") != group_id:
            continue
        if seq_filter not in (None, ""):
            try:
                if seq != int(seq_filter):
                    continue
            except (TypeError, ValueError):
                continue
        filtered.append((r, seq))

    total = len(filtered)
    start = page * page_size
    chunk = filtered[start : start + page_size]
    items = [serialize_bitbrowser_profile(r, seq=seq) for r, seq in chunk]
    return _ok({"page": page, "pageSize": page_size, "totalNum": total, "list": items})


def op_browser_detail(
    payload: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    ref = body.get("id") or body.get("name") or body.get("seq")
    with db.session() as conn:
        row = _resolve_profile(conn, ref)
        if row is None:
            return _err("窗口不存在")
        _assert_profile_allowed(str(row["id"]), allowed_profile_ids)
        seq = _profile_seq_map(conn).get(str(row["id"]), 1)
    return _ok(serialize_bitbrowser_profile(row, seq=seq))


def op_browser_open(
    payload: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    ref = body.get("id") or body.get("name") or body.get("seq")
    if ref in (None, ""):
        return _err("缺少窗口 id")

    with db.session() as conn:
        row = _resolve_profile(conn, ref)
        if row is None:
            return _err(f"窗口不存在：{ref}")
        profile_id = str(row["id"])
        _assert_profile_allowed(profile_id, allowed_profile_ids)
        seq = _profile_seq_map(conn).get(profile_id, 1)
        active = launcher._active_session(conn, profile_id)

    if active is not None and not launcher._session_alive(active):
        launcher._recover_exit(active, "PROCESS_GONE", "进程已退出")
        active = None

    if active is None:
        try:
            launcher.launch(profile_id, actor="bitbrowser-compat")
        except launcher.LaunchError as exc:
            return _err(exc.message)

    with db.session() as conn:
        row = conn.execute(_profile_base_query() + " WHERE p.id=?", (profile_id,)).fetchone()
        active = launcher._active_session(conn, profile_id)

    if row is None:
        return _err("窗口不存在")

    pid = int(active["pid"]) if (active is not None and active["pid"]) else 0
    ws_url = ""
    http_addr = ""
    try:
        profile_dir = config.stored_profile_directory(profile_id, row["user_data_dir"])
        port, ws_path = cdp.read_devtools_endpoint(profile_dir, timeout=8.0)
        ws_url = f"ws://127.0.0.1:{port}{ws_path}"
        http_addr = f"127.0.0.1:{port}"
    except Exception:  # noqa: BLE001 - still return pid/meta if test stub has no DevToolsActivePort
        pass

    return _ok(
        {
            "id": profile_id,
            "ws": ws_url,
            "http": http_addr,
            "coreVersion": _core_major_version(row["chromium_version"] or ""),
            "driver": "",
            "seq": seq,
            "name": row["name"] or "",
            "remark": row["remark"] or "",
            "groupId": row["group_id"] or "",
            "pid": pid,
        }
    )


def op_browser_close(
    payload: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    refs: list[Any] = []
    if isinstance(body.get("ids"), list) and body["ids"]:
        refs.extend(body["ids"])
    elif body.get("id") not in (None, ""):
        refs.append(body["id"])
    elif body.get("name") not in (None, ""):
        refs.append(body["name"])
    elif body.get("seq") not in (None, ""):
        refs.append(body["seq"])
    if not refs:
        return _err("缺少窗口 id")

    resolved_targets: list[tuple[str, Any]] = []
    with db.session() as conn:
        for ref in refs:
            row = _resolve_profile(conn, ref)
            if row is None:
                continue
            profile_id = str(row["id"])
            _assert_profile_allowed(profile_id, allowed_profile_ids)
            resolved_targets.append((profile_id, launcher._active_session(conn, profile_id)))

    closed: list[str] = []
    for profile_id, active in resolved_targets:
        if active is not None:
            live_view.live_manager.stop(profile_id)
            try:
                launcher.stop(active["id"], actor="bitbrowser-compat")
            except launcher.LaunchError:
                pass
        closed.append(profile_id)

    if not closed:
        return _err("未找到指定窗口")
    return _ok({"id": closed[0], "ids": closed, "closed": True})


def _apply_cookies_if_present(profile_dir: Path, raw_cookie: Any, running: bool) -> str | None:
    if raw_cookie in (None, "", []):
        return None
    if running:
        return "窗口正在运行，无法直接写入 Cookie（请先关闭窗口）"
    try:
        parsed, _ = cookie_store.parse_payload(raw_cookie)
        if parsed:
            cookie_store.write_cookies(profile_dir, parsed, mode="replace", engine="chromium")
        return None
    except cookie_store.CookieImportError as exc:
        return f"Cookie 格式无效：{exc}"


def op_browser_update(
    payload: dict[str, Any] | None = None,
    *,
    partial: bool = False,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    """Create a profile (when ``id``/``ids`` omitted) or update existing profile(s)."""
    body = payload if isinstance(payload, dict) else {}
    ts = db.now()

    target_refs: list[Any] = []
    if partial and isinstance(body.get("ids"), list) and body["ids"]:
        target_refs = list(body["ids"])
    elif body.get("id") not in (None, ""):
        target_refs = [body["id"]]

    if not target_refs and allowed_profile_ids is not None:
        raise ProfileACLDeniedError("", "当前受限环境白名单 token 不允许创建新环境")

    urls, url_err = _extract_startup_urls(body)
    if url_err:
        return _err(url_err)

    fp_updates, fp_hints, fp_err = _parse_bitbrowser_fingerprint_config(body.get("browserFingerPrint"))
    if fp_err:
        return _err(fp_err)
    custom_ua = str(fp_updates.get("chromium_user_agent") or "").strip()

    parsed_cookies: list[dict[str, Any]] | None = None
    if body.get("cookie") not in (None, "", []):
        try:
            parsed_cookies, _ = cookie_store.parse_payload(body.get("cookie"))
        except cookie_store.CookieImportError as exc:
            return _err(f"Cookie 格式无效：{exc}")

    # Create new profile when no id/ids specified
    if not target_refs:
        raw_name = str(body.get("name") or "").strip()[:120] or f"BitAPI-{uuid.uuid4().hex[:6]}"
        with db.session() as conn:
            profile_limit = int(db.get_setting("profile_limit", 200) or 0)
            cur_cnt = default_browser.count_user_profiles(conn)
            if profile_limit > 0 and cur_cnt >= profile_limit:
                return _err(f"已达环境数量上限（{profile_limit}）")

            group_id = _resolve_or_create_group(
                conn,
                str(body.get("groupId") or "").strip(),
                str(body.get("groupName") or "").strip(),
                ts,
            )
            proxy_id, _, px_err = _resolve_or_create_proxy(conn, body, ts)
            if px_err:
                conn.rollback()
                return _err(px_err)

            px_country = ""
            px_tz = ""
            if proxy_id:
                p_geo = conn.execute("SELECT country, timezone FROM proxies WHERE id=?", (proxy_id,)).fetchone()
                if p_geo is not None:
                    px_country = p_geo["country"] or ""
                    px_tz = p_geo["timezone"] or ""

            try:
                existing_hw = chromium_presets.load_existing_hardware_signatures(conn)
                target_os = chromium_presets.infer_os_family(custom_ua) or str(fp_hints.get("os_family") or "auto")
                preset = chromium_presets.generate_chromium_preset(
                    target_os,
                    proxy_country=px_country,
                    proxy_timezone=px_tz,
                    exclude_signatures=existing_hw or None,
                    ua_versions=fp_hints.get("ua_versions"),
                )
            except ValueError as exc:
                conn.rollback()
                return _err(str(exc))

            profile_id = f"pf_{uuid.uuid4().hex[:12]}"
            final_name = db.available_profile_name(conn, raw_name)
            user_data_dir = config.PROFILES_DIR / profile_id
            user_data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

            acc_user = str(body.get("userName") or "").strip()[:160]
            acc_pass = str(body.get("password") or "")[:512]
            totp_raw = str(body.get("faSecretKey") or "").strip()[:512]
            remark = str(body.get("remark") or "")
            eff_tz = str(fp_updates.get("browser_timezone") or px_tz)
            eff_lang = str(fp_updates.get("browser_language") or (geoip.locale_for_country(px_country) or "" if px_country else ""))
            eff_locale_auto = int(fp_updates.get("locale_auto", 0 if ("browser_language" in fp_updates or "browser_timezone" in fp_updates) else 1))
            startup_urls = urls or []

            from . import profile_defaults

            matched_kernel = (
                str(preset.get("matched_chromium_version") or "")
                if (fp_hints.get("ua_versions") and preset.get("ua_version_matched_kernel"))
                else ""
            )
            policies = profile_defaults.normalize_new_profile_policies(
                has_proxy=bool(proxy_id),
                webrtc_policy=fp_updates.get("webrtc_policy"),
                explicit_webrtc="webrtc_policy" in fp_updates,
                chromium_user_agent=custom_ua or str(preset.get("chromium_user_agent") or ""),
                explicit_user_agent=bool(custom_ua or matched_kernel),
                cross_os_simulated=bool(preset.get("cross_os_simulated")),
                local_fonts=fp_updates.get("local_fonts"),
            )
            eff_local_fonts = policies["local_fonts"]
            eff_webrtc = policies["webrtc_policy"]
            eff_webrtc_public_ip = str(fp_updates.get("webrtc_public_ip") or "")
            eff_canvas_noise = int(fp_updates.get("chromium_canvas_noise", int(policies["chromium_canvas_noise"])))
            eff_audio_noise = int(fp_updates.get("chromium_audio_noise", int(policies["chromium_audio_noise"])))
            eff_ua = policies["chromium_user_agent"]
            eff_platform = str(preset.get("chromium_platform") or "")
            eff_webgl = str(preset.get("chromium_webgl") or "")
            eff_cores = int(fp_updates.get("chromium_hardware_concurrency") or preset.get("chromium_hardware_concurrency") or 0)
            if chromium_presets.compatibility_error(eff_platform, eff_webgl, hardware_concurrency=eff_cores, user_agent=eff_ua):
                eff_cores = int(preset.get("chromium_hardware_concurrency") or 0)
            eff_mem = int(fp_updates.get("chromium_device_memory") or preset.get("chromium_device_memory") or 0)
            eff_window_size = str(fp_updates.get("browser_window_size") or preset.get("browser_window_size") or "")
            if chromium_presets.compatibility_error(
                eff_platform,
                eff_webgl,
                chromium_screen=str(preset.get("chromium_screen") or ""),
                browser_window_size=eff_window_size,
            ):
                eff_window_size = str(preset.get("browser_window_size") or "")
            eff_geo = str(fp_updates.get("geolocation") or preset.get("geolocation") or "standard")
            eff_geo_lat = fp_updates.get("geolocation_latitude")
            eff_geo_lon = fp_updates.get("geolocation_longitude")
            eff_webgl_debug = str(fp_updates.get("webgl_debug_info") or "standard")
            eff_dnt = str(fp_updates.get("chromium_do_not_track") or "default")
            eff_gpu_mode = str(fp_updates.get("chromium_gpu_mode") or "default")
            eff_chromium_version = matched_kernel

            conn.execute(
                "INSERT INTO profiles(id, name, group_id, proxy_id, tags, remark, os, "
                "fingerprint, user_data_dir, headless, status, created_at, updated_at, "
                "engine, chromium_version, local_fonts, media_capture, geolocation, geolocation_latitude, geolocation_longitude, "
                "webrtc_policy, webrtc_public_ip, webgl_debug_info, "
                "startup_page, startup_urls, block_images, "
                "social_platform, account_username, account_password, totp_secret, "
                "chromium_hardware_concurrency, chromium_device_memory, "
                "browser_language, browser_timezone, locale_auto, browser_window_size, chromium_screen, "
                "chromium_platform, chromium_webgl, chromium_canvas_noise, chromium_audio_noise, "
                "chromium_do_not_track, chromium_gpu_mode, chromium_user_agent) "
                "VALUES (?, ?, ?, ?, '[]', ?, 'native', '{}', ?, 0, 'ready', ?, ?, 'chromium', ?, "
                "?, 'standard', ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    profile_id,
                    final_name,
                    group_id,
                    proxy_id,
                    remark,
                    str(user_data_dir),
                    ts,
                    ts,
                    eff_chromium_version,
                    eff_local_fonts,
                    eff_geo,
                    eff_geo_lat,
                    eff_geo_lon,
                    eff_webrtc,
                    eff_webrtc_public_ip,
                    eff_webgl_debug,
                    "custom" if startup_urls else "default",
                    json.dumps(startup_urls, ensure_ascii=False),
                    acc_user,
                    encrypt(acc_pass) or "" if acc_pass else "",
                    encrypt(totp_raw) or "" if totp_raw else "",
                    eff_cores,
                    eff_mem,
                    eff_lang,
                    eff_tz,
                    eff_locale_auto,
                    eff_window_size,
                    preset.get("chromium_screen") or "",
                    eff_platform,
                    eff_webgl,
                    eff_canvas_noise,
                    eff_audio_noise,
                    eff_dnt,
                    eff_gpu_mode,
                    eff_ua,
                ),
            )
            db.mount_default_extensions(conn, profile_id)
            if parsed_cookies:
                cookie_store.write_cookies(user_data_dir, parsed_cookies, mode="replace", engine="chromium")
            row = conn.execute(_profile_base_query() + " WHERE p.id=?", (profile_id,)).fetchone()
            seq = _profile_seq_map(conn).get(profile_id, 1)

        db.log("compat.bitbrowser.create", profile_id, {"name": final_name})
        return _ok(serialize_bitbrowser_profile(row, seq=seq))

    # Update existing profile(s)
    updated_items: list[dict[str, Any]] = []
    with db.session() as conn:
        resolved_rows: list[sqlite3.Row] = []
        for ref in target_refs:
            row = _resolve_profile(conn, ref)
            if row is None:
                return _err(f"窗口不存在：{ref}")
            _assert_profile_allowed(str(row["id"]), allowed_profile_ids)
            resolved_rows.append(row)

        # Reject the whole batch before any mutation (proxy/group rows, profile
        # UPDATEs): db.session() commits on normal exit, so returning an error
        # from inside the loop below would leave earlier rows committed.
        if parsed_cookies:
            for row in resolved_rows:
                if row["status"] == "running":
                    return _err("窗口正在运行，无法直接写入 Cookie（请先关闭窗口）")

        per_row_fp: dict[str, dict[str, Any]] = {}
        if fp_updates or fp_hints.get("ua_versions"):
            for row in resolved_rows:
                pid = str(row["id"])
                row_fp = dict(fp_updates)
                if fp_hints.get("ua_versions") and "chromium_user_agent" not in row_fp:
                    inferred_os = (
                        str(fp_hints.get("os_family") or "")
                        or chromium_presets.infer_os_family(str(row["chromium_platform"] or ""))
                        or chromium_presets.infer_os_family(str(row["chromium_user_agent"] or ""))
                        or "auto"
                    )
                    rand_preset = chromium_presets.generate_chromium_preset(
                        inferred_os,
                        ua_versions=fp_hints["ua_versions"],
                    )
                    if rand_preset.get("ua_version_matched_kernel") and rand_preset.get("matched_chromium_version"):
                        row_fp["chromium_version"] = str(rand_preset["matched_chromium_version"])
                        row_fp["chromium_user_agent"] = rand_preset["chromium_user_agent"]
                next_plat = str(row["chromium_platform"] or "")
                next_webgl = str(row["chromium_webgl"] or "")
                next_cores = int(row_fp.get("chromium_hardware_concurrency", row["chromium_hardware_concurrency"] or 0))
                next_ua = str(row_fp.get("chromium_user_agent", row["chromium_user_agent"] or ""))
                next_screen = str(row["chromium_screen"] or "")
                next_win = str(row_fp.get("browser_window_size", row["browser_window_size"] or ""))
                if err_msg := chromium_presets.compatibility_error(
                    next_plat,
                    next_webgl,
                    hardware_concurrency=next_cores,
                    user_agent=next_ua,
                    chromium_screen=next_screen,
                    browser_window_size=next_win,
                ):
                    return _err(err_msg)
                per_row_fp[pid] = row_fp

        proxy_id, should_update_proxy, px_err = _resolve_or_create_proxy(conn, body, ts)
        if px_err:
            return _err(px_err)
        group_touched = "groupId" in body or "groupName" in body
        group_id = (
            _resolve_or_create_group(
                conn,
                str(body.get("groupId") or "").strip(),
                str(body.get("groupName") or "").strip(),
                ts,
            )
            if group_touched
            else None
        )

        for row in resolved_rows:
            pid = str(row["id"])
            sets: list[str] = ["updated_at=?"]
            params: list[Any] = [ts]

            if "name" in body and str(body["name"] or "").strip():
                sets.append("name=?")
                params.append(str(body["name"]).strip()[:120])
            if "remark" in body:
                sets.append("remark=?")
                params.append(str(body.get("remark") or ""))
            if group_touched:
                sets.append("group_id=?")
                params.append(group_id)
            if should_update_proxy:
                sets.append("proxy_id=?")
                params.append(proxy_id)
            if "userName" in body:
                sets.append("account_username=?")
                params.append(str(body.get("userName") or "").strip()[:160])
            if "password" in body and body.get("password"):
                sets.append("account_password=?")
                params.append(encrypt(str(body["password"])[:512]) or "")
            if "faSecretKey" in body and body.get("faSecretKey"):
                sets.append("totp_secret=?")
                params.append(encrypt(str(body["faSecretKey"]).strip()[:512]) or "")
            if urls is not None:
                sets.append("startup_urls=?")
                params.append(json.dumps(urls, ensure_ascii=False))
                sets.append("startup_page=?")
                params.append("custom" if urls else "default")
            for col_name, col_val in per_row_fp.get(pid, {}).items():
                sets.append(f"{col_name}=?")
                params.append(col_val)

            params.append(pid)
            conn.execute(f"UPDATE profiles SET {', '.join(sets)} WHERE id=?", params)

            if parsed_cookies:
                udir = Path(row["user_data_dir"] or (config.PROFILES_DIR / pid))
                udir.mkdir(mode=0o700, parents=True, exist_ok=True)
                cookie_store.write_cookies(udir, parsed_cookies, mode="replace", engine="chromium")

            fresh = conn.execute(_profile_base_query() + " WHERE p.id=?", (pid,)).fetchone()
            seq = _profile_seq_map(conn).get(pid, 1)
            updated_items.append(serialize_bitbrowser_profile(fresh, seq=seq))

    db.log("compat.bitbrowser.update", updated_items[0]["id"] if updated_items else None, {"count": len(updated_items)})
    if partial and len(updated_items) > 1:
        return _ok({"updated": len(updated_items), "list": updated_items})
    return _ok(updated_items[0] if updated_items else None)


def op_browser_delete(
    payload: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    refs: list[Any] = []
    if isinstance(body.get("ids"), list) and body["ids"]:
        refs.extend(body["ids"])
    elif body.get("id") not in (None, ""):
        refs.append(body["id"])
    elif body.get("name") not in (None, ""):
        refs.append(body["name"])
    elif body.get("seq") not in (None, ""):
        refs.append(body["seq"])
    if not refs:
        return _err("缺少窗口 id")

    resolved_pids: list[str] = []
    with db.session() as conn:
        for ref in refs:
            row = _resolve_profile(conn, ref)
            if row is None:
                continue
            pid = str(row["id"])
            _assert_profile_allowed(pid, allowed_profile_ids)
            resolved_pids.append(pid)

    deleted: list[str] = []
    for pid in resolved_pids:
        try:
            recycle.archive(pid)
            deleted.append(pid)
        except Exception as exc:  # noqa: BLE001
            detail = getattr(exc, "detail", None)
            msg = detail.get("message") if isinstance(detail, dict) else str(exc)
            return _err(msg or "删除失败")

    if not deleted:
        return _err("未找到指定窗口")
    return _ok({"deleted": True, "ids": deleted})


def op_browser_pids(
    payload: dict[str, Any] | None = None,
    *,
    alive_only: bool = False,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    req_ids = [str(x).strip() for x in (body.get("ids") or []) if str(x).strip()] if isinstance(body.get("ids"), list) else []

    with db.session() as conn:
        if req_ids:
            resolved_ids = []
            for ref in req_ids:
                r = _resolve_profile(conn, ref)
                if r is not None:
                    pid_s = str(r["id"])
                    _assert_profile_allowed(pid_s, allowed_profile_ids)
                    resolved_ids.append(pid_s)
            if not resolved_ids:
                return _ok({})
            rows = conn.execute(
                launcher.SESSION_QUERY
                + f"WHERE s.profile_id IN ({','.join('?' for _ in resolved_ids)}) "
                + "AND s.state IN ('starting','running') ORDER BY s.started_at DESC",
                resolved_ids,
            ).fetchall()
        else:
            rows = conn.execute(
                launcher.SESSION_QUERY
                + "WHERE s.state IN ('starting','running') ORDER BY s.started_at DESC"
            ).fetchall()

    result: dict[str, int] = {}
    for sess in rows:
        pid_key = str(sess["profile_id"])
        if allowed_profile_ids is not None and pid_key not in allowed_profile_ids:
            continue
        if pid_key in result:
            continue
        if alive_only and not launcher._session_alive(sess):
            continue
        os_pid = int(sess["pid"] or 0)
        if os_pid > 0:
            result[pid_key] = os_pid
    return _ok(result)


def op_windowbounds(
    payload: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    layout_type = str(body.get("type") or "box").strip().lower()
    layout = "cascade" if layout_type == "diagonal" else "grid"

    target_ids: list[str] | None = None
    refs: list[Any] = []
    if isinstance(body.get("ids"), list) and body["ids"]:
        refs.extend(body["ids"])
    elif isinstance(body.get("seqlist"), list) and body["seqlist"]:
        refs.extend(body["seqlist"])
    if refs:
        with db.session() as conn:
            target_ids = []
            for ref in refs:
                r = _resolve_profile(conn, ref)
                if r is not None:
                    pid_s = str(r["id"])
                    _assert_profile_allowed(pid_s, allowed_profile_ids)
                    target_ids.append(pid_s)
    elif allowed_profile_ids is not None:
        target_ids = sorted(allowed_profile_ids)

    try:
        cols = int(body["col"]) if body.get("col") not in (None, "", 0) else None
    except (TypeError, ValueError):
        cols = None

    with db.session() as conn:
        if target_ids is not None:
            if not target_ids:
                rows = []
            else:
                placeholders = ",".join("?" for _ in target_ids)
                rows = conn.execute(
                    f"SELECT id, user_data_dir FROM profiles WHERE status='running' AND headless=0 AND id IN ({placeholders})",
                    target_ids,
                ).fetchall()
        else:
            rows = conn.execute(
                "SELECT id, user_data_dir FROM profiles WHERE status='running' AND headless=0"
            ).fetchall()
    targets = [
        (str(r["id"]), config.stored_profile_directory(str(r["id"]), r["user_data_dir"]))
        for r in rows
    ]
    if not targets:
        return _ok({"count": 0, "items": []})

    arranged = window_manager.arrange_browser_windows(
        targets,
        layout=layout,
        columns=cols or 0,
    )
    ok_count = sum(1 for item in arranged if item.get("ok"))
    return _ok({"count": ok_count, "items": arranged})


def dispatch_compat_path(path: str, payload: dict[str, Any] | None) -> tuple[int, dict[str, Any]]:
    """Route a normalized BitBrowser compat path (e.g. ``/browser/open``) to its handler."""
    clean = "/" + (path or "").strip().strip("/")
    handlers = {
        "/health": op_health,
        "/browser/list": op_browser_list,
        "/browser/detail": op_browser_detail,
        "/browser/open": op_browser_open,
        "/browser/close": op_browser_close,
        "/browser/update": lambda p: op_browser_update(p, partial=False),
        "/browser/update/partial": lambda p: op_browser_update(p, partial=True),
        "/browser/delete": op_browser_delete,
        "/browser/pids": lambda p: op_browser_pids(p, alive_only=False),
        "/browser/pids/alive": lambda p: op_browser_pids(p, alive_only=True),
        "/windowbounds": op_windowbounds,
    }
    fn = handlers.get(clean)
    if fn is None:
        return 404, _err(f"不支持的 BitBrowser 兼容接口：{clean}")
    return 200, fn(payload or {})


# ---------------------------------------------------------------------------
# Opt-in Loopback-Only Bridge Server (default OFF, 127.0.0.1:54345)
# ---------------------------------------------------------------------------


def load_bridge_config() -> dict[str, Any]:
    raw = db.get_setting(BRIDGE_SETTING_KEY, None)
    enabled = False
    port = DEFAULT_BRIDGE_PORT
    if isinstance(raw, dict):
        enabled = bool(raw.get("enabled", False))
        try:
            p = int(raw.get("port", DEFAULT_BRIDGE_PORT))
            if 1024 <= p <= 65535:
                port = p
        except (TypeError, ValueError):
            port = DEFAULT_BRIDGE_PORT
    return {"enabled": enabled, "port": port}


def save_bridge_config(enabled: bool, port: int) -> dict[str, Any]:
    if not isinstance(port, int) or not (1024 <= port <= 65535):
        raise ValueError("兼容端口必须是 1024-65535 之间的整数")
    cfg = {"enabled": bool(enabled), "port": int(port)}
    db.set_setting(BRIDGE_SETTING_KEY, cfg)
    return cfg


class _ReusableLoopbackHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def _make_bridge_handler(bound_port: int):
    allowed_hosts = {
        f"127.0.0.1:{bound_port}",
        f"localhost:{bound_port}",
        f"[::1]:{bound_port}",
        "127.0.0.1",
        "localhost",
    }

    class _BitBrowserBridgeHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, status: int, data: dict[str, Any]) -> None:
            raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.close_connection = True
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)

        def _check_local_guards(self) -> bool:
            host = (self.headers.get("Host") or "").strip().lower()
            if host and host not in allowed_hosts:
                self._send_json(403, _err("非法的 Host 请求头"))
                return False
            origin = (self.headers.get("Origin") or "").strip()
            if origin and not security.is_allowed_origin(origin):
                self._send_json(403, _err("禁止跨站 Origin 访问本地 BitBrowser 兼容端口"))
                return False
            fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
            if fetch_site == "cross-site":
                self._send_json(403, _err("禁止跨站浏览器页面调用本地兼容端口"))
                return False
            return True

        def do_GET(self) -> None:  # noqa: N802
            if not self._check_local_guards():
                return
            path = urlparse(self.path).path
            if path in ("/", "/health"):
                self._send_json(200, op_health())
                return
            self._send_json(404, _err(f"不支持的 GET 接口：{path}"))

        def do_POST(self) -> None:  # noqa: N802
            if not self._check_local_guards():
                return
            try:
                content_len = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                self._send_json(400, _err("无效的 Content-Length"))
                return
            if content_len < 0 or content_len > MAX_BRIDGE_BODY_BYTES:
                self._send_json(413, _err("请求体超过 2 MB 限制"))
                return
            raw_body = self.rfile.read(content_len) if content_len > 0 else b""
            payload: dict[str, Any] = {}
            if raw_body.strip():
                try:
                    parsed = json.loads(raw_body.decode("utf-8"))
                    if not isinstance(parsed, dict):
                        self._send_json(400, _err("请求体必须是 JSON 对象"))
                        return
                    payload = parsed
                except (UnicodeDecodeError, ValueError):
                    self._send_json(400, _err("请求体不是有效的 JSON"))
                    return
            path = urlparse(self.path).path
            status, body = dispatch_compat_path(path, payload)
            self._send_json(status, body)

    return _BitBrowserBridgeHandler


class BitBrowserBridgeManager:
    """Manages the optional 127.0.0.1:<port> BitBrowser compatibility listener."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._server: _ReusableLoopbackHTTPServer | None = None
        self._thread: Thread | None = None
        self._port: int | None = None
        self._last_error: str = ""

    def start(self, port: int = DEFAULT_BRIDGE_PORT) -> dict[str, Any]:
        with self._lock:
            if self._server is not None and self._port == port:
                return self._status_locked()
            self._stop_locked()
            try:
                srv = _ReusableLoopbackHTTPServer(("127.0.0.1", int(port)), _make_bridge_handler(int(port)))
                actual_port = int(srv.server_address[1])
                srv.RequestHandlerClass = _make_bridge_handler(actual_port)
            except OSError as exc:
                self._last_error = f"无法监听 127.0.0.1:{port}：{exc}"
                raise ValueError(self._last_error) from exc
            t = Thread(target=srv.serve_forever, name=f"moltskin-bitbrowser-bridge-{actual_port}", daemon=True)
            t.start()
            self._server = srv
            self._thread = t
            self._port = actual_port
            self._last_error = ""
            return self._status_locked()

    def stop(self) -> dict[str, Any]:
        with self._lock:
            self._stop_locked()
            return self._status_locked()

    def _stop_locked(self) -> None:
        srv = self._server
        thr = self._thread
        self._server = None
        self._thread = None
        self._port = None
        if srv is not None:
            try:
                srv.shutdown()
            except Exception:  # noqa: BLE001
                pass
            try:
                srv.server_close()
            except Exception:  # noqa: BLE001
                pass
        if thr is not None and thr.is_alive():
            thr.join(timeout=2.0)

    def sync_from_db(self) -> dict[str, Any]:
        cfg = load_bridge_config()
        if cfg["enabled"]:
            try:
                return self.start(cfg["port"])
            except ValueError:
                return self.status()
        return self.stop()

    def _status_locked(self) -> dict[str, Any]:
        cfg = load_bridge_config()
        running = self._server is not None and self._thread is not None and self._thread.is_alive()
        port = self._port if running else cfg["port"]
        return {
            "enabled": bool(cfg["enabled"]),
            "running": running,
            "host": "127.0.0.1",
            "port": port,
            "bridge_url": f"http://127.0.0.1:{port}",
            "auth_compat_base": "/api/v1/compat/bitbrowser",
            "last_error": self._last_error,
            "endpoints": [
                "/health",
                "/browser/list",
                "/browser/detail",
                "/browser/open",
                "/browser/close",
                "/browser/update",
                "/browser/update/partial",
                "/browser/delete",
                "/browser/pids",
                "/browser/pids/alive",
                "/windowbounds",
            ],
        }

    def status(self) -> dict[str, Any]:
        with self._lock:
            return self._status_locked()


bridge = BitBrowserBridgeManager()
