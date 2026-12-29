"""Moltskin MCP server — thin backward-compatible facade.

Start the Moltskin desktop app or HTTP service first, then point your MCP client
(Claude Code, OpenAI Codex, Claude Desktop, Cursor, etc.) at:

    /path/to/Moltskin/.venv/bin/python /path/to/Moltskin/moltskin/services/core/mcp_server.py
"""

from __future__ import annotations

from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import httpx  # noqa: E402, F401
from moltskin.services.core._mcp.refs import (  # noqa: E402, F401
    _MCP_LAST_TARGET,
    _MCP_REFS,
    _REF_AT_RE,
    _REF_LOCK,
    _format_compact_snapshot,
    _remember_mcp_snapshot,
    _resolve_mcp_selector,
)
from moltskin.services.core._mcp.tools_infra import (  # noqa: E402, F401
    align_profile_proxy,
    assign_profile_proxy,
    batch_profiles,
    check_proxy,
    copy_cookies,
    create_group,
    create_proxy,
    create_schedule,
    engine_info,
    get_cookies,
    get_direct_ip,
    list_extensions,
    list_groups,
    list_proxies,
    list_schedules,
    list_tags,
    parse_proxy_text,
    run_schedule,
    set_cookies,
    set_profile_extensions,
    stats,
    test_proxy,
)
from moltskin.services.core._mcp.tools_pages import (  # noqa: E402, F401
    _mcp_input_payload,
    activate_page,
    capture_network_json,
    click_page,
    close_page,
    download_click,
    drag_page,
    evaluate_page,
    fill_page,
    get_cdp_endpoint,
    get_default_browser,
    handle_dialog,
    hover_page,
    list_pages,
    move_mouse,
    navigate_history,
    navigate_page,
    new_page,
    open_or_reuse_tab,
    press_key,
    run_browser_steps,
    screenshot_page,
    scroll_page,
    snapshot_page,
    wait_for_page,
)
from moltskin.services.core._mcp.tools_profiles import (  # noqa: E402, F401
    _PROFILE_SUMMARY_KEYS,
    create_profile,
    get_profile,
    launch_profile,
    list_profiles,
    profile_status,
    reset_fingerprint,
    run_self_test,
    stop_profile,
    sync_profile_state,
    trash_profile,
    update_profile,
    verify_profile,
)
from moltskin.services.core._mcp.tools_social import (  # noqa: E402, F401
    _FileByteStream,
    _stage_local_or_remote_media,
    _upload_local_media_stream,
    arrange_windows,
    autofill_profile_login,
    batch_schedule_social_posts,
    broadcast_windows,
    fanout_social_post,
    get_profile_totp,
    list_social_calendar,
    manage_bookmarks,
    paste_as_human,
    run_social_calendar_task,
    schedule_social_post,
    stage_social_media,
    upload_file_to_page,
    warmup_profile,
)
from moltskin.services.core._mcp.toolsets import (  # noqa: E402, F401
    _MCP_CORE_TOOLSET,
    _MCP_SAFE_TOOLSET,
    apply_toolset_filter,
    main,
    register_plugin_mcp_tools,
)
from moltskin.services.core._mcp.transport import (  # noqa: E402, F401
    _AUTO_START_DAEMON,
    _CACHED_CONN,
    _CONN_LOCK,
    _DEFAULT_PROFILE_CACHE,
    _DESTRUCTIVE,
    _HTTP_CLIENT,
    _HTTP_CLIENT_KEY,
    _LOOPBACK_HOSTS,
    _RO,
    _RO_NET,
    _WRITE,
    _WRITE_LOCAL,
    Image,
    MCPServer,
    ToolAnnotations,
    ToolError,
    _api_url,
    _caller_agent_name,
    _error_recovery_hint,
    _get_cached_connection,
    _get_http_client,
    _invalidate_connection_cache,
    _is_loopback_http,
    _probe_live_service,
    _request,
    _request_for_profile,
    _request_resolved_profile,
    _resolve_connection,
    _resolve_profile_id,
    _token,
    _try_auto_start_daemon,
    mcp,
)

if __name__ == "__main__":
    main()
