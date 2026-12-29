"""AdsPower Local API compatibility layer and opt-in loopback bridge (127.0.0.1:50325).

Translates standard AdsPower Local API v1 calls (``/status``,
``/api/v1/browser/start``, ``/api/v1/browser/stop``, ``/api/v1/browser/active``,
``/api/v1/user/list``, ``/api/v1/user/create``, ``/api/v1/user/update``,
``/api/v1/user/delete``, ``/api/v1/group/list``, ``/api/v1/group/create``,
``/api/v1/group/update``) onto Moltskin's native profile database, Chromium
launcher, and CDP endpoint reader so existing Selenium / Playwright / Puppeteer
studio scripts written for AdsPower run with zero code changes.

Security invariants:
- Authenticated routes under ``/api/v1/compat/adspower/*`` on the main daemon
  port are always available and governed by Moltskin Bearer tokens & RBAC scopes
  (``evaluate`` for browser start/active returning raw CDP WebSockets,
  ``browser-control`` / ``admin`` for mutations).
- The legacy unauthenticated port bridge (default ``127.0.0.1:50325``) is
  STRICTLY opt-in (default OFF), binds exclusively to ``127.0.0.1``, validates
  ``Host`` headers against DNS rebinding (allowing ``127.0.0.1``, ``localhost``,
  and ``local.adspower.net`` / ``local.adspower.com``), and blocks cross-site
  browser requests (``Origin`` / ``Sec-Fetch-Site``).
"""

from __future__ import annotations

import datetime as dt
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
import sqlite3
from threading import Lock, Thread
from typing import Any
from urllib.parse import parse_qs, urlparse
import uuid

from . import (
    bitbrowser_compat,
    cdp,
    chromium,
    chromium_presets,
    config,
    cookies as cookie_store,
    db,
    default_browser,
    launcher,
    proxy_checker,
    proxy_settings,
    recycle,
    security,
)
from .secret_store import decrypt, encrypt

BRIDGE_SETTING_KEY = "adspower_compat_bridge"
DEFAULT_BRIDGE_PORT = 50325
MAX_BRIDGE_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB

_DIRECT_PROXY_TYPES = frozenset({"", "noproxy", "none", "no_proxy", "direct", "local"})
_MAC_ADDRESS_RE = re.compile(r"^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$")
_DEVICE_NAME_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
_BROWSER_LANG_BY_LOWER = {lang.lower(): lang for lang in config.CHROMIUM_BROWSER_LANGUAGES}


def _generate_random_mac() -> str:
    raw = bytearray(os.urandom(6))
    # Set locally administered bit (0x02) and clear multicast bit (0x01).
    raw[0] = (raw[0] | 0x02) & 0xFE
    return ":".join(f"{b:02X}" for b in raw)


def _generate_device_name() -> str:
    raw = os.urandom(7)
    suffix = "".join(_DEVICE_NAME_ALPHABET[b % len(_DEVICE_NAME_ALPHABET)] for b in raw)
    return f"DESKTOP-{suffix}"


def _load_compat_meta(conn: sqlite3.Connection, profile_id: str) -> dict[str, Any]:
    try:
        row = conn.execute(
            "SELECT adspower_json FROM profile_compat_meta WHERE profile_id=?",
            (profile_id,),
        ).fetchone()
    except sqlite3.OperationalError:
        return {}
    if not row or not row["adspower_json"]:
        return {}
    try:
        parsed = json.loads(row["adspower_json"])
        return parsed if isinstance(parsed, dict) else {}
    except json.JSONDecodeError:
        return {}


def _save_compat_meta(conn: sqlite3.Connection, profile_id: str, meta: dict[str, Any], ts: str) -> None:
    if not meta:
        return
    conn.execute(
        "INSERT INTO profile_compat_meta(profile_id, adspower_json, updated_at) VALUES (?, ?, ?) "
        "ON CONFLICT(profile_id) DO UPDATE SET adspower_json=excluded.adspower_json, updated_at=excluded.updated_at",
        (profile_id, json.dumps(meta, ensure_ascii=False), ts),
    )


