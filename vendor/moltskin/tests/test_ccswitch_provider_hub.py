"""Regression tests for CC-Switch style AI provider switcher, presets, cloning & speed-test telemetry."""

from __future__ import annotations

import httpx
import pytest
from fastapi.testclient import TestClient

from moltskin.services.core import agent as side_agent
from moltskin.services.core import db, main
from moltskin.services.core.security import get_token


@pytest.fixture
def api(data_dir):
    db.init_db()
    with TestClient(
        main.app,
        headers={"Authorization": f"Bearer {get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client


def test_ccswitch_presets_standby_save_instant_switch_duplicate_clear_and_speedtest(api, monkeypatch):
    # 1. Config exposes 18+ presets across official / relay / local categories
    cfg0 = api.get("/api/v1/agent/config").json()["data"]
    presets = cfg0.get("presets") or []
    assert len(presets) >= 16
    cats = {p["category"] for p in presets}
    assert {"official", "relay", "local"} <= cats

    # Configure DeepSeek as primary active channel
    r_ds = api.put(
        "/api/v1/agent/config",
        json={"provider": "deepseek", "api_key": "sk-deepseek-primary-8888abf5", "model": "deepseek-chat"},
    )
    assert r_ds.status_code == 200
    assert r_ds.json()["data"]["provider"] == "deepseek"

    # 2. Add SiliconFlow & Claude Code Anthropic Relay from presets WITHOUT hijacking active provider
    r_sf = api.post(
        "/api/v1/agent/providers",
        json={"preset_id": "siliconflow", "activate": False, "api_key": "sk-sf-standby-12345678"},
    )
    assert r_sf.status_code == 200, r_sf.text
    sf_id = r_sf.json()["data"]["id"]
    sf_prov = r_sf.json()["data"]["provider"]
    assert sf_prov["name"] == "SiliconFlow (硅基流动)"
    assert sf_prov["badge"] == "SF"
    assert sf_prov["category"] == "relay"
    assert sf_prov["protocol"] == "openai"
    assert sf_prov["base_url"] == "https://api.siliconflow.cn/v1"
    assert sf_prov["has_api_key"] is True
    # Active provider remains DeepSeek
    assert r_sf.json()["data"]["config"]["provider"] == "deepseek"

    r_cc = api.post(
        "/api/v1/agent/providers",
        json={"preset_id": "anthropic_relay", "activate": False},
    )
    assert r_cc.status_code == 200, r_cc.text
    cc_id = r_cc.json()["data"]["id"]
    cc_prov = r_cc.json()["data"]["provider"]
    assert cc_prov["protocol"] == "anthropic"
    assert cc_prov["base_url"] == ""
    assert "claude-relay" in cc_prov["base_url_placeholder"]

    # Local Ollama preset pre-fills local URL and keyless default token
    r_ol = api.post(
        "/api/v1/agent/providers",
        json={"preset_id": "ollama", "activate": False},
    )
    assert r_ol.status_code == 200
    ol_prov = r_ol.json()["data"]["provider"]
    assert ol_prov["is_local"] is True
    assert ol_prov["has_api_key"] is True
    assert ol_prov["base_url"] == "http://127.0.0.1:11434/v1"

    # 3. Standby save (`activate=False`) updates Claude relay URL + key + model while keeping DeepSeek active
    r_save_standby = api.put(
        "/api/v1/agent/config",
        json={
            "provider": cc_id,
            "base_url": "https://cc-relay.example.com/v1",
            "api_key": "sk-ant-ccrelay-99990000",
            "model": "claude-sonnet-4-20250514",
            "activate": False,
        },
    )
    assert r_save_standby.status_code == 200
    assert r_save_standby.json()["data"]["provider"] == "deepseek"
    by_id = {p["id"]: p for p in r_save_standby.json()["data"]["providers"]}
    assert by_id[cc_id]["base_url"] == "https://cc-relay.example.com/v1"
    assert by_id[cc_id]["has_api_key"] is True

    # 4. Speed-test persists latency & failure telemetry per card
    def fake_handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "api.siliconflow.cn":
            return httpx.Response(200, json={"model": "deepseek-ai/DeepSeek-V3", "choices": [{"message": {"content": "ok"}}]})
        if request.url.host == "cc-relay.example.com":
            return httpx.Response(502, json={"error": {"message": "upstream bad gateway"}})
        return httpx.Response(200, json={"model": "deepseek-chat", "choices": [{"message": {"content": "pong"}}]})

    orig_client = httpx.Client
    monkeypatch.setattr(
        side_agent.httpx,
        "Client",
        lambda *a, **kw: orig_client(*a, **{**kw, "transport": httpx.MockTransport(fake_handler)}),
    )

    t_ok = api.post("/api/v1/agent/test", json={"provider": sf_id})
    assert t_ok.status_code == 200, t_ok.text
    t_fail = api.post("/api/v1/agent/test", json={"provider": cc_id})
    assert t_fail.status_code == 422

    cfg_after_test = api.get("/api/v1/agent/config").json()["data"]
    by_id = {p["id"]: p for p in cfg_after_test["providers"]}
    assert by_id[sf_id]["last_test_ok"] is True
    assert isinstance(by_id[sf_id]["last_latency_ms"], int)
    assert by_id[cc_id]["last_test_ok"] is False
    assert "502" in by_id[cc_id]["last_test_error"]

    # Changing base_url clears stale speed-test failure telemetry
    api.put(
        "/api/v1/agent/config",
        json={"provider": cc_id, "base_url": "https://cc-relay-v2.example.com/v1", "activate": False},
    )
    by_id2 = {p["id"]: p for p in api.get("/api/v1/agent/config").json()["data"]["providers"]}
    assert by_id2[cc_id]["last_test_ok"] is None

    # 5. 1-click CC-Switch activation (`activate=True` with no re-submitted credentials)
    r_act = api.put("/api/v1/agent/config", json={"provider": sf_id, "activate": True})
    assert r_act.status_code == 200
    assert r_act.json()["data"]["provider"] == sf_id
    assert r_act.json()["data"]["has_api_key"] is True

    # 6. Duplicate channel clones credentials & protocol cleanly
    r_dup = api.post(f"/api/v1/agent/providers/{sf_id}/duplicate", json={"activate": False})
    assert r_dup.status_code == 200, r_dup.text
    dup_id = r_dup.json()["data"]["id"]
    dup_prov = r_dup.json()["data"]["provider"]
    assert dup_id != sf_id
    assert "副本" in dup_prov["name"]
    assert dup_prov["has_api_key"] is True
    assert dup_prov["base_url"] == "https://api.siliconflow.cn/v1"

    # 7. Clear built-in provider credentials cleanly
    r_clr = api.post("/api/v1/agent/providers/deepseek/clear")
    assert r_clr.status_code == 200
    ds_after = next(p for p in r_clr.json()["data"]["config"]["providers"] if p["id"] == "deepseek")
    assert ds_after["has_api_key"] is False


def test_gpt6_vision_no_temperature_and_transient_relay_overload_retry(api, monkeypatch):
    import json
    import threading
    from moltskin.services.core import agent_vision

    # 1. GPT-5.x / GPT-6.x relay model IDs classify as vision-capable and omit fixed temperature
    for mid in ("gpt-5.6-sol", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-astra"):
        assert agent_vision.model_vision_support("custom", mid) == "yes"
        assert side_agent._omits_sampling_temperature(mid) is True
    assert side_agent._omits_sampling_temperature("codex-auto-review") is True
    assert side_agent._omits_sampling_temperature("gpt-4.1-mini") is False

    # 2. Simulate RightCode SSE transient overload after initial "Thinking..." frame -> auto-retries and succeeds
    monkeypatch.setattr(side_agent, "_TRANSIENT_RETRY_DELAYS", (0.01, 0.02))
    created = api.post(
        "/api/v1/agent/providers",
        json={
            "preset_id": "openai_relay",
            "name": "Relay Pool",
            "base_url": "https://relay-pool.example/v1",
            "api_key": "sk-relay-pool-12345678",
            "model": "gpt-6.2-sol",
            "activate": True,
        },
    ).json()["data"]
    pid = created["id"]

    calls = {"n": 0}
    seen_bodies: list[dict] = []

    def fake_sse_handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        seen_bodies.append(json.loads(request.content.decode("utf-8")))
        if calls["n"] == 1:
            sse_fail = (
                'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Thinking..."}}]}\n\n'
                'data: {"error":{"message":"Upstream is temporarily overloaded; please retry."}}\n\n'
            )
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse_fail)
        sse_ok = (
            'data: {"choices":[{"index":0,"delta":{"content":"重试后成功响应"}}]}\n\n'
            "data: [DONE]\n\n"
        )
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse_ok)

    orig_client = httpx.Client
    monkeypatch.setattr(
        side_agent.httpx,
        "Client",
        lambda *a, **kw: orig_client(*a, **{**kw, "transport": httpx.MockTransport(fake_sse_handler)}),
    )

    evs = list(
        side_agent.stream_deepseek_completion(
            [{"role": "user", "content": "你好"}],
            model=f"{pid}::gpt-6.2-sol",
            api_key="",
            cancel_event=threading.Event(),
        )
    )
    assert calls["n"] == 2
    assert "temperature" not in seen_bodies[-1]
    text_out = "".join(e["delta"] for e in evs if e.get("type") == "text")
    assert text_out == "重试后成功响应"



def test_smart_paste_parse_quick_import_and_batch_speedtest(api, monkeypatch):
    # 1. Parser: generic relay (key + URL with /chat/completions suffix), official host, env-style Claude relay, key-only
    info = side_agent.parse_provider_paste("sk-0123456789abcdef0123456789abcdef\nhttps://relay.example.com/v1/chat/completions")
    assert info["api_key"] == "sk-0123456789abcdef0123456789abcdef"
    assert info["base_url"] == "https://relay.example.com/v1"
    assert info["preset_id"] == "openai_relay" and info["is_generic_relay"] is True
    assert info["protocol"] == "openai"

    ds = side_agent.parse_provider_paste("DeepSeek: https://api.deepseek.com  key: sk-ds11112222333344445555")
    assert ds["preset_id"] == "deepseek" and ds["builtin_id"] == "deepseek"

    cc = side_agent.parse_provider_paste(
        'export ANTHROPIC_BASE_URL="https://cc.example.net/api"\nexport ANTHROPIC_AUTH_TOKEN="cr_abcdef0123456789abcd"'
    )
    assert cc["protocol"] == "anthropic" and cc["preset_id"] == "anthropic_relay"
    assert cc["api_key"] == "cr_abcdef0123456789abcd"

    assert side_agent.parse_provider_paste("sk-ant-api03-abcdefghijklmnop1234")["preset_id"] == "anthropic"
    ol = side_agent.parse_provider_paste("http://127.0.0.1:11434/v1")
    assert ol["preset_id"] == "ollama" and ol["is_local"] is True

    # parse endpoint never echoes the raw key back
    parsed = api.post("/api/v1/agent/providers/parse-paste", json={"text": "sk-abcdefabcdefabcdef1234 https://x.example/v1"})
    assert parsed.status_code == 200 and "api_key" not in parsed.json()["data"]

    # 2. Key-only generic sk- without URL -> 422 asking for Base URL
    bad = api.post("/api/v1/agent/providers/quick-import", json={"text": "sk-abcdefabcdefabcdef1234"})
    assert bad.status_code == 422

    # 3. Quick import a relay: creates custom line named by host, pulls models, picks first *chat* model
    def fake_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "codex-auto-review"}, {"id": "text-embedding-3"}, {"id": "gpt-6.2-sol"}]})
        if request.url.path.endswith("/chat/completions"):
            if request.url.host == "down.example.com":
                return httpx.Response(503, json={"error": {"message": "maintenance"}})
            return httpx.Response(200, json={"model": "gpt-6.2-sol", "choices": [{"message": {"content": "pong"}}]})
        return httpx.Response(404)

    orig_client = httpx.Client
    monkeypatch.setattr(
        side_agent.httpx,
        "Client",
        lambda *a, **kw: orig_client(*a, **{**kw, "transport": httpx.MockTransport(fake_handler)}),
    )
    imp = api.post(
        "/api/v1/agent/providers/quick-import",
        json={"text": "sk-relay00001111222233334444\nhttps://relay.example.com/v1"},
    )
    assert imp.status_code == 200, imp.text
    data = imp.json()["data"]
    assert data["created"] is True and data["fetched_count"] == 3
    assert data["provider"]["name"] == "relay.example.com"
    assert data["provider"]["selected_model"] == "gpt-6.2-sol"
    assert data["activated"] is True  # first usable line becomes active automatically

    # 4. Quick import an official host fills the built-in DeepSeek slot instead of creating a duplicate
    imp_ds = api.post("/api/v1/agent/providers/quick-import", json={"text": "https://api.deepseek.com sk-ds99998888777766665555"})
    assert imp_ds.status_code == 200, imp_ds.text
    assert imp_ds.json()["data"]["id"] == "deepseek" and imp_ds.json()["data"]["created"] is False
    assert imp_ds.json()["data"]["activated"] is False  # does not hijack the already-active relay

    down = api.post(
        "/api/v1/agent/providers",
        json={"name": "Down", "base_url": "https://down.example.com/v1", "api_key": "sk-down-1234567890", "model": "gpt-6.2-sol", "activate": False},
    ).json()["data"]["id"]

    # 5. Batch speedtest persists telemetry for every usable line concurrently (vault lock prevents lost writes)
    st = api.post("/api/v1/agent/providers/speedtest", json={})
    assert st.status_code == 200
    st_data = st.json()["data"]
    assert st_data["total"] == 3 and st_data["ok_count"] == 2
    by_id = {p["id"]: p for p in st_data["config"]["providers"]}
    assert by_id[data["id"]]["last_test_ok"] is True
    assert by_id["deepseek"]["last_test_ok"] is True
    assert by_id[down]["last_test_ok"] is False

    # 6. Testing *unsaved* editor overrides must not overwrite the saved card telemetry
    # (Issue #142: cross-origin base_url overrides must supply api_key explicitly so stored keys are never sent elsewhere.)
    t = api.post(
        "/api/v1/agent/test",
        json={"provider": down, "base_url": "https://relay.example.com/v1", "api_key": "sk-down-1234567890"},
    )
    assert t.status_code == 200 and t.json()["data"]["telemetry_saved"] is False
    after = {p["id"]: p for p in api.get("/api/v1/agent/config").json()["data"]["providers"]}
    assert after[down]["last_test_ok"] is False

    # 7. Saving a new key clears stale telemetry for that line
    api.put("/api/v1/agent/config", json={"provider": down, "api_key": "sk-down-NEW-0987654321", "activate": False})
    after2 = {p["id"]: p for p in api.get("/api/v1/agent/config").json()["data"]["providers"]}
    assert after2[down]["last_test_ok"] is None


