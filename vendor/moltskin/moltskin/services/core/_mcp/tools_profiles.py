"""MCP tools for profile lifecycle, status, verification, and fingerprint management."""

from __future__ import annotations

import time
from typing import Any

from .transport import (
    _DESTRUCTIVE,
    _RO,
    _WRITE_LOCAL,
    ToolError,
    _mcp_facade_attr,
    _request,
    mcp,
)

_PROFILE_SUMMARY_KEYS = (
    "id",
    "sequence",
    "name",
    "status",
    "engine",
    "remark",
    "tags",
    "group_id",
    "is_default_browser",
    "last_opened_at",
    "open_count",
    "startup_urls",
)


# Profile lifecycle & fingerprint management
# ---------------------------------------------------------------------------


@mcp.tool(annotations=_RO)
def list_profiles(
    status: str = "",
    q: str = "",
    tag: str = "",
    group_id: str = "",
    sort: str = "last_opened",
    order: str = "desc",
    page: int = 1,
    page_size: int = 50,
    include_personal: bool = True,
    summary_only: bool = True,
) -> list[dict[str, Any]]:
    """List browser profiles (compact summary by default to save context tokens).

    status: ready, running, crashed, draft, opened, unopened, stopped.
    sort: last_opened, created_at, name, status, open_count, sequence.
    """
    params: dict[str, Any] = {
        "page": max(1, int(page)),
        "page_size": max(1, min(int(page_size), 200)),
        "status": status,
        "q": q,
        "tag": tag,
        "group_id": group_id,
        "sort": sort,
        "order": order,
    }
    if include_personal:
        params["include_personal"] = "true"
    data = _mcp_facade_attr("_request", _request)("GET", "/profiles", params=params)
    items = data.get("items") or []
    if not summary_only:
        return items
    compact: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        row = {k: item[k] for k in _PROFILE_SUMMARY_KEYS if k in item}
        if "sort_order" in item and "sequence" not in row:
            row["sort_order"] = item.get("sort_order", 0)
        grp = item.get("group")
        if isinstance(grp, dict):
            row["group_id"] = grp.get("id") or ""
            row["group_name"] = grp.get("name") or ""
        px = item.get("proxy")
        if isinstance(px, dict):
            row["proxy"] = {
                "id": px.get("id"),
                "name": px.get("name"),
                "protocol": px.get("protocol"),
                "host": px.get("host"),
                "exit_ip": px.get("exit_ip"),
                "country": px.get("country"),
            }
        else:
            row["proxy"] = None
        compact.append(row)
    return compact


@mcp.tool(annotations=_RO)
def get_profile(profile_id: str) -> dict[str, Any]:
    """Get one profile, including its fingerprint preview and proxy binding."""
    return _mcp_facade_attr("_request", _request)("GET", f"/profiles/{profile_id}")


@mcp.tool()
def create_profile(
    name: str,
    proxy_id: str | None = None,
    proxy_text: str = "",
    tags: list[str] | None = None,
    remark: str = "",
    group_id: str | None = None,
    headless: bool = False,
    auto_preset: bool = True,
    os_family: str = "auto",
    ua_versions: list[str] | None = None,
    webrtc_policy: str | None = None,
    webrtc_public_ip: str | None = None,
    chromium_do_not_track: str | None = None,
    chromium_gpu_mode: str | None = None,
    startup_urls: list[str] | None = None,
    social_platform: str = "",
    account_username: str = "",
    account_password: str = "",
    totp_secret: str = "",
) -> dict[str, Any]:
    """Create an isolated Moltskin Chromium profile with a coherent fingerprint preset.

    Optionally bind a social platform (`x`, `tiktok`, `instagram`, `facebook`, `reddit`, `youtube`,
    `discord`, `linkedin`, `telegram`, `pinterest`, `amazon`), encrypted login credentials,
    Base32/`otpauth://` 2FA TOTP secret, operational switches (`webrtc_policy`, `webrtc_public_ip`,
    `chromium_do_not_track`, `chromium_gpu_mode`, installed-kernel `ua_versions`), and raw `proxy_text`.
    """
    body: dict[str, Any] = {
        "name": name,
        "engine": "chromium",
        "proxy_id": proxy_id,
        "group_id": group_id,
        "tags": tags or [],
        "remark": remark,
        "headless": headless,
        "social_platform": social_platform,
        "account_username": account_username,
        "account_password": account_password,
        "totp_secret": totp_secret,
    }
    for key, val in (
        ("webrtc_policy", webrtc_policy),
        ("webrtc_public_ip", webrtc_public_ip),
        ("chromium_do_not_track", chromium_do_not_track),
        ("chromium_gpu_mode", chromium_gpu_mode),
    ):
        if val is not None:
            body[key] = val
    if startup_urls:
        body["startup_page"] = "custom"
        body["startup_urls"] = startup_urls
    if auto_preset:
        preset_req: dict[str, Any] = {"os_family": os_family}
        if ua_versions:
            preset_req["ua_versions"] = ua_versions
        preset = _mcp_facade_attr("_request", _request)("POST", "/chromium/fingerprint-preset", json=preset_req)
        # Follow global profile_defaults for WebRTC policy, local_fonts, noise tier, and native
        # same-OS User-Agent (only populate explicit UA for cross-OS presets or matched installed kernel).
        copy_keys = [
            "chromium_platform",
            "chromium_webgl",
            "chromium_screen",
            "browser_window_size",
            "chromium_hardware_concurrency",
            "chromium_device_memory",
            "geolocation",
        ]
        if ua_versions and preset.get("ua_version_matched_kernel") and preset.get("matched_chromium_version"):
            body["chromium_version"] = preset["matched_chromium_version"]
            copy_keys.append("chromium_user_agent")
        elif preset.get("cross_os_simulated"):
            copy_keys.append("chromium_user_agent")
        for key in copy_keys:
            if key in preset:
                body[key] = preset[key]
    created = _mcp_facade_attr("_request", _request)("POST", "/profiles", json=body)
    if proxy_text and proxy_text.strip():
        assigned = _mcp_facade_attr("_request", _request)(
            "PUT",
            f"/profiles/{created['id']}/proxy",
            json={"mode": "custom", "text": proxy_text, "auto_check": True},
        )
        return assigned.get("profile", created)
    return created


