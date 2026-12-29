"""Read-only runtime diagnostics from a Moltskin Chromium session."""

from __future__ import annotations

from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
from typing import Any

from . import cdp, config, db

_READ_ISOLATED_JS = """
(() => {
    const values = {
        user_agent: navigator.userAgent,
        platform: navigator.platform,
        hardware_concurrency: navigator.hardwareConcurrency,
        screen: screen.width + 'x' + screen.height,
        color_depth: screen.colorDepth,
    };
    try {
        const gl = document.createElement('canvas').getContext('webgl');
        const info = gl && gl.getExtension('WEBGL_debug_renderer_info');
        if (info) {
            values.webgl_vendor = gl.getParameter(info.UNMASKED_VENDOR_WEBGL);
            values.webgl_renderer = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
        }
        if (gl) gl.getExtension('WEBGL_lose_context')?.loseContext();
    } catch (_) {}
    return values;
})()
"""


def config_key_for_row(row: Any, *, headless: bool | None = None) -> str:
    data = dict(row)
    effective_headless = (
        headless
        if headless is not None
        else (config.FORCE_HEADLESS or bool(data.get("headless")) or bool(db.get_setting("headless", False)))
    )
    settings = [
        data.get("chromium_version") or "",
        data.get("chromium_user_agent") or "",
        data.get("chromium_platform") or "",
        data.get("chromium_screen") or "",
        data.get("chromium_webgl") or "",
        int(data.get("chromium_hardware_concurrency") or 0),
        int(data.get("chromium_device_memory") or 0),
        data.get("webgl_debug_info") or "standard",
        data.get("hardware_reporting") or "standard",
        bool(effective_headless),
        data.get("proxy_id") or None,
    ]
    encoded = json.dumps(settings, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _values(raw: Any) -> dict[str, Any]:
    result: dict[str, Any] = {}
    if not isinstance(raw, dict):
        return result
    for field in ("user_agent", "platform", "screen", "webgl_vendor", "webgl_renderer"):
        value = raw.get(field)
        if isinstance(value, str) and value.strip() and len(value) <= 2048:
            result[field] = value
    for field in ("hardware_concurrency", "color_depth"):
        value = raw.get(field)
        if type(value) is int and value > 0:
            result[field] = value
    return result


def save_chromium(
    row: Any,
    session_id: str,
    values: dict[str, Any] | None,
    *,
    headless: bool | None = None,
) -> dict[str, Any] | None:
    """Publish one sample atomically inside config.RUN_DIR."""
    cleaned = _values(values)
    if not cleaned:
        return None
    config.RUN_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = config.RUN_DIR / f"{session_id}.observation.json"
    key = config_key_for_row(row, headless=headless)
    measured_at = db.now()
    report = {
        "profile_id": row["id"],
        "session_id": session_id,
        "config_key": key,
        "measured_at": measured_at,
        "values": cleaned,
    }
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False)
    try:
        with tmp:
            json.dump(report, tmp, ensure_ascii=False)
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
    return {"session_id": session_id, "measured_at": measured_at, "values": cleaned}


def capture_chromium(
    profile_dir: str | Path,
    row: Any,
    session_id: str,
    *,
    headless: bool | None = None,
    timeout: float = 4.0,
) -> dict[str, Any] | None:
    """Read live runtime properties in a stealth isolated world without opening tabs."""
    try:
        with cdp.CDPBrowserSession(profile_dir, timeout=timeout) as session:
            sid, _ = session.attach_page()
            raw = session.eval_isolated(sid, _READ_ISOLATED_JS, await_promise=False)
        return save_chromium(row, session_id, raw, headless=headless)
    except Exception:  # noqa: BLE001
        return None


def read_current(row: Any) -> dict[str, Any] | None:
    session_id = row["last_session_id"]
    if not isinstance(session_id, str) or not re.fullmatch(r"ss_[a-f0-9]{12}", session_id):
        return None
    path = config.RUN_DIR / f"{session_id}.observation.json"
    try:
        report = json.loads(path.read_text(encoding="utf-8"))
        if (
            not isinstance(report, dict)
            or report.get("session_id") != session_id
            or report.get("profile_id") != row["id"]
        ):
            return None
        if config_key_for_row(row) != report.get("config_key"):
            return None
        measured_at = report["measured_at"]
        if datetime.fromisoformat(measured_at).tzinfo is None:
            return None
        values = _values(report.get("values"))
        return {"session_id": session_id, "measured_at": measured_at, "values": values} if values else None
    except (OSError, ValueError, KeyError, TypeError):
        return None
