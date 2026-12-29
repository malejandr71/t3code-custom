"""MCP tools for stealth Chromium tab navigation, snapshots, human input, screenshots, and downloads."""

from __future__ import annotations

import base64
import io
from pathlib import Path
import time
from typing import Any
from urllib.parse import urlparse

from moltskin.input_mode import normalize_input_mode

from .refs import (
    _MCP_LAST_TARGET,
    _REF_LOCK,
    _format_compact_snapshot,
    _remember_mcp_snapshot,
    _resolve_mcp_selector,
)
from .transport import (
    _DESTRUCTIVE,
    _RO,
    _RO_NET,
    _WRITE,
    Image,
    ToolError,
    _mcp_facade_attr,
    _request,
    _request_for_profile,
    _request_resolved_profile,
    _resolve_profile_id,
    mcp,
)


@mcp.tool(annotations=_RO)
def get_default_browser(create_if_missing: bool = False) -> dict[str, Any]:
    """Get the personal Default Main Browser profile used whenever profile_id is omitted."""
    return _mcp_facade_attr("_request", _request)(
        "GET",
        "/default-browser",
        params={"create_if_missing": "true" if create_if_missing else "false"},
    )


@mcp.tool(annotations=_RO)
def get_cdp_endpoint(profile_id: str = "", timeout: float = 5.0) -> dict[str, Any]:
    """Return the local loopback CDP WebSocket URL (ws://127.0.0.1:...) for Playwright / browser-use handoff."""
    _, data = _request_for_profile(profile_id, "GET", "/cdp", auto_launch=False, params={"timeout": timeout})
    return data


@mcp.tool(annotations=_RO)
def list_pages(profile_id: str = "") -> list[dict[str, Any]]:
    """List open tabs in a Chromium profile (defaults to Default Main Browser when profile_id is omitted)."""
    _, data = _request_for_profile(profile_id, "GET", "/pages", auto_launch=True, prefer_readonly_probe=True)
    return data["pages"]


@mcp.tool(annotations=_WRITE)
def new_page(profile_id: str = "", url: str = "about:blank", background: bool = False) -> dict[str, Any]:
    """Open a new tab in a Chromium profile (defaults to Default Main Browser when profile_id is omitted)."""
    _, data = _request_for_profile(profile_id, "POST", "/pages", json={"url": url, "background": background})
    return data


@mcp.tool(annotations=_WRITE)
def activate_page(profile_id: str = "", target_id: str = "") -> dict[str, Any]:
    """Bring a specific browser tab (target_id) into active focus."""
    pid, data = _request_for_profile(profile_id, "POST", "/pages/activate", json={"target_id": target_id})
    if data.get("target_id"):
        with _REF_LOCK:
            _MCP_LAST_TARGET[pid] = str(data["target_id"])
    return data