@mcp.tool()
def update_profile(
    profile_id: str,
    name: str | None = None,
    remark: str | None = None,
    group_id: str | None = None,
    tags: list[str] | None = None,
    headless: bool | None = None,
    startup_page: str | None = None,
    startup_urls: list[str] | None = None,
    browser_language: str | None = None,
    browser_timezone: str | None = None,
    webrtc_policy: str | None = None,
    webrtc_public_ip: str | None = None,
    chromium_do_not_track: str | None = None,
    chromium_gpu_mode: str | None = None,
) -> dict[str, Any]:
    """Update metadata, startup tabs, locale/timezone, or WebRTC/DNT/GPU switches on a stopped profile."""
    payload: dict[str, Any] = {}
    for key, val in (
        ("name", name),
        ("remark", remark),
        ("group_id", group_id),
        ("tags", tags),
        ("headless", headless),
        ("startup_page", startup_page),
        ("startup_urls", startup_urls),
        ("browser_language", browser_language),
        ("browser_timezone", browser_timezone),
        ("webrtc_policy", webrtc_policy),
        ("webrtc_public_ip", webrtc_public_ip),
        ("chromium_do_not_track", chromium_do_not_track),
        ("chromium_gpu_mode", chromium_gpu_mode),
    ):
        if val is not None:
            payload[key] = val
    return _mcp_facade_attr("_request", _request)("PATCH", f"/profiles/{profile_id}", json=payload)


@mcp.tool(annotations=_DESTRUCTIVE)
def trash_profile(profile_id: str) -> dict[str, Any]:
    """Move a stopped profile to the recycle bin while preserving its local login data."""
    return _mcp_facade_attr("_request", _request)("POST", f"/profiles/{profile_id}/trash")


@mcp.tool(annotations=_WRITE_LOCAL)
def launch_profile(profile_id: str) -> dict[str, Any]:
    """Launch a profile window (joins concurrent launch lock gracefully). Returns session metadata."""
    try:
        return _mcp_facade_attr("_request", _request)("POST", f"/profiles/{profile_id}/launch")
    except ToolError as exc:
        if "[PROFILE_LOCKED]" not in str(exc):
            raise
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            time.sleep(0.35)
            st = _mcp_facade_attr("_request", _request)("GET", f"/profiles/{profile_id}/status")
            st_state = str(st.get("state") or st.get("status") or "").lower()
            if st_state == "running" or (not st_state and bool(st.get("running"))):
                return st
        raise


@mcp.tool(annotations=_WRITE_LOCAL)
def stop_profile(profile_id: str) -> dict[str, Any]:
    """Stop a running profile and snapshot its live cookies."""
    return _mcp_facade_attr("_request", _request)("POST", f"/profiles/{profile_id}/stop")


@mcp.tool(annotations=_RO)
def profile_status(profile_id: str) -> dict[str, Any]:
    """Get the live running status and active session info of a profile."""
    return _mcp_facade_attr("_request", _request)("GET", f"/profiles/{profile_id}/status")


@mcp.tool()
def verify_profile(profile_id: str) -> dict[str, Any]:
    """Compare Moltskin Chromium runtime readings with the configured fingerprint and verify proxy alignment."""
    return _mcp_facade_attr("_request", _request)("POST", f"/profiles/{profile_id}/verify")


@mcp.tool()
def run_self_test(profile_id: str) -> dict[str, Any]:
    """Open CreepJS in Moltskin Chromium and return a screenshot URL plus extracted report."""
    return _mcp_facade_attr("_request", _request)("POST", f"/profiles/{profile_id}/self-test")


@mcp.tool()
def reset_fingerprint(
    profile_id: str,
    os_family: str = "auto",
    ua_versions: list[str] | None = None,
) -> dict[str, Any]:
    """Generate a new coherent Chromium fingerprint bundle for a stopped profile, keeping cookies."""
    body: dict[str, Any] = {"os_family": os_family}
    if ua_versions:
        body["ua_versions"] = ua_versions
    return _mcp_facade_attr("_request", _request)("POST", f"/profiles/{profile_id}/randomize-chromium", json=body)


@mcp.tool()
def sync_profile_state(
    target_profile_id: str,
    source_profile_id: str,
    parts: str = "cookies,storage",
) -> dict[str, Any]:
    """Copy cookies, LocalStorage, and IndexedDB from source_profile_id to target_profile_id (both stopped)."""
    return _mcp_facade_attr("_request", _request)(
        "POST",
        f"/profiles/{target_profile_id}/sync-from/{source_profile_id}",
        params={"parts": parts},
    )

