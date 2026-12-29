"""Regression tests for the 9 Agent Control Panel & Live Window Control upgrades."""

from __future__ import annotations

import json
from pathlib import Path
import threading
from types import SimpleNamespace
from typing import Any

from fastapi.testclient import TestClient
import pytest

from moltskin.services.core import (
    agent as side_agent,
    db,
    live_view,
    main,
    security,
)
from moltskin.services.core.agent_tools import gates, profiles_tools

ROOT = Path(__file__).resolve().parents[1]


def _collect_sse(gen) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for chunk in gen:
        for block in str(chunk).split("\n\n"):
            line = block.strip()
            if line.startswith("data:"):
                out.append(json.loads(line[5:].strip()))
    return out


@pytest.fixture(autouse=True)
def _isolated_db(data_dir):
    db.init_db()
    return data_dir


@pytest.fixture
def api(builtin_plugins):
    with TestClient(
        main.app,
        headers={"Authorization": f"Bearer {security.get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client


# ---------------------------------------------------------------------------
# 1. AI-initiated Human Takeover (`request_human_takeover`)
# ---------------------------------------------------------------------------


def test_request_human_takeover_always_gates_even_in_solo_mode():
    kind_solo = gates._needs_confirmation(
        "auto",
        "request_human_takeover",
        {"profile_id": "p1", "reason": "需要滑块验证码"},
        {"p1"},
    )
    assert kind_solo == "takeover"

    title, detail, _prof = gates.describe_tool_call(
        "request_human_takeover",
        {"profile_id": "p1", "reason": "扫码登录", "instructions": "请使用手机扫码"},
    )
    assert "人工接管" in title
    assert "扫码登录" in detail


def test_request_human_takeover_pauses_and_resumes_with_user_note(monkeypatch):
    orch = side_agent.AgentOrchestrator()
    sess = orch.get_or_create_session()
    sess.messages.append({"role": "user", "content": "帮我登录这个号"})

    monkeypatch.setattr(
        side_agent,
        "resolve_model_target",
        lambda model, fallback_api_key="": {
            "provider": "deepseek",
            "provider_name": "DeepSeek",
            "model": "deepseek-chat",
            "api_key": "sk-test",
            "base_url": "http://127.0.0.1:9999/v1",
        },
    )
    monkeypatch.setattr(orch, "_persist_session", lambda *a, **kw: None)

    calls_seen: list[list[dict[str, Any]]] = []

    def _fake_completion(messages, *, model, api_key, cancel_event=None):
        calls_seen.append([dict(m) for m in messages])
        if len(calls_seen) == 1:
            yield {
                "type": "_assistant_done",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "call_tk_1",
                            "type": "function",
                            "function": {
                                "name": "request_human_takeover",
                                "arguments": json.dumps(
                                    {
                                        "profile_id": "p-qr",
                                        "reason": "遇到微信扫码登录",
                                        "instructions": "请在接管大屏扫码后交还 AI",
                                    },
                                    ensure_ascii=False,
                                ),
                            },
                        }
                    ],
                },
            }
        else:
            yield {"type": "text", "delta": "已收到你的处理结果，继续完成后续操作。"}
            yield {
                "type": "_assistant_done",
                "message": {"role": "assistant", "content": "已收到你的处理结果，继续完成后续操作。"},
            }

    events1 = _collect_sse(
        orch._drive_loop(
            sess,
            mode="auto",
            model="deepseek-chat",
            api_key="sk-test",
            completion_fn=_fake_completion,
        )
    )
    cfm_evs = [e for e in events1 if e.get("type") == "confirm_required"]
    assert len(cfm_evs) == 1
    cfm = cfm_evs[0]
    assert cfm["confirm_kind"] == "takeover"
    assert cfm["reason"] == "遇到微信扫码登录"
    assert "扫码" in cfm["instructions"]
    assert sess.pending is not None
    assert sess.pending.confirm_kind == "takeover"
    assert any(e.get("type") == "done" and e.get("awaiting_confirm") is True for e in events1)

    # Hand back to AI with user note
    events2 = _collect_sse(
        orch.stream_confirmation(
            session_id=sess.session_id,
            confirm_id=cfm["confirm_id"],
            approved=True,
            reject_note="已扫码并进入首页",
            completion_fn=_fake_completion,
        )
    )
    assert any(e.get("type") == "confirm_resolved" and e.get("approved") is True for e in events2)
    assert any(e.get("type") == "text" and "继续完成" in e.get("delta", "") for e in events2)
    assert sess.pending is None
    assert len(calls_seen) == 2
    tool_msgs = [m for m in calls_seen[1] if m.get("role") == "tool" and m.get("tool_call_id") == "call_tk_1"]
    assert len(tool_msgs) == 1
    assert "已扫码并进入首页" in tool_msgs[0]["content"]