@mcp.tool(annotations=_WRITE)
def open_or_reuse_tab(
    url: str,
    profile_id: str = "",
    match_origin: bool = True,
    wait_until: str = "load",
) -> dict[str, Any]:
    """Idempotently reuse an existing tab matching `url` (or same origin) or navigate a blank/new tab, then activate it."""
    clean_url = str(url or "").strip()
    if not clean_url:
        raise ToolError("[INVALID_URL] open_or_reuse_tab requires a non-empty url.")
    pid, pages_data = _request_for_profile(profile_id, "GET", "/pages")
    pages = pages_data.get("pages") or []
    want = urlparse(clean_url)
    want_origin = f"{want.scheme}://{want.netloc}".lower() if want.scheme and want.netloc else ""

    matched_tid = ""
    exact_match = False
    blank_tid = ""
    for p in pages:
        purl = str(p.get("url") or "")
        tid = str(p.get("target_id") or "")
        if not tid:
            continue
        if purl.rstrip("/") == clean_url.rstrip("/"):
            matched_tid = tid
            exact_match = True
            break
        if match_origin and want_origin and not matched_tid:
            pu = urlparse(purl)
            if f"{pu.scheme}://{pu.netloc}".lower() == want_origin:
                matched_tid = tid
        if not blank_tid and purl in ("about:blank", "chrome://newtab/", ""):
            blank_tid = tid

    if exact_match and matched_tid:
        act = _mcp_facade_attr("_request", _request)("POST", f"/profiles/{pid}/pages/activate", json={"target_id": matched_tid})
        with _REF_LOCK:
            _MCP_LAST_TARGET[pid] = matched_tid
        return {"target_id": matched_tid, "url": act.get("url") or clean_url, "reused": True, "navigated": False}

    target_tid = matched_tid or blank_tid
    if not target_tid:
        created = _mcp_facade_attr("_request", _request)("POST", f"/profiles/{pid}/pages", json={"url": "about:blank"})
        target_tid = str(created.get("target_id") or "")
    nav = _mcp_facade_attr("_request", _request)(
        "POST",
        f"/profiles/{pid}/pages/navigate",
        json={"url": clean_url, "target_id": target_tid, "wait_until": wait_until},
    )
    _mcp_facade_attr("_request", _request)("POST", f"/profiles/{pid}/pages/activate", json={"target_id": target_tid})
    with _REF_LOCK:
        _MCP_LAST_TARGET[pid] = target_tid
    return {**nav, "reused": bool(matched_tid), "navigated": True}


@mcp.tool(annotations=_DESTRUCTIVE)
def close_page(profile_id: str = "", target_id: str = "") -> dict[str, Any]:
    """Close a tab by target_id in a Chromium profile (defaults to Default Main Browser when profile_id is omitted)."""
    tid = str(target_id or "").strip()
    if not tid:
        raise ToolError("[MISSING_TARGET_ID] close_page requires a non-empty target_id (call list_pages first).")
    _, data = _request_for_profile(profile_id, "DELETE", f"/pages/{tid}", auto_launch=False)
    return data


@mcp.tool(annotations=_WRITE)
def navigate_page(
    profile_id: str = "",
    url: str = "",
    target_id: str = "",
    wait_until: str = "load",
) -> dict[str, Any]:
    """Navigate a tab in a Chromium profile (defaults to Default Main Browser; wait_until: none|domcontentloaded|load)."""
    clean_url = str(url or "").strip()
    if not clean_url:
        raise ToolError("[INVALID_URL] navigate_page requires a non-empty url.")
    pid, data = _request_for_profile(
        profile_id,
        "POST",
        "/pages/navigate",
        json={"url": clean_url, "target_id": target_id, "wait_until": wait_until},
    )
    if data.get("target_id"):
        with _REF_LOCK:
            _MCP_LAST_TARGET[pid] = str(data["target_id"])
    return data


@mcp.tool(annotations=_WRITE)
def navigate_history(
    profile_id: str = "",
    action: str = "back",
    target_id: str = "",
) -> dict[str, Any]:
    """Navigate browser history or reload a tab (`action`: `back`, `forward`, or `reload`; defaults to Default Main Browser)."""
    _, data = _request_for_profile(
        profile_id,
        "POST",
        "/pages/history",
        json={"action": action, "target_id": target_id},
    )
    return data


@mcp.tool(annotations=_RO_NET)
def wait_for_page(
    profile_id: str = "",
    selector: str = "",
    text: str = "",
    url_contains: str = "",
    state: str = "visible",
    timeout: float = 15.0,
    target_id: str = "",
) -> dict[str, Any]:
    """Wait in an isolated world until a selector (`@N`, `CSS`, `text=...`, `snap-ref:...`, or `frame-ref:...`), visible text, or URL substring matches.

    `state`: `visible` (default), `attached`, or `hidden`. Omit `profile_id` to target Default Main Browser.
    """
    pid = _resolve_profile_id(profile_id, auto_launch=True, prefer_readonly_probe=True)
    sel, eff_tid = _resolve_mcp_selector(pid, selector, target_id)
    _, data = _request_resolved_profile(
        profile_id,
        pid,
        "POST",
        "/pages/wait",
        json={
            "selector": sel,
            "text": text,
            "url_contains": url_contains,
            "state": state,
            "timeout": timeout,
            "target_id": eff_tid,
        },
    )
    return data


