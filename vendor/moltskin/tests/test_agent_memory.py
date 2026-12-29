"""Window-scoped model context and concurrent memory writes, without a network model."""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from fastapi.testclient import TestClient

from moltskin.services.core import agent, agent_memory as memory, db, launcher, main
from moltskin.services.core.agent_tools import common
from moltskin.services.core.security import get_token


@pytest.fixture
def windows(data_dir):
    db.init_db()
    client = TestClient(main.app, headers={"Authorization": f"Bearer {get_token()}"})
    try:
        ids = [
            client.post("/api/v1/profiles", json={"name": name}).raise_for_status().json()["data"]["id"]
            for name in ("Window A", "Window B", "Window C")
        ]
    finally:
        client.close()
    for i, pid in enumerate(ids):
        memory.upsert_window_memory(pid, fact_key="batch", fact_value=f"marker-{i}")
    return ids


def _system(pinned, touched=()):
    return agent.build_scoped_llm_messages(
        [{"role": "user", "content": "Check batch"}],
        pinned_profile_ids=pinned, touched_profile_ids=set(touched),
    )[0]["content"]


def test_scope_keeps_selected_and_touched_memories_in_global_order(windows, monkeypatch):
    a, b, c = windows
    with db.session() as conn:
        conn.executemany("UPDATE profiles SET sort_order=? WHERE id=?", [(3, a), (1, b), (2, c)])
        conn.executemany(
            "INSERT INTO sessions(id,profile_id,pid,state,started_at) VALUES (?,?,?,'running',?)",
            [(f"s-{i}", pid, 41000 + i, db.now()) for i, pid in enumerate(windows)],
        )
    checked = []

    def alive(session):
        checked.append(session["profile_id"])
        return True

    monkeypatch.setattr(launcher, "_session_alive", alive)
    prompt = _system([a, a], [b])
    assert sorted(checked) == sorted([a, b])  # one check per included session, no check of C
    assert f"窗口 #3 `{a}`" in prompt and f"窗口 #1 `{b}`" in prompt
    assert prompt.count("marker-0") == 1 and prompt.count("marker-1") == 1
    assert "marker-2" not in prompt
    assert "marker-2" in _system([])  # natural-language discovery with no pins
    assert "marker-0" in _system([a, b]) and "marker-1" in _system([a, b])
    assert "marker-" not in _system(["deleted-window"])


def test_updates_tail_facts_and_clears_are_visible_next_round(windows):
    a, b, _ = windows
    facts = [{"key": f"key{i}", "value": f"fact-{i}!"} for i in range(25)]
    memory.upsert_window_memory(a, facts=facts)
    assert "key24=fact-24!" in _system([a])
    memory.upsert_window_memory(a, fact_key="KEY24", fact_value="updated")
    context = _system([a])
    assert "key24=updated" in context and "fact-24!" not in context
    memory.clear_window_memory(a)
    assert "key24" not in _system([a])
    assert "marker-1" in _system([b])
    assert memory.get_window_memory("missing")["profile"] is None
    with pytest.raises(ValueError, match="环境不存在"):
        memory.upsert_window_memory("missing", fact_key="x", fact_value="y")


def test_repin_live_and_reloaded_thread_selects_same_memory(windows):
    a, b, _ = windows
    manager = agent.AgentOrchestrator()
    prompts = []

    def completion(messages, **kwargs):
        prompts.append(messages[0]["content"])
        yield {"type": "_assistant_done", "message": {"role": "assistant", "content": "ok"}}

    def turn(pid):
        list(manager.stream_user_turn(
            session_id="thread-pin", user_message="check batch", pinned_profile_ids=[pid],
            completion_fn=completion,
        ))

    turn(a)
    turn(b)
    manager.drop_cached_session("thread-pin")
    turn(b)
    assert "marker-0" in prompts[0] and "marker-1" not in prompts[0]
    assert "marker-0" not in prompts[1] and "marker-1" in prompts[1]
    assert prompts[1] == prompts[2]