# ---------------------------------------------------------------------------
# 2. User-initiated mid-turn Pause for Takeover + /api/v1/agent/takeover
# ---------------------------------------------------------------------------


def test_user_pause_for_takeover_closes_unanswered_tool_calls_and_resumes(monkeypatch):
    orch = side_agent.AgentOrchestrator()
    sess = orch.get_or_create_session()
    sess.messages.append({"role": "user", "content": "打开网页并点击按钮"})

    monkeypatch.setattr(
        side_agent,
        "resolve_model_target",
        lambda model, fallback_api_key="": {
            "provider": "deepseek",
            "provider_name": "DeepSeek",
            "model": "deepseek-chat",
            "api_key": "sk-test",
            "base_url": "http://127.0.0.1:9999/v1",
        },
    )
    monkeypatch.setattr(orch, "_persist_session", lambda *a, **kw: None)

    executed_tools: list[str] = []
    llm_rounds = 0

    def _fake_exec(tool_name, args, **kw):
        executed_tools.append(tool_name)
        # Simulate user clicking "接管" during the very first tool call
        if tool_name == "navigate_page":
            orch.pause_for_takeover(sess.session_id, profile_id="p-live", reason="用户主动接管该窗口")
        return {"ok": True, "summary": f"ran {tool_name}", "result": {"ok": True}}

    monkeypatch.setattr(side_agent, "execute_agent_tool", _fake_exec)

    def _fake_completion(messages, *, model, api_key, cancel_event=None):
        nonlocal llm_rounds
        llm_rounds += 1
        if llm_rounds == 1:
            yield {
                "type": "_assistant_done",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "c1",
                            "type": "function",
                            "function": {"name": "navigate_page", "arguments": '{"profile_id":"p-live","url":"https://example.com"}'},
                        },
                        {
                            "id": "c2",
                            "type": "function",
                            "function": {"name": "click_element", "arguments": '{"profile_id":"p-live","selector":"#btn"}'},
                        },
                    ],
                },
            }
        else:
            # Verify EVERY tool_call_id from assistant message has a matching tool response!
            tool_ids = {m["tool_call_id"] for m in messages if m.get("role") == "tool"}
            assert {"c1", "c2"}.issubset(tool_ids)
            yield {"type": "text", "delta": "接管结束，已恢复执行。"}
            yield {
                "type": "_assistant_done",
                "message": {"role": "assistant", "content": "接管结束，已恢复执行。"},
            }

    with sess.turn_lock:
        events = _collect_sse(
            orch._drive_loop(
                sess,
                mode="auto",
                model="deepseek-chat",
                api_key="sk-test",
                completion_fn=_fake_completion,
            )
        )
    # Second tool MUST NOT have executed because user triggered takeover during tool 1!
    assert executed_tools == ["navigate_page"]
    cfm_evs = [e for e in events if e.get("type") == "confirm_required"]
    assert len(cfm_evs) == 1
    assert cfm_evs[0]["confirm_kind"] == "takeover"
    assert sess.pending is not None

    # Resume after human finishes
    resumed = _collect_sse(
        orch.stream_confirmation(
            session_id=sess.session_id,
            confirm_id=cfm_evs[0]["confirm_id"],
            approved=True,
            reject_note="我点完了",
            completion_fn=_fake_completion,
        )
    )
    assert any(e.get("type") == "text" and "已恢复执行" in e.get("delta", "") for e in resumed)


