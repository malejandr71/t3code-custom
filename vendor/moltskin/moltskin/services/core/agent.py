"""Multi-window DeepSeek Central Control Agent — thin backward-compatible facade.

Implementation is split across:
- ``agent_context``: scoped system prompts, per-window memory injection, turn compaction
- ``agent_stream``: OpenAI-compatible & Anthropic streaming + transient overload retry
- ``agent_sop``: post-turn non-blocking per-window SOP auto-distiller
- ``agent_session``: stateful multi-turn sessions, thread persistence, takeover & confirmation
- ``agent_executor``: concurrent tool waves, approval gates & cursor pre-positioning
"""

from __future__ import annotations

import httpx  # noqa: F401

from . import (  # noqa: F401
    agent_vision,
    cdp,
    db,
    live_view,
)
from .agent_context import (  # noqa: F401
    BASE_SYSTEM_PROMPT,
    _sanitize_tool_call_history,
    _trim_messages_preserving_turns,
    build_scoped_llm_messages,
)
from .agent_executor import _AgentExecutorMixin  # noqa: F401
from .agent_memory import (  # noqa: F401
    _GENERIC_GREETINGS,
    _advance_window_sop,
    _clean_auto_title,
    _clean_markdown_snippet,
    _local_hhmm,
    _ordered_profiles_with_seq,
    _profile_brief,
    _profile_rows,
    _strip_dir,
    _summarize_thread_row,
    clear_window_memory,
    delete_agent_thread,
    get_agent_thread,
    get_window_memory,
    infer_platforms_from_signals,
    list_agent_threads,
    list_window_memories,
    normalize_platform_alias,
    probe_running_tabs_for_rows,
    update_agent_thread,
    upsert_window_memory,
)
from .agent_providers import (  # noqa: F401
    AGENT_INPUT_MODES,
    AGENT_MODES,
    AGENT_PROVIDERS,
    DEEPSEEK_BASE_URL,
    DEEPSEEK_MODELS,
    PROVIDER_PRESETS,
    SETTING_API_KEY,
    SETTING_INPUT_MODE,
    SETTING_MODE,
    SETTING_MODEL,
    SETTING_PROVIDER,
    SETTING_PROVIDER_VAULT,
    AgentError,
    _anthropic_messages_url,
    _candidate_models_urls,
    _candidate_openai_chat_urls,
    _decrypt_safe,
    _extract_models_from_payload,
    _load_decrypted_api_key,
    _load_provider_api_key,
    _load_provider_vault,
    _mask_secret,
    _openai_chat_url,
    _provider_models_with_custom,
    _should_trust_env,
    clear_provider_config,
    create_custom_provider,
    delete_custom_provider,
    duplicate_provider,
    fetch_provider_models,
    get_agent_config,
    parse_provider_paste,
    quick_import_provider,
    resolve_model_target,
    speedtest_providers,
    test_deepseek_connection,
    transcribe_audio_base64,
    update_agent_config,
)
from .agent_session import AgentSession, PendingConfirmation, _AgentSessionMixin, _sse  # noqa: F401
from .agent_sop import (  # noqa: F401
    SOP_COOLDOWN_RUNS,
    SOP_COOLDOWN_SECONDS,
    SOP_DISTILL_SYSTEM_PROMPT,
    SOP_MIN_RPA_STEPS,
    _ACTIVE_SOP_DISTILL_PIDS,
    _SOP_DISTILL_LOCK,
    _sop_cooldown_elapsed,
    distill_window_sop_via_llm,
    extract_turn_rpa_traces,
    maybe_schedule_post_turn_sop_distill,
)
from .agent_stream import (  # noqa: F401
    _PERMANENT_ERR_TOKENS,
    _TRANSIENT_ERR_TOKENS,
    _TRANSIENT_RETRY_DELAYS,
    _build_anthropic_request_payload,
    _coerce_text_content,
    _extract_api_error_message,
    _is_transient_upstream_error,
    _omits_sampling_temperature,
    _stream_anthropic_messages,
    _to_anthropic_user_blocks,
    stream_deepseek_completion,
)
from .agent_tools import (  # noqa: F401
    DEFAULT_SCRAPE_WINDOW_NAME,
    SETTING_SCRAPE_WINDOW,
    _PUBLISH_HINT_RE,
    _apply_autofill_overrides,
    _apply_draft_overrides,
    _capture_preview_jpeg,
    _extract_editable_drafts,
    _extract_target_profile_ids,
    _filter_calls_by_selected_profiles,
    _find_scrape_window,
    _is_high_impact_or_publish,
    _needs_confirmation,
    _running_profile_dir,
    _scrape_allowed_window,
    _scrape_gate_cards,
    _scrape_needs_window_choice,
    _scrape_result,
    _scrape_window_all,
    _scrape_window_candidates,
    _summarize_gate_chip,
    _tool_run_scrape,
    _tool_search_scrape_endpoints,
    describe_tool_call,
    execute_agent_tool,
    is_local_llm_url,
    redact_pii_for_cloud_llm,
)
from .agent_tools_schema import (  # noqa: F401
    _MAX_SNAPSHOT_WINDOWS,
    _SNAPSHOT_READ_PARAMETERS,
    AGENT_TOOLS,
    READ_ONLY_TOOLS,
    get_active_agent_tools,
)
from .agent_usage import (  # noqa: F401
    _ensure_token_usage_table,
    _estimate_tokens,
    _recent_utc_dates,
    get_token_usage_summary,
    record_token_usage,
    reset_token_usage,
)


class AgentOrchestrator(_AgentSessionMixin, _AgentExecutorMixin):
    """Manages multi-window Side Agent conversations, per-window context, and interactive cards."""


orchestrator = AgentOrchestrator()