@mcp.tool(annotations=_RO_NET)
def snapshot_page(
    profile_id: str = "",
    target_id: str = "",
    max_elements: int = 80,
    include_text: bool = True,
    text_offset: int = 0,
    requested_fields: list[str] | None = None,
    scope: str = "viewport",
    format: str = "compact",
) -> dict[str, Any]:
    """Read tab text and interactive controls (`@1`, `@2` refs). Omit `profile_id` for Default Main Browser.

    - `format`: `compact` (default, ~3.5x smaller token digest with `@N` refs usable in click/fill/hover/wait/upload)
      or `json` (raw element list with coordinates & selectors).
    - `scope`: `viewport` (default, only controls visible on screen) or `all`.
    - `requested_fields`: locate literal labels in page text and retrieve surrounding context.
    """
    pid, data = _request_for_profile(
        profile_id,
        "POST",
        "/pages/snapshot",
        auto_launch=True,
        json={
            "target_id": target_id,
            "max_elements": max_elements,
            "include_text": include_text,
            "text_offset": text_offset,
            "requested_fields": requested_fields,
            "scope": scope,
        },
    )
    if format == "compact" and isinstance(data, dict) and "elements" in data:
        return _format_compact_snapshot(pid, data)
    if isinstance(data, dict) and "elements" in data:
        _remember_mcp_snapshot(pid, data)
    return data


def _mcp_input_payload(
    payload: dict[str, Any],
    *,
    humanize: bool | None = None,
    input_mode: str = "auto",
) -> dict[str, Any]:
    raw_mode: bool | str | None = humanize if humanize is not None else input_mode
    try:
        mode = normalize_input_mode(raw_mode, default="auto")
    except ValueError as exc:
        raise ToolError(f"[INVALID_INPUT_MODE] {exc}") from exc
    payload["input_mode"] = mode
    if mode == "human":
        payload["humanize"] = True
    elif mode == "fast":
        payload["humanize"] = False
    return payload


@mcp.tool(annotations=_WRITE)
def move_mouse(
    profile_id: str = "",
    x: float = 0.0,
    y: float = 0.0,
    target_id: str = "",
    humanize: bool | None = None,
    input_mode: str = "auto",
    speed: float = 1.0,
) -> dict[str, Any]:
    """Move the mouse cursor to `(x, y)` (omit `profile_id` for Default Main Browser; `input_mode`: `auto`|`human`|`fast`)."""
    _, data = _request_for_profile(
        profile_id,
        "POST",
        "/pages/move",
        json=_mcp_input_payload(
            {"x": x, "y": y, "target_id": target_id, "speed": speed},
            humanize=humanize,
            input_mode=input_mode,
        ),
    )
    return data


@mcp.tool(annotations=_WRITE)
def click_page(
    profile_id: str = "",
    selector: str = "",
    x: float | None = None,
    y: float | None = None,
    target_id: str = "",
    button: str = "left",
    click_count: int = 1,
    humanize: bool | None = None,
    input_mode: str = "auto",
    speed: float = 1.0,
    dialog: str = "",
    prompt_text: str = "",
) -> dict[str, Any]:
    """Click an element (`@N` ref from snapshot_page, `CSS`, `text=...`, or `>>>` shadow/iframe) or `(x, y)`.

    Pass `dialog='accept'|'dismiss'` (and optional `prompt_text`) when clicking opens a JS alert/confirm/prompt.
    """
    pid = _resolve_profile_id(profile_id)
    sel, eff_tid = _resolve_mcp_selector(pid, selector, target_id)
    payload: dict[str, Any] = {
        "selector": sel or None,
        "x": x,
        "y": y,
        "target_id": eff_tid,
        "button": button,
        "click_count": click_count,
        "speed": speed,
    }
    if dialog:
        payload["dialog"] = dialog
        if prompt_text:
            payload["prompt_text"] = prompt_text
    _, data = _request_resolved_profile(
        profile_id,
        pid,
        "POST",
        "/pages/click",
        json=_mcp_input_payload(payload, humanize=humanize, input_mode=input_mode),
    )
    return data