def test_agent_takeover_http_endpoint(api):
    # Idle session returns paused=False safely
    resp = api.post("/api/v1/agent/takeover", json={"session_id": "nonexistent", "profile_id": "p1"})
    assert resp.status_code == 200
    assert resp.json()["data"]["paused"] is False

    # Active session returns paused=True and sets session pause_event
    sess = side_agent.orchestrator.get_or_create_session()
    sess.cancel_event = threading.Event()
    sess.pause_event = threading.Event()
    # Acquire turn_lock in background or simulate active turn by testing pause_for_takeover
    got = threading.Event()
    release = threading.Event()

    def _hold_turn():
        with sess.turn_lock:
            got.set()
            release.wait(timeout=3.0)

    t = threading.Thread(target=_hold_turn, daemon=True)
    t.start()
    assert got.wait(timeout=2.0)
    try:
        resp2 = api.post(
            "/api/v1/agent/takeover",
            json={"session_id": sess.session_id, "profile_id": "p1", "reason": "手填验证码"},
        )
        assert resp2.status_code == 200
        assert resp2.json()["data"]["paused"] is True
        assert sess.pause_event.is_set()
        assert sess.paused_profile_id == "p1"
    finally:
        release.set()
        t.join(timeout=2.0)
        sess.pause_event.clear()


# ---------------------------------------------------------------------------
# 3. `batch_dispatch_windows` honors `_cancel_event`
# ---------------------------------------------------------------------------


def test_batch_dispatch_windows_stops_on_cancel_event(monkeypatch):
    cancel_ev = threading.Event()
    cancel_ev.set()

    launch_calls = 0

    def _never_launch(*a, **kw):
        nonlocal launch_calls
        launch_calls += 1
        return {"ok": True}

    monkeypatch.setattr(profiles_tools.launcher, "launch", _never_launch)
    monkeypatch.setattr(profiles_tools.launcher, "activate_panel_window_fast", lambda: None)
    monkeypatch.setattr(
        side_agent,
        "_profile_brief",
        lambda pid: {"id": pid, "name": f"Win {pid}", "seq": 1, "status": "stopped"},
    )

    res = profiles_tools._tool_batch_dispatch_windows(
        {
            "tasks": [
                {"profile_id": "p1", "url": "https://example.com"},
                {"profile_id": "p2", "url": "https://example.org"},
            ],
            "_cancel_event": cancel_ev,
        }
    )
    assert launch_calls == 0
    assert res["result"]["ok"] == 0
    items = res["result"]["results"]
    assert len(items) == 2
    assert all(it.get("cancelled") is True and ("停止" in (it.get("error") or "") or "接管" in (it.get("error") or "")) for it in items)


# ---------------------------------------------------------------------------
# 4. Live Viewport & Monitor Target Auto-Follow (`sync_active_target`)
# ---------------------------------------------------------------------------


def test_live_manager_sync_active_target_switches_relay():
    mgr = live_view.LiveViewportManager()
    fake_relay = SimpleNamespace(is_alive=True, target_id="tab-old", _pending_switch_target=None)
    mgr._relays["p-sync"] = fake_relay

    mgr.sync_active_target("p-sync", "tab-new")
    assert fake_relay._pending_switch_target == "tab-new"

    # Same target_id does not trigger redundant switch
    fake_relay.target_id = "tab-new"
    fake_relay._pending_switch_target = None
    mgr.sync_active_target("p-sync", "tab-new")
    assert fake_relay._pending_switch_target is None

    # Unknown profile returns safely without raising
    mgr.sync_active_target("p-missing", "tab-x")


# ---------------------------------------------------------------------------
# 5. Step Metadata (`round`, `max_rounds`, sanitized `args_preview`, `error_detail`)
# ---------------------------------------------------------------------------


