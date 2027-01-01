"""MCP tools for proxies, cookies, extensions, schedules, groups, tags, and engine metadata."""

from __future__ import annotations

from typing import Any

from .transport import (
    _RO,
    _WRITE_LOCAL,
    ToolError,
    _mcp_facade_attr,
    _request,
    _resolve_profile_id,
    mcp,
)


# Smart proxy parsing, host direct IP, & proxy pool
# ---------------------------------------------------------------------------


@mcp.tool()
def parse_proxy_text(text: str) -> dict[str, Any]:
    """Parse raw proxy text (`curl -U "user:pass" -x "host:port" ...`, `socks5h://...`, `host:port:user:pass`, KV blocks)."""
    return _mcp_facade_attr("_request", _request)("POST", "/proxies/parse", json={"text": text})


@mcp.tool()
def test_proxy(
    proxy_text: str = "",
    protocol: str = "http",
    host: str = "",
    port: int = 0,
    username: str = "",
    password: str = "",
    channel: str = "ipinfo",
) -> dict[str, Any]:
    """Test a proxy's connectivity, exit IP, country, timezone, and latency without saving it.

    channel: ipinfo, decodo, ipapi, or ipify.
    """
    payload: dict[str, Any] = {"channel": channel}
    if proxy_text and proxy_text.strip():
        payload["text"] = proxy_text
    else:
        payload.update(
            {
                "protocol": protocol,
                "host": host,
                "port": port,
                "username": username or None,
                "password": password or None,
            }
        )
    return _mcp_facade_attr("_request", _request)("POST", "/proxies/test", json=payload)


@mcp.tool()
def get_direct_ip(refresh: bool = False, channel: str = "ipinfo") -> dict[str, Any]:
    """Detect the host machine's direct (non-proxied) public exit IP, country, and timezone."""
    return _mcp_facade_attr("_request", _request)("GET", "/network/direct-ip", params={"refresh": refresh, "channel": channel})


@mcp.tool()
def assign_profile_proxy(
    profile_id: str,
    mode: str = "custom",
    proxy_text: str = "",
    proxy_id: str = "",
    protocol: str = "http",
    host: str = "",
    port: int = 0,
    username: str = "",
    password: str = "",
    name: str = "",
    channel: str = "ipinfo",
    auto_check: bool = True,
) -> dict[str, Any]:
    """Bind or switch a stopped profile's proxy (`mode`: `direct`, `pool`, or `custom`).

    - `mode="direct"`: Follow host machine IP (unbind proxy).
    - `mode="pool"`: Bind an existing proxy by `proxy_id`.
    - `mode="custom"`: Pass raw `proxy_text` (e.g. `美国\\ncurl -U "user:pass" -x "host:port" ...`)
      or explicit `protocol`/`host`/`port`/`username`/`password` to upsert and bind in one step.
    """
    payload: dict[str, Any] = {
        "mode": mode,
        "channel": channel,
        "auto_check": auto_check,
    }
    if mode == "pool":
        payload["proxy_id"] = proxy_id or None
    elif mode == "custom":
        if proxy_text and proxy_text.strip():
            payload["text"] = proxy_text
            if name:
                payload["name"] = name
        else:
            payload.update(
                {
                    "name": name or None,
                    "protocol": protocol,
                    "host": host,
                    "port": port,
                    "username": username or None,
                    "password": password or None,
                }
            )
    return _mcp_facade_attr("_request", _request)("PUT", f"/profiles/{profile_id}/proxy", json=payload)


@mcp.tool()
def align_profile_proxy(profile_id: str) -> dict[str, Any]:
    """Probe a profile's bound proxy and align its `browser_timezone` and `browser_language` to the exit IP."""
    return _mcp_facade_attr("_request", _request)("POST", f"/profiles/{profile_id}/align-proxy")


@mcp.tool()
def list_proxies() -> list[dict[str, Any]]:
    """List configured proxies in the proxy pool and their last check result."""
    return _mcp_facade_attr("_request", _request)("GET", "/proxies")


@mcp.tool()
def create_proxy(
    name: str,
    host: str,
    port: int,
    protocol: str = "http",
    username: str | None = None,
    password: str | None = None,
) -> dict[str, Any]:
    """Add a proxy (http, https or socks5) to the proxy pool."""
    return _mcp_facade_attr("_request", _request)(
        "POST",
        "/proxies",
        json={
            "name": name,
            "protocol": protocol,
            "host": host,
            "port": port,
            "username": username,
            "password": password,
        },
    )


@mcp.tool()
def check_proxy(proxy_id: str, channel: str = "ipinfo") -> dict[str, Any]:
    """Check a saved proxy's exit IP, country, timezone and latency."""
    return _mcp_facade_attr("_request", _request)("POST", f"/proxies/{proxy_id}/check", params={"channel": channel})