def test_agent_turn_rewind_and_reasoning_persistence(api, monkeypatch):
    """Verify multi-turn rewind truncates both model messages & SQLite ui_events and persists reasoning + timestamps."""
    api.put(
        "/api/v1/agent/config",
        json={"provider": "deepseek", "api_key": "sk-test-rewind-1234567890", "model": "deepseek-chat", "activate": True},
    )

    replies = iter(["第一轮回复", "第二轮回复", "第三轮回复"])

    def fake_stream(messages, *, model, api_key, cancel_event=None):
        ans = next(replies)
        yield {"type": "reasoning", "delta": f"思考：{ans}"}
        yield {"type": "text", "delta": ans}
        yield {"type": "_assistant_done", "message": {"role": "assistant", "content": ans}}

    monkeypatch.setattr(side_agent, "stream_deepseek_completion", fake_stream)

    sid = ""
    for prompt in ("问题一", "问题二", "问题三"):
        res = api.post("/api/v1/agent/chat", json={"message": prompt, "session_id": sid})
        assert res.status_code == 200
        if not sid:
            threads = api.get("/api/v1/agent/threads").json()["data"]
            assert len(threads) == 1
            sid = threads[0]["id"]

    thread = api.get(f"/api/v1/agent/threads/{sid}").json()["data"]
    evs = thread["ui_events"]
    user_evs = [e for e in evs if e.get("type") == "user"]
    reasoning_evs = [e for e in evs if e.get("type") == "reasoning"]
    bot_evs = [e for e in evs if e.get("type") == "bot_text"]
    assert len(user_evs) == 3 and all(e.get("ts") for e in user_evs)
    assert len(reasoning_evs) == 3 and reasoning_evs[0]["text"] == "思考：第一轮回复"
    assert len(bot_evs) == 3 and all(e.get("ts") and e.get("model") for e in bot_evs)

    # Rewind to turn_index=1 -> keeps turn 0 ("问题一"), drops turns 1 & 2 ("问题二", "问题三")
    rw = api.post("/api/v1/agent/rewind", json={"session_id": sid, "turn_index": 1})
    assert rw.status_code == 200
    assert rw.json()["data"] == {"session_id": sid, "turn_index": 1, "dropped_turns": 2, "remaining_turns": 1}

    after1 = api.get(f"/api/v1/agent/threads/{sid}").json()["data"]["ui_events"]
    assert [e["text"] for e in after1 if e.get("type") == "user"] == ["问题一"]
    assert [e["text"] for e in after1 if e.get("type") == "bot_text"] == ["第一轮回复"]
    sess = side_agent.orchestrator.get_or_create_session(sid)
    assert len([m for m in sess.messages if m.get("role") == "user"]) == 1

    # Rewind to turn_index=0 -> drops remaining turn and removes empty ghost thread row
    rw0 = api.post("/api/v1/agent/rewind", json={"session_id": sid, "turn_index": 0})
    assert rw0.status_code == 200 and rw0.json()["data"]["remaining_turns"] == 0
    assert api.get(f"/api/v1/agent/threads/{sid}").status_code == 404