def _parse_adspower_fingerprint_config(
    raw_cfg: Any,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], str | None]:
    """Parse AdsPower ``fingerprint_config`` into ``(profile_fields, compat_meta, hints, error)``.

    Native Chromium-backed fields map directly onto Moltskin profile columns
    (UA, DNT, GPU mode, 5-mode WebRTC + custom public IP, language, timezone,
    hardware concurrency/memory, Canvas/Audio noise, WebGL debug info, fonts,
    geolocation). Legacy/metadata-only AdsPower knobs that modern Chromium 159
    sandboxes do not expose to websites (``mac_address_config``, ``device_name``,
    ``flash``) are validated and stored in ``profile_compat_meta`` without
    polluting Moltskin's native fingerprint columns. Legacy ``tls``/``cipher_suites``
    fields are intentionally ignored so native BoringSSL JA3/JA4 stays intact.
    """
    if raw_cfg is None or raw_cfg == {}:
        return {}, {}, {}, None
    if not isinstance(raw_cfg, dict):
        return {}, {}, {}, "fingerprint_config must be an object"

    updates: dict[str, Any] = {}
    compat_meta: dict[str, Any] = {}
    hints: dict[str, Any] = {}

    # 1. Explicit User-Agent
    if "ua" in raw_cfg and raw_cfg.get("ua") is not None:
        custom_ua = str(raw_cfg.get("ua") or "").strip()
        if custom_ua:
            try:
                updates["chromium_user_agent"] = config.validate_chromium_user_agent(custom_ua)
            except ValueError as exc:
                return {}, {}, {}, f"Invalid User-Agent: {exc}"
        else:
            updates["chromium_user_agent"] = ""

    # 2. random_ua (ua_browser, ua_version array, ua_system_version)
    raw_rand_ua = raw_cfg.get("random_ua")
    if isinstance(raw_rand_ua, dict):
        if "ua_version" in raw_rand_ua and raw_rand_ua["ua_version"] not in (None, "", []):
            try:
                ua_versions = config.normalize_ua_versions(raw_rand_ua["ua_version"])
            except ValueError as exc:
                return {}, {}, {}, f"Invalid random_ua.ua_version: {exc}"
            if ua_versions:
                hints["ua_versions"] = ua_versions
        raw_sys = raw_rand_ua.get("ua_system_version")
        sys_items = raw_sys if isinstance(raw_sys, list) else ([raw_sys] if raw_sys else [])
        for sys_tok in sys_items:
            fam = chromium_presets.infer_os_family(str(sys_tok or ""))
            if fam:
                hints["os_family"] = fam
                break
    elif "ua_version" in raw_cfg and raw_cfg.get("ua_version") not in (None, "", []):
        try:
            ua_versions = config.normalize_ua_versions(raw_cfg["ua_version"])
        except ValueError as exc:
            return {}, {}, {}, f"Invalid ua_version: {exc}"
        if ua_versions:
            hints["ua_versions"] = ua_versions

    # 3. Do Not Track (DNT)
    if "do_not_track" in raw_cfg and raw_cfg.get("do_not_track") is not None:
        raw_dnt = raw_cfg["do_not_track"]
        if isinstance(raw_dnt, bool):
            updates["chromium_do_not_track"] = "on" if raw_dnt else "off"
        else:
            dnt_s = str(raw_dnt).strip().lower()
            if dnt_s in ("", "default"):
                updates["chromium_do_not_track"] = "default"
            elif dnt_s in ("true", "1", "on", "enable", "enabled"):
                updates["chromium_do_not_track"] = "on"
            elif dnt_s in ("false", "0", "off", "disable", "disabled"):
                updates["chromium_do_not_track"] = "off"
            else:
                return {}, {}, {}, f"Invalid do_not_track value: {raw_dnt}"

    # 4. GPU hardware acceleration switch
    if "gpu" in raw_cfg and raw_cfg.get("gpu") is not None:
        raw_gpu = raw_cfg["gpu"]
        if isinstance(raw_gpu, bool):
            updates["chromium_gpu_mode"] = "enabled" if raw_gpu else "disabled"
        else:
            gpu_s = str(raw_gpu).strip().lower()
            if gpu_s in ("", "0", "default", "auto"):
                updates["chromium_gpu_mode"] = "default"
            elif gpu_s in ("1", "on", "enable", "enabled", "true"):
                updates["chromium_gpu_mode"] = "enabled"
            elif gpu_s in ("2", "off", "disable", "disabled", "false"):
                updates["chromium_gpu_mode"] = "disabled"
            else:
                return {}, {}, {}, f"Invalid gpu value: {raw_gpu}"

    # 5. WebRTC policy & custom public IP (5-mode support from #169)
    # Note: legacy tls_switch/tls/cipher_suites fields are intentionally ignored to preserve
    # authentic BoringSSL JA3/JA4 fingerprints.
    webrtc_updates, webrtc_err = _parse_adspower_webrtc_fields(raw_cfg)
    if webrtc_err:
        return {}, {}, {}, webrtc_err
    updates.update(webrtc_updates)

    # 7. Language & timezone
    if "language" in raw_cfg and raw_cfg.get("language") not in (None, "", []):
        raw_langs = raw_cfg["language"]
        lang_items = raw_langs if isinstance(raw_langs, list) else [raw_langs]
        for cand in lang_items:
            c_low = str(cand or "").strip().lower()
            if c_low in _BROWSER_LANG_BY_LOWER:
                updates["browser_language"] = _BROWSER_LANG_BY_LOWER[c_low]
                updates["locale_auto"] = 0
                break
    auto_tz = raw_cfg.get("automatic_timezone")
    if auto_tz is not None and str(auto_tz).strip().lower() in ("1", "true"):
        updates["locale_auto"] = 1
    elif "timezone" in raw_cfg and raw_cfg.get("timezone"):
        tz = str(raw_cfg["timezone"]).strip()
        if not config.valid_browser_timezone(tz):
            return {}, {}, {}, f"Invalid timezone: {tz}"
        updates["browser_timezone"] = tz
        updates["locale_auto"] = 0

    # 8. Hardware concurrency & device memory
    if "hardware_concurrency" in raw_cfg and raw_cfg.get("hardware_concurrency") not in (None, "", "default"):
        try:
            cores = int(raw_cfg["hardware_concurrency"])
        except (TypeError, ValueError):
            return {}, {}, {}, f"Invalid hardware_concurrency: {raw_cfg['hardware_concurrency']}"
        if cores in config.CHROMIUM_HARDWARE_CONCURRENCY_VALUES:
            updates["chromium_hardware_concurrency"] = cores
    if "device_memory" in raw_cfg and raw_cfg.get("device_memory") not in (None, "", "default"):
        try:
            mem = int(raw_cfg["device_memory"])
        except (TypeError, ValueError):
            return {}, {}, {}, f"Invalid device_memory: {raw_cfg['device_memory']}"
        if mem in config.CHROMIUM_DEVICE_MEMORY_VALUES:
            updates["chromium_device_memory"] = mem

    # 9. Canvas / Audio noise, WebGL debug info, local fonts, geolocation
    if "canvas" in raw_cfg and raw_cfg.get("canvas") is not None:
        cv = str(raw_cfg["canvas"]).strip().lower()
        if cv in ("1", "true", "noise"):
            updates["chromium_canvas_noise"] = 1
        elif cv in ("0", "false", "real", "off"):
            updates["chromium_canvas_noise"] = 0
    if "audio" in raw_cfg and raw_cfg.get("audio") is not None:
        av = str(raw_cfg["audio"]).strip().lower()
        if av in ("1", "true", "noise"):
            updates["chromium_audio_noise"] = 1
        elif av in ("0", "false", "real", "off"):
            updates["chromium_audio_noise"] = 0
    if "webgl" in raw_cfg and raw_cfg.get("webgl") is not None:
        wv = str(raw_cfg["webgl"]).strip().lower()
        if wv in ("0", "blocked", "off"):
            updates["webgl_debug_info"] = "blocked"
        elif wv in ("1", "2", "3", "standard", "real", "noise"):
            updates["webgl_debug_info"] = "standard"
    if "fonts" in raw_cfg and raw_cfg.get("fonts") is not None:
        fv = raw_cfg["fonts"]
        if isinstance(fv, str) and fv.strip().lower() in ("all", "standard"):
            updates["local_fonts"] = "standard"
        else:
            updates["local_fonts"] = "restricted"
    loc_mode = str(raw_cfg.get("location") or "").strip().lower()
    if loc_mode == "block":
        updates["geolocation"] = "blocked"
    elif "latitude" in raw_cfg and "longitude" in raw_cfg and raw_cfg.get("latitude") not in (None, "") and raw_cfg.get("longitude") not in (None, ""):
        try:
            lat = float(raw_cfg["latitude"])
            lon = float(raw_cfg["longitude"])
            if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
                raise ValueError("out of range")
        except (TypeError, ValueError):
            return {}, {}, {}, "Invalid geolocation latitude/longitude"
        updates["geolocation"] = "custom"
        updates["geolocation_latitude"] = lat
        updates["geolocation_longitude"] = lon
    elif str(raw_cfg.get("location_switch") or "").strip().lower() in ("1", "true"):
        updates["geolocation"] = "auto"

    # 10. Metadata-only AdsPower knobs (stored in profile_compat_meta; not web-exposed in Chromium 159)
    if "mac_address_config" in raw_cfg and raw_cfg.get("mac_address_config") is not None:
        raw_mac = raw_cfg["mac_address_config"]
        if isinstance(raw_mac, str):
            mac_str = raw_mac.strip()
            if mac_str and not _MAC_ADDRESS_RE.fullmatch(mac_str):
                return {}, {}, {}, f"Invalid MAC address: {mac_str}"
            compat_meta["mac_address_config"] = (
                {"model": "2", "address": mac_str.replace("-", ":").upper()}
                if mac_str
                else {"model": "0", "address": ""}
            )
        elif isinstance(raw_mac, dict):
            model = str(raw_mac.get("model", "0")).strip()
            if model not in ("0", "1", "2"):
                return {}, {}, {}, f"Invalid mac_address_config.model: {model}"
            addr = str(raw_mac.get("address") or "").strip()
            if model == "2":
                if not _MAC_ADDRESS_RE.fullmatch(addr):
                    return {}, {}, {}, f"Invalid mac_address_config.address: {addr}"
                addr = addr.replace("-", ":").upper()
            elif model == "1":
                if addr:
                    if not _MAC_ADDRESS_RE.fullmatch(addr):
                        return {}, {}, {}, f"Invalid mac_address_config.address: {addr}"
                    addr = addr.replace("-", ":").upper()
                else:
                    addr = _generate_random_mac()
            else:
                addr = ""
            compat_meta["mac_address_config"] = {"model": model, "address": addr}
        else:
            return {}, {}, {}, "mac_address_config must be an object or MAC string"

    if "device_name" in raw_cfg or "device_name_switch" in raw_cfg:
        sw = str(raw_cfg.get("device_name_switch") or "").strip().lower()
        raw_dn = raw_cfg.get("device_name")
        dn = str(raw_dn or "").strip()
        if dn:
            if len(dn) > 64 or not dn.isascii() or not dn.isprintable():
                return {}, {}, {}, "Invalid device_name (max 64 printable ASCII characters)"
            compat_meta["device_name"] = dn
            compat_meta["device_name_switch"] = sw or "2"
        elif sw in ("1", "true", "random"):
            compat_meta["device_name"] = _generate_device_name()
            compat_meta["device_name_switch"] = "1"
        elif raw_dn == "" or sw in ("0", "false"):
            compat_meta["device_name"] = ""
            compat_meta["device_name_switch"] = "0"

    if "flash" in raw_cfg and raw_cfg.get("flash") is not None:
        fl = str(raw_cfg.get("flash") or "").strip().lower()
        if fl not in ("allow", "block", ""):
            return {}, {}, {}, f"Invalid flash value: {raw_cfg.get('flash')} (expected 'allow' or 'block')"
        compat_meta["flash"] = fl or "block"

    return updates, compat_meta, hints, None