# ---------------------------------------------------------------------------
# Cookies, extensions, groups, schedules & system telemetry
# ---------------------------------------------------------------------------


@mcp.tool(annotations=_RO)
def get_cookies(profile_id: str = "", domain: str = "") -> dict[str, Any]:
    """Read a profile's cookies (live via CDP when running, or from disk when stopped; defaults to Default Main Browser)."""
    pid = _mcp_facade_attr("_resolve_profile_id", _resolve_profile_id)(profile_id, auto_launch=False)
    return _mcp_facade_attr("_request", _request)("GET", f"/profiles/{pid}/cookies", params={"domain": domain})


@mcp.tool(annotations=_WRITE_LOCAL)
def set_cookies(profile_id: str = "", cookies_json: str = "", mode: str = "merge") -> dict[str, Any]:
    """Import cookies into a stopped profile from JSON, Playwright storage_state, Hubstudio, or Netscape text."""
    import json as _json

    pid = _mcp_facade_attr("_resolve_profile_id", _resolve_profile_id)(profile_id, auto_launch=False)
    if not cookies_json:
        raise ToolError("[MISSING_COOKIES] cookies_json cannot be empty.")
    try:
        cookies = _json.loads(cookies_json)
        payload: dict[str, Any] = {"cookies": cookies, "mode": mode}
    except _json.JSONDecodeError:
        payload = {"text": cookies_json, "mode": mode}
    return _mcp_facade_attr("_request", _request)("PUT", f"/profiles/{pid}/cookies", json=payload)


@mcp.tool()
def copy_cookies(target_profile_id: str, source_profile_id: str) -> dict[str, Any]:
    """Copy cookies from one profile to another (merge)."""
    return _mcp_facade_attr("_request", _request)("POST", f"/profiles/{target_profile_id}/cookies/copy-from/{source_profile_id}")


@mcp.tool()
def list_extensions() -> list[dict[str, Any]]:
    """List uploaded browser extensions (.crx / .zip)."""
    return _mcp_facade_attr("_request", _request)("GET", "/extensions")


@mcp.tool()
def set_profile_extensions(profile_id: str, extension_ids: list[str]) -> dict[str, Any]:
    """Choose which extensions a stopped profile loads on next launch."""
    return _mcp_facade_attr("_request", _request)("PUT", f"/profiles/{profile_id}/extensions", json={"ids": extension_ids})


@mcp.tool()
def list_schedules() -> list[dict[str, Any]]:
    """List scheduled launch/stop tasks."""
    return _mcp_facade_attr("_request", _request)("GET", "/schedules")


@mcp.tool()
def create_schedule(
    name: str,
    action: str = "launch",
    time_of_day: str = "09:00",
    weekdays: list[int] | None = None,
    target_type: str = "all",
    target_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Create a daily task. action: launch|stop; target_type: all|group|ids."""
    return _mcp_facade_attr("_request", _request)(
        "POST",
        "/schedules",
        json={
            "name": name,
            "action": action,
            "time_of_day": time_of_day,
            "weekdays": weekdays or [1, 2, 3, 4, 5, 6, 7],
            "target_type": target_type,
            "target_ids": target_ids or [],
        },
    )


@mcp.tool()
def run_schedule(schedule_id: str) -> dict[str, Any]:
    """Run a scheduled task immediately."""
    return _mcp_facade_attr("_request", _request)("POST", f"/schedules/{schedule_id}/run")


@mcp.tool()
def list_tags() -> list[dict[str, Any]]:
    """List every tag with the number of profiles using it."""
    return _mcp_facade_attr("_request", _request)("GET", "/tags")


@mcp.tool()
def stats() -> dict[str, Any]:
    """Counts for profiles, running sessions, today's launches and proxy health."""
    return _mcp_facade_attr("_request", _request)("GET", "/stats")


@mcp.tool()
def list_groups() -> list[dict[str, Any]]:
    """List profile groups."""
    return _mcp_facade_attr("_request", _request)("GET", "/groups")


@mcp.tool()
def create_group(name: str) -> dict[str, Any]:
    """Create a profile group."""
    return _mcp_facade_attr("_request", _request)("POST", "/groups", json={"name": name})


@mcp.tool()
def batch_profiles(
    action: str,
    ids: list[str],
    group_id: str | None = None,
    tags: list[str] | None = None,
) -> dict[str, Any]:
    """Batch action: launch, stop, trash, delete, move or tag."""
    return _mcp_facade_attr("_request", _request)(
        "POST",
        "/profiles/batch",
        json={"action": action, "ids": ids, "group_id": group_id, "tags": tags},
    )


@mcp.tool()
def engine_info() -> dict[str, Any]:
    """Installed Moltskin Chromium builds and C++ kernel capabilities."""
    return _mcp_facade_attr("_request", _request)("GET", "/engine")