@mcp.tool(annotations=_WRITE)
def handle_dialog(
    profile_id: str = "",
    accept: bool = True,
    prompt_text: str = "",
    target_id: str = "",
) -> dict[str, Any]:
    """Accept or dismiss an currently open JS alert / confirm / prompt dialog."""
    _, data = _request_for_profile(
        profile_id,
        "POST",
        "/pages/dialog",
        json={"accept": accept, "prompt_text": prompt_text, "target_id": target_id},
    )
    return data


@mcp.tool(annotations=_WRITE)
def hover_page(
    profile_id: str = "",
    selector: str = "",
    x: float | None = None,
    y: float | None = None,
    target_id: str = "",
    humanize: bool | None = None,
    input_mode: str = "auto",
    speed: float = 1.0,
) -> dict[str, Any]:
    """Glide the cursor onto an element (`@N`, `CSS`, or `text=...`) or `(x, y)` (omit `profile_id` for Default Main Browser)."""
    pid = _resolve_profile_id(profile_id)
    sel, eff_tid = _resolve_mcp_selector(pid, selector, target_id)
    _, data = _request_resolved_profile(
        profile_id,
        pid,
        "POST",
        "/pages/hover",
        json=_mcp_input_payload(
            {"selector": sel or None, "x": x, "y": y, "target_id": eff_tid, "speed": speed},
            humanize=humanize,
            input_mode=input_mode,
        ),
    )
    return data


@mcp.tool(annotations=_WRITE)
def drag_page(
    profile_id: str = "",
    source_selector: str = "",
    target_selector: str = "",
    source_x: float | None = None,
    source_y: float | None = None,
    target_x: float | None = None,
    target_y: float | None = None,
    target_id: str = "",
    humanize: bool | None = None,
    input_mode: str = "auto",
    speed: float = 1.0,
) -> dict[str, Any]:
    """Drag from `source_selector` (`@N`/CSS) or `(source_x, source_y)` to `target_selector` or `(target_x, target_y)`."""
    pid = _resolve_profile_id(profile_id)
    src_sel, eff_tid = _resolve_mcp_selector(pid, source_selector, target_id)
    tgt_sel, eff_tid = _resolve_mcp_selector(pid, target_selector, eff_tid)
    _, data = _request_resolved_profile(
        profile_id,
        pid,
        "POST",
        "/pages/drag",
        json=_mcp_input_payload(
            {
                "source_selector": src_sel or None,
                "target_selector": tgt_sel or None,
                "source_x": source_x,
                "source_y": source_y,
                "target_x": target_x,
                "target_y": target_y,
                "target_id": eff_tid,
                "speed": speed,
            },
            humanize=humanize,
            input_mode=input_mode,
        ),
    )
    return data


@mcp.tool(annotations=_WRITE)
def scroll_page(
    profile_id: str = "",
    delta_x: float = 0.0,
    delta_y: float = 600.0,
    selector: str = "",
    x: float | None = None,
    y: float | None = None,
    target_id: str = "",
    humanize: bool | None = None,
    input_mode: str = "auto",
    speed: float = 1.0,
) -> dict[str, Any]:
    """Scroll the page or inner scroll container (`@N`/CSS; `delta_y > 0` scrolls down)."""
    pid = _resolve_profile_id(profile_id)
    sel, eff_tid = _resolve_mcp_selector(pid, selector, target_id)
    _, data = _request_resolved_profile(
        profile_id,
        pid,
        "POST",
        "/pages/scroll",
        json=_mcp_input_payload(
            {
                "delta_x": delta_x,
                "delta_y": delta_y,
                "selector": sel or None,
                "x": x,
                "y": y,
                "target_id": eff_tid,
                "speed": speed,
            },
            humanize=humanize,
            input_mode=input_mode,
        ),
    )
    return data


