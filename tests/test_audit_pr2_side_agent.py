"""Regression tests for PR 2 Side Agent, approval gates, and provider fixes."""

from __future__ import annotations

import pytest

from moltskin.services.core import agent, agent_providers, db
from moltskin.services.core.agent_tools import execute_agent_tool, gates, page_tools


def test_plugin_agent_tool_data_normalized_to_result(monkeypatch):
    from moltskin.services.core import extensions_loader

    monkeypatch.setattr(
        extensions_loader,
        "resolve_agent_tool_handler",
        lambda name: (lambda args: {"summary": "ok", "data": {"count": 3}}) if name == "demo_plugin_tool" else None,
    )
    out = execute_agent_tool("demo_plugin_tool", {})
    assert out["result"] == {"count": 3}
    assert out["summary"] == "ok"


def test_approval_gates_block_autofill_submit_batch_autofill_calendar_run_now_and_upload():
    # 1. autofill_login(submit=True) must require "publish" even when profile already approved
    assert gates._needs_confirmation("confirm_account", "autofill_login", {"profile_id": "pf_1", "submit": True}, {"pf_1"}) == "publish"
    assert gates._needs_confirmation("confirm_publish", "autofill_login", {"profile_id": "pf_1", "submit": True}, {"pf_1"}) == "publish"

    # 2. batch_dispatch_windows with autofill or Enter/Ctrl+Enter must require "publish"
    assert gates._needs_confirmation(
        "confirm_publish",
        "batch_dispatch_windows",
        {"tasks": [{"profile_id": "pf_1", "autofill": True}]},
        {"pf_1"},
    ) == "publish"
    assert gates._needs_confirmation(
        "confirm_publish",
        "batch_dispatch_windows",
        {"tasks": [{"profile_id": "pf_1", "key": "Control+Enter"}]},
        {"pf_1"},
    ) == "publish"

    # 3. manage_calendar_post(run_now) & upload_file require "publish"
    assert gates._needs_confirmation("confirm_publish", "manage_calendar_post", {"action": "run_now", "task_id": "t1"}, set()) == "publish"
    assert gates._needs_confirmation("confirm_publish", "upload_file", {"profile_id": "pf_1", "file_paths": ["/tmp/x"]}, set()) == "publish"


def test_upload_file_blocks_arbitrary_host_paths(data_dir, tmp_path, monkeypatch):
    secret = tmp_path / "id_rsa"
    secret.write_text("PRIVATE KEY", encoding="utf-8")
    monkeypatch.setattr(agent, "_running_profile_dir", lambda pid: tmp_path)
    with pytest.raises(agent_providers.AgentError, match="安全拦截"):
        page_tools._tool_upload_file({"profile_id": "pf_1", "file_paths": [str(secret)]})


def test_provider_local_url_and_no_cross_provider_key_leak(data_dir):
    db.init_db()
    assert agent_providers._is_local_url("http://127.0.0.1:11434/v1") is True
    assert agent_providers._is_local_url("http://localhost:8000/v1") is True
    assert agent_providers._is_local_url("https://localhost.evil.com/v1") is False
    assert agent_providers._is_local_url("https://evil.com/?u=//127.0.0.1") is False

    # fallback_api_key for active provider must NOT bleed into another provider
    resolved = agent_providers.resolve_model_target(
        provider_override="openai",
        fallback_api_key="sk-active-provider-secret",
    )
    assert resolved["provider"] == "openai"
    assert resolved["api_key"] != "sk-active-provider-secret"


def test_local_only_blocks_cloud_whisper_transcription(data_dir):
    db.init_db()
    db.set_setting("agent_local_only", True)
    import base64

    fake_audio = base64.b64encode(b"0" * 512).decode("ascii")
    with pytest.raises(agent_providers.AgentError, match="仅本地模型"):
        agent_providers.transcribe_audio_base64(fake_audio)


def test_trim_messages_preserving_turns_keeps_leading_user_on_mega_turn():
    msgs = [{"role": "user", "content": "start"}]
    for i in range(70):
        msgs.append({"role": "assistant", "content": f"step {i}"})
    trimmed = agent._trim_messages_preserving_turns(msgs, limit=60)
    assert trimmed[0]["role"] == "user"
    assert trimmed[0]["content"] == "start"
    assert len(trimmed) == 60
