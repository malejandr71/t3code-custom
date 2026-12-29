"""Native Chrome Translate local gateway, multi-engine backend, and SQLite cache.

Powers Chromium's built-in full-page Translate UI (address-bar icon, right-click
"Translate to ...", auto-offer bubble, lossless "Show original") without Google
API dependency and without loading any browser extension. Outbound translation
requests route strictly through each requesting profile's bound proxy (fail-closed
when the proxy is unreachable), and Chromium connects to a dedicated random-port
loopback translate gateway so the main control panel port (8765) is never exposed
in ``--moltskin-port-scan-protection``.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
import threading
import time
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx

from . import config, db, security

SETTING_ENABLED = "native_translate_enabled"
SETTING_ENGINE = "native_translate_engine"
SETTING_TARGET_LANG = "native_translate_target_lang"
SETTING_DISPLAY_MODE = "native_translate_display_mode"

VALID_ENGINES = frozenset({"auto", "bing", "google", "llm"})
VALID_DISPLAY_MODES = frozenset({"replace", "bilingual"})

SUPPORTED_TARGET_LANGS: tuple[tuple[str, str], ...] = (
    ("zh-CN", "简体中文"),
    ("zh-TW", "繁體中文"),
    ("en", "English"),
    ("ja", "日本語"),
    ("ko", "한국어"),
    ("es", "Español"),
    ("fr", "Français"),
    ("de", "Deutsch"),
    ("ru", "Русский"),
    ("pt", "Português"),
    ("vi", "Tiếng Việt"),
    ("th", "ไทย"),
    ("id", "Bahasa Indonesia"),
    ("ar", "العربية"),
)
_SUPPORTED_LANG_CODES = frozenset(code for code, _ in SUPPORTED_TARGET_LANGS)

_BING_LANG_MAP: dict[str, str] = {
    "auto": "auto-detect",
    "und": "auto-detect",
    "zh": "zh-Hans",
    "zh-cn": "zh-Hans",
    "zh-sg": "zh-Hans",
    "zh-hans": "zh-Hans",
    "zh-tw": "zh-Hant",
    "zh-hk": "zh-Hant",
    "zh-mo": "zh-Hant",
    "zh-hant": "zh-Hant",
    "iw": "he",
    "no": "nb",
    "pt-pt": "pt-pt",
    "pt-br": "pt",
}

_GOOGLE_LANG_MAP: dict[str, str] = {
    "auto": "auto",
    "und": "auto",
    "zh-hans": "zh-CN",
    "zh-hant": "zh-TW",
    "zh-cn": "zh-CN",
    "zh-tw": "zh-TW",
}

_SKIP_TEXT_RE = re.compile(
    r"^\s*(?:[\d\s.,:;!?/%+\-—–•·$€£¥₹@#&*()\[\]{}<>|\\/~^`'\"=]+|https?://\S+|www\.\S+)\s*$"
)

_BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_CACHE_LOCK = threading.Lock()
_CACHE_READY_DB = ""
_CACHE_MAX_ROWS = 45_000
_CACHE_PRUNE_BATCH = 5_000

_BING_LOCK = threading.Lock()
_BING_SESSION: dict[str, Any] = {}
_BING_PROXY_SESSIONS: dict[str, dict[str, Any]] = {}


# ---------------------------------------------------------------------------
# Least-privilege Translate Token (strictly scoped to /api/v1/native-translate/*)
# ---------------------------------------------------------------------------


def get_translate_token(profile_id: str = "") -> str:
    """Derive a dedicated translate-only token (optionally bound to *profile_id*).

    Never exposes the master API token to Chromium environment variables or
    command-line arguments.
    """
    master = security.get_token().encode("utf-8")
    pid = str(profile_id or "").strip()
    if pid:
        sig = hmac.new(master, f"moltskin:native-translate:v1:{pid}".encode("utf-8"), hashlib.sha256).hexdigest()[:32]
        return f"mtr_{pid}.{sig}"
    digest = hmac.new(master, b"moltskin:native-translate:v1", hashlib.sha256).hexdigest()
    return f"mtr_{digest[:36]}"


def parse_translate_token(candidate: str | None) -> tuple[bool, str]:
    """Validate a translate token and return ``(is_valid, bound_profile_id)``."""
    raw = str(candidate or "").strip()
    if not raw or not raw.startswith("mtr_"):
        return False, ""
    if "." in raw:
        pid, _, sig = raw[4:].partition(".")
        if not pid or not sig or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", pid):
            return False, ""
        if security.verify_token_constant_time(raw, get_translate_token(pid)):
            return True, pid
        return False, ""
    return security.verify_token_constant_time(raw, get_translate_token("")), ""


def verify_translate_token(candidate: str | None) -> bool:
    return parse_translate_token(candidate)[0]


def resolve_profile_proxy_url(profile_id: str) -> tuple[bool, str | None]:
    """Return ``(has_bound_proxy, proxy_url)`` for *profile_id* (fail-closed if proxy row missing)."""
    from . import proxy_checker, secret_store

    pid = str(profile_id or "").strip()
    if not pid:
        return False, None
    with db.session() as conn:
        prof = conn.execute("SELECT proxy_id FROM profiles WHERE id=?", (pid,)).fetchone()
        if prof is None:
            raise RuntimeError("当前窗口记录不存在，已阻止翻译直连外发以防真实 IP 泄露")
        px_id = str(prof["proxy_id"] or "").strip()
        if not px_id:
            return False, None
        px = conn.execute(
            "SELECT protocol, host, port, username, password FROM proxies WHERE id=?",
            (px_id,),
        ).fetchone()
    if px is None:
        raise RuntimeError("当前窗口绑定的代理记录不存在，已阻止翻译直连外发以防真实 IP 泄露")
    pw = secret_store.decrypt(px["password"]) if px["password"] else None
    px_url = proxy_checker._proxy_url(
        str(px["protocol"] or "http"),
        str(px["host"] or ""),
        int(px["port"]),
        px["username"],
        pw,
    )
    return True, px_url


# ---------------------------------------------------------------------------
# Persistent Settings & SQLite Cache
# ---------------------------------------------------------------------------


def normalize_target_lang(raw: str | None) -> str:
    val = str(raw or "").strip()
    if not val:
        return "zh-CN"
    low = val.lower()
    if low in ("zh", "zh-cn", "zh_cn", "zh-hans"):
        return "zh-CN"
    if low in ("zh-tw", "zh_tw", "zh-hk", "zh-hant"):
        return "zh-TW"
    for code in _SUPPORTED_LANG_CODES:
        if code.lower() == low:
            return code
    base = low.split("-", 1)[0]
    for code in _SUPPORTED_LANG_CODES:
        if code.lower() == base:
            return code
    return val[:16]


def get_translate_config() -> dict[str, Any]:
    enabled = bool(db.get_setting(SETTING_ENABLED, True))
    engine = str(db.get_setting(SETTING_ENGINE, "auto") or "auto").strip().lower()
    if engine not in VALID_ENGINES:
        engine = "auto"
    target_lang = normalize_target_lang(str(db.get_setting(SETTING_TARGET_LANG, "zh-CN") or "zh-CN"))
    display_mode = str(db.get_setting(SETTING_DISPLAY_MODE, "replace") or "replace").strip().lower()
    if display_mode not in VALID_DISPLAY_MODES:
        display_mode = "replace"
    return {
        "enabled": enabled,
        "engine": engine,
        "target_lang": target_lang,
        "display_mode": display_mode,
        "cache_entries": get_cache_count(),
        "supported_languages": [{"code": c, "label": lbl} for c, lbl in SUPPORTED_TARGET_LANGS],
    }


def update_translate_config(
    *,
    enabled: bool | None = None,
    engine: str | None = None,
    target_lang: str | None = None,
    display_mode: str | None = None,
) -> dict[str, Any]:
    if enabled is not None:
        db.set_setting(SETTING_ENABLED, bool(enabled))
    if engine is not None:
        eng = str(engine).strip().lower()
        if eng not in VALID_ENGINES:
            raise ValueError(f"不支持的翻译引擎：{engine}")
        db.set_setting(SETTING_ENGINE, eng)
    if target_lang is not None:
        norm = normalize_target_lang(target_lang)
        if not norm:
            raise ValueError("目标语言不能为空")
        db.set_setting(SETTING_TARGET_LANG, norm)
    if display_mode is not None:
        dm = str(display_mode).strip().lower()
        if dm not in VALID_DISPLAY_MODES:
            raise ValueError(f"不支持的显示模式：{display_mode}")
        db.set_setting(SETTING_DISPLAY_MODE, dm)
    return get_translate_config()


def _ensure_cache_table() -> None:
    global _CACHE_READY_DB
    cur_db = str(config.DB_PATH)
    if _CACHE_READY_DB == cur_db:
        return
    with _CACHE_LOCK:
        if _CACHE_READY_DB == cur_db:
            return
        with db.session() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS translation_cache (
                    cache_key   TEXT PRIMARY KEY,
                    engine      TEXT NOT NULL DEFAULT '',
                    src_lang    TEXT NOT NULL DEFAULT 'auto',
                    dst_lang    TEXT NOT NULL DEFAULT 'zh-CN',
                    translated  TEXT NOT NULL,
                    created_at  INTEGER NOT NULL
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_translation_cache_ts ON translation_cache(created_at)"
            )
        _CACHE_READY_DB = cur_db


def _cache_key(engine_scope: str, dst_lang: str, text: str) -> str:
    raw = f"{engine_scope}|{dst_lang.lower()}|{text}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def get_cache_count() -> int:
    try:
        _ensure_cache_table()
        with db.session() as conn:
            row = conn.execute("SELECT COUNT(*) AS cnt FROM translation_cache").fetchone()
            return int(row["cnt"] if row else 0)
    except Exception:  # noqa: BLE001
        return 0


def clear_cache() -> int:
    _ensure_cache_table()
    with db.session() as conn:
        row = conn.execute("SELECT COUNT(*) AS cnt FROM translation_cache").fetchone()
        deleted = int(row["cnt"] if row else 0)
        conn.execute("DELETE FROM translation_cache")
    return deleted


def _cache_get_many(keys: list[str]) -> dict[str, str]:
    if not keys:
        return {}
    _ensure_cache_table()
    out: dict[str, str] = {}
    with db.session() as conn:
        for i in range(0, len(keys), 200):
            batch = keys[i : i + 200]
            placeholders = ",".join("?" for _ in batch)
            rows = conn.execute(
                f"SELECT cache_key, translated FROM translation_cache WHERE cache_key IN ({placeholders})",
                batch,
            ).fetchall()
            for r in rows:
                out[str(r["cache_key"])] = str(r["translated"])
    return out


def _cache_put_many(
    entries: list[tuple[str, str, str, str, str]],
) -> None:
    if not entries:
        return
    _ensure_cache_table()
    now_ts = int(time.time())
    with db.session() as conn:
        conn.executemany(
            """
            INSERT INTO translation_cache(cache_key, engine, src_lang, dst_lang, translated, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
                translated=excluded.translated,
                engine=excluded.engine,
                created_at=excluded.created_at
            """,
            [(k, eng, sl, dl, tr, now_ts) for k, eng, sl, dl, tr in entries],
        )
        cnt_row = conn.execute("SELECT COUNT(*) AS cnt FROM translation_cache").fetchone()
        if cnt_row and int(cnt_row["cnt"]) > _CACHE_MAX_ROWS:
            conn.execute(
                """
                DELETE FROM translation_cache WHERE cache_key IN (
                    SELECT cache_key FROM translation_cache ORDER BY created_at ASC LIMIT ?
                )
                """,
                (_CACHE_PRUNE_BATCH,),
            )


# ---------------------------------------------------------------------------
# Upstream Translation Engines (Bing Direct -> Google -> MyMemory -> LLM)
# ---------------------------------------------------------------------------


def _bing_lang(code: str) -> str:
    raw = str(code or "").strip()
    if not raw:
        return "auto-detect"
    low = raw.lower()
    if low in _BING_LANG_MAP:
        return _BING_LANG_MAP[low]
    return raw


def _google_lang(code: str) -> str:
    raw = str(code or "").strip()
    if not raw:
        return "auto"
    low = raw.lower()
    if low in _GOOGLE_LANG_MAP:
        return _GOOGLE_LANG_MAP[low]
    return raw


def _get_bing_session(force_refresh: bool = False, *, proxy_url: str | None = None) -> dict[str, Any]:
    now = time.monotonic()
    with _BING_LOCK:
        if proxy_url:
            cached_px = _BING_PROXY_SESSIONS.get(proxy_url)
            if not force_refresh and cached_px and cached_px.get("expires_at", 0) > now:
                return dict(cached_px)
        elif not force_refresh and _BING_SESSION.get("expires_at", 0) > now:
            return dict(_BING_SESSION)

    if proxy_url:
        # Strict profile-proxy isolation: NEVER fall back to direct network (`trust_env=False`).
        candidates: list[tuple[str, bool]] = [
            ("https://www.bing.com/translator", False),
            ("https://cn.bing.com/translator", False),
        ]
    else:
        # Try CN Bing direct first (works fast in Mainland China without VPN), then global Bing via system env proxy.
        candidates = [
            ("https://cn.bing.com/translator", False),
            ("https://www.bing.com/translator", True),
        ]
    last_err: Exception | None = None
    for url, trust_env in candidates:
        try:
            client_kw: dict[str, Any] = {
                "timeout": 6.0,
                "follow_redirects": True,
                "headers": {"User-Agent": _BROWSER_UA, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"},
                "trust_env": False if proxy_url else trust_env,
            }
            if proxy_url:
                client_kw["proxy"] = proxy_url
            with httpx.Client(**client_kw) as cli:
                resp = cli.get(url)
                if resp.status_code != 200 or not resp.text:
                    continue
                m_ig = re.search(r'IG:"([^"]+)"', resp.text)
                m_params = re.search(r'params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)"', resp.text)
                if not m_ig or not m_params:
                    continue
                m_iid = re.search(r'data-iid="([^"]+)"', resp.text)
                final_parts = urlsplit(str(resp.url))
                base = f"{final_parts.scheme}://{final_parts.netloc}"
                sess = {
                    "base": base,
                    "ig": m_ig.group(1),
                    "iid": (m_iid.group(1) if m_iid else "translator.5028"),
                    "key": m_params.group(1),
                    "token": m_params.group(2),
                    "cookies": dict(resp.cookies),
                    "trust_env": False if proxy_url else trust_env,
                    "proxy_url": proxy_url,
                    "seq": 1,
                    "expires_at": time.monotonic() + 540.0,
                }
                with _BING_LOCK:
                    if proxy_url:
                        if len(_BING_PROXY_SESSIONS) > 64:
                            _BING_PROXY_SESSIONS.clear()
                        _BING_PROXY_SESSIONS[proxy_url] = dict(sess)
                    else:
                        _BING_SESSION.clear()
                        _BING_SESSION.update(sess)
                return sess
        except Exception as exc:  # noqa: BLE001
            last_err = exc
    raise RuntimeError(f"Bing 翻译会话初始化失败：{last_err or '无法获取令牌'}")


def _bing_post_chunk(
    sess: dict[str, Any],
    text: str,
    src_lang: str,
    dst_lang: str,
    *,
    client: httpx.Client | None = None,
) -> tuple[str, str]:
    with _BING_LOCK:
        px_key = sess.get("proxy_url")
        if px_key and px_key in _BING_PROXY_SESSIONS:
            seq = int(_BING_PROXY_SESSIONS[px_key].get("seq", 1))
            _BING_PROXY_SESSIONS[px_key]["seq"] = seq + 1
        else:
            seq = int(_BING_SESSION.get("seq", 1))
            _BING_SESSION["seq"] = seq + 1

    def _do(cli: httpx.Client) -> tuple[str, str]:
        resp = cli.post(
            f"{sess['base']}/ttranslatev3",
            params={"isVertical": "1", "IG": sess["ig"], "IID": f"{sess['iid']}.{seq}"},
            data={
                "fromLang": "auto-detect",
                "text": text,
                "to": _bing_lang(dst_lang),
                "token": sess["token"],
                "key": sess["key"],
            },
        )
        if resp.status_code != 200 or not resp.text.strip():
            raise RuntimeError(f"Bing HTTP {resp.status_code}")
        data = resp.json()
        if isinstance(data, dict) and data.get("statusCode"):
            raise RuntimeError(f"Bing status {data.get('statusCode')}")
        if not isinstance(data, list) or not data:
            raise RuntimeError("Bing 返回格式异常")
        first = data[0]
        translations = first.get("translations") or []
        if not translations:
            raise RuntimeError("Bing 未返回译文")
        detected = str((first.get("detectedLanguage") or {}).get("language") or "")
        return str(translations[0].get("text") or ""), detected

    if client is not None:
        return _do(client)
    cli_kw: dict[str, Any] = {
        "timeout": 8.0,
        "follow_redirects": True,
        "headers": {
            "User-Agent": _BROWSER_UA,
            "Referer": f"{sess['base']}/translator",
            "Origin": sess["base"],
        },
        "cookies": sess.get("cookies") or {},
        "trust_env": False if sess.get("proxy_url") else bool(sess.get("trust_env", False)),
    }
    if sess.get("proxy_url"):
        cli_kw["proxy"] = sess["proxy_url"]
    with httpx.Client(**cli_kw) as cli:
        return _do(cli)


def _translate_bing(
    texts: list[str],
    target_lang: str,
    source_lang: str = "auto",
    *,
    proxy_url: str | None = None,
) -> tuple[list[str], str]:
    sess = _get_bing_session(force_refresh=False, proxy_url=proxy_url)
    chunks: list[list[tuple[int, str]]] = []
    cur: list[tuple[int, str]] = []
    cur_len = 0
    for idx, raw in enumerate(texts):
        clean = re.sub(r"\r?\n+", " ", raw).strip()
        if len(clean) > 900:
            clean = clean[:900]
        if cur and (cur_len + len(clean) + 2 > 850 or len(cur) >= 18):
            chunks.append(cur)
            cur = []
            cur_len = 0
        cur.append((idx, clean))
        cur_len += len(clean) + 2
    if cur:
        chunks.append(cur)

    results = list(texts)
    detected_lang = ""

    def _new_client(s: dict[str, Any]) -> httpx.Client:
        kw: dict[str, Any] = {
            "timeout": 8.0,
            "follow_redirects": True,
            "headers": {
                "User-Agent": _BROWSER_UA,
                "Referer": f"{s['base']}/translator",
                "Origin": s["base"],
            },
            "cookies": s.get("cookies") or {},
            "trust_env": False if proxy_url else bool(s.get("trust_env", False)),
        }
        if proxy_url:
            kw["proxy"] = proxy_url
        return httpx.Client(**kw)

    def _run_chunk(chunk: list[tuple[int, str]]) -> tuple[list[tuple[int, str]], str]:
        nonlocal sess
        joined = "\n\n".join(item[1] for item in chunk)
        with _new_client(sess) as cli:
            try:
                out_txt, det = _bing_post_chunk(sess, joined, source_lang, target_lang, client=cli)
            except Exception:  # noqa: BLE001
                sess = _get_bing_session(force_refresh=True, proxy_url=proxy_url)
                with _new_client(sess) as cli2:
                    out_txt, det = _bing_post_chunk(sess, joined, source_lang, target_lang, client=cli2)
            parts = [p.strip() for p in re.split(r"\n{2,}", out_txt.strip())]
            if len(parts) == len(chunk):
                return [(chunk[i][0], parts[i]) for i in range(len(chunk))], det
            # Concurrent fallback when Bing merges/splits paragraph breaks
            def _one(pair: tuple[int, str]) -> tuple[int, str, str]:
                st, sdet = _bing_post_chunk(sess, pair[1], source_lang, target_lang)
                return pair[0], st.strip(), sdet

            single_out: list[tuple[int, str]] = []
            with ThreadPoolExecutor(max_workers=min(4, len(chunk))) as sub_pool:
                for c_idx, st, sdet in sub_pool.map(_one, chunk):
                    if not det and sdet:
                        det = sdet
                    single_out.append((c_idx, st))
            return single_out, det

    if len(chunks) == 1:
        mapped, det = _run_chunk(chunks[0])
        for i, val in mapped:
            results[i] = val
        detected_lang = det
    else:
        with ThreadPoolExecutor(max_workers=min(3, len(chunks))) as pool:
            for mapped, det in pool.map(_run_chunk, chunks):
                if not detected_lang and det:
                    detected_lang = det
                for i, val in mapped:
                    results[i] = val

    return results, detected_lang


def _translate_google(
    texts: list[str],
    target_lang: str,
    source_lang: str = "auto",
    *,
    proxy_url: str | None = None,
) -> tuple[list[str], str]:
    sl = _google_lang(source_lang)
    tl = _google_lang(target_lang)
    chunks: list[list[tuple[int, str]]] = []
    cur: list[tuple[int, str]] = []
    cur_len = 0
    for idx, raw in enumerate(texts):
        clean = re.sub(r"\r?\n+", " ", raw).strip()
        if cur and (cur_len + len(clean) + 2 > 1400 or len(cur) >= 20):
            chunks.append(cur)
            cur = []
            cur_len = 0
        cur.append((idx, clean))
        cur_len += len(clean) + 2
    if cur:
        chunks.append(cur)

    results = list(texts)
    detected_lang = ""
    cli_kw: dict[str, Any] = {
        "timeout": 7.0,
        "follow_redirects": True,
        "headers": {"User-Agent": _BROWSER_UA},
        "trust_env": False if proxy_url else True,
    }
    if proxy_url:
        cli_kw["proxy"] = proxy_url
    with httpx.Client(**cli_kw) as cli:
        for chunk in chunks:
            joined = "\n\n".join(item[1] for item in chunk)
            resp = cli.get(
                "https://translate.googleapis.com/translate_a/single",
                params={"client": "gtx", "sl": sl, "tl": tl, "dt": "t", "q": joined},
            )
            if resp.status_code != 200:
                raise RuntimeError(f"Google HTTP {resp.status_code}")
            payload = resp.json()
            segs = payload[0] if isinstance(payload, list) and payload else []
            if not detected_lang and isinstance(payload, list) and len(payload) > 2 and isinstance(payload[2], str):
                detected_lang = payload[2]
            merged = "".join(str(seg[0] or "") for seg in segs if isinstance(seg, list) and seg)
            parts = [p.strip() for p in re.split(r"\n{2,}", merged.strip())]
            if len(parts) == len(chunk):
                for i, (orig_idx, _) in enumerate(chunk):
                    results[orig_idx] = parts[i]
            else:
                for orig_idx, single_txt in chunk:
                    r2 = cli.get(
                        "https://translate.googleapis.com/translate_a/single",
                        params={"client": "gtx", "sl": sl, "tl": tl, "dt": "t", "q": single_txt},
                    )
                    if r2.status_code != 200:
                        raise RuntimeError(f"Google HTTP {r2.status_code}")
                    p2 = r2.json()
                    s2 = p2[0] if isinstance(p2, list) and p2 else []
                    results[orig_idx] = "".join(
                        str(seg[0] or "") for seg in s2 if isinstance(seg, list) and seg
                    ).strip()
    return results, detected_lang


def _translate_mymemory(
    texts: list[str],
    target_lang: str,
    source_lang: str = "auto",
    *,
    proxy_url: str | None = None,
) -> tuple[list[str], str]:
    sl = "en" if source_lang in ("", "auto", "und") else source_lang
    tl = normalize_target_lang(target_lang)
    if sl.lower() == tl.lower():
        return list(texts), sl
    results = list(texts)
    cli_kw: dict[str, Any] = {
        "timeout": 6.0,
        "follow_redirects": True,
        "headers": {"User-Agent": _BROWSER_UA},
        "trust_env": False,
    }
    if proxy_url:
        cli_kw["proxy"] = proxy_url
    with httpx.Client(**cli_kw) as cli:
        for idx, raw in enumerate(texts):
            clean = re.sub(r"\r?\n+", " ", raw).strip()[:480]
            resp = cli.get(
                "https://api.mymemory.translated.net/get",
                params={"q": clean, "langpair": f"{sl}|{tl}"},
            )
            if resp.status_code != 200:
                raise RuntimeError(f"MyMemory HTTP {resp.status_code}")
            data = resp.json()
            if data.get("quotaFinished"):
                raise RuntimeError("MyMemory quota exhausted")
            tr = str((data.get("responseData") or {}).get("translatedText") or "").strip()
            if not tr or "MYMEMORY WARNING:" in tr.upper():
                raise RuntimeError("MyMemory returned warning")
            results[idx] = tr
    return results, sl


def _translate_llm(
    texts: list[str],
    target_lang: str,
    source_lang: str = "auto",
    *,
    proxy_url: str | None = None,
) -> tuple[list[str], str]:
    from . import agent_providers

    cfg = agent_providers.get_agent_config()
    if not cfg.get("has_api_key"):
        raise RuntimeError("尚未配置 AI 模型 API Key，请先在「设置 → AI 模型接口」填写")
    target = agent_providers.resolve_model_target(f"{cfg['provider']}::{cfg['model']}")
    api_key = str(target.get("api_key") or "")
    base_url = str(target.get("base_url") or "").rstrip("/")
    model = str(target.get("model") or "")
    protocol = str(target.get("protocol") or "openai").lower()
    if not api_key or not base_url or not model:
        raise RuntimeError("AI 模型配置不完整")

    lang_label = dict(SUPPORTED_TARGET_LANGS).get(normalize_target_lang(target_lang), target_lang)
    results = list(texts)
    llm_cli_kw: dict[str, Any] = {"timeout": 25.0, "trust_env": False if proxy_url else True}
    if proxy_url:
        llm_cli_kw["proxy"] = proxy_url

    for start in range(0, len(texts), 25):
        batch = texts[start : start + 25]
        sys_prompt = (
            f"You are a fast web page translator. Translate every string in the input JSON array "
            f"into natural, idiomatic {lang_label} ({target_lang}). "
            f"Preserve brand names, URLs, numbers, and code. "
            f"Return ONLY a valid JSON array of strings with the EXACT same length ({len(batch)}), no markdown fences."
        )
        user_payload = json.dumps(batch, ensure_ascii=False)
        if protocol == "anthropic":
            url = f"{base_url}/messages"
            headers = {
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            }
            body = {
                "model": model,
                "max_tokens": 4096,
                "temperature": 0.1,
                "system": sys_prompt,
                "messages": [{"role": "user", "content": user_payload}],
            }
            with httpx.Client(**llm_cli_kw) as cli:
                resp = cli.post(url, headers=headers, json=body)
                if resp.status_code != 200:
                    raise RuntimeError(f"LLM HTTP {resp.status_code}: {resp.text[:160]}")
                payload = resp.json()
                blocks = payload.get("content") or []
                content = "".join(str(b.get("text") or "") for b in blocks if isinstance(b, dict))
        else:
            url = f"{base_url}/chat/completions"
            headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
            body = {
                "model": model,
                "temperature": 0.1,
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": user_payload},
                ],
            }
            with httpx.Client(**llm_cli_kw) as cli:
                resp = cli.post(url, headers=headers, json=body)
                if resp.status_code != 200:
                    raise RuntimeError(f"LLM HTTP {resp.status_code}: {resp.text[:160]}")
                payload = resp.json()
                choices = payload.get("choices") or []
                content = str(((choices[0] or {}).get("message") or {}).get("content") or "") if choices else ""

        cleaned = content.strip()
        if cleaned.startswith("```"):
            cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
            cleaned = re.sub(r"\s*```$", "", cleaned)
        parsed = json.loads(cleaned)
        if not isinstance(parsed, list) or len(parsed) != len(batch):
            raise RuntimeError("AI 翻译返回的条目数与原文不匹配")
        for i, item in enumerate(parsed):
            results[start + i] = str(item)
    return results, source_lang


def translate_batch(
    texts: list[str],
    *,
    target_lang: str = "",
    source_lang: str = "auto",
    engine: str = "",
    proxy_url: str | None = None,
    strict_proxy: bool = False,
) -> dict[str, Any]:
    """Translate a list of text segments with SQLite caching and multi-engine fallback."""
    from . import proxy_checker

    if strict_proxy and not proxy_url:
        raise RuntimeError("当前窗口代理不可用，已阻止翻译直连外发")
    cfg = get_translate_config()
    eff_target = normalize_target_lang(target_lang or cfg["target_lang"])
    eff_engine = str(engine or cfg["engine"] or "auto").strip().lower()
    if eff_engine not in VALID_ENGINES:
        eff_engine = "auto"
    engine_scope = "llm" if eff_engine == "llm" else "mt"

    if not texts:
        return {"translations": [], "engine": eff_engine, "detected_lang": "", "cached": 0, "translated": 0}

    cleaned_in = [str(t or "") for t in texts[:120]]
    out = list(cleaned_in)

    # Deduplicate translatable strings
    unique_texts: list[str] = []
    text_to_indices: dict[str, list[int]] = {}
    for idx, raw in enumerate(cleaned_in):
        stripped = raw.strip()
        if not stripped or len(stripped) < 2 or _SKIP_TEXT_RE.match(stripped):
            continue
        if stripped not in text_to_indices:
            text_to_indices[stripped] = []
            unique_texts.append(stripped)
        text_to_indices[stripped].append(idx)

    if not unique_texts:
        return {"translations": out, "engine": eff_engine, "detected_lang": "", "cached": 0, "translated": 0}

    # Check persistent SQLite cache
    key_map = {t: _cache_key(engine_scope, eff_target, t) for t in unique_texts}
    cached_hits = _cache_get_many(list(key_map.values()))
    misses: list[str] = []
    cached_cnt = 0
    for txt in unique_texts:
        k = key_map[txt]
        if k in cached_hits:
            cached_cnt += 1
            for idx in text_to_indices[txt]:
                out[idx] = cached_hits[k]
        else:
            misses.append(txt)

    used_engine = "cache"
    detected_lang = ""
    if misses:
        if eff_engine == "bing":
            chain = [("bing", _translate_bing)]
        elif eff_engine == "google":
            chain = [("google", _translate_google)]
        elif eff_engine == "llm":
            chain = [("llm", _translate_llm)]
        else:
            chain = [
                ("bing", _translate_bing),
                ("google", _translate_google),
                ("mymemory", _translate_mymemory),
                ("llm", _translate_llm),
            ]
        translated_misses: list[str] | None = None
        errors: list[str] = []
        with proxy_checker.routed_proxy_url(proxy_url) as eff_proxy:
            if strict_proxy and not eff_proxy:
                raise RuntimeError("当前窗口代理通道建立失败，已阻止翻译直连外发")
            for eng_name, fn in chain:
                try:
                    if eff_proxy:
                        translated_misses, detected_lang = fn(misses, eff_target, source_lang, proxy_url=eff_proxy)
                    else:
                        translated_misses, detected_lang = fn(misses, eff_target, source_lang)
                    used_engine = eng_name
                    break
                except Exception as exc:  # noqa: BLE001
                    errors.append(f"{eng_name}: {exc}")
                    continue
        if translated_misses is None:
            raise RuntimeError("所有翻译通道均暂不可用（" + "；".join(errors[:3]) + "）")

        to_cache: list[tuple[str, str, str, str, str]] = []
        for src_txt, dst_txt in zip(misses, translated_misses):
            final_tr = dst_txt if dst_txt else src_txt
            for idx in text_to_indices[src_txt]:
                out[idx] = final_tr
            if final_tr and final_tr != src_txt:
                to_cache.append((key_map[src_txt], used_engine, detected_lang or source_lang, eff_target, final_tr))
        _cache_put_many(to_cache)

    return {
        "translations": out,
        "engine": used_engine,
        "target_lang": eff_target,
        "detected_lang": detected_lang,
        "cached": cached_cnt,
        "translated": len(misses),
    }


# ---------------------------------------------------------------------------
# Chromium Native Translate Isolated-World `element.js` Script
# ---------------------------------------------------------------------------


def native_translate_script_url(port: int | None = None, *, profile_id: str = "") -> str:
    p = int(port or config.PORT)
    return f"http://127.0.0.1:{p}/api/v1/native-translate/element.js?tk={get_translate_token(profile_id)}"


def native_translate_security_origin(port: int | None = None) -> str:
    p = int(port or config.PORT)
    return f"http://127.0.0.1:{p}/"


CHROME_LANGUAGE_MAP: dict[str, str] = {
    "zh-CN": "Chinese (Simplified)",
    "zh-TW": "Chinese (Traditional)",
    "en": "English",
    "ja": "Japanese",
    "ko": "Korean",
    "es": "Spanish",
    "fr": "French",
    "de": "German",
    "ru": "Russian",
    "pt": "Portuguese",
    "it": "Italian",
    "vi": "Vietnamese",
    "th": "Thai",
    "id": "Indonesian",
    "ar": "Arabic",
    "nl": "Dutch",
    "pl": "Polish",
    "tr": "Turkish",
    "uk": "Ukrainian",
    "hi": "Hindi",
    "fa": "Persian",
    "ms": "Malay",
    "sv": "Swedish",
    "da": "Danish",
    "fi": "Finnish",
    "no": "Norwegian",
    "cs": "Czech",
    "ro": "Romanian",
    "hu": "Hungarian",
    "el": "Greek",
    "he": "Hebrew",
    "bg": "Bulgarian",
    "sk": "Slovak",
    "hr": "Croatian",
    "ca": "Catalan",
    "tl": "Filipino",
}


def render_chrome_language_list() -> dict[str, dict[str, str]]:
    """Return the exact `{"sl": ..., "tl": ...}` schema Chromium's TranslateLanguageList expects."""
    return {"sl": dict(CHROME_LANGUAGE_MAP), "tl": dict(CHROME_LANGUAGE_MAP)}


def render_native_element_js(
    *,
    display_mode: str = "",
    default_target_lang: str = "",
    bound_token: str = "",
    gateway_origin: str = "",
) -> str:
    """Return the JS library loaded by Chromium's `TranslateScript` in the Translate Isolated World.

    Implements the exact contract expected by Chromium's bundled
    `components/translate/core/browser/resources/translate.js` (`cr.googleTranslate`):
      - `google.translate.TranslateService(opts)` returning:
        `isAvailable()`, `getDetectedLanguage()`, `translatePage(src, dst, onProgress)`, `restore()`
      - invokes `cr.googleTranslate.onTranslateElementLoad()` once defined.
    """
    cfg = get_translate_config()
    eff_mode = display_mode if display_mode in VALID_DISPLAY_MODES else cfg["display_mode"]
    eff_target = normalize_target_lang(default_target_lang or cfg["target_lang"])
    clean_tok = str(bound_token or "").strip() if verify_translate_token(bound_token) else ""
    clean_origin = str(gateway_origin or "").strip().rstrip("/")
    cfg_json = json.dumps(
        {
            "displayMode": eff_mode,
            "defaultTarget": eff_target,
            "token": clean_tok,
            "origin": clean_origin,
        },
        ensure_ascii=False,
    )

    return f"""(function() {{
  'use strict';
  const MOLTSKIN_TR_CFG = {cfg_json};
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT',
    'OPTION', 'CODE', 'PRE', 'KBD', 'SAMP', 'SVG', 'MATH', 'CANVAS', 'IFRAME'
  ]);
  const SKIP_TEXT_RE = /^\\s*(?:[\\d\\s.,:;!?/%+\\-—–•·$€£¥₹@#&*()\\[\\]{{}}<>|\\\\/~^`'"=]+|https?:\\/\\/\\S+|www\\.\\S+)\\s*$/;
  const biElements = new WeakSet();
  const BI_SPAN_STYLE =
    'display:inline;margin-left:0.35em;padding:0.04em 0.32em;border-radius:4px;' +
    'background:rgba(59,130,246,0.08);border-left:2px solid rgba(59,130,246,0.45);' +
    'color:inherit;font-size:0.94em;opacity:0.92;';

  function isAlreadyTargetLang(txt, dst) {{
    if (!dst || !txt) return false;
    const low = String(dst).toLowerCase();
    if (low.startsWith('zh')) {{
      const cjk = (txt.match(/[\\u4e00-\\u9fff]/g) || []).length;
      const letters = (txt.match(/[\\p{{L}}]/gu) || []).length;
      return letters > 0 && (cjk / letters) >= 0.72;
    }}
    return false;
  }}

  function isSkippedElement(el) {{
    let cur = el;
    while (cur && cur.nodeType === 1) {{
      const tag = cur.tagName;
      if (tag === 'HTML' || tag === 'BODY') break;
      if (SKIP_TAGS.has(tag)) return true;
      if (cur.isContentEditable) return true;
      if (cur.getAttribute && cur.getAttribute('contenteditable') === 'true') return true;
      if (biElements.has(cur)) return true;
      // Honor translate="no" / .notranslate only on small leaf elements (brand badges, handles),
      // NOT on full-page SPA roots like <html translate="no"> or <div id="__next" translate="no"> (e.g. Grok/ChatGPT).
      const hasNoTr = (cur.getAttribute && cur.getAttribute('translate') === 'no')
        || (cur.classList && cur.classList.contains('notranslate'));
      if (hasNoTr) {{
        const isContainer = tag === 'DIV' || tag === 'MAIN' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'FORM';
        if (!isContainer || (cur.textContent || '').length < 80) return true;
      }}
      cur = cur.parentElement;
    }}
    try {{
      const cs = window.getComputedStyle(el);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
    }} catch (_) {{}}
    return false;
  }}

  function createService(opts) {{
    const apiKey = MOLTSKIN_TR_CFG.token || ((opts && opts.key) ? String(opts.key) : '');
    const originBase = MOLTSKIN_TR_CFG.origin
      || ((typeof securityOrigin === 'string' && securityOrigin)
        ? securityOrigin.replace(/\\/+$/, '')
        : 'http://127.0.0.1:{int(config.PORT)}');
    const endpoint = originBase + '/api/v1/native-translate/batch';

    let active = false;
    let detectedLang = 'und';
    let currentSrc = 'auto';
    let currentDst = MOLTSKIN_TR_CFG.defaultTarget || 'zh-CN';
    let origTitle = null;
    let activeAbort = null;
    let io = null;
    let mo = null;
    let flushTimer = null;
    let firstProgressSent = false;
    let progressCb = null;

    const translatedNodes = new Map(); // Text -> {{ orig, biEl }}
    const observedEls = new WeakSet();
    const pendingNodes = new Set();

    function cleanupObservers() {{
      if (flushTimer) {{ clearTimeout(flushTimer); flushTimer = null; }}
      if (io) {{ try {{ io.disconnect(); }} catch (_) {{}} io = null; }}
      if (mo) {{ try {{ mo.disconnect(); }} catch (_) {{}} mo = null; }}
      if (activeAbort) {{ try {{ activeAbort.abort(); }} catch (_) {{}} activeAbort = null; }}
      pendingNodes.clear();
    }}

    function restoreAll() {{
      active = false;
      cleanupObservers();
      for (const [node, rec] of translatedNodes.entries()) {{
        try {{
          if (rec.biEl && rec.biEl.parentNode) rec.biEl.remove();
          if (node.isConnected && rec.orig !== undefined) node.nodeValue = rec.orig;
        }} catch (_) {{}}
      }}
      translatedNodes.clear();
      if (origTitle !== null) {{
        try {{ document.title = origTitle; }} catch (_) {{}}
        origTitle = null;
      }}
    }}

    function collectTextNodes(root) {{
      const nodes = [];
      if (!root) return nodes;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {{
        acceptNode(n) {{
          if (translatedNodes.has(n)) return NodeFilter.FILTER_REJECT;
          const v = n.nodeValue || '';
          const trimmed = v.trim();
          if (trimmed.length < 2 || SKIP_TEXT_RE.test(trimmed)) return NodeFilter.FILTER_REJECT;
          const p = n.parentElement;
          if (!p || isSkippedElement(p)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }}
      }});
      let cur;
      while ((cur = walker.nextNode())) nodes.push(cur);
      return nodes;
    }}

    function applyTranslation(node, translatedText) {{
      if (!active || !node.isConnected || translatedNodes.has(node)) return;
      const orig = node.nodeValue || '';
      const trimmed = orig.trim();
      if (!translatedText || translatedText.trim() === trimmed) return;
      if (MOLTSKIN_TR_CFG.displayMode === 'bilingual') {{
        const span = document.createElement('span');
        biElements.add(span);
        span.style.cssText = BI_SPAN_STYLE;
        span.setAttribute('translate', 'no');
        span.textContent = translatedText.trim();
        try {{
          node.parentNode.insertBefore(span, node.nextSibling);
          translatedNodes.set(node, {{ orig, biEl: span }});
        }} catch (_) {{}}
      }} else {{
        const lead = orig.match(/^\\s*/)[0];
        const trail = orig.match(/\\s*$/)[0];
        translatedNodes.set(node, {{ orig, biEl: null }});
        node.nodeValue = lead + translatedText.trim() + trail;
      }}
    }}

    async function sendBatch(items) {{
      if (!active || !items.length) return true;
      const ctrl = activeAbort;
      const texts = items.map((it) => it.text);
      const reqHeaders = {{
        'Content-Type': 'application/json;charset=UTF-8',
      }};
      if (apiKey) {{
        reqHeaders['X-Moltskin-Translate-Key'] = apiKey;
      }}
      const resp = await fetch(endpoint, {{
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify({{
          texts,
          source_lang: currentSrc,
          target_lang: currentDst,
        }}),
        signal: ctrl ? ctrl.signal : undefined,
      }});
      if (!resp.ok) {{
        throw new Error('HTTP ' + resp.status);
      }}
      const json = await resp.json();
      const data = json && json.data ? json.data : json;
      if (data && data.detected_lang && detectedLang === 'und') {{
        detectedLang = String(data.detected_lang);
      }}
      const arr = (data && Array.isArray(data.translations)) ? data.translations : [];
      for (let i = 0; i < items.length; i++) {{
        const tr = arr[i];
        if (typeof tr === 'string' && tr) {{
          if (items[i].isTitle) {{
            if (active && origTitle !== null) document.title = tr;
          }} else {{
            applyTranslation(items[i].node, tr);
          }}
        }}
      }}
      return true;
    }}

    async function flushPending() {{
      flushTimer = null;
      if (!active || !pendingNodes.size) return;
      const batch = [];
      for (const item of pendingNodes) {{
        if (item.isTitle || (item.node && item.node.isConnected && !translatedNodes.has(item.node))) {{
          batch.push(item);
        }}
        pendingNodes.delete(item);
        if (batch.length >= 45) break;
      }}
      if (pendingNodes.size > 0 && active) {{
        flushTimer = setTimeout(flushPending, 40);
      }}
      if (!batch.length) return;
      try {{
        await sendBatch(batch);
        if (active && progressCb && !firstProgressSent) {{
          firstProgressSent = true;
          try {{ progressCb(100, true, 0); }} catch (_) {{}}
        }}
      }} catch (err) {{
        if (!active || (err && err.name === 'AbortError')) return;
        if (progressCb && !firstProgressSent) {{
          firstProgressSent = true;
          try {{ progressCb(0, true, 1); }} catch (_) {{}}
        }}
      }}
    }}

    function queueNodes(nodes) {{
      if (!active || !nodes.length) return;
      for (const n of nodes) {{
        if (translatedNodes.has(n)) continue;
        const txt = (n.nodeValue || '').trim();
        if (txt.length >= 2 && !SKIP_TEXT_RE.test(txt) && !isAlreadyTargetLang(txt, currentDst)) {{
          pendingNodes.add({{ node: n, text: txt, isTitle: false }});
        }}
      }}
      if (!flushTimer && pendingNodes.size > 0) {{
        flushTimer = setTimeout(flushPending, 35);
      }}
    }}

    function observeRoot(root) {{
      const allNodes = collectTextNodes(root);
      if (!allNodes.length) {{
        if (active && progressCb && !firstProgressSent) {{
          firstProgressSent = true;
          try {{ progressCb(100, true, 0); }} catch (_) {{}}
        }}
        return;
      }}
      const vh = window.innerHeight || 900;
      const immediate = [];
      const deferred = [];
      for (const n of allNodes) {{
        const p = n.parentElement;
        if (!p) continue;
        const rect = p.getBoundingClientRect();
        if (rect.height === 0 && rect.width === 0) continue;
        if (rect.top <= vh + 400 && rect.bottom >= -200) {{
          immediate.push(n);
        }} else {{
          deferred.push(n);
        }}
      }}
      if (immediate.length) {{
        queueNodes(immediate);
      }} else if (deferred.length) {{
        queueNodes(deferred.slice(0, 40));
      }} else if (active && progressCb && !firstProgressSent) {{
        firstProgressSent = true;
        try {{ progressCb(100, true, 0); }} catch (_) {{}}
      }}
      if (io && deferred.length) {{
        for (const n of deferred) {{
          const p = n.parentElement;
          if (p && !observedEls.has(p)) {{
            observedEls.add(p);
            io.observe(p);
          }}
        }}
      }}
    }}

    return {{
      isAvailable() {{ return true; }},
      getDetectedLanguage() {{ return detectedLang; }},
      translatePage(sourceLang, targetLang, onProgress) {{
        restoreAll();
        active = true;
        firstProgressSent = false;
        detectedLang = (sourceLang && sourceLang !== 'auto') ? String(sourceLang) : 'und';
        currentSrc = sourceLang ? String(sourceLang) : 'auto';
        currentDst = targetLang ? String(targetLang) : (MOLTSKIN_TR_CFG.defaultTarget || 'zh-CN');
        progressCb = (typeof onProgress === 'function') ? onProgress : null;
        activeAbort = new AbortController();

        if (document.title && document.title.trim().length >= 2 && !SKIP_TEXT_RE.test(document.title)) {{
          origTitle = document.title;
          pendingNodes.add({{ isTitle: true, text: document.title.trim() }});
        }}

        if (typeof IntersectionObserver === 'function') {{
          io = new IntersectionObserver((entries) => {{
            if (!active) return;
            const visibleNodes = [];
            for (const entry of entries) {{
              if (!entry.isIntersecting) continue;
              io.unobserve(entry.target);
              const found = collectTextNodes(entry.target);
              for (const n of found) visibleNodes.push(n);
            }}
            if (visibleNodes.length) queueNodes(visibleNodes);
          }}, {{ rootMargin: '360px 0px' }});
        }}

        observeRoot(document.body || document.documentElement);

        if (typeof MutationObserver === 'function' && document.body) {{
          let mutPending = [];
          let mutTimer = null;
          mo = new MutationObserver((records) => {{
            if (!active) return;
            for (const r of records) {{
              for (const added of r.addedNodes) {{
                if (added.nodeType === 1 || added.nodeType === 3) mutPending.push(added);
              }}
            }}
            if (mutPending.length && !mutTimer) {{
              mutTimer = setTimeout(() => {{
                mutTimer = null;
                if (!active) return;
                const snap = mutPending.splice(0, 60);
                for (const item of snap) {{
                  if (!item.isConnected) continue;
                  if (item.nodeType === 3) {{
                    if (!translatedNodes.has(item) && item.parentElement && !isSkippedElement(item.parentElement)) {{
                      queueNodes([item]);
                    }}
                  }} else if (!isSkippedElement(item)) {{
                    observeRoot(item);
                  }}
                }}
              }}, 260);
            }}
          }});
          mo.observe(document.body, {{ childList: true, subtree: true }});
        }}
      }},
      restore() {{
        restoreAll();
      }},
    }};
  }}

  window.google = window.google || {{}};
  window.google.translate = window.google.translate || {{}};
  window.google.translate.TranslateService = createService;

  if (window.cr && window.cr.googleTranslate && typeof window.cr.googleTranslate.onTranslateElementLoad === 'function') {{
    window.cr.googleTranslate.onTranslateElementLoad();
  }}
}})();
"""


# ---------------------------------------------------------------------------
# Dedicated Ephemeral Loopback Translate Gateway (isolates control port 8765)
# ---------------------------------------------------------------------------

_GATEWAY_LOCK = threading.Lock()
_GATEWAY_SERVER: ThreadingHTTPServer | None = None
_GATEWAY_PORT: int | None = None
_MAX_GATEWAY_BODY_BYTES = 256 * 1024


class _DaemonThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False


class _TranslateGatewayHandler(BaseHTTPRequestHandler):
    """Minimal token-gated loopback handler exposing ONLY the 3 Native Translate routes."""

    server_version = " HTTP"
    sys_version = ""

    def log_message(self, _format: str, *_args: Any) -> None:
        return

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        *,
        content_type: str = "application/json; charset=utf-8",
        corp: str = "same-origin",
        cors_origin: str = "",
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", corp)
        if cors_origin:
            # Never reflect arbitrary Origin headers: emit non-credentialed wildcard CORS only.
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Moltskin-Translate-Key")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _send_json(
        self,
        status: int,
        payload: dict[str, Any],
        *,
        corp: str = "same-origin",
        cors_origin: str = "",
    ) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, raw, corp=corp, cors_origin=cors_origin)

    def do_OPTIONS(self) -> None:  # noqa: N802
        parts = urlsplit(self.path)
        if parts.path != "/api/v1/native-translate/batch":
            self._send_bytes(404, b"", content_type="text/plain; charset=utf-8")
            return
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Moltskin-Translate-Key")
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        parts = urlsplit(self.path)
        qs = parse_qs(parts.query, keep_blank_values=False)
        if parts.path == "/translate_a/l":
            key = (qs.get("key") or [""])[0]
            if not verify_translate_token(key):
                self._send_json(401, {"error": {"code": "UNAUTHORIZED", "message": "无效的翻译访问令牌"}})
                return
            if not get_translate_config().get("enabled", True):
                self._send_json(
                    403,
                    {"error": {"code": "TRANSLATE_DISABLED", "message": "原生整页翻译已关闭，拒绝外发翻译请求"}},
                )
                return
            self._send_json(200, render_chrome_language_list(), corp="cross-origin")
            return

        if parts.path == "/api/v1/native-translate/element.js":
            tr_key = self.headers.get("x-moltskin-translate-key", "") or (qs.get("tk") or [""])[0]
            if not verify_translate_token(tr_key):
                self._send_json(401, {"error": {"code": "UNAUTHORIZED", "message": "无效的翻译访问令牌"}})
                return
            if not get_translate_config().get("enabled", True):
                self._send_json(
                    403,
                    {"error": {"code": "TRANSLATE_DISABLED", "message": "原生整页翻译已关闭，拒绝外发翻译请求"}},
                )
                return
            srv_port = int(self.server.server_address[1])
            js_body = render_native_element_js(
                bound_token=tr_key,
                gateway_origin=f"http://127.0.0.1:{srv_port}",
            ).encode("utf-8")
            self._send_bytes(
                200,
                js_body,
                content_type="application/javascript; charset=utf-8",
                corp="cross-origin",
            )
            return

        self._send_bytes(404, b"", content_type="text/plain; charset=utf-8")

    def do_POST(self) -> None:  # noqa: N802
        parts = urlsplit(self.path)
        if parts.path != "/api/v1/native-translate/batch":
            self._send_bytes(404, b"", content_type="text/plain; charset=utf-8")
            return

        # Require custom header token on POST /batch (never accept ?tk= in URL query string).
        tr_key = self.headers.get("x-moltskin-translate-key", "").strip()
        ok_tok, token_pid = parse_translate_token(tr_key)
        if not ok_tok:
            self._send_json(401, {"error": {"code": "UNAUTHORIZED", "message": "无效的翻译访问令牌"}})
            return
        if not get_translate_config().get("enabled", True):
            self._send_json(
                403,
                {"error": {"code": "TRANSLATE_DISABLED", "message": "原生整页翻译已关闭，拒绝外发翻译请求"}},
            )
            return

        try:
            length = int(self.headers.get("content-length") or "0")
        except ValueError:
            length = -1
        if length < 0 or length > _MAX_GATEWAY_BODY_BYTES:
            self._send_json(413, {"error": {"code": "PAYLOAD_TOO_LARGE", "message": "翻译请求体超出限制"}})
            return
        raw_body = self.rfile.read(length) if length > 0 else b""
        try:
            payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
        except (UnicodeDecodeError, ValueError):
            self._send_json(422, {"error": {"code": "INVALID_JSON", "message": "请求体必须是合法 JSON"}})
            return
        if not isinstance(payload, dict):
            self._send_json(422, {"error": {"code": "INVALID_JSON", "message": "请求体必须为对象"}})
            return

        raw_texts = payload.get("texts")
        if not isinstance(raw_texts, list):
            self._send_json(422, {"error": {"code": "INVALID_TEXTS", "message": "texts 必须为字符串数组"}})
            return
        texts = [str(item or "") for item in raw_texts[:120]]
        source_lang = str(payload.get("source_lang") or "auto").strip()
        target_lang = str(payload.get("target_lang") or "").strip()
        engine = str(payload.get("engine") or "").strip()
        origin = str(self.headers.get("origin") or "").strip()
        try:
            strict_px, px_url = resolve_profile_proxy_url(token_pid) if token_pid else (False, None)
            result = translate_batch(
                texts,
                target_lang=target_lang,
                source_lang=source_lang,
                engine=engine,
                proxy_url=px_url,
                strict_proxy=strict_px,
            )
            self._send_json(200, {"data": result}, corp="cross-origin", cors_origin=origin)
        except RuntimeError as exc:
            self._send_json(
                502,
                {"error": {"code": "TRANSLATE_FAILED", "message": str(exc)}},
                corp="cross-origin",
                cors_origin=origin,
            )