def _parse_adspower_webrtc_fields(fp_cfg: dict[str, Any]) -> tuple[dict[str, str], str | None]:
    """Map AdsPower ``fingerprint_config.webrtc`` (+ optional custom IP) onto Moltskin fields."""
    out: dict[str, str] = {}
    if "webrtc" in fp_cfg and fp_cfg.get("webrtc") is not None:
        raw_mode = str(fp_cfg.get("webrtc") or "").strip().lower()
        if raw_mode in ("disabled", "disable"):
            out["webrtc_policy"] = "disabled"
        elif raw_mode in ("proxy", "replace"):
            out["webrtc_policy"] = "proxy"
        elif raw_mode in ("forward", "disableudp", "proxy_udp", "proxy udp"):
            # Chromium upstream does not tunnel P2P UDP over SOCKS5 UDP ASSOCIATE;
            # map forward / proxy_udp honestly onto non-spoofed forward mode.
            out["webrtc_policy"] = "forward"
        elif raw_mode == "local":
            out["webrtc_policy"] = "local"
        elif raw_mode in ("standard", "default", ""):
            out["webrtc_policy"] = "standard"
        else:
            return {}, f"Invalid webrtc mode: {fp_cfg.get('webrtc')}"
    raw_ip = fp_cfg.get("webrtc_public_ip")
    if raw_ip is None:
        raw_ip = fp_cfg.get("webrtc_ip")
    if raw_ip is not None:
        try:
            out["webrtc_public_ip"] = config.validate_webrtc_public_ip(str(raw_ip))
        except ValueError as exc:
            return {}, str(exc)
    return out, None


def _ok(data: Any = None, msg: str = "success") -> dict[str, Any]:
    out: dict[str, Any] = {"code": 0, "msg": msg}
    if data is not None:
        out["data"] = data
    return out


def _err(msg: str, code: int = -1) -> dict[str, Any]:
    return {"code": code, "msg": str(msg)}


class ProfileACLDeniedError(PermissionError):
    """Raised when a scoped token targets a profile outside its ACL."""


def _assert_profile_allowed(profile_id: str, allowed_profile_ids: frozenset[str] | None) -> None:
    if allowed_profile_ids is not None and profile_id not in allowed_profile_ids:
        raise ProfileACLDeniedError(f"当前 token 无权访问环境 {profile_id}")


def _profile_base_query() -> str:
    return (
        "SELECT p.*, g.name AS group_name, "
        "cm.adspower_json AS compat_adspower_json, "
        "px.name AS px_name, px.protocol AS px_protocol, px.host AS px_host, "
        "px.port AS px_port, px.username AS px_username, px.exit_ip AS px_exit_ip, "
        "px.country AS px_country, px.timezone AS px_timezone "
        "FROM profiles p "
        "LEFT JOIN groups g ON g.id = p.group_id "
        "LEFT JOIN profile_compat_meta cm ON cm.profile_id = p.id "
        "LEFT JOIN proxies px ON px.id = p.proxy_id"
    )


def _profile_seq_map(conn: sqlite3.Connection) -> dict[str, int]:
    rows = conn.execute(
        "SELECT id FROM profiles WHERE id != ? "
        "ORDER BY CASE WHEN sort_order > 0 THEN 0 ELSE 1 END, sort_order ASC, created_at ASC, id ASC",
        (default_browser.DEFAULT_BROWSER_ID,),
    ).fetchall()
    return {str(r["id"]): idx for idx, r in enumerate(rows, start=1)}


def _resolve_profile(
    conn: sqlite3.Connection,
    *,
    user_id: str = "",
    serial_number: str = "",
) -> tuple[sqlite3.Row | None, int]:
    uid = str(user_id or "").strip()
    sn = str(serial_number or "").strip()
    seq_map = _profile_seq_map(conn)

    if uid:
        row = conn.execute(_profile_base_query() + " WHERE p.id = ?", (uid,)).fetchone()
        if row is not None:
            return row, seq_map.get(str(row["id"]), 0)
        row = conn.execute(_profile_base_query() + " WHERE LOWER(p.external_id) = LOWER(?)", (uid,)).fetchone()
        if row is not None:
            return row, seq_map.get(str(row["id"]), 0)
        row = conn.execute(_profile_base_query() + " WHERE p.name = ?", (uid,)).fetchone()
        if row is not None:
            return row, seq_map.get(str(row["id"]), 0)

    if sn:
        if sn.isdigit():
            target_seq = int(sn)
            for pid, idx in seq_map.items():
                if idx == target_seq:
                    row = conn.execute(_profile_base_query() + " WHERE p.id = ?", (pid,)).fetchone()
                    if row is not None:
                        return row, idx
        row = conn.execute(_profile_base_query() + " WHERE LOWER(p.external_id) = LOWER(?)", (sn,)).fetchone()
        if row is not None:
            return row, seq_map.get(str(row["id"]), 0)
        row = conn.execute(_profile_base_query() + " WHERE p.name = ?", (sn,)).fetchone()
        if row is not None:
            return row, seq_map.get(str(row["id"]), 0)

    return None, 0


