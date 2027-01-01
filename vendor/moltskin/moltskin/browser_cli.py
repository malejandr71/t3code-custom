"""Code-driven CLI & batch runtime for external AI agents (Claude Code, Codex, Antigravity, Cursor).

Thin backward-compatible facade re-exporting symbols from ``moltskin._browser_cli``.
"""

from __future__ import annotations

import os  # noqa: F401
from pathlib import Path  # noqa: F401
import shutil  # noqa: F401
import sys  # noqa: F401
import time  # noqa: F401

from moltskin.client import MoltskinClient, MoltskinError, detect_caller_agent  # noqa: F401
from moltskin.input_mode import (  # noqa: F401
    InputMode,
    normalize_input_mode,
    parse_request_input_mode,
    resolve_input_mode,
)

from ._browser_cli.commands import (  # noqa: F401
    _cmd_arrange,
    _cmd_autofill,
    _cmd_broadcast,
    _cmd_install_mcp,
    _cmd_install_skills,
    _cmd_open,
    _cmd_paste_human,
    _cmd_profiles,
    _cmd_run,
    _cmd_site,
    _cmd_social,
    _cmd_status,
    _cmd_totp,
    _cmd_warmup,
    _mint_cli_mcp_tokens,
    _resolve_cli_input_mode,
    _scopes_for_mcp_toolset,
    main,
)
from ._browser_cli.installer import (  # noqa: F401
    AGENT_META,
    _build_mcp_server_entry,
    _cmd_skill,
    _ensure_bin_dir_on_user_path,
    _extra_skill_targets,
    _find_python_executable,
    _inspect_mcp_config,
    _is_mcp_configured,
    _link_or_copy_skill,
    _mcp_bin_path,
    _mcp_command_preview,
    _normalize_mcp_toolset,
    _resolve_skill_source_dir,
    _skill_bin_path,
    _write_cli_wrapper,
    default_mcp_config_paths,
    default_skill_targets,
    detect_agent_skills,
    install_mcp_configs,
    install_skills,
    render_skill_guide,
    resolve_mcp_target_agents,
    sync_installed_skills_on_startup,
    uninstall_skills,
)
from ._browser_cli.profiles import (  # noqa: F401
    _available_profiles_hint,
    _call_social_calendar,
    _compute_serial_map,
    _display_width,
    _fetch_profiles_page,
    _filter_profile_summaries,
    _find_profile_by_ref,
    _format_profile_summary,
    _format_social_calendar_table,
    _is_transient_error,
    _list_all_full_profiles,
    _pad_cell,
    _read_text_arg,
    _resolve_profile_id,
    _resolve_profile_ids,
    _split_csv_args,
)
from ._browser_cli.runner import (  # noqa: F401
    _notify_desktop,
    _step_input_override,
    execute_steps,
    run_script,
)
from ._browser_cli.schema import (  # noqa: F401
    API_SCHEMA,
    ROOT,
    SKILL_SOURCE_DIR,
    BrowserCLIError,
    _CLI_DRAFT_SAFE_RE,
    _CLI_PUBLISH_HINT_RE,
    _PACKAGED_SKILL_DIR,
    _PERSONAL_BROWSER_ALIASES,
    _REF_RE,
    _SERIAL_REF_RE,
    _TRANSIENT_CODES,
    _TRANSIENT_HTTP_STATUSES,
    _is_cli_publish_hint,
    format_api_help,
)
from ._browser_cli.session_social import MoltskinBrowserSession  # noqa: F401
from ._browser_cli.tabs_refs import (  # noqa: F401
    _RefCacheStore,
    _choose_tab,
    _default_ref_store_path,
    _normalize_url_match,
    _same_tab_url,
)

if __name__ == "__main__":
    raise SystemExit(main())