@mcp.tool(annotations=_WRITE)
def fill_page(
    profile_id: str = "",
    selector: str = "",
    value: str = "",
    target_id: str = "",
    clear: bool = True,
    submit: bool = False,
    humanize: bool | None = None,
    input_mode: str = "auto",
    speed: float = 1.0,
    dialog: str = "",
    prompt_text: str = "",
) -> dict[str, Any]:
    """Focus, clear via trusted key commands, and input text or select a `<select>` option (`@N`/CSS/`text=...`)."""
    if not str(selector or "").strip():
        raise ToolError("[MISSING_SELECTOR] fill_page requires a non-empty selector (e.g. '@2' or CSS).")
    pid = _resolve_profile_id(profile_id)
    sel, eff_tid = _resolve_mcp_selector(pid, selector, target_id)
    payload: dict[str, Any] = {
        "selector": sel,
        "value": value,
        "target_id": eff_tid,
        "clear": clear,
        "submit": submit,
        "speed": speed,
    }
    if dialog:
        payload["dialog"] = dialog
        if prompt_text:
            payload["prompt_text"] = prompt_text
    _, data = _request_resolved_profile(
        profile_id,
        pid,
        "POST",
        "/pages/fill",
        json=_mcp_input_payload(payload, humanize=humanize, input_mode=input_mode),
    )
    return data


@mcp.tool(annotations=_WRITE)
def press_key(
    profile_id: str = "",
    key: str = "",
    target_id: str = "",
    humanize: bool | None = None,
    input_mode: str = "auto",
    speed: float = 1.0,
    dialog: str = "",
    prompt_text: str = "",
) -> dict[str, Any]:
    """Press a key or chord (e.g. `Enter`, `Tab`, `Escape`, `Home`, `Control+a`, `Shift+Enter`)."""
    if not str(key or "").strip():
        raise ToolError("[MISSING_KEY] press_key requires a non-empty key name.")
    payload: dict[str, Any] = {"key": key, "target_id": target_id, "speed": speed}
    if dialog:
        payload["dialog"] = dialog
        if prompt_text:
            payload["prompt_text"] = prompt_text
    _, data = _request_for_profile(
        profile_id,
        "POST",
        "/pages/press",
        json=_mcp_input_payload(payload, humanize=humanize, input_mode=input_mode),
    )
    return data


@mcp.tool(annotations=_WRITE)
def evaluate_page(
    profile_id: str = "",
    expression: str = "",
    target_id: str = "",
    isolated: bool = True,
    await_promise: bool = True,
) -> dict[str, Any]:
    """Evaluate JavaScript in a Chromium tab without Runtime.enable (`isolated=True` by default for stealth)."""
    if not str(expression or "").strip():
        raise ToolError("[MISSING_EXPRESSION] evaluate_page requires a non-empty JS expression.")
    _, data = _request_for_profile(
        profile_id,
        "POST",
        "/pages/evaluate",
        json={
            "expression": expression,
            "target_id": target_id,
            "isolated": isolated,
            "await_promise": await_promise,
        },
    )
    return data