def _iso_to_unix(raw: str | None) -> int:
    if not raw:
        return 0
    try:
        s = str(raw).strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return int(dt.datetime.fromisoformat(s).timestamp())
    except ValueError:
        return 0


def serialize_adspower_user(row: sqlite3.Row, *, seq: int = 1) -> dict[str, Any]:
    urls: list[str] = []
    try:
        parsed = json.loads(row["startup_urls"] or "[]")
        if isinstance(parsed, list):
            urls = [str(u) for u in parsed if u]
    except json.JSONDecodeError:
        urls = []
    first_url = urls[0] if urls else ""
    domain_name = ""
    if first_url:
        try:
            domain_name = urlparse(first_url).netloc or first_url
        except ValueError:
            domain_name = first_url

    ext_id = (row["external_id"] if "external_id" in row.keys() else "") or ""
    compat_meta: dict[str, Any] = {}
    if "compat_adspower_json" in row.keys() and row["compat_adspower_json"]:
        try:
            parsed_meta = json.loads(row["compat_adspower_json"])
            if isinstance(parsed_meta, dict):
                compat_meta = parsed_meta
        except json.JSONDecodeError:
            compat_meta = {}
    row_keys = set(row.keys())
    fp_summary: dict[str, Any] = {
        "ua": row["chromium_user_agent"] or "",
        "webrtc": row["webrtc_policy"] or "standard",
        "webrtc_public_ip": (row["webrtc_public_ip"] or "") if "webrtc_public_ip" in row_keys else "",
        "do_not_track": (
            {"on": "true", "off": "false"}.get(str(row["chromium_do_not_track"] or "default"), "default")
            if "chromium_do_not_track" in row_keys
            else "default"
        ),
        "gpu": (
            {"enabled": "1", "disabled": "2"}.get(str(row["chromium_gpu_mode"] or "default"), "0")
            if "chromium_gpu_mode" in row_keys
            else "0"
        ),
    }
    for meta_key in ("mac_address_config", "device_name", "device_name_switch", "flash"):
        if meta_key in compat_meta:
            fp_summary[meta_key] = compat_meta[meta_key]
    return {
        "user_id": row["id"],
        "serial_number": str(seq),
        "external_id": ext_id,
        "name": row["name"] or "",
        "group_id": row["group_id"] or "0",
        "group_name": row["group_name"] or "Ungrouped",
        "domain_name": domain_name,
        "open_urls": urls,
        "username": row["account_username"] or "",
        "remark": row["remark"] or "",
        "created_time": str(_iso_to_unix(row["created_at"])),
        "ip": row["px_exit_ip"] or row["px_host"] or "",
        "ip_country": (row["px_country"] or "").lower(),
        "sys_app_cate_id": "0",
        "fingerprint_config": fp_summary,
    }


def _webdriver_binary_hint(chromium_version: str = "") -> str:
    try:
        binary, _, _ = chromium.resolve_build(chromium_version or "")
        return str(binary)
    except Exception:  # noqa: BLE001
        return ""


def _extract_devtools_ws_url(ep: Any) -> str:
    if isinstance(ep, tuple) and len(ep) == 2:
        port, ws_path = ep
        return f"ws://127.0.0.1:{int(port)}{ws_path}"
    if isinstance(ep, dict):
        return str(ep.get("ws_url") or "")
    return str(ep or "")


def _parse_ws_endpoint(ws_url: str) -> tuple[str, str]:
    parsed = urlparse(ws_url)
    host = parsed.hostname or "127.0.0.1"
    port = str(parsed.port or "")
    selenium_addr = f"{host}:{port}" if port else host
    return selenium_addr, port


def op_status() -> dict[str, Any]:
    return _ok({"status": "Active", "engine": "Moltskin Chromium", "compat": "adspower-local-api-v1"})