def test_parallel_appends_keep_every_fact_and_activity(windows):
    pid = windows[0]
    workers = 8
    barrier = Barrier(workers)

    def update(i):
        barrier.wait(timeout=10)
        memory.upsert_window_memory(pid, fact_key=f"k{i}", fact_value=f"v{i}", append_recent=f"step-{i}")

    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(update, range(workers)))
    mem = memory.get_window_memory(pid)
    assert {f["key"]: f["value"] for f in mem["facts"]} == {
        "batch": "marker-0", **{f"k{i}": f"v{i}" for i in range(workers)}
    }
    assert sorted(entry.split()[-1] for entry in mem["recent"]) == [f"step-{i}" for i in range(workers)]
    assert "user_data_dir" not in mem["profile"]
    listed = next(m for m in memory.list_window_memories() if m["profile_id"] == pid)
    assert listed.pop("has_memory")
    assert listed == mem


def test_provider_reads_are_bounded_and_change_immediately(data_dir, monkeypatch):
    from moltskin.services.core import agent_providers

    db.init_db()
    db.set_setting(agent.SETTING_PROVIDER, "deepseek")
    db.set_setting(agent.SETTING_PROVIDER_VAULT, {"deepseek": {"api_key": "synthetic-encrypted"}})
    reads = []
    connect = db.connect

    def traced():
        conn = connect()
        conn.set_trace_callback(lambda q: reads.append(q) if "FROM settings" in q else None)
        return conn

    monkeypatch.setattr(db, "connect", traced)
    decryptions = []

    def decrypt(value):
        decryptions.append(value)
        return "test-only-plaintext"

    monkeypatch.setattr(agent_providers, "decrypt", decrypt)
    assert common._is_cloud_llm_active()
    assert not decryptions
    assert len(reads) == 1
    public = agent.get_agent_config()
    assert len(reads) == 2 and "test-only-plaintext" not in str(public)
    assert agent.resolve_model_target()["api_key"] == "test-only-plaintext"
    assert len(reads) == 3
    assert decryptions == ["synthetic-encrypted"] * 2
    db.set_setting(agent.SETTING_PROVIDER_VAULT, {"deepseek": {"base_url": "http://127.0.0.1:3825"}})
    assert not common._is_cloud_llm_active()
    assert not agent.resolve_model_target()["api_key"]


def test_settings_fallback_and_existing_connection(data_dir):
    db.init_db()
    with db.session() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("UPDATE settings SET value='invalid' WHERE key='max_concurrent'")
        conn.execute("INSERT INTO settings(key, value) VALUES ('test_value', '0')")
        assert db.get_settings(
            {"test_value": 2, "max_concurrent": 6, "test_unset": False}, conn=conn,
        ) == {"test_value": 0, "max_concurrent": 6, "test_unset": False}


@pytest.mark.parametrize("edit", ["manual", "clear", "concurrent_fact"])
def test_background_summary_does_not_undo_user_edits(windows, monkeypatch, edit):
    pid = windows[0]
    memory.upsert_window_memory(pid, sop_playbook="old", sop_runs_since=agent.SOP_COOLDOWN_RUNS)
    traces = {pid: [("navigate", "n"), ("click", "c"), ("type", "t")]}
    monkeypatch.setattr(agent, "extract_turn_rpa_traces", lambda _: ("test", traces))

    def delayed_result(**kwargs):
        assert kwargs["existing_sop"] == "old"
        if edit == "manual":
            memory.upsert_window_memory(pid, sop_playbook="manual")
        elif edit == "clear":
            memory.clear_window_memory(pid)
        else:
            memory.upsert_window_memory(pid, fact_key="other", fact_value="kept")
        return "generated"

    assert agent.maybe_schedule_post_turn_sop_distill([], distill_fn=delayed_result, run_async=False) == [pid]
    saved = memory.get_window_memory(pid)
    if edit == "clear":
        assert saved["updated_at"] is None
    elif edit == "manual":
        assert saved["sop_playbook"] == "manual"
    else:
        assert saved["sop_playbook"] == "generated"
        assert saved["facts"][-1] == {"key": "other", "value": "kept"}
