"""Regression tests for PR 5 built-in plugins, AI Accounts, AI Web, and Social fixes."""

from __future__ import annotations

from fastapi.testclient import TestClient
import pytest

from moltskin.plugins.ai_accounts import providers as aia_providers, quota_probes
from moltskin.services.core import ai_web_ops, db, main, memory_governor, security, social_ops, social_publishers


@pytest.fixture
def api(data_dir, monkeypatch):
    from moltskin.services.core import extensions_loader

    monkeypatch.delenv("MOLTSKIN_DISABLE_EXTENSIONS", raising=False)
    monkeypatch.setattr(extensions_loader.importlib_metadata, "entry_points", lambda **kw: ())
    monkeypatch.setattr(extensions_loader, "_bundled_root", lambda: data_dir / "_no_private_ext")
    db.init_db()
    extensions_loader.mount_all_extensions(main.app, force_reload=True)
    with TestClient(main.app, headers={"Authorization": f"Bearer {security.get_token()}"}) as client:
        yield client


def test_scraper_site_cli_acl_rejects_profile_id_vs_profile_mismatch(api):
    p_a = api.post("/api/v1/profiles", json={"name": "AllowedScrape"}).json()["data"]
    p_b = api.post("/api/v1/profiles", json={"name": "VictimScrape"}).json()["data"]
    tok = security.create_scoped_token("scrape-a", ["browser-control"], profile_ids=[p_a["id"]])
    raw_client = TestClient(main.app)

    # Attempt to pass allowed profile_id while targeting unauthorized VictimScrape via `profile`
    r = raw_client.post(
        "/api/v1/scraper-ops/site-cli/run",
        headers={"Authorization": f"Bearer {tok['token']}"},
        json={"platform": "github", "action": "trending", "profile_id": p_a["id"], "profile": p_b["name"]},
    )
    assert r.status_code == 422


def test_ai_accounts_per_host_cookie_scoping_never_leaks_facebook_cookies_to_muse():
    cookies = [
        {"domain": ".facebook.com", "name": "c_user", "value": "fb-secret-uid", "expires": 9999999999},
        {"domain": ".facebook.com", "name": "xs", "value": "fb-secret-xs", "expires": 9999999999},
        {"domain": ".muse.ai", "name": "hatch_sess", "value": "muse-tok", "expires": 9999999999},
    ]
    muse_hdr = quota_probes.build_cookie_header_for_host(cookies, "muse.ai", now_ts=1700000000)
    assert "hatch_sess=muse-tok" in muse_hdr
    assert "c_user" not in muse_hdr
    assert "fb-secret" not in muse_hdr


def test_claude_and_chatgpt_auth_hints_exclude_cloudflare_and_device_tracking():
    by_id = {p.id: p for p in aia_providers.BUILTIN_PROVIDERS}
    claude = by_id["claude"]
    chatgpt = by_id["chatgpt"]
    assert "__cf_bm" not in claude.auth_cookie_hints
    assert "cf_clearance" not in claude.auth_cookie_hints
    assert "oai-did" not in chatgpt.auth_cookie_hints


def test_ai_web_ip_lock_fails_closed_on_unchecked_proxy(data_dir):
    db.init_db()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO profiles(id, name, user_data_dir, status, created_at, updated_at) "
            "VALUES ('pf_ai1', 'AI1', ?, 'ready', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            (str(data_dir / "pf_ai1"),),
        )
        ai_web_ops._ensure_ai_table(conn)
        conn.execute(
            "INSERT INTO ai_web_guards(profile_id, platform, ip_lock, locked_exit_ip, updated_at) "
            "VALUES ('pf_ai1', 'claude', 1, '198.51.100.9', '2026-01-01T00:00:00Z')"
        )
        from moltskin.services.core import launcher

        with pytest.raises(launcher.LaunchError) as exc_info:
            ai_web_ops.check_pre_launch_ai_guard(conn, {"id": "pf_ai1"}, {"id": "px_1", "exit_ip": ""})
        assert exc_info.value.code == "AI_GUARD_IP_UNCHECKED"


def test_social_calendar_normalizes_platform_before_studio_url_lookup(data_dir):
    db.init_db()
    task = social_ops.create_calendar_task(
        {
            "domain": "social",
            "platform": "小红书",
            "task_type": "post",
            "title": "Demo Post",
            "scheduled_at": "2027-01-01T10:00",
        }
    )
    assert task["platform"] == "Xiaohongshu"
    assert task["target_url"] == social_publishers.PLATFORM_STUDIO_URLS["Xiaohongshu"]


def test_memory_governor_skips_social_dispatch_when_social_plugin_disabled(monkeypatch):
    from moltskin.services.core import extensions_loader

    called = []
    monkeypatch.setattr(extensions_loader, "is_extension_enabled", lambda ext_id: False)
    monkeypatch.setattr(social_ops, "tick_due_timeslice_tasks", lambda: (called.append(1) or 1))
    assert memory_governor.dispatch_once() == 0
    assert called == []
