"""Plugin MCP tool registration, toolset filtering (`safe`/`core`/`full`), and CLI entrypoint."""

from __future__ import annotations

import argparse
import os
from typing import Any

from .transport import _mcp_facade_attr, _request, mcp


def register_plugin_mcp_tools(
    server: Any | None = None,
    request_fn: Any | None = None,
    *,
    query_remote: bool = True,
) -> list[str]:
    """Dynamically register MCP tools declared by currently enabled Moltskin plugins."""
    target_server = server if server is not None else mcp
    req_callable = request_fn if request_fn is not None else _mcp_facade_attr("_request", _request)
    registered: set[str] = getattr(target_server, "_moltskin_plugin_mcp_ids", set())
    if not hasattr(target_server, "_moltskin_plugin_mcp_ids"):
        setattr(target_server, "_moltskin_plugin_mcp_ids", registered)

    enabled_remote_ids: set[str] | None = None
    if query_remote:
        try:
            status = req_callable("GET", "/plugins")
            if isinstance(status, dict):
                if status.get("disabled_by_env"):
                    return []
                enabled_remote_ids = {
                    str(p.get("id"))
                    for p in (status.get("plugins") or [])
                    if isinstance(p, dict) and p.get("enabled")
                }
        except Exception:  # noqa: BLE001 - fall back to local plugin discovery when daemon isn't up yet
            enabled_remote_ids = None

    try:
        from moltskin.services.core import extensions_loader

        exts = (
            [
                ext
                for pid in enabled_remote_ids
                if (ext := extensions_loader.ensure_extension_loaded(pid)) is not None
            ]
            if enabled_remote_ids is not None
            else list(extensions_loader.discover_extensions())
        )
    except Exception:  # noqa: BLE001
        return []

    added: list[str] = []
    for ext in exts:
        if ext.id in registered or not callable(ext.mcp_register):
            continue
        try:
            ext.mcp_register(target_server, req_callable)
            registered.add(ext.id)
            added.append(ext.id)
        except Exception:  # noqa: BLE001 - faulty plugin must never prevent MCP startup
            continue
    return added


_MCP_SAFE_TOOLSET = frozenset({
    "get_default_browser",
    "list_profiles",
    "get_profile",
    "create_profile",
    "launch_profile",
    "stop_profile",
    "profile_status",
    "list_pages",
    "new_page",
    "open_or_reuse_tab",
    "activate_page",
    "close_page",
    "navigate_page",
    "navigate_history",
    "wait_for_page",
    "snapshot_page",
    "run_browser_steps",
    "click_page",
    "handle_dialog",
    "hover_page",
    "drag_page",
    "scroll_page",
    "fill_page",
    "press_key",
    "upload_file_to_page",
    "download_click",
    "screenshot_page",
    "autofill_profile_login",
    "paste_as_human",
})

_MCP_CORE_TOOLSET = frozenset({
    *_MCP_SAFE_TOOLSET,
    "get_cdp_endpoint",
    "capture_network_json",
    "evaluate_page",
})


def apply_toolset_filter(server: Any, toolset: str = "full") -> None:
    """Trim exposed MCP tools to `safe` (least-privilege, no JS/CDP/network/cookies) or `core` (~32 tools)."""
    mode = (toolset or "full").strip().lower()
    if mode == "safe":
        allowed = _MCP_SAFE_TOOLSET
    elif mode == "core":
        allowed = _MCP_CORE_TOOLSET
    else:
        return
    tm = getattr(server, "_tool_manager", None)
    tools_dict = getattr(tm, "_tools", None)
    if isinstance(tools_dict, dict):
        for name in list(tools_dict.keys()):
            if name not in allowed:
                tools_dict.pop(name, None)


def main(argv: list[str] | None = None) -> None:
    """Console entry point for `moltskin-mcp` (stdio / streamable-http / sse MCP server)."""
    from . import transport as _transport
    parser = argparse.ArgumentParser(
        prog="moltskin-mcp",
        description="Moltskin MCP server for Antigravity, Codex, Claude Code, Cursor & Windsurf.",
    )
    parser.add_argument(
        "--transport",
        default=os.environ.get("MOLTSKIN_MCP_TRANSPORT", "stdio"),
        choices=("stdio", "streamable-http", "sse"),
        help="MCP transport protocol (default: stdio)",
    )
    parser.add_argument(
        "--toolset",
        default=os.environ.get("MOLTSKIN_MCP_TOOLSET", "full"),
        choices=("safe", "core", "full"),
        help="Tool surface: 'safe' (least-privilege browser control), 'core' (+JS/CDP/network), or 'full' (all tools + plugins)",
    )
    parser.add_argument("--host", default="127.0.0.1", help="Bind host for streamable-http/sse transport")
    parser.add_argument("--port", type=int, default=8766, help="Bind port for streamable-http/sse transport")
    parser.add_argument(
        "--auto-start",
        action="store_true",
        help="Automatically start local `moltskin serve` daemon if unreachable on loopback",
    )
    args = parser.parse_args(argv)
    if args.auto_start:
        _transport._AUTO_START_DAEMON = True
    if args.toolset == "full":
        _mcp_facade_attr("register_plugin_mcp_tools", register_plugin_mcp_tools)()
    else:
        _mcp_facade_attr("apply_toolset_filter", apply_toolset_filter)(mcp, args.toolset)
    if args.transport in ("streamable-http", "sse"):
        mcp.run(transport=args.transport, host=args.host, port=int(args.port))
    else:
        mcp.run(transport=args.transport)