@mcp.tool(annotations=_RO_NET)
def screenshot_page(
    profile_id: str = "",
    target_id: str = "",
    full_page: bool = False,
    format: str = "png",
    save_path: str = "",
) -> Image | dict[str, Any]:
    """Capture a visual screenshot as a native MCP Image block, or save to `save_path` to avoid context bloat."""
    want_fmt = "jpeg" if (format == "jpeg" or (full_page and not save_path and format == "png")) else "png"
    _, res = _request_for_profile(
        profile_id,
        "POST",
        "/pages/screenshot",
        auto_launch=True,
        json={"target_id": target_id, "full_page": full_page, "format": want_fmt},
    )
    fmt = str(res.get("format") or want_fmt).lower()
    raw = base64.b64decode(res["data_base64"])
    # Auto-downscale/JPEG-compress oversized inline PNGs (>1.8MB) so MCP vision clients don't reject them.
    if not save_path and len(raw) > 1_800_000:
        try:
            from PIL import Image as PILImage

            with PILImage.open(io.BytesIO(raw)) as img:
                rgb = img.convert("RGB")
                buf = io.BytesIO()
                rgb.save(buf, format="JPEG", quality=80, optimize=True)
                raw = buf.getvalue()
                fmt = "jpeg"
        except Exception:  # noqa: BLE001
            pass
    if save_path:
        dest = Path(save_path).expanduser().resolve()
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(raw)
        return {
            "target_id": res.get("target_id", target_id),
            "path": str(dest),
            "format": fmt,
            "bytes": len(raw),
        }
    return Image(data=raw, format=fmt)


@mcp.tool(annotations=_RO_NET)
def capture_network_json(
    url: str,
    url_patterns: list[str] | str,
    profile_id: str = "",
    target_id: str = "",
    timeout: float = 8.0,
    min_captures: int = 1,
    max_captures: int = 6,
) -> dict[str, Any]:
    """Passively navigate to `url` and capture matching JSON XHR/Fetch responses without enabling Runtime/Debugger."""
    pats = [url_patterns] if isinstance(url_patterns, str) else list(url_patterns or [])
    pats = [str(p).strip() for p in pats if str(p).strip()]
    if not pats:
        raise ToolError("[MISSING_PATTERNS] Provide at least one substring in url_patterns.")
    _, data = _request_for_profile(
        profile_id,
        "POST",
        "/pages/capture-network",
        json={
            "url": url,
            "url_patterns": pats,
            "target_id": target_id,
            "timeout": timeout,
            "min_captures": min_captures,
            "max_captures": max_captures,
        },
    )
    return data


@mcp.tool(annotations=_WRITE)
def download_click(
    download_dir: str = "",
    profile_id: str = "",
    selector: str = "",
    x: float | None = None,
    y: float | None = None,
    target_id: str = "",
    timeout: float = 30.0,
    input_mode: str = "auto",
    stage_to_media_vault: bool = False,
) -> dict[str, Any]:
    """Click a download button (`@N`/CSS or `x,y`) and wait for the downloaded file inside `download_dir`.

    Set `stage_to_media_vault=True` to automatically ingest the downloaded video/image into Moltskin's media vault
    (returns `staged_media.url`, ready for `upload_file_to_page`, `schedule_social_post`, or `fanout_social_post`
    even under scoped non-admin tokens). When `stage_to_media_vault=True`, `download_dir` may be omitted to use
    Moltskin's managed `DATA_DIR/downloads` directory.
    """
    pid = _resolve_profile_id(profile_id)
    sel, eff_tid = _resolve_mcp_selector(pid, selector, target_id)
    eff_timeout = float(timeout or 30.0)
    req_kwargs: dict[str, Any] = {
        "json": _mcp_input_payload(
            {
                "download_dir": download_dir,
                "selector": sel or None,
                "x": x,
                "y": y,
                "target_id": eff_tid,
                "timeout": eff_timeout,
                "stage_to_media_vault": bool(stage_to_media_vault),
            },
            input_mode=input_mode,
        ),
    }
    if eff_timeout > 150.0:
        req_kwargs["timeout"] = max(180.0, eff_timeout + 30.0)
    _, data = _request_resolved_profile(profile_id, pid, "POST", "/pages/download", **req_kwargs)
    return data


