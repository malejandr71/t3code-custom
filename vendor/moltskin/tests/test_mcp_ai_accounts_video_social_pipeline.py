"""Regression tests for MCP AI Account Pooling (Muse) -> Video Download Staging -> Social Matrix Fanout."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
import pytest

from moltskin.client import MoltskinClient
from moltskin.services.core import (
    agent_tools,
    agent_tools_schema,
    config,
    db,
    extensions_loader,
    main,
    mcp_server,
    security,
    social_ops,
)
from moltskin.services.routers import page_control


@pytest.fixture
def plugins_app(data_dir, monkeypatch):
    """Enable built-in plugins on a fresh isolated database."""
    monkeypatch.delenv("MOLTSKIN_DISABLE_EXTENSIONS", raising=False)
    monkeypatch.setattr(extensions_loader.importlib_metadata, "entry_points", lambda **kw: ())
    monkeypatch.setattr(extensions_loader, "_bundled_root", lambda: data_dir / "_no_private_ext")
    db.init_db()
    extensions_loader.mount_all_extensions(main.app, force_reload=True)
    try:
        yield data_dir
    finally:
        monkeypatch.setenv("MOLTSKIN_DISABLE_EXTENSIONS", "1")
        extensions_loader.discover_all_records(force_reload=True)


def _master_headers(*, agent: str | None = None) -> dict[str, str]:
    hdr = {"Authorization": f"Bearer {security.get_token()}"}
    if agent:
        hdr["X-Moltskin-Agent"] = agent
    return hdr


class _FakeMCP:
    def __init__(self) -> None:
        self.tools: dict[str, Any] = {}

    def tool(self):
        def _dec(fn):
            self.tools[fn.__name__] = fn
            return fn

        return _dec


def _seed_profile(pid: str, name: str, social_platform: str = "TikTok") -> None:
    now = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO profiles(id, name, engine, user_data_dir, social_platform, created_at, updated_at) "
            "VALUES (?, ?, 'chromium', ?, ?, ?, ?)",
            (pid, name, pid, social_platform, now, now),
        )


def test_ai_accounts_mcp_and_agent_tools_muse_rotation_loop(plugins_app):
    master_client = TestClient(main.app, base_url="http://127.0.0.1:8765", headers=_master_headers())
    a_low = master_client.post(
        "/api/v1/ext/ai-accounts/accounts",
        json={"provider_id": "muse", "alias": "muse-low@example.com"},
    ).raise_for_status().json()["data"]
    a_high = master_client.post(
        "/api/v1/ext/ai-accounts/accounts",
        json={"provider_id": "muse", "alias": "muse-high@example.com"},
    ).raise_for_status().json()["data"]
    a_zero = master_client.post(
        "/api/v1/ext/ai-accounts/accounts",
        json={"provider_id": "muse", "alias": "muse-zero@example.com"},
    ).raise_for_status().json()["data"]

    with db.session() as conn:
        conn.execute(
            "UPDATE ext_ai_accounts SET auth_state='authenticated', quota_used_percent=75, quota_remaining_percent=25, quota_text='余 25%' WHERE id=?",
            (a_low["id"],),
        )
        conn.execute(
            "UPDATE ext_ai_accounts SET auth_state='authenticated', quota_used_percent=10, quota_remaining_percent=90, quota_text='余 90%' WHERE id=?",
            (a_high["id"],),
        )
        conn.execute(
            "UPDATE ext_ai_accounts SET auth_state='authenticated', quota_used_percent=100, quota_remaining_percent=0, quota_text='已用尽' WHERE id=?",
            (a_zero["id"],),
        )

    # Scoped browser-control token WITHOUT cookies scope can operate AI Account Hub state/refresh/smart-switch/cooldown
    scoped_tok = security.create_scoped_token("mcp-muse", ["browser-control"])["token"]
    scoped_hdrs = {"Authorization": f"Bearer {scoped_tok}", "X-Moltskin-Agent": "claude-code"}

    def _scoped_request(method: str, path: str, **kwargs: Any) -> Any:
        resp = master_client.request(method, f"/api/v1{path}", headers=scoped_hdrs, **kwargs)
        if resp.status_code >= 400:
            err = resp.json().get("error") or {}
            raise mcp_server.ToolError(f"[{err.get('code')}] {err.get('message')}")
        return resp.json().get("data")

    fake_mcp = _FakeMCP()
    added = mcp_server.register_plugin_mcp_tools(
        server=fake_mcp,
        request_fn=_scoped_request,
        query_remote=True,
    )
    assert "ai_accounts" in added
    assert {
        "ai_accounts_list",
        "ai_accounts_refresh_quotas",
        "ai_accounts_smart_switch",
        "ai_accounts_cooldown",
    }.issubset(fake_mcp.tools)

    # 1. List Muse pool under browser-control scope (no cookies scope needed!)
    listed = fake_mcp.tools["ai_accounts_list"](provider_id="muse")
    assert {a["id"] for a in listed["accounts"]} == {a_low["id"], a_high["id"], a_zero["id"]}

    # 2. Protocol/local quota refresh works (single + batch)
    ref_all = fake_mcp.tools["ai_accounts_refresh_quotas"](provider_id="muse", allow_network=False)
    assert ref_all["refreshed"] == 3
    ref_one = fake_mcp.tools["ai_accounts_refresh_quotas"](account_id=a_high["id"], allow_network=False)
    assert ref_one["id"] == a_high["id"]

    # Re-seed percentages after local-only refresh
    with db.session() as conn:
        conn.execute(
            "UPDATE ext_ai_accounts SET auth_state='authenticated', quota_used_percent=75, quota_remaining_percent=25, last_error='' WHERE id=?",
            (a_low["id"],),
        )
        conn.execute(
            "UPDATE ext_ai_accounts SET auth_state='authenticated', quota_used_percent=10, quota_remaining_percent=90, last_error='' WHERE id=?",
            (a_high["id"],),
        )
        conn.execute(
            "UPDATE ext_ai_accounts SET auth_state='authenticated', quota_used_percent=100, quota_remaining_percent=0, last_error='' WHERE id=?",
            (a_zero["id"],),
        )

    # 3. Smart switch picks highest-remaining-quota account (90%)
    sw1 = fake_mcp.tools["ai_accounts_smart_switch"](provider_id="muse", open_browser=False)
    assert sw1["account"]["id"] == a_high["id"]
    assert sw1["account"]["profile_id"] == a_high["profile_id"]

    # 4. Mark top account into cooldown -> next smart switch rotates to 25% account (skipping 0% exhausted)
    cd = fake_mcp.tools["ai_accounts_cooldown"](account_id=a_high["id"], minutes=30)
    assert cd["cooldown_remaining_secs"] > 0
    sw2 = fake_mcp.tools["ai_accounts_smart_switch"](
        provider_id="muse",
        exclude_account_id=a_high["id"],
        open_browser=False,
    )
    assert sw2["account"]["id"] == a_low["id"]

    # 5. Sensitive cookie export / session wipe still strictly require cookies scope
    assert (
        master_client.get(
            f"/api/v1/ext/ai-accounts/accounts/{a_high['id']}/cookies",
            headers=scoped_hdrs,
        ).status_code
        == 403
    )
    assert (
        master_client.post(
            f"/api/v1/ext/ai-accounts/accounts/{a_high['id']}/clear-session",
            json={"relaunch": False},
            headers=scoped_hdrs,
        ).status_code
        == 403
    )

    # 6. Built-in Side Agent tools execute cleanly & ai_accounts_list is read-only
    assert "ai_accounts_list" in agent_tools_schema.READ_ONLY_TOOLS
    assert "ai_accounts_cooldown" not in agent_tools_schema.READ_ONLY_TOOLS
    assert len(agent_tools.execute_agent_tool("ai_accounts_list", {"provider_id": "muse"})["data"]["accounts"]) == 3
    sw_agent = agent_tools.execute_agent_tool(
        "ai_accounts_smart_switch",
        {"provider_id": "muse", "open_browser": False},
    )
    assert sw_agent["data"]["account"]["id"] == a_low["id"]
    cd_clear = agent_tools.execute_agent_tool("ai_accounts_cooldown", {"account_id": a_high["id"], "minutes": 0})
    assert cd_clear["data"]["cooldown_remaining_secs"] == 0


def test_ai_accounts_respects_external_ai_blocked_profile_lock(plugins_app):
    api = TestClient(main.app, base_url="http://127.0.0.1:8765")
    panel_hdrs = _master_headers()
    a_locked = api.post(
        "/api/v1/ext/ai-accounts/accounts",
        headers=panel_hdrs,
        json={"provider_id": "muse", "alias": "muse-private@example.com"},
    ).raise_for_status().json()["data"]
    a_open = api.post(
        "/api/v1/ext/ai-accounts/accounts",
        headers=panel_hdrs,
        json={"provider_id": "muse", "alias": "muse-pool@example.com"},
    ).raise_for_status().json()["data"]

    with db.session() as conn:
        conn.execute(
            "UPDATE ext_ai_accounts SET auth_state='authenticated', quota_used_percent=5, quota_remaining_percent=95 WHERE id=?",
            (a_locked["id"],),
        )
        conn.execute(
            "UPDATE ext_ai_accounts SET auth_state='authenticated', quota_used_percent=60, quota_remaining_percent=40 WHERE id=?",
            (a_open["id"],),
        )

    api.put(
        "/api/v1/settings",
        headers=panel_hdrs,
        json={"ai_blocked_profile_ids": [a_locked["profile_id"]]},
    ).raise_for_status()

    scoped_tok = security.create_scoped_token("mcp-muse-lock", ["browser-control"])["token"]
    for ai_hdrs in (
        {"Authorization": f"Bearer {scoped_tok}", "X-Moltskin-Agent": "codex"},
        _master_headers(agent="codex"),
    ):
        state = api.get("/api/v1/ext/ai-accounts/state?provider_id=muse", headers=ai_hdrs).raise_for_status().json()["data"]
        assert [a["id"] for a in state["accounts"]] == [a_open["id"]]

        # smart-switch must skip the locked 95% account and choose the unlocked 40% account
        sw = api.post(
            "/api/v1/ext/ai-accounts/smart-switch",
            headers=ai_hdrs,
            json={"provider_id": "muse", "open_browser": False},
        ).raise_for_status().json()["data"]
        assert sw["account"]["id"] == a_open["id"]

        # Direct account mutations against locked profile fail closed with 403 AI_PROFILE_PROTECTED
        r_cd = api.post(
            f"/api/v1/ext/ai-accounts/accounts/{a_locked['id']}/cooldown",
            headers=ai_hdrs,
            json={"minutes": 15},
        )
        assert r_cd.status_code == 403
        assert r_cd.json()["error"]["code"] == "AI_PROFILE_PROTECTED"

        r_ref = api.post(
            f"/api/v1/ext/ai-accounts/accounts/{a_locked['id']}/refresh",
            headers=ai_hdrs,
            json={"allow_network": False},
        )
        assert r_ref.status_code == 403
        assert r_ref.json()["error"]["code"] == "AI_PROFILE_PROTECTED"

    # Desktop panel (master token, no X-Moltskin-Agent) still sees both accounts
    panel_state = api.get("/api/v1/ext/ai-accounts/state?provider_id=muse", headers=panel_hdrs).raise_for_status().json()["data"]
    assert len(panel_state["accounts"]) == 2


def test_download_click_stage_to_media_vault_and_upload_for_scoped_ai(plugins_app, tmp_path, monkeypatch):
    _seed_profile("pf_muse_dl", "MuseDL")
    _seed_profile("pf_tt_up", "TikTokUp")

    fake_result_factory: dict[str, Any] = {}
    uploaded_paths: list[list[str]] = []

    def fake_running_dir(_pid):
        return plugins_app / _pid

    async def fake_running_dir_async(_pid):
        return plugins_app / _pid

    async def fake_dispatch(op, directory, *args, **kw):
        if op == "download_click":
            dl_dir = Path(kw["download_dir"])
            dl_dir.mkdir(parents=True, exist_ok=True)
            return fake_result_factory["fn"](dl_dir)
        if op == "set_file_input":
            uploaded_paths.append(list(args[0]))
            return {"ok": True, "files": list(args[0])}
        raise AssertionError(f"Unexpected CDP op: {op}")

    monkeypatch.setattr(page_control, "_running_chromium_dir", fake_running_dir)
    monkeypatch.setattr(page_control, "_running_chromium_dir_async", fake_running_dir_async)
    monkeypatch.setattr(page_control.cdp_async, "dispatch", fake_dispatch)

    api = TestClient(main.app, base_url="http://127.0.0.1:8765")
    scoped_tok = security.create_scoped_token("mcp-dl-stage", ["browser-control"])["token"]
    scoped_hdrs = {"Authorization": f"Bearer {scoped_tok}", "X-Moltskin-Agent": "claude"}

    # 1. Without stage_to_media_vault, empty download_dir still returns 422 MISSING_DOWNLOAD_DIR
    r_missing = api.post(
        "/api/v1/profiles/pf_muse_dl/pages/download",
        headers=scoped_hdrs,
        json={"selector": "#dl"},
    )
    assert r_missing.status_code == 422
    assert r_missing.json()["error"]["code"] == "MISSING_DOWNLOAD_DIR"

    # 2. Arbitrary host download_dir with stage_to_media_vault=True still hits 403 DOWNLOAD_PATH_DENIED
    r_deny = api.post(
        "/api/v1/profiles/pf_muse_dl/pages/download",
        headers=scoped_hdrs,
        json={"download_dir": str(tmp_path / "forbidden_dir"), "selector": "#dl", "stage_to_media_vault": True},
    )
    assert r_deny.status_code == 403
    assert r_deny.json()["error"]["code"] == "DOWNLOAD_PATH_DENIED"

    # 3. stage_to_media_vault=True with omitted download_dir downloads to DATA_DIR/downloads and stages video to media vault
    def _write_mp4(dl_dir: Path) -> dict[str, Any]:
        out = dl_dir / "muse_render_01.mp4"
        out.write_bytes(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom")
        return {"path": str(out), "name": out.name, "size": out.stat().st_size, "dir": str(dl_dir)}

    fake_result_factory["fn"] = _write_mp4
    r_ok = api.post(
        "/api/v1/profiles/pf_muse_dl/pages/download",
        headers=scoped_hdrs,
        json={"selector": "#dl", "stage_to_media_vault": True, "timeout": 120},
    )
    assert r_ok.status_code == 200, r_ok.text
    dl_data = r_ok.json()["data"]
    assert Path(dl_data["dir"]).resolve() == (config.DATA_DIR / "downloads").resolve()
    staged = dl_data["staged_media"]
    assert staged["kind"] == "video"
    assert staged["url"].startswith("/api/v1/social-ops/media/med_")

    # 4. Staged URL can immediately be uploaded via upload_file_to_page under the same scoped external-AI token (zero 403)
    r_up = api.post(
        "/api/v1/profiles/pf_tt_up/pages/upload",
        headers=scoped_hdrs,
        json={"files": [staged["url"]], "selector": "input[type='file']"},
    )
    assert r_up.status_code == 200, r_up.text
    assert len(uploaded_paths) == 1
    assert Path(uploaded_paths[0][0]).resolve().parent == social_ops.media_dir().resolve()

    # 5. Non-media downloaded file keeps download path intact and reports stage_error gracefully
    def _write_pdf(dl_dir: Path) -> dict[str, Any]:
        out = dl_dir / "invoice.pdf"
        out.write_bytes(b"%PDF-1.4 demo")
        return {"path": str(out), "name": out.name, "size": out.stat().st_size, "dir": str(dl_dir)}

    fake_result_factory["fn"] = _write_pdf
    r_pdf = api.post(
        "/api/v1/profiles/pf_muse_dl/pages/download",
        headers=scoped_hdrs,
        json={"selector": "#dl", "stage_to_media_vault": True},
    )
    assert r_pdf.status_code == 200, r_pdf.text
    pdf_data = r_pdf.json()["data"]
    assert pdf_data["name"] == "invoice.pdf"
    assert pdf_data["staged_media"] is None
    assert "不支持的社媒素材格式" in pdf_data["stage_error"]

    # 6. Symlink escaping outside download_dir is refused during auto-staging
    outside_secret = tmp_path / "outside_video.mp4"
    outside_secret.write_bytes(b"\x00\x00\x00\x18ftypmp42")

    def _write_escape_symlink(dl_dir: Path) -> dict[str, Any]:
        link = dl_dir / "escape.mp4"
        if link.exists() or link.is_symlink():
            link.unlink()
        link.symlink_to(outside_secret)
        return {"path": str(link), "name": link.name, "size": outside_secret.stat().st_size, "dir": str(dl_dir)}

    fake_result_factory["fn"] = _write_escape_symlink
    r_esc = api.post(
        "/api/v1/profiles/pf_muse_dl/pages/download",
        headers=scoped_hdrs,
        json={"selector": "#dl", "stage_to_media_vault": True},
    )
    assert r_esc.status_code == 200, r_esc.text
    esc_data = r_esc.json()["data"]
    assert esc_data["staged_media"] is None
    assert "超出受控下载目录" in esc_data["stage_error"]


def test_mcp_scoped_media_streaming_fallback_and_fanout_draft_mode(plugins_app, tmp_path, monkeypatch):
    _seed_profile("pf_soc_1", "TikTok-A", social_platform="TikTok")
    _seed_profile("pf_soc_2", "XHS-B", social_platform="Xiaohongshu")

    local_mp4 = tmp_path / "muse_final.mp4"
    local_mp4.write_bytes(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom-demo")

    api = TestClient(main.app, base_url="http://127.0.0.1:8765")
    scoped_tok = security.create_scoped_token("mcp-social-scoped", ["browser-control"])["token"]
    scoped_hdrs = {"Authorization": f"Bearer {scoped_tok}", "X-Moltskin-Agent": "codex"}

    # 1. Server-side JSON file_path import still strictly denies scoped tokens (zero RBAC weakening)
    r_raw = api.post(
        "/api/v1/social-ops/media",
        headers=scoped_hdrs,
        json={"file_path": str(local_mp4)},
    )
    assert r_raw.status_code == 403
    assert r_raw.json()["error"]["code"] == "SCOPE_DENIED"

    # 2. Wire mcp_server._request + _get_cached_connection to TestClient with the scoped msk_ token
    def _mcp_req(method: str, path: str, **kwargs: Any) -> Any:
        headers = {**scoped_hdrs, **(kwargs.pop("headers", None) or {})}
        kwargs.pop("timeout", None)
        resp = api.request(method, f"/api/v1{path}", headers=headers, **kwargs)
        if resp.status_code >= 400:
            err = resp.json().get("error") or {}
            raise mcp_server.ToolError(f"[{err.get('code')}] {err.get('message')}")
        return resp.json().get("data")

    monkeypatch.setattr(mcp_server, "_get_cached_connection", lambda refresh=False: ("http://127.0.0.1:8765", scoped_tok))
    monkeypatch.setattr(mcp_server, "_request", _mcp_req)

    # stage_social_media streams bytes cleanly under scoped token
    staged = mcp_server.stage_social_media(file_path=str(local_mp4))
    assert staged["url"].startswith("/api/v1/social-ops/media/med_")
    assert staged["kind"] == "video"

    # MoltskinClient.stage_social_media also streams bytes cleanly under scoped msk_ token
    sdk = MoltskinClient(base_url="http://127.0.0.1:8765", token=scoped_tok)
    monkeypatch.setattr(sdk, "_request", _mcp_req)
    sdk_staged = sdk.stage_social_media(str(local_mp4))
    assert sdk_staged["url"] == staged["url"]
    sdk.close()

    # 3. MCP fanout_social_post fans out across multiple windows with publish_mode="draft" + auto platform match
    fanout = mcp_server.fanout_social_post(
        title="Muse AI Reel",
        profile_ids=["pf_soc_1", "pf_soc_2"],
        content_body="Generated with Muse #ai #video",
        media_paths=[str(local_mp4)],
        stagger_minutes=20,
        publish_mode="draft",
    )
    assert fanout["created_count"] == 2
    assert fanout["skipped_count"] == 0
    assert [t["publish_mode"] for t in fanout["tasks"]] == ["draft", "draft"]
    assert {t["platform"] for t in fanout["tasks"]} == {"TikTok", "Xiaohongshu"}
    assert all(t["media_urls"] == [staged["url"]] for t in fanout["tasks"])

    # 4. MCP schedule_social_post and batch_schedule_social_posts also preserve publish_mode="draft"
    single = mcp_server.schedule_social_post(
        title="Single Draft",
        content_body="Review me first",
        media_urls=[staged["url"]],
        profile_id="pf_soc_1",
        platform="TikTok",
        publish_mode="draft",
    )
    assert single["publish_mode"] == "draft"

    batch = mcp_server.batch_schedule_social_posts(
        items=[{"title": "Batch Draft 1", "media_paths": [str(local_mp4)]}],
        profile_id="pf_soc_2",
        platform="Xiaohongshu",
        publish_mode="draft",
    )
    assert batch["created_count"] == 1
    assert batch["tasks"][0]["publish_mode"] == "draft"
    assert batch["tasks"][0]["media_urls"] == [staged["url"]]


def test_social_publisher_detects_x_onboarding_login_redirect(monkeypatch, tmp_path):
    from moltskin.services.core import social_publishers

    monkeypatch.setattr(
        social_publishers,
        "_current_url",
        lambda _pdir: "https://x.com/i/jf/onboarding/web?redirect_after_login=%2Fcompose%2Fpost&mode=login",
    )
    assert social_publishers._check_login_required(tmp_path) is True
