"""MCP tools for 2FA/autofill, window sync, bookmarks, media staging, and Social Calendar scheduling."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .refs import _resolve_mcp_selector
from .transport import (
    _RO,
    _WRITE,
    _WRITE_LOCAL,
    ToolError,
    _get_cached_connection,
    _mcp_facade_attr,
    _request,
    _request_for_profile,
    _request_resolved_profile,
    _resolve_profile_id,
    mcp,
)


# Social media 2FA, biometric autofill, Synchronizer, Bookmarks & Cookie Robot
# ---------------------------------------------------------------------------


@mcp.tool(annotations=_RO)
def get_profile_totp(profile_id: str = "") -> dict[str, Any]:
    """Generate the current 6-digit RFC 6238 2FA TOTP verification code for a profile."""
    pid = _resolve_profile_id(profile_id, auto_launch=False)
    return _mcp_facade_attr("_request", _request)("GET", f"/profiles/{pid}/totp")


@mcp.tool(annotations=_WRITE)
def autofill_profile_login(
    profile_id: str = "",
    submit: bool = False,
    target_id: str = "",
) -> dict[str, Any]:
    """Detect visible username, password, or 2FA OTP inputs on the active page and human-type saved credentials."""
    _, data = _request_for_profile(
        profile_id,
        "POST",
        "/autofill",
        json={"submit": submit, "target_id": target_id},
    )
    return data


@mcp.tool(annotations=_WRITE)
def paste_as_human(
    profile_id: str = "",
    text: str = "",
    selector: str = "",
    clear: bool = False,
    submit: bool = False,
    target_id: str = "",
    speed: float = 1.2,
) -> dict[str, Any]:
    """Type clipboard/post text character-by-character with biometric keystroke cadence (avoids Ctrl+V paste events)."""
    if not text:
        raise ToolError("[EMPTY_TEXT] paste_as_human requires non-empty text.")
    pid = _resolve_profile_id(profile_id)
    sel, eff_tid = _resolve_mcp_selector(pid, selector, target_id)
    _, data = _request_resolved_profile(
        profile_id,
        pid,
        "POST",
        "/paste-human",
        json={
            "text": text,
            "selector": sel,
            "clear": clear,
            "submit": submit,
            "target_id": eff_tid,
            "speed": speed,
        },
    )
    return data


@mcp.tool()
def arrange_windows(
    layout: str = "grid",
    profile_ids: list[str] | None = None,
    screen_width: int = 1728,
    screen_height: int = 1040,
    columns: int = 0,
) -> dict[str, Any]:
    """Tile or cascade open browser windows (`layout`: `grid`, `horizontal`, or `cascade`)."""
    return _mcp_facade_attr("_request", _request)(
        "POST",
        "/windows/arrange",
        json={
            "layout": layout,
            "profile_ids": profile_ids or [],
            "screen_width": screen_width,
            "screen_height": screen_height,
            "columns": columns,
        },
    )


@mcp.tool()
def broadcast_windows(
    action: str = "navigate",
    profile_ids: list[str] | None = None,
    url: str = "",
    text: str = "",
    texts_per_window: list[str] | None = None,
    selector: str = "",
    delta_y: float = 500.0,
    submit: bool = False,
) -> dict[str, Any]:
    """Synchronize an action across multiple open windows (`navigate`, `paste_same`, `paste_unique`, `scroll`)."""
    return _mcp_facade_attr("_request", _request)(
        "POST",
        "/synchronizer/broadcast",
        json={
            "action": action,
            "profile_ids": profile_ids or [],
            "url": url,
            "text": text,
            "texts_per_window": texts_per_window or [],
            "selector": selector,
            "delta_y": delta_y,
            "submit": submit,
        },
    )


@mcp.tool(annotations=_WRITE)
def warmup_profile(
    profile_id: str = "",
    preset: str = "social_global",
    urls: list[str] | None = None,
    dwell_seconds: float = 2.0,
) -> dict[str, Any]:
    """Run Cookie Robot warm-up (`social_global`, `ecommerce_us`, `tech_creator`, or custom `urls`) to build organic browsing history."""
    _, data = _request_for_profile(
        profile_id,
        "POST",
        "/warmup",
        json={"preset": preset, "urls": urls or [], "dwell_seconds": dwell_seconds},
    )
    return data


@mcp.tool(annotations=_WRITE_LOCAL)
def manage_bookmarks(
    action: str = "list",
    title: str = "",
    url: str = "",
    folder: str = "",
    group_id: str = "",
    bookmark_id: str = "",
    bulk_text: str = "",
) -> Any:
    """Manage shared browser bookmarks (`action`: `list`, `create`, `bulk_import`, `delete`)."""
    if action == "list":
        return _mcp_facade_attr("_request", _request)("GET", "/bookmarks", params={"group_id": group_id})
    if action == "create":
        return _mcp_facade_attr("_request", _request)("POST", "/bookmarks", json={"title": title, "url": url, "folder": folder, "group_id": group_id})
    if action == "bulk_import":
        return _mcp_facade_attr("_request", _request)("POST", "/bookmarks/bulk", json={"text": bulk_text, "folder": folder, "group_id": group_id})
    if action == "delete":
        return _mcp_facade_attr("_request", _request)("DELETE", f"/bookmarks/{bookmark_id}")
    raise ToolError(f"[INVALID_ACTION] Unsupported bookmark action: {action}")


# ---------------------------------------------------------------------------
# Social Media Asset Staging, Calendar Scheduling & Direct File Upload
# (Designed for Claude Code, Codex & AI Video/Content Pipelines)
# ---------------------------------------------------------------------------


class _FileByteStream:
    """Re-iterable chunked file stream so large video uploads never buffer 512 MB in RAM and stay retry-safe."""

    def __init__(self, path: Path, chunk_size: int = 1024 * 1024) -> None:
        self._path = path
        self._chunk_size = chunk_size

    def __iter__(self):
        with self._path.open("rb") as fh:
            while True:
                chunk = fh.read(self._chunk_size)
                if not chunk:
                    break
                yield chunk


def _upload_local_media_stream(src: Path) -> dict[str, Any]:
    size = src.stat().st_size
    headers = {
        "Content-Type": "application/octet-stream",
        "Content-Length": str(size),
    }
    if size <= 16 * 1024 * 1024:
        return _mcp_facade_attr("_request", _request)(
            "POST",
            "/social-ops/media",
            params={"filename": src.name},
            content=src.read_bytes(),
            headers=headers,
        )
    return _mcp_facade_attr("_request", _request)(
        "POST",
        "/social-ops/media",
        params={"filename": src.name},
        content=_FileByteStream(src),
        headers=headers,
        timeout=max(180.0, 60.0 + size / (1024 * 1024)),
    )


def _stage_local_or_remote_media(
    *,
    file_path: str = "",
    filename: str = "",
    data_base64: str = "",
) -> dict[str, Any]:
    api_url, token = _mcp_facade_attr("_get_cached_connection", _get_cached_connection)()
    is_local_daemon = "127.0.0.1" in api_url or "localhost" in api_url
    clean_path = str(file_path or "").strip()
    if clean_path:
        src = Path(clean_path).expanduser().resolve()
        if src.is_file():
            if is_local_daemon and not token.startswith("msk_"):
                try:
                    return _mcp_facade_attr("_request", _request)("POST", "/social-ops/media", json={"file_path": str(src)})
                except ToolError as exc:
                    if "[SCOPE_DENIED]" not in str(exc):
                        raise
            return _upload_local_media_stream(src)
        # Fallback: path may exist on the Moltskin host machine directly
        return _mcp_facade_attr("_request", _request)("POST", "/social-ops/media", json={"file_path": clean_path})
    if data_base64:
        return _mcp_facade_attr("_request", _request)(
            "POST",
            "/social-ops/media",
            json={"filename": filename or "media.mp4", "data_base64": data_base64},
        )
    raise ToolError("[MISSING_MEDIA] Provide either `file_path` (path to .mp4/.mov/.png/.jpg/.webp) or `data_base64`.")


@mcp.tool(annotations=_WRITE)
def upload_file_to_page(
    file_paths: list[str],
    profile_id: str = "",
    selector: str = "input[type='file']",
    target_id: str = "",
) -> dict[str, Any]:
    """Attach local video/image files directly into a running browser tab's `<input type='file'>` via stealth CDP DOM.setFileInputFiles (zero Runtime.enable).

    Accepts `@N` snapshot refs, `>>>` shadow/iframe selectors, or CSS. Omit `profile_id` for Default Main Browser.
    """
    pid = _resolve_profile_id(profile_id)
    sel, eff_tid = _resolve_mcp_selector(pid, selector, target_id)
    _, data = _request_resolved_profile(
        profile_id,
        pid,
        "POST",
        "/pages/upload",
        json={"files": file_paths, "selector": sel or "input[type='file']", "target_id": eff_tid},
    )
    return data


@mcp.tool()
def stage_social_media(
    file_path: str = "",
    filename: str = "",
    data_base64: str = "",
) -> dict[str, Any]:
    """Ingest a rendered video (`.mp4`/`.mov`/`.webm`) or image (`.png`/`.jpg`/`.webp`/`.gif`) into Moltskin's local media vault.

    Returns `{id, filename, kind, mime, size_bytes, url}` ready for `schedule_social_post` or `batch_schedule_social_posts`.
    """
    return _stage_local_or_remote_media(file_path=file_path, filename=filename, data_base64=data_base64)


@mcp.tool()
def schedule_social_post(
    title: str,
    content_body: str = "",
    media_paths: list[str] | None = None,
    media_urls: list[str] | None = None,
    profile_id: str = "",
    platform: str = "TikTok",
    scheduled_at: str = "",
    target_url: str = "",
    jitter_minutes: int = 12,
    slice_duration_min: int = 10,
    swap_out_after: bool = True,
    publish_mode: str = "auto",
    run_now: bool = False,
) -> dict[str, Any]:
    """Push a finished video/image post + caption/hashtags from Claude Code or Codex into Moltskin's Social Calendar (`#/social-calendar`).

    - Pass `media_paths=["/abs/path/to/video.mp4"]` (automatically staged into Moltskin's media vault) and/or `media_urls`.
    - `scheduled_at`: ISO local time `YYYY-MM-DDTHH:MM` (defaults to current time if omitted).
    - `publish_mode`: `"auto"` (click publish automatically) or `"draft"` (upload media & type caption, save as draft for human review).
    - Set `run_now=True` to immediately launch the profile in a time-slice, open the platform's creator upload page,
      inject the video/images into `<input type='file'>`, and human-type `content_body`.
    """
    staged_urls: list[str] = list(media_urls or [])
    for fp in media_paths or []:
        if str(fp or "").strip():
            asset = _stage_local_or_remote_media(file_path=str(fp).strip())
            if asset["url"] not in staged_urls:
                staged_urls.append(asset["url"])
    created = _mcp_facade_attr("_request", _request)(
        "POST",
        "/social-ops/calendar",
        json={
            "domain": "social",
            "task_type": "post",
            "title": title,
            "content_body": content_body,
            "media_urls": staged_urls,
            "profile_id": profile_id or None,
            "platform": platform,
            "scheduled_at": scheduled_at,
            "target_url": target_url,
            "jitter_minutes": jitter_minutes,
            "slice_duration_min": slice_duration_min,
            "swap_out_after": swap_out_after,
            "publish_mode": "draft" if str(publish_mode or "auto").strip().lower() == "draft" else "auto",
        },
    )
    if run_now:
        exec_res = _mcp_facade_attr("_request", _request)("POST", f"/social-ops/calendar/{created['id']}/run", json={})
        return {"task": created, "execution": exec_res}
    return created


@mcp.tool()
def fanout_social_post(
    title: str,
    profile_ids: list[str],
    content_body: str = "",
    media_paths: list[str] | None = None,
    media_urls: list[str] | None = None,
    platform: str = "",
    scheduled_at: str = "",
    target_url: str = "",
    stagger_minutes: int = 15,
    jitter_minutes: int = 12,
    auto_match_platform: bool = True,
    slice_duration_min: int = 10,
    swap_out_after: bool = True,
    publish_mode: str = "auto",
) -> dict[str, Any]:
    """Fan out one finished video/image post across multiple social matrix windows (up to 30) with automatic staggered timing.

    - Pass `media_urls` (e.g. `staged_media.url` from `download_click(..., stage_to_media_vault=True)`) and/or `media_paths`.
    - `auto_match_platform=True` automatically adapts each task to each window's bound social platform (12 supported platforms).
    - `publish_mode`: `"auto"` (publish automatically) or `"draft"` (stage media & caption as drafts for human sign-off).
    """
    staged_urls: list[str] = list(media_urls or [])
    for fp in media_paths or []:
        if str(fp or "").strip():
            asset = _stage_local_or_remote_media(file_path=str(fp).strip())
            if asset["url"] not in staged_urls:
                staged_urls.append(asset["url"])
    return _mcp_facade_attr("_request", _request)(
        "POST",
        "/social-ops/calendar/fanout",
        json={
            "domain": "social",
            "task_type": "post",
            "title": title,
            "content_body": content_body,
            "media_urls": staged_urls,
            "profile_ids": [str(p).strip() for p in (profile_ids or []) if str(p or "").strip()],
            "platform": platform,
            "scheduled_at": scheduled_at,
            "target_url": target_url,
            "stagger_minutes": stagger_minutes,
            "jitter_minutes": jitter_minutes,
            "auto_match_platform": auto_match_platform,
            "slice_duration_min": slice_duration_min,
            "swap_out_after": swap_out_after,
            "publish_mode": "draft" if str(publish_mode or "auto").strip().lower() == "draft" else "auto",
        },
    )


@mcp.tool()
def batch_schedule_social_posts(
    items: list[dict[str, Any]],
    profile_id: str = "",
    platform: str = "TikTok",
    start_at: str = "",
    interval_minutes: int = 720,
    jitter_minutes: int = 12,
    swap_out_after: bool = True,
    publish_mode: str = "auto",
) -> dict[str, Any]:
    """Batch-push multiple generated videos/images + captions into the Social Calendar with automatic staggered intervals.

    Each element in `items` supports `{title, content_body, media_paths: [...], media_urls: [...], scheduled_at?, profile_id?, platform?, publish_mode?}`.
    """
    normalized_items: list[dict[str, Any]] = []
    for raw in items:
        entry = dict(raw)
        urls = list(entry.get("media_urls") or [])
        for fp in entry.pop("media_paths", None) or []:
            if str(fp or "").strip():
                asset = _stage_local_or_remote_media(file_path=str(fp).strip())
                if asset["url"] not in urls:
                    urls.append(asset["url"])
        entry["media_urls"] = urls
        normalized_items.append(entry)
    return _mcp_facade_attr("_request", _request)(
        "POST",
        "/social-ops/calendar/batch",
        json={
            "items": normalized_items,
            "profile_id": profile_id or None,
            "platform": platform,
            "start_at": start_at,
            "interval_minutes": interval_minutes,
            "jitter_minutes": jitter_minutes,
            "swap_out_after": swap_out_after,
            "publish_mode": "draft" if str(publish_mode or "auto").strip().lower() == "draft" else "auto",
        },
    )


@mcp.tool()
def list_social_calendar(
    month: str = "",
    profile_id: str = "",
    status: str = "all",
) -> list[dict[str, Any]]:
    """List scheduled or completed social posts and warm-up tasks in the Social Calendar (`month`: `YYYY-MM`)."""
    params: dict[str, Any] = {"domain": "social", "status": status}
    if month:
        params["month"] = month
    if profile_id:
        params["profile_id"] = profile_id
    return _mcp_facade_attr("_request", _request)("GET", "/social-ops/calendar", params=params)


@mcp.tool()
def run_social_calendar_task(task_id: str) -> dict[str, Any]:
    """Immediately execute a scheduled Social Calendar task inside a managed time-slice (attaches media & types caption)."""
    return _mcp_facade_attr("_request", _request)("POST", f"/social-ops/calendar/{task_id}/run", json={})