def op_browser_start(
    params: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    q = params or {}
    user_id = str(q.get("user_id") or "").strip()
    serial_number = str(q.get("serial_number") or "").strip()
    if not user_id and not serial_number:
        return _err("user_id or serial_number is required")

    with db.session() as conn:
        row, _ = _resolve_profile(conn, user_id=user_id, serial_number=serial_number)
    if row is None:
        return _err(f"Profile not found: {user_id or serial_number}")

    pid = str(row["id"])
    _assert_profile_allowed(pid, allowed_profile_ids)
    headless_flag = str(q.get("headless") or "0").strip().lower() in ("1", "true")
    profile_dir = config.stored_profile_directory(pid, row["user_data_dir"])

    already_live = False
    if row["status"] == "running":
        with db.session() as conn:
            active_sess = launcher._active_session(conn, pid)
        if active_sess is None or launcher._session_alive(active_sess):
            try:
                cdp.read_devtools_endpoint(profile_dir, timeout=0.6)
                already_live = True
            except cdp.CDPError:
                already_live = False

    if not already_live:
        try:
            launcher.launch(pid, actor="compat:adspower", temporary_headless=headless_flag)
        except launcher.LaunchError as exc:
            return _err(f"{exc.code}: {exc.message}")
        except Exception as exc:  # noqa: BLE001
            return _err(str(exc))

    try:
        ep = cdp.read_devtools_endpoint(profile_dir, timeout=10.0)
    except cdp.CDPError as exc:
        return _err(f"Browser launched but DevTools endpoint unavailable: {exc}")

    ws_url = _extract_devtools_ws_url(ep)
    selenium_addr, debug_port = _parse_ws_endpoint(ws_url)
    return _ok(
        {
            "ws": {
                "puppeteer": ws_url,
                "selenium": selenium_addr,
            },
            "debug_port": debug_port,
            "webdriver": _webdriver_binary_hint(str(row["chromium_version"] or "")),
        }
    )


def op_browser_stop(
    params: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    q = params or {}
    user_id = str(q.get("user_id") or "").strip()
    serial_number = str(q.get("serial_number") or "").strip()
    if not user_id and not serial_number:
        return _err("user_id or serial_number is required")

    with db.session() as conn:
        row, _ = _resolve_profile(conn, user_id=user_id, serial_number=serial_number)
    if row is None:
        return _err(f"Profile not found: {user_id or serial_number}")

    pid = str(row["id"])
    _assert_profile_allowed(pid, allowed_profile_ids)
    try:
        launcher.stop_profile(pid, actor="compat:adspower")
    except launcher.LaunchError as exc:
        if exc.code not in ("SESSION_NOT_FOUND", "NOT_RUNNING"):
            return _err(f"{exc.code}: {exc.message}")
    return _ok()


def op_browser_active(
    params: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    q = params or {}
    user_id = str(q.get("user_id") or "").strip()
    serial_number = str(q.get("serial_number") or "").strip()
    if not user_id and not serial_number:
        return _err("user_id or serial_number is required")

    with db.session() as conn:
        row, _ = _resolve_profile(conn, user_id=user_id, serial_number=serial_number)
    if row is None:
        return _err(f"Profile not found: {user_id or serial_number}")

    pid = str(row["id"])
    _assert_profile_allowed(pid, allowed_profile_ids)
    profile_dir = config.stored_profile_directory(pid, row["user_data_dir"])
    if row["status"] == "running":
        with db.session() as conn:
            active_sess = launcher._active_session(conn, pid)
        if active_sess is None or launcher._session_alive(active_sess):
            try:
                ep = cdp.read_devtools_endpoint(profile_dir, timeout=0.8)
                ws_url = _extract_devtools_ws_url(ep)
                selenium_addr, debug_port = _parse_ws_endpoint(ws_url)
                return _ok(
                    {
                        "status": "Active",
                        "ws": {"puppeteer": ws_url, "selenium": selenium_addr},
                        "debug_port": debug_port,
                        "webdriver": _webdriver_binary_hint(str(row["chromium_version"] or "")),
                    }
                )
            except cdp.CDPError:
                pass
    return _ok({"status": "Inactive"})


def op_user_list(
    params: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    q = params or {}
    try:
        page = max(1, int(q.get("page") or 1))
    except (TypeError, ValueError):
        page = 1
    try:
        page_size = max(1, min(200, int(q.get("page_size") or 50)))
    except (TypeError, ValueError):
        page_size = 50

    user_id = str(q.get("user_id") or "").strip()
    serial_number = str(q.get("serial_number") or "").strip()
    group_id = str(q.get("group_id") or "").strip()

    with db.session() as conn:
        seq_map = _profile_seq_map(conn)
        if user_id or serial_number:
            row, seq = _resolve_profile(conn, user_id=user_id, serial_number=serial_number)
            if row is None or str(row["id"]) == default_browser.DEFAULT_BROWSER_ID:
                return _ok({"list": [], "page": page, "page_size": page_size, "total": 0})
            if allowed_profile_ids is not None and str(row["id"]) not in allowed_profile_ids:
                return _ok({"list": [], "page": page, "page_size": page_size, "total": 0})
            return _ok({"list": [serialize_adspower_user(row, seq=seq or 1)], "page": 1, "page_size": page_size, "total": 1})

        clauses = ["p.id != ?"]
        sql_params: list[Any] = [default_browser.DEFAULT_BROWSER_ID]
        if group_id and group_id != "0":
            clauses.append("p.group_id = ?")
            sql_params.append(group_id)
        if allowed_profile_ids is not None:
            if not allowed_profile_ids:
                return _ok({"list": [], "page": page, "page_size": page_size, "total": 0})
            placeholders = ",".join("?" for _ in allowed_profile_ids)
            clauses.append(f"p.id IN ({placeholders})")
            sql_params.extend(sorted(allowed_profile_ids))

        where_sql = " WHERE " + " AND ".join(clauses)
        total = int(conn.execute(f"SELECT COUNT(*) FROM profiles p{where_sql}", sql_params).fetchone()[0])
        offset = (page - 1) * page_size
        rows = conn.execute(
            _profile_base_query()
            + where_sql
            + " ORDER BY CASE WHEN p.sort_order > 0 THEN 0 ELSE 1 END, p.sort_order ASC, p.created_at ASC, p.id ASC"
            + " LIMIT ? OFFSET ?",
            (*sql_params, page_size, offset),
        ).fetchall()

    items = [serialize_adspower_user(r, seq=seq_map.get(str(r["id"]), idx + offset + 1)) for idx, r in enumerate(rows)]
    return _ok({"list": items, "page": page, "page_size": page_size, "total": total})


def _resolve_adspower_proxy(conn: sqlite3.Connection, cfg: Any, ts: str) -> tuple[str | None, bool, str | None]:
    if not isinstance(cfg, dict):
        return None, False, None
    ptype = str(cfg.get("proxy_type") or cfg.get("proxy_soft") or "").strip().lower()
    if ptype in _DIRECT_PROXY_TYPES or str(cfg.get("proxy_soft") or "").strip().lower() == "no_proxy":
        return None, True, None
    proto = "socks5" if "socks" in ptype else ("https" if ptype == "https" else "http")
    raw_host = str(cfg.get("proxy_host") or "").strip()
    raw_port = cfg.get("proxy_port")
    if not raw_host or raw_port in (None, ""):
        return None, False, "proxy_host and proxy_port are required when configuring user_proxy_config"
    try:
        host = proxy_settings.normalize_host(raw_host)
        port = int(raw_port)
        proxy_settings.chromium_proxy_server({"protocol": proto, "host": host, "port": port})
    except (TypeError, ValueError) as exc:
        return None, False, f"Invalid proxy config: {exc}"
    user = str(cfg.get("proxy_user") or "").strip() or None
    pw = str(cfg.get("proxy_password") or "") or None
    try:
        encrypted_refresh_url = proxy_checker.encrypt_refresh_url(cfg.get("refresh_url"))
    except ValueError as exc:
        return None, False, str(exc)
    candidates = conn.execute(
        "SELECT id, password FROM proxies WHERE protocol=? AND LOWER(host)=? AND port=? AND COALESCE(username,'')=?",
        (proto, host.lower(), port, user or ""),
    ).fetchall()
    for cand in candidates:
        cand_pwd = ""
        if cand["password"]:
            try:
                cand_pwd = decrypt(cand["password"]) or ""
            except Exception:  # noqa: BLE001
                cand_pwd = ""
        if cand_pwd == (pw or ""):
            return str(cand["id"]), True, None
    px_id = f"px_{uuid.uuid4().hex[:10]}"
    conn.execute(
        "INSERT INTO proxies(id, name, protocol, host, port, username, password, refresh_url, status, created_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unchecked', ?, ?)",
        (px_id, f"{host}:{port}", proto, host, port, user, encrypt(pw) if pw else None, encrypted_refresh_url, ts, ts),
    )
    return px_id, True, None


def _normalize_open_urls(body: dict[str, Any]) -> list[str]:
    urls: list[str] = []
    domain = str(body.get("domain_name") or "").strip()
    if domain:
        if not domain.startswith(("http://", "https://")):
            domain = f"https://{domain}"
        urls.append(domain)
    raw_open = body.get("open_urls")
    if isinstance(raw_open, list):
        for u in raw_open:
            s = str(u or "").strip()
            if s:
                if not s.startswith(("http://", "https://")):
                    s = f"https://{s}"
                if s not in urls:
                    urls.append(s)
    try:
        return config.validate_startup_urls(urls) if urls else []
    except ValueError:
        return []


def op_user_create(payload: dict[str, Any] | None = None) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    ts = db.now()
    raw_name = re.sub(r"[\r\n\t\x00]+", " ", str(body.get("name") or "")).strip()[:120] or "AdsPower Profile"
    group_id_raw = str(body.get("group_id") or "").strip()
    startup_urls = _normalize_open_urls(body)
    fp_updates, compat_meta, fp_hints, fp_err = _parse_adspower_fingerprint_config(body.get("fingerprint_config"))
    if fp_err:
        return _err(fp_err)
    custom_ua = str(fp_updates.get("chromium_user_agent") or "").strip()

    parsed_cookies: list[dict[str, Any]] = []
    if body.get("cookie") not in (None, "", []):
        try:
            parsed_cookies, _ = cookie_store.parse_payload(body["cookie"])
        except cookie_store.CookieImportError as exc:
            return _err(f"Invalid cookie format: {exc}")

    profile_id = f"pf_{uuid.uuid4().hex[:10]}"
    user_data_dir = config.PROFILES_DIR / profile_id

    with db.session() as conn:
        proxy_id, _, px_err = _resolve_adspower_proxy(conn, body.get("user_proxy_config"), ts)
        if px_err:
            return _err(px_err)
        group_id: str | None = None
        if group_id_raw and group_id_raw != "0":
            g_row = conn.execute("SELECT id FROM groups WHERE id=?", (group_id_raw,)).fetchone()
            if g_row:
                group_id = str(g_row["id"])

        used_sigs = chromium_presets.load_existing_hardware_signatures(conn)
        os_fam = chromium_presets.infer_os_family(custom_ua) or str(fp_hints.get("os_family") or "auto")
        preset = chromium_presets.generate_chromium_preset(
            os_fam,
            exclude_signatures=used_sigs,
            ua_versions=fp_hints.get("ua_versions"),
        )
        final_name = db.available_profile_name(conn, raw_name)
        user_data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

        acc_user = str(body.get("username") or "").strip()[:160]
        acc_pass = str(body.get("password") or "")[:512]
        totp_raw = str(body.get("fakey") or "").strip()[:512]
        remark = str(body.get("remark") or "")
        next_ord = int(conn.execute("SELECT COALESCE(MAX(sort_order), 0) + 1 FROM profiles").fetchone()[0])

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
        eff_cores = int(fp_updates.get("chromium_hardware_concurrency") or preset.get("chromium_hardware_concurrency") or 0)
        eff_platform = preset.get("chromium_platform") or ""
        eff_webgl = preset.get("chromium_webgl") or ""
        eff_ua = policies["chromium_user_agent"]
        if chromium_presets.compatibility_error(eff_platform, eff_webgl, hardware_concurrency=eff_cores, user_agent=eff_ua):
            eff_cores = int(preset.get("chromium_hardware_concurrency") or 0)

        eff_webrtc = policies["webrtc_policy"]
        eff_webrtc_public_ip = str(fp_updates.get("webrtc_public_ip") or "")
        eff_canvas_noise = int(fp_updates.get("chromium_canvas_noise", int(policies["chromium_canvas_noise"])))
        eff_audio_noise = int(fp_updates.get("chromium_audio_noise", int(policies["chromium_audio_noise"])))
        eff_geo = fp_updates.get("geolocation") or preset.get("geolocation") or "standard"
        eff_geo_lat = fp_updates.get("geolocation_latitude")
        eff_geo_lon = fp_updates.get("geolocation_longitude")
        eff_lang = str(fp_updates.get("browser_language") or "")
        eff_tz = str(fp_updates.get("browser_timezone") or "")
        eff_locale_auto = int(fp_updates.get("locale_auto", 0 if (eff_lang or eff_tz) else 1))
        eff_chromium_version = matched_kernel

        conn.execute(
            "INSERT INTO profiles(id, name, group_id, proxy_id, tags, remark, os, "
            "fingerprint, user_data_dir, headless, status, created_at, updated_at, sort_order, "
            "engine, chromium_version, local_fonts, media_capture, geolocation, geolocation_latitude, geolocation_longitude, "
            "webrtc_policy, webrtc_public_ip, webgl_debug_info, "
            "startup_page, startup_urls, block_images, "
            "social_platform, account_username, account_password, totp_secret, "
            "chromium_hardware_concurrency, chromium_device_memory, "
            "browser_language, browser_timezone, locale_auto, browser_window_size, chromium_screen, "
            "chromium_platform, chromium_webgl, chromium_canvas_noise, chromium_audio_noise, "
            "chromium_do_not_track, chromium_gpu_mode, chromium_user_agent) "
            "VALUES (?, ?, ?, ?, '[]', ?, 'native', '{}', ?, 0, 'ready', ?, ?, ?, 'chromium', ?, "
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
                next_ord,
                eff_chromium_version,
                eff_local_fonts,
                eff_geo,
                eff_geo_lat,
                eff_geo_lon,
                eff_webrtc,
                eff_webrtc_public_ip,
                fp_updates.get("webgl_debug_info") or "standard",
                "custom" if startup_urls else "default",
                json.dumps(startup_urls, ensure_ascii=False),
                acc_user,
                encrypt(acc_pass) or "" if acc_pass else "",
                encrypt(totp_raw) or "" if totp_raw else "",
                eff_cores,
                int(fp_updates.get("chromium_device_memory") or preset.get("chromium_device_memory") or 0),
                eff_lang,
                eff_tz,
                eff_locale_auto,
                preset.get("browser_window_size") or "",
                preset.get("chromium_screen") or "",
                eff_platform,
                eff_webgl,
                eff_canvas_noise,
                eff_audio_noise,
                fp_updates.get("chromium_do_not_track") or "default",
                fp_updates.get("chromium_gpu_mode") or "default",
                eff_ua,
            ),
        )
        if compat_meta:
            _save_compat_meta(conn, profile_id, compat_meta, ts)
        db.mount_default_extensions(conn, profile_id)
        if parsed_cookies:
            cookie_store.write_cookies(user_data_dir, parsed_cookies, mode="replace", engine="chromium")
        seq = _profile_seq_map(conn).get(profile_id, 1)

    db.log("compat.adspower.create", profile_id, {"name": final_name})
    return _ok({"id": profile_id, "serial_number": str(seq)})


def op_user_update(
    payload: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    uid = str(body.get("user_id") or "").strip()
    if not uid:
        return _err("user_id is required")

    ts = db.now()
    with db.session() as conn:
        row, _ = _resolve_profile(conn, user_id=uid)
        if row is None:
            return _err(f"Profile not found: {uid}")
        pid = str(row["id"])
        _assert_profile_allowed(pid, allowed_profile_ids)
        if row["status"] == "running":
            return _err("Profile is currently running; stop it before updating")

        parsed_cookies: list[dict[str, Any]] | None = None
        if body.get("cookie") not in (None, "", []):
            try:
                parsed_cookies, _ = cookie_store.parse_payload(body["cookie"])
            except cookie_store.CookieImportError as exc:
                return _err(f"Invalid cookie format: {exc}")

        updates: list[str] = ["updated_at=?"]
        vals: list[Any] = [ts]
        if "name" in body and str(body["name"] or "").strip():
            new_name = re.sub(r"[\r\n\t\x00]+", " ", str(body["name"])).strip()[:120]
            if new_name != row["name"]:
                new_name = db.available_profile_name(conn, new_name)
                updates.append("name=?")
                vals.append(new_name)
        if "remark" in body:
            updates.append("remark=?")
            vals.append(str(body.get("remark") or ""))
        if "username" in body:
            updates.append("account_username=?")
            vals.append(str(body.get("username") or "").strip()[:160])
        if "password" in body and body.get("password") is not None:
            pw = str(body.get("password") or "")[:512]
            updates.append("account_password=?")
            vals.append(encrypt(pw) or "" if pw else "")
        if "fakey" in body and body.get("fakey") is not None:
            fk = str(body.get("fakey") or "").strip()[:512]
            updates.append("totp_secret=?")
            vals.append(encrypt(fk) or "" if fk else "")
        if "group_id" in body:
            gid = str(body.get("group_id") or "").strip()
            if not gid or gid == "0":
                updates.append("group_id=NULL")
            elif conn.execute("SELECT 1 FROM groups WHERE id=?", (gid,)).fetchone():
                updates.append("group_id=?")
                vals.append(gid)
        if "domain_name" in body or "open_urls" in body:
            urls = _normalize_open_urls(body)
            updates.append("startup_page=?")
            vals.append("custom" if urls else "default")
            updates.append("startup_urls=?")
            vals.append(json.dumps(urls, ensure_ascii=False))
        compat_meta: dict[str, Any] = {}
        if "fingerprint_config" in body and body.get("fingerprint_config") is not None:
            fp_updates, compat_meta, fp_hints, fp_err = _parse_adspower_fingerprint_config(body.get("fingerprint_config"))
            if fp_err:
                return _err(fp_err)
            if fp_hints.get("ua_versions") and "chromium_user_agent" not in fp_updates:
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
                    fp_updates["chromium_version"] = str(rand_preset["matched_chromium_version"])
                    fp_updates["chromium_user_agent"] = rand_preset["chromium_user_agent"]
            next_plat = str(row["chromium_platform"] or "")
            next_webgl = str(row["chromium_webgl"] or "")
            next_cores = int(fp_updates.get("chromium_hardware_concurrency", row["chromium_hardware_concurrency"] or 0))
            next_ua = str(fp_updates.get("chromium_user_agent", row["chromium_user_agent"] or ""))
            if err_msg := chromium_presets.compatibility_error(
                next_plat, next_webgl, hardware_concurrency=next_cores, user_agent=next_ua
            ):
                return _err(err_msg)
            for col_name, col_val in fp_updates.items():
                updates.append(f"{col_name}=?")
                vals.append(col_val)

        if "user_proxy_config" in body:
            px_id, should_upd, px_err = _resolve_adspower_proxy(conn, body.get("user_proxy_config"), ts)
            if px_err:
                return _err(px_err)
            if should_upd:
                updates.append("proxy_id=?")
                vals.append(px_id)
        if compat_meta:
            merged_meta = {**_load_compat_meta(conn, pid), **compat_meta}
            _save_compat_meta(conn, pid, merged_meta, ts)

        conn.execute(f"UPDATE profiles SET {', '.join(updates)} WHERE id=?", (*vals, pid))

        if parsed_cookies is not None:
            pdir = config.stored_profile_directory(pid, row["user_data_dir"])
            pdir.mkdir(parents=True, exist_ok=True, mode=0o700)
            cookie_store.write_cookies(pdir, parsed_cookies, mode="replace", engine="chromium")

    db.log("compat.adspower.update", pid, {})
    return _ok()


def op_user_delete(
    payload: dict[str, Any] | None = None,
    *,
    allowed_profile_ids: frozenset[str] | None = None,
) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    raw_ids = body.get("user_ids")
    if not isinstance(raw_ids, list) or not raw_ids:
        return _err("user_ids must be a non-empty list")

    target_pids: list[str] = []
    with db.session() as conn:
        for ref in raw_ids:
            row, _ = _resolve_profile(conn, user_id=str(ref))
            if row is None:
                return _err(f"Profile not found: {ref}")
            pid = str(row["id"])
            if pid == default_browser.DEFAULT_BROWSER_ID:
                return _err("Cannot delete personal default browser")
            _assert_profile_allowed(pid, allowed_profile_ids)
            target_pids.append(pid)

    for pid in dict.fromkeys(target_pids):
        try:
            recycle.archive(pid)
        except Exception as exc:  # noqa: BLE001
            detail = getattr(exc, "detail", None)
            msg = detail.get("message") if isinstance(detail, dict) else str(exc)
            return _err(f"Failed to delete {pid}: {msg}")
    db.log("compat.adspower.delete", None, {"count": len(target_pids)})
    return _ok()


def op_group_list(params: dict[str, Any] | None = None) -> dict[str, Any]:
    q = params or {}
    gname = str(q.get("group_name") or "").strip().lower()
    with db.session() as conn:
        rows = conn.execute("SELECT id, name, remark FROM groups ORDER BY sort_order ASC, created_at ASC").fetchall() \
            if "remark" in {r["name"] for r in conn.execute("PRAGMA table_info(groups)")} \
            else conn.execute("SELECT id, name FROM groups ORDER BY sort_order ASC, created_at ASC").fetchall()
    items = []
    for r in rows:
        if gname and gname not in str(r["name"] or "").lower():
            continue
        items.append({"group_id": r["id"], "group_name": r["name"], "remark": r["remark"] if "remark" in r.keys() else ""})
    return _ok({"list": items, "page": 1, "page_size": max(50, len(items)), "total": len(items)})


def op_group_create(payload: dict[str, Any] | None = None) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    name = str(body.get("group_name") or "").strip()[:80]
    if not name:
        return _err("group_name is required")
    ts = db.now()
    with db.session() as conn:
        existing = conn.execute("SELECT id, name FROM groups WHERE name=?", (name,)).fetchone()
        if existing:
            return _ok({"group_id": existing["id"], "group_name": existing["name"]})
        gid = f"grp_{uuid.uuid4().hex[:10]}"
        conn.execute(
            "INSERT INTO groups(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
            (gid, name, ts, ts),
        )
    return _ok({"group_id": gid, "group_name": name})


def op_group_update(payload: dict[str, Any] | None = None) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {}
    gid = str(body.get("group_id") or "").strip()
    name = str(body.get("group_name") or "").strip()[:80]
    if not gid or not name:
        return _err("group_id and group_name are required")
    with db.session() as conn:
        cur = conn.execute("UPDATE groups SET name=?, updated_at=? WHERE id=?", (name, db.now(), gid))
        if cur.rowcount == 0:
            return _err(f"Group not found: {gid}")
    return _ok()


def dispatch_compat_request(method: str, path: str, query_params: dict[str, Any], body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    clean = "/" + (path or "").strip("/")
    m = method.upper()
    if m == "GET":
        if clean in ("/", "/status"):
            return 200, op_status()
        if clean == "/api/v1/browser/start":
            return 200, op_browser_start(query_params)
        if clean == "/api/v1/browser/stop":
            return 200, op_browser_stop(query_params)
        if clean == "/api/v1/browser/active":
            return 200, op_browser_active(query_params)
        if clean == "/api/v1/user/list":
            return 200, op_user_list(query_params)
        if clean == "/api/v1/group/list":
            return 200, op_group_list(query_params)
        return 404, _err(f"Unsupported AdsPower GET endpoint: {clean}")
    if m == "POST":
        if clean == "/api/v1/user/create":
            return 200, op_user_create(body)
        if clean == "/api/v1/user/update":
            return 200, op_user_update(body)
        if clean == "/api/v1/user/delete":
            return 200, op_user_delete(body)
        if clean == "/api/v1/group/create":
            return 200, op_group_create(body)
        if clean == "/api/v1/group/update":
            return 200, op_group_update(body)
        return 404, _err(f"Unsupported AdsPower POST endpoint: {clean}")
    return 405, _err(f"Unsupported HTTP method: {m}")


def load_bridge_config() -> dict[str, Any]:
    raw = db.get_setting(BRIDGE_SETTING_KEY)
    if not isinstance(raw, dict):
        return {"enabled": False, "port": DEFAULT_BRIDGE_PORT}
    try:
        port = int(raw.get("port") or DEFAULT_BRIDGE_PORT)
    except (TypeError, ValueError):
        port = DEFAULT_BRIDGE_PORT
    if not (1024 <= port <= 65535) or port == config.PORT:
        port = DEFAULT_BRIDGE_PORT
    return {"enabled": bool(raw.get("enabled", False)), "port": port}


def save_bridge_config(enabled: bool, port: int = DEFAULT_BRIDGE_PORT) -> dict[str, Any]:
    if not (1024 <= port <= 65535) or port == config.PORT:
        raise ValueError(f"兼容端口必须在 1024–65535 之间且不能与 Moltskin 主端口 {config.PORT} 冲突")
    bb_status = bitbrowser_compat.bridge.status()
    if bb_status.get("enabled") and int(bb_status.get("port") or 0) == int(port):
        raise ValueError(f"端口 {port} 已分配给 BitBrowser 兼容端口，请更换其他端口")
    cfg = {"enabled": bool(enabled), "port": int(port)}
    db.set_setting(BRIDGE_SETTING_KEY, cfg)
    return cfg


class _ReusableLoopbackHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def _make_bridge_handler(expected_port: int):
    allowed_hosts = {
        f"127.0.0.1:{expected_port}",
        f"localhost:{expected_port}",
        f"local.adspower.net:{expected_port}",
        f"local.adspower.com:{expected_port}",
        "127.0.0.1",
        "localhost",
        "local.adspower.net",
        "local.adspower.com",
    }

    class _AdsPowerBridgeHandler(BaseHTTPRequestHandler):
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
                self._send_json(403, _err("Forbidden Host header"))
                return False
            origin = (self.headers.get("Origin") or "").strip()
            if origin and not security.is_allowed_origin(origin):
                self._send_json(403, _err("Cross-origin browser access to local AdsPower bridge is forbidden"))
                return False
            fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
            if fetch_site == "cross-site":
                self._send_json(403, _err("Cross-site browser fetch to local AdsPower bridge is forbidden"))
                return False
            return True

        def _query_dict(self) -> dict[str, str]:
            qs = parse_qs(urlparse(self.path).query, keep_blank_values=False)
            return {k: vals[-1] for k, vals in qs.items() if vals}

        def do_GET(self) -> None:  # noqa: N802
            if not self._check_local_guards():
                return
            parsed = urlparse(self.path)
            status, body = dispatch_compat_request("GET", parsed.path, self._query_dict(), {})
            self._send_json(status, body)

        def do_POST(self) -> None:  # noqa: N802
            if not self._check_local_guards():
                return
            try:
                content_len = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                self._send_json(400, _err("Invalid Content-Length"))
                return
            if content_len < 0 or content_len > MAX_BRIDGE_BODY_BYTES:
                self._send_json(413, _err("Request body exceeds 2 MB limit"))
                return
            raw_body = self.rfile.read(content_len) if content_len > 0 else b""
            payload: dict[str, Any] = {}
            if raw_body.strip():
                try:
                    decoded = json.loads(raw_body.decode("utf-8"))
                    if not isinstance(decoded, dict):
                        self._send_json(400, _err("Request body must be a JSON object"))
                        return
                    payload = decoded
                except (UnicodeDecodeError, ValueError):
                    self._send_json(400, _err("Invalid JSON body"))
                    return
            parsed = urlparse(self.path)
            status, body = dispatch_compat_request("POST", parsed.path, self._query_dict(), payload)
            self._send_json(status, body)

    return _AdsPowerBridgeHandler


class AdsPowerBridgeManager:
    """Manages the optional 127.0.0.1:<port> AdsPower compatibility listener."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._server: _ReusableLoopbackHTTPServer | None = None
        self._thread: Thread | None = None
        self._port: int | None = None
        self._last_error: str = ""

    def start(self, port: int = DEFAULT_BRIDGE_PORT) -> dict[str, Any]:
        if int(port) == int(config.PORT):
            self._last_error = f"端口 {port} 与 Moltskin 主端口冲突"
            raise ValueError(self._last_error)
        bb_st = bitbrowser_compat.bridge.status()
        if bb_st.get("running") and int(bb_st.get("port") or 0) == int(port):
            self._last_error = f"端口 {port} 已被 BitBrowser 兼容端口占用"
            raise ValueError(self._last_error)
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
            t = Thread(target=srv.serve_forever, name=f"moltskin-adspower-bridge-{actual_port}", daemon=True)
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
            "alias_url": f"http://local.adspower.net:{port}",
            "auth_compat_base": "/api/v1/compat/adspower",
            "last_error": self._last_error,
            "endpoints": [
                "/status",
                "/api/v1/browser/start",
                "/api/v1/browser/stop",
                "/api/v1/browser/active",
                "/api/v1/user/list",
                "/api/v1/user/create",
                "/api/v1/user/update",
                "/api/v1/user/delete",
                "/api/v1/group/list",
                "/api/v1/group/create",
                "/api/v1/group/update",
            ],
        }

    def status(self) -> dict[str, Any]:
        with self._lock:
            return self._status_locked()


bridge = AdsPowerBridgeManager()
