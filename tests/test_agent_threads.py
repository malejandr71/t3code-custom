"""Tests for Side Agent conversation thread summaries, smart titles, rename, and pinning."""

from __future__ import annotations

import json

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


def test_agent_threads_smart_summary_rename_and_pin(api):
    with db.session() as conn:
        # 1. Aborted 1-char ghost thread -> should be filtered out from list
        conn.execute(
            """
            INSERT INTO agent_threads(id, title, scope_profiles, messages_json, ui_events_json, created_at, updated_at)
            VALUES (?, ?, '[]', ?, ?, '2026-12-01T01:00:00+00:00', '2026-12-01T01:00:00+00:00')
            """,
            (
                "ag_ghost",
                "新对话",
                json.dumps([{"role": "user", "content": "t"}]),
                json.dumps([{"type": "user", "text": "t", "pinned": []}]),
            ),
        )
        # 2. Spoken filler prompt + markdown table reply
        conn.execute(
            """
            INSERT INTO agent_threads(id, title, scope_profiles, messages_json, ui_events_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, '2026-11-30T10:00:00+00:00', '2026-11-30T10:00:00+00:00')
            """,
            (
                "ag_spoken",
                "嗯，4个窗口呢，就是都给我打开另一个检测指纹是否合理的网站，然后…",
                json.dumps(["pf_1", "pf_2"]),
                json.dumps([]),
                json.dumps(
                    [
                        {
                            "type": "user",
                            "text": "嗯，4个窗口呢，就是都给我打开另一个检测指纹是否合理的网站，然后点击里面的测试的模块，最后告诉我结果怎么样",
                            "pinned": ["pf_1", "pf_2", "pf_3"],
                        },
                        {
                            "type": "bot_text",
                            "text": "## 检测结果汇总\n\n| 窗口 | 状态 |\n|---|---|\n| #1 | 正常 |",
                        },
                    ]
                ),
            ),
        )
        # 3. Newer thread
        conn.execute(
            """
            INSERT INTO agent_threads(id, title, scope_profiles, messages_json, ui_events_json, created_at, updated_at)
            VALUES (?, ?, '[]', '[]', ?, '2026-12-01T02:00:00+00:00', '2026-12-01T02:00:00+00:00')
            """,
            (
                "ag_newer",
                "新对话",
                json.dumps(
                    [
                        {"type": "user", "text": "你好", "pinned": []},
                        {"type": "user", "text": "给我打开tiktok的官网", "pinned": []},
                        {"type": "bot_text", "text": "已为您在窗口中打开 TikTok 官网。"},
                    ]
                ),
            ),
        )

    res = api.get("/api/v1/agent/threads")
    assert res.status_code == 200
    items = res.json()["data"]
    ids = [it["id"] for it in items]
    assert "ag_ghost" not in ids
    assert ids == ["ag_newer", "ag_spoken"]

    newer = items[0]
    assert newer["title"] == "打开tiktok的官网"
    assert newer["turn_count"] == 2
    assert newer["preview"] == "已为您在窗口中打开 TikTok 官网。"

    spoken = items[1]
    assert not spoken["title"].startswith("嗯，")
    assert "测试的模块" in spoken["title"]
    assert spoken["preview"] == "检测结果汇总"
    assert spoken["scope_profiles"] == ["pf_1", "pf_2", "pf_3"]

    # Pin older thread -> moves to top while preserving updated_at
    pin_res = api.patch("/api/v1/agent/threads/ag_spoken", json={"pinned": True})
    assert pin_res.status_code == 200
    assert pin_res.json()["data"]["pinned"] is True

    # Rename thread -> marks title_custom and survives subsequent session persist
    ren_res = api.patch("/api/v1/agent/threads/ag_spoken", json={"title": "CreepJS 四窗口基准验收"})
    assert ren_res.status_code == 200
    assert ren_res.json()["data"]["title"] == "CreepJS 四窗口基准验收"
    assert ren_res.json()["data"]["title_custom"] is True

    sess = side_agent.orchestrator.get_or_create_session("ag_spoken")
    side_agent.orchestrator._persist_session(sess)

    after = api.get("/api/v1/agent/threads").json()["data"]
    assert [it["id"] for it in after] == ["ag_spoken", "ag_newer"]
    assert after[0]["title"] == "CreepJS 四窗口基准验收"
    assert after[0]["pinned"] is True


def test_history_reads_full_messages_only_for_incomplete_previews(data_dir, monkeypatch):
    # Before pinning was introduced there was no pinned column to index.
    with db.session() as conn:
        conn.execute("""CREATE TABLE agent_threads(
            id TEXT PRIMARY KEY, title TEXT, scope_profiles TEXT, messages_json TEXT,
            ui_events_json TEXT, created_at TEXT, updated_at TEXT)""")
        messages = json.dumps([{"role": "user", "content": "old request"}, {"role": "assistant", "content": "old reply"}])
        conn.executemany(
            "INSERT INTO agent_threads VALUES (?, '新对话', '[]', ?, ?, '1', ?)",
            [
                ("old", messages, "[]", "1"),
                ("incomplete", messages, '[{"type":"user","text":"new request"}]', "3"),
                ("complete", messages, '[{"type":"user","text":"check"},{"type":"bot_text","text":"done"}]', "2"),
            ],
        )
    db.init_db()
    reads = []
    connect = db.connect

    def trace():
        conn = connect()
        conn.set_trace_callback(lambda q: reads.append(q) if "FROM agent_threads" in q else None)
        return conn

    monkeypatch.setattr(db, "connect", trace)
    rows = side_agent.list_agent_threads()
    assert [(r["id"], r["title"], r["preview"]) for r in rows] == [
        ("incomplete", "new request", "old reply"), ("complete", "check", "done"),
        ("old", "old request", "old reply"),
    ]
    assert len(reads) == 2 and "messages_json" not in reads[0]
    assert '"complete"' not in reads[1] and '"old"' in reads[1] and '"incomplete"' in reads[1]
    with db.session() as conn:
        conn.execute("UPDATE agent_threads SET pinned=1 WHERE id='complete'")
    reads.clear()
    assert side_agent.list_agent_threads(limit=1)[0]["id"] == "complete"
    assert len(reads) == 1


def test_session_cache_drops_streamed_previews_but_keeps_chat_and_history(data_dir):
    db.init_db()
    owner = side_agent.AgentOrchestrator()
    session = owner.get_or_create_session("history-cache")
    session.messages = [{"role": "user", "content": str(i)} for i in range(90)]
    session.ui_events = [
        {"type": "step", "preview_image": "live", "window_frames": ["frame"],
         "card": {"items": [{"title": str(i), "preview_image": "preview"}]}}
        for i in range(90)
    ]
    last_card = session.ui_events[-1]["card"]
    owner._persist_session(session)
    assert len(session.messages) == 90
    assert last_card["items"][0]["preview_image"] == "preview"
    assert session.ui_events == side_agent.get_agent_thread("history-cache")["ui_events"]
    assert session.ui_events == [
        {"type": "step", "card": {"items": [{"title": str(i)}]}} for i in range(10, 90)
    ]


def test_preview_merges_label_only_heading_with_body():
    from moltskin.services.core.agent import _clean_markdown_snippet

    got = _clean_markdown_snippet("**当前进度与阻塞点:**\n\n已在 TikTok 窗口完成养号，等待验证码")
    assert got == "当前进度与阻塞点：已在 TikTok 窗口完成养号，等待验证码"
    assert _clean_markdown_snippet("当前进度：\n") == ""
