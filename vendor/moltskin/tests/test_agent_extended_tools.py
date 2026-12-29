"""Tests for extended Side Agent tools (calendar, OTP, proxy purity, AI window, recurring schedules)."""

from __future__ import annotations

from moltskin.services.core import agent_tools, ai_web_ops, db, proxy_checker, sms_otp, social_ops


def test_agent_extended_tools_end_to_end(data_dir, monkeypatch):
    db.init_db()
    now = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO profiles(id, name, engine, user_data_dir, social_platform, sms_phone, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            ("pf_t1", "TikTok主号", "chromium", "pf_t1", "tiktok", "+14155550199", now, now),
        )
        conn.execute(
            "INSERT INTO profiles(id, name, engine, user_data_dir, social_platform, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("pf_t2", "小红书号", "chromium", "pf_t2", "xiaohongshu", now, now),
        )

    # 1. schedule_calendar_post (multi-window fanout) + list_calendar_posts + manage_calendar_post
    asset = social_ops.save_media_bytes("launch.mp4", b"\x00\x00\x00\x18ftypmp42launch")
    sch_out = agent_tools.execute_agent_tool(
        "schedule_calendar_post",
        {
            "profile_ids": ["pf_t1", "pf_t2"],
            "title": "新品发布视频",
            "content_body": "实测内容 #launch",
            "media_urls": [asset["url"]],
            "scheduled_at": "2026-12-10T20:00",
            "stagger_minutes": 15,
        },
    )
    assert sch_out["result"]["created_count"] == 2
    t1_id = sch_out["result"]["tasks"][0]["id"]

    listed = agent_tools.execute_agent_tool("list_calendar_posts", {"month": "2026-12"})
    assert listed["result"]["count"] == 2

    upd = agent_tools.execute_agent_tool(
        "manage_calendar_post",
        {"action": "update", "task_id": t1_id, "scheduled_at": "2026-12-11T21:00"},
    )
    assert upd["result"]["task"]["scheduled_at"] == "2026-12-11T21:00"

    paused = agent_tools.execute_agent_tool("manage_calendar_post", {"action": "emergency_pause"})
    assert paused["result"]["paused_count"] == 2
    resumed = agent_tools.execute_agent_tool("manage_calendar_post", {"action": "resume_paused"})
    assert resumed["result"]["resumed_count"] == 2
    deleted = agent_tools.execute_agent_tool("manage_calendar_post", {"action": "delete", "task_id": t1_id})
    assert deleted["result"]["deleted"] is True

    # 2. read_verification_code (SMS channel): cloud LLM redacts plaintext OTP, local LLM receives code
    monkeypatch.setattr(
        sms_otp,
        "autofill_sms_otp_for_profile",
        lambda pid, **kw: {"ok": True, "code": "654321", "filled": True, "profile_id": pid},
    )
    cloud_otp_out = agent_tools.execute_agent_tool(
        "read_verification_code",
        {"profile_id": "pf_t1", "channel": "sms", "auto_fill": True},
    )
    assert cloud_otp_out["result"]["filled"] is True
    assert cloud_otp_out["result"]["otp_redacted_for_cloud_llm"] is True
    assert "654321" not in cloud_otp_out["summary"]

    db.set_setting("agent_provider_profiles", {"deepseek": {"base_url": "http://127.0.0.1:11434/v1"}})
    otp_out = agent_tools.execute_agent_tool(
        "read_verification_code",
        {"profile_id": "pf_t1", "channel": "sms", "auto_fill": True},
    )
    assert otp_out["result"]["code"] == "654321"
    assert "654321" in otp_out["summary"]

    # 3. check_proxy_purity (direct)
    monkeypatch.setattr(
        proxy_checker,
        "check_direct_ip",
        lambda **kw: {
            "status": "ok",
            "exit_ip": "1.2.3.4",
            "country": "US",
            "ip_type": "residential",
            "ip_type_label": "原生家宽 / 住宅",
            "purity_score": 92,
            "usage_label": "真人使用为主",
        },
    )
    px_out = agent_tools.execute_agent_tool("check_proxy_purity", {"target": "direct"})
    assert px_out["result"]["purity_score"] == 92
    assert "92分" in px_out["summary"]

    # 4. ai_window_manage (create + audit)
    created_ai = agent_tools.execute_agent_tool(
        "ai_window_manage",
        {"action": "create", "platform": "claude", "name": "Claude Agent Created"},
    )
    ai_pid = created_ai["result"]["profile_id"]
    assert ai_pid
    monkeypatch.setattr(
        ai_web_ops,
        "check_ai_window",
        lambda pid: {"profile_id": pid, "total_score": 88, "ip_score": 85, "fp_score": 92},
    )
    audit_out = agent_tools.execute_agent_tool(
        "ai_window_manage",
        {"action": "audit", "profile_id": ai_pid},
    )
    assert audit_out["result"]["total_score"] == 88

    # 5. create_recurring_schedule
    rec_out = agent_tools.execute_agent_tool(
        "create_recurring_schedule",
        {
            "name": "每日早9点养号",
            "action": "warmup",
            "mode": "daily",
            "time_of_day": "09:00",
            "target_ids": ["pf_t1"],
            "post_action": "hibernate",
        },
    )
    assert rec_out["result"]["name"] == "每日早9点养号"
    assert rec_out["result"]["action"] == "warmup"