def test_safe_args_preview_redacts_secrets_and_step_events_emit_round_and_error(monkeypatch):
    preview = side_agent.AgentOrchestrator._safe_args_preview(
        {
            "profile_id": "p1",
            "url": "https://example.com/login",
            "password": "super-secret-password",
            "user_password": "compound-secret-password",
            "api_key": "sk-live-123456",
            "token": "tok-abc",
            "auth_token": "tok-xyz",
            "long_text": "x" * 300,
        }
    )
    assert "password" not in preview
    assert "api_key" not in preview
    assert "token" not in preview
    assert preview["user_password"] == "***"
    assert preview["auth_token"] == "***"
    assert preview["url"] == "https://example.com/login"
    assert len(preview["long_text"]) <= 220

    orch = side_agent.AgentOrchestrator()
    sess = orch.get_or_create_session()
    sess.messages.append({"role": "user", "content": "点击一个不存在的元素"})

    monkeypatch.setattr(
        side_agent,
        "resolve_model_target",
        lambda model, fallback_api_key="": {
            "provider": "deepseek",
            "provider_name": "DeepSeek",
            "model": "deepseek-chat",
            "api_key": "sk-test",
            "base_url": "http://127.0.0.1:9999/v1",
        },
    )
    monkeypatch.setattr(orch, "_persist_session", lambda *a, **kw: None)
    def _raise_missing(*a, **kw):
        raise RuntimeError("Element #missing not found in DOM")

    monkeypatch.setattr(side_agent, "execute_agent_tool", _raise_missing)

    round_i = 0

    def _fake_completion(messages, *, model, api_key, cancel_event=None):
        nonlocal round_i
        round_i += 1
        if round_i == 1:
            yield {
                "type": "_assistant_done",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "call_err_1",
                            "type": "function",
                            "function": {"name": "click_element", "arguments": '{"profile_id":"p1","selector":"#missing"}'},
                        }
                    ],
                },
            }
        else:
            yield {"type": "text", "delta": "未找到元素。"}
            yield {"type": "_assistant_done", "message": {"role": "assistant", "content": "未找到元素。"}}

    with sess.turn_lock:
        events = _collect_sse(
            orch._drive_loop(
                sess,
                mode="auto",
                model="deepseek-chat",
                api_key="sk-test",
                completion_fn=_fake_completion,
            )
        )
    starts = [e for e in events if e.get("type") == "step_start"]
    dones = [e for e in events if e.get("type") == "step_done"]
    assert len(starts) == 1
    assert starts[0]["round"] == 1
    assert starts[0]["max_rounds"] == 20
    assert starts[0]["args_preview"]["selector"] == "#missing"

    assert len(dones) == 1
    assert dones[0]["ok"] is False
    assert "Element #missing not found" in dones[0]["error_detail"]


# ---------------------------------------------------------------------------
# 6. Frontend Contract Checks (Fingerprint-safe Live View, Contain, Focus Mode, Queue)
# ---------------------------------------------------------------------------


def test_frontend_window_control_v2_contracts():
    live_js = (ROOT / "web/js/live-view.js").read_text("utf-8")
    assert "body: JSON.stringify({ width: 0, height: 0 })" in live_js
    assert "new ResizeObserver" not in live_js
    assert 'api("/agent/takeover"' in live_js
    assert "_resumeAgentTakeover" in live_js
    assert "navigator.clipboard.readText" in live_js
    assert 'document.addEventListener("paste"' in live_js

    mon_js = (ROOT / "web/js/agent-monitor.js").read_text("utf-8")
    assert "_stagePercentForContain" in mon_js
    assert "_stagePercentForCover" not in mon_js
    assert "keepMeta: true" in mon_js
    assert '"已暂停"' in mon_js
    assert "mon-extra-pill" in mon_js
    assert "_renderSingleMonitorUrlBar" in mon_js
    assert "recallRunningWindowsToMonitor" in mon_js

    dock_html = (ROOT / "web/partials/agent-dock.html").read_text("utf-8")
    for elem_id in ("agentShowMonitorBtn", "agentFocusBtn", "agentMonitorUrlBar", "agentQueueBar"):
        assert f'id="{elem_id}"' in dock_html

    agent_css = (ROOT / "web/styles/agent.css").read_text("utf-8")
    assert "object-fit: contain;" in agent_css
    assert ".shell:has(#agentDock.open.focus)" in agent_css
    assert ".agent-dock.open.focus:has(#agentLiveMonitor:not([hidden]))" in agent_css
    assert ".agent-confirm-card.takeover" in agent_css
    assert ".live-ai-dock.is-paused" in agent_css
    assert ".agent-queue-bar" in agent_css
    assert ".agent-step-detail-pre" in agent_css

    cards_js = (ROOT / "web/js/agent-cards.js").read_text("utf-8")
    assert 'kind === "takeover"' in cards_js
    assert "window._resumeAgentTakeover" in cards_js

    hist_js = (ROOT / "web/js/agent-history.js").read_text("utf-8")
    assert "moltskin.agentWidth" in hist_js
    assert "setAgentFocusMode" in hist_js

    agent_js = (ROOT / "web/js/agent.js").read_text("utf-8")
    assert "renderAgentQueueBar" in agent_js
    assert "_attachStepDetailDrawer" in agent_js
    assert "agentState.queuedPrompt" in agent_js

    core_js = (ROOT / "web/js/core.js").read_text("utf-8")
    assert "window.setAgentFocusMode" in core_js