def get_translate_gateway_port() -> int | None:
    with _GATEWAY_LOCK:
        return _GATEWAY_PORT


def ensure_translate_gateway() -> int:
    """Start (if not already running) the dedicated ephemeral-port loopback translate gateway."""
    global _GATEWAY_SERVER, _GATEWAY_PORT
    with _GATEWAY_LOCK:
        if _GATEWAY_SERVER is not None and _GATEWAY_PORT:
            return _GATEWAY_PORT
        for _ in range(4):
            srv = _DaemonThreadingHTTPServer(("127.0.0.1", 0), _TranslateGatewayHandler)
            assigned_port = int(srv.server_address[1])
            if assigned_port != int(config.PORT):
                break
            srv.server_close()
        _GATEWAY_SERVER = srv
        _GATEWAY_PORT = assigned_port
        t = threading.Thread(
            target=srv.serve_forever,
            name="moltskin-translate-gateway",
            daemon=True,
        )
        t.start()
        return assigned_port


def stop_translate_gateway() -> None:
    """Shut down the dedicated loopback translate gateway cleanly."""
    global _GATEWAY_SERVER, _GATEWAY_PORT
    with _GATEWAY_LOCK:
        srv = _GATEWAY_SERVER
        _GATEWAY_SERVER = None
        _GATEWAY_PORT = None
    if srv is not None:
        try:
            srv.shutdown()
        except Exception:  # noqa: BLE001
            pass
        try:
            srv.server_close()
        except Exception:  # noqa: BLE001
            pass