@mcp.tool(annotations=_WRITE)
def run_browser_steps(
    steps: list[dict[str, Any]],
    profile_id: str = "",
    target_id: str = "",
    input_mode: str = "auto",
) -> dict[str, Any]:
    """Batch up to 20 browser steps in ONE MCP round-trip to save turns and tokens.

    Each step dict supports `action`:
    - `open_or_reuse_tab`: `{url, match_origin?, wait_until?}`
    - `navigate`: `{url, wait_until?}`
    - `snapshot_text`: `{scope?='viewport', max_elements?=80, include_text?=True}`
    - `click`: `{target/selector, x?, y?, button?, click_count?, dialog?, prompt_text?, switch_to_popup?}`
    - `fill` / `select_option`: `{target/selector, value, clear?=True, submit?=False, dialog?, prompt_text?}`
    - `hover`: `{target/selector, x?, y?}`
    - `scroll`: `{delta_y?=600, delta_x?=0, target/selector?, x?, y?}`
    - `press`: `{key, dialog?, prompt_text?}`
    - `wait_for`: `{target/selector?, text?, url_contains?, state?='visible', timeout?=15}`
    - `upload`: `{files: [...], target/selector?="input[type='file']"}`
    - `handle_dialog`: `{accept?=True, prompt_text?=''}`
    - `go_back` | `go_forward` | `reload`
    - `sleep`: `{seconds: 0.1..10}`
    """
    if not isinstance(steps, list) or not steps:
        raise ToolError("[INVALID_STEPS] steps must be a non-empty list of action dicts.")
    if len(steps) > 20:
        raise ToolError("[TOO_MANY_STEPS] At most 20 steps per run_browser_steps call.")

    pid = _resolve_profile_id(profile_id)
    cur_tid = str(target_id or "").strip()
    results: list[dict[str, Any]] = []
    last_snapshot: dict[str, Any] | None = None

    for idx, step in enumerate(steps, start=1):
        if not isinstance(step, dict):
            return {
                "ok": False,
                "profile_id": pid,
                "target_id": cur_tid,
                "failed_step": idx,
                "steps_executed": idx - 1,
                "error": f"Step {idx} must be an object",
                "results": results,
            }
        act = str(step.get("action") or "").strip().lower()
        step_mode = str(step.get("input_mode") or input_mode or "auto")
        tgt = str(step.get("target") or step.get("selector") or "").strip()
        try:
            if act == "open_or_reuse_tab":
                res = open_or_reuse_tab(
                    url=str(step.get("url") or ""),
                    profile_id=pid,
                    match_origin=bool(step.get("match_origin", True)),
                    wait_until=str(step.get("wait_until") or "load"),
                )
                cur_tid = str(res.get("target_id") or cur_tid)
            elif act == "navigate":
                res = navigate_page(
                    profile_id=pid,
                    url=str(step.get("url") or ""),
                    target_id=str(step.get("target_id") or cur_tid),
                    wait_until=str(step.get("wait_until") or "load"),
                )
                cur_tid = str(res.get("target_id") or cur_tid)
            elif act in ("snapshot_text", "snapshot"):
                res = snapshot_page(
                    profile_id=pid,
                    target_id=str(step.get("target_id") or cur_tid),
                    max_elements=int(step.get("max_elements") or 80),
                    include_text=bool(step.get("include_text", True)),
                    text_offset=int(step.get("text_offset") or 0),
                    scope=str(step.get("scope") or "viewport"),
                    format="compact",
                )
                cur_tid = str(res.get("target_id") or cur_tid)
                last_snapshot = res
                results.append({"step": idx, "action": act, "target_id": cur_tid, "url": res.get("url"), "element_count": res.get("element_count")})
                continue
            elif act == "click":
                res = click_page(
                    profile_id=pid,
                    selector=tgt,
                    x=step.get("x"),
                    y=step.get("y"),
                    target_id=str(step.get("target_id") or cur_tid),
                    button=str(step.get("button") or "left"),
                    click_count=int(step.get("click_count") or 1),
                    input_mode=step_mode,
                    speed=float(step.get("speed") or 1.0),
                    dialog=str(step.get("dialog") or ""),
                    prompt_text=str(step.get("prompt_text") or ""),
                )
                if step.get("switch_to_popup") and isinstance(res.get("popups"), list) and res["popups"]:
                    pop_tid = str(res["popups"][0].get("target_id") or "")
                    if pop_tid:
                        activate_page(profile_id=pid, target_id=pop_tid)
                        cur_tid = pop_tid
            elif act in ("fill", "select_option"):
                res = fill_page(
                    profile_id=pid,
                    selector=tgt,
                    value=str(step.get("value") if step.get("value") is not None else step.get("option") or ""),
                    target_id=str(step.get("target_id") or cur_tid),
                    clear=bool(step.get("clear", True)),
                    submit=bool(step.get("submit", False)),
                    input_mode=step_mode,
                    speed=float(step.get("speed") or 1.0),
                    dialog=str(step.get("dialog") or ""),
                    prompt_text=str(step.get("prompt_text") or ""),
                )
            elif act == "hover":
                res = hover_page(
                    profile_id=pid,
                    selector=tgt,
                    x=step.get("x"),
                    y=step.get("y"),
                    target_id=str(step.get("target_id") or cur_tid),
                    input_mode=step_mode,
                )
            elif act == "scroll":
                res = scroll_page(
                    profile_id=pid,
                    delta_x=float(step.get("delta_x", 0.0)),
                    delta_y=float(step.get("delta_y", 600.0)),
                    selector=tgt,
                    x=step.get("x"),
                    y=step.get("y"),
                    target_id=str(step.get("target_id") or cur_tid),
                    input_mode=step_mode,
                )
            elif act == "press":
                res = press_key(
                    profile_id=pid,
                    key=str(step.get("key") or ""),
                    target_id=str(step.get("target_id") or cur_tid),
                    input_mode=step_mode,
                    dialog=str(step.get("dialog") or ""),
                    prompt_text=str(step.get("prompt_text") or ""),
                )
            elif act == "wait_for":
                res = wait_for_page(
                    profile_id=pid,
                    selector=tgt,
                    text=str(step.get("text") or ""),
                    url_contains=str(step.get("url_contains") or ""),
                    state=str(step.get("state") or "visible"),
                    timeout=float(step.get("timeout") or 15.0),
                    target_id=str(step.get("target_id") or cur_tid),
                )
            elif act == "upload":
                from .tools_social import upload_file_to_page

                files = step.get("files") or step.get("file_paths") or []
                if isinstance(files, str):
                    files = [files]
                res = upload_file_to_page(
                    profile_id=pid,
                    file_paths=[str(f) for f in files],
                    selector=tgt or "input[type='file']",
                    target_id=str(step.get("target_id") or cur_tid),
                )
            elif act == "handle_dialog":
                res = handle_dialog(
                    profile_id=pid,
                    accept=bool(step.get("accept", True)),
                    prompt_text=str(step.get("prompt_text") or ""),
                    target_id=str(step.get("target_id") or cur_tid),
                )
            elif act in ("go_back", "go_forward", "reload"):
                hist_act = {"go_back": "back", "go_forward": "forward", "reload": "reload"}[act]
                res = navigate_history(
                    profile_id=pid,
                    action=hist_act,
                    target_id=str(step.get("target_id") or cur_tid),
                )
            elif act == "sleep":
                secs = max(0.05, min(float(step.get("seconds") or 0.5), 10.0))
                time.sleep(secs)
                res = {"slept": secs}
            else:
                raise ToolError(f"[UNSUPPORTED_ACTION] Unknown batch step action: {act!r}")
            results.append({"step": idx, "action": act, **res})
        except Exception as exc:  # noqa: BLE001
            out_err: dict[str, Any] = {
                "ok": False,
                "profile_id": pid,
                "target_id": cur_tid,
                "failed_step": idx,
                "steps_executed": idx - 1,
                "error": str(exc),
                "results": results,
            }
            if last_snapshot is not None:
                out_err["last_snapshot"] = last_snapshot
            return out_err

    out: dict[str, Any] = {
        "ok": True,
        "profile_id": pid,
        "target_id": cur_tid,
        "steps_executed": len(steps),
        "results": results,
    }
    if last_snapshot is not None:
        out["last_snapshot"] = last_snapshot
        out["_untrusted_web_content"] = True
    return out

