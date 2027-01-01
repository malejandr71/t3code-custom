"""P0 security hardening v2 regression tests (download-dir gate, email_profile_id/duplicate ACL, secret redaction)."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from moltskin.services.core import config, db, main, security, sms_otp, team_sync
from moltskin.services.routers import page_control


def _master_headers(*, agent: str | None = None) -> dict[str, str]:
    hdr = {"Authorization": f"Bearer {security.get_token()}"}
    if agent:
        hdr["X-Moltskin-Agent"] = agent
    return hdr


def _seed_profile(pid: str, name: str) -> None:
    now = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO profiles(id, name, engine, user_data_dir, created_at, updated_at) "
            "VALUES (?, ?, 'chromium', ?, ?, ?)",
            (pid, name, pid, now, now),
        )


def test_p0_1_download_dir_and_download_click_block_arbitrary_host_dirs_and_mkdir(
    data_dir, tmp_path, monkeypatch
):
    db.init_db()
    _seed_profile("pf_dl1", "DownloadWin")

    dispatched: list[tuple[str, str]] = []

    def fake_running_dir(_pid):
        return data_dir / "pf_dl1"

    async def fake_dispatch(op, directory, *args, **kw):
        dl = kw.get("download_dir") or (args[0] if args else "")
        dispatched.append((op, str(dl)))
        return {"ok": True, "download_dir": str(dl)}

    monkeypatch.setattr(page_control, "_running_chromium_dir", fake_running_dir)
    monkeypatch.setattr(page_control.cdp_async, "dispatch", fake_dispatch)

    api = TestClient(main.app, base_url="http://127.0.0.1:8765")
    safe_tok = security.create_scoped_token("mcp-safe", ["browser-control"])["token"]
    scoped_hdr = {"Authorization": f"Bearer {safe_tok}", "X-Moltskin-Agent": "claude"}
    master_ai_hdr = _master_headers(agent="claude")

    # 1. Arbitrary host dir (and non-existent subdir inside it) MUST be denied BEFORE mkdir runs
    forbidden_dir = tmp_path / "fake_ssh" / "nested_drop"
    for hdr in (scoped_hdr, master_ai_hdr):
        r1 = api.post(
            "/api/v1/profiles/pf_dl1/pages/download-dir",
            headers=hdr,
            json={"download_dir": str(forbidden_dir)},
        )
        assert r1.status_code == 403, r1.text
        assert r1.json()["error"]["code"] == "DOWNLOAD_PATH_DENIED"
        r2 = api.post(
            "/api/v1/profiles/pf_dl1/pages/download",
            headers=hdr,
            json={"download_dir": str(forbidden_dir), "selector": "#dl"},
        )
        assert r2.status_code == 403, r2.text
        assert r2.json()["error"]["code"] == "DOWNLOAD_PATH_DENIED"
    assert not forbidden_dir.exists()
    assert not forbidden_dir.parent.exists()
    assert dispatched == []

    # 2. Symlink escaping allowed DATA_DIR/downloads into tmp_path MUST also be rejected
    allowed_base = config.DATA_DIR / "downloads"
    allowed_base.mkdir(parents=True, exist_ok=True)
    escape_link = allowed_base / "escape_link"
    escape_target = tmp_path / "outside_target"
    escape_target.mkdir()
    escape_link.symlink_to(escape_target)
    r_sym = api.post(
        "/api/v1/profiles/pf_dl1/pages/download",
        headers=scoped_hdr,
        json={"download_dir": str(escape_link), "selector": "#dl"},
    )
    assert r_sym.status_code == 403
    assert r_sym.json()["error"]["code"] == "DOWNLOAD_PATH_DENIED"

    # 3. Managed DATA_DIR/downloads subdir IS allowed for scoped / external AI
    ok_dir = allowed_base / "report_batch"
    r_ok = api.post(
        "/api/v1/profiles/pf_dl1/pages/download",
        headers=scoped_hdr,
        json={"download_dir": str(ok_dir), "selector": "#dl"},
    )
    assert r_ok.status_code == 200, r_ok.text
    assert len(dispatched) == 1

    # 4. Explicit MOLTSKIN_DOWNLOAD_ALLOW_DIRS opt-in works
    extra_allow = tmp_path / "approved_dl"
    extra_allow.mkdir()
    monkeypatch.setenv("MOLTSKIN_DOWNLOAD_ALLOW_DIRS", str(extra_allow))
    r_extra = api.post(
        "/api/v1/profiles/pf_dl1/pages/download-dir",
        headers=scoped_hdr,
        json={"download_dir": str(extra_allow / "sub")},
    )
    assert r_extra.status_code == 200, r_extra.text

    # 5. Desktop panel (master token, no X-Moltskin-Agent) retains arbitrary download dir access
    panel_dir = tmp_path / "panel_custom_dl"
    r_panel = api.post(
        "/api/v1/profiles/pf_dl1/pages/download-dir",
        headers=_master_headers(),
        json={"download_dir": str(panel_dir)},
    )
    assert r_panel.status_code == 200, r_panel.text


def test_p0_2_profile_scoped_token_cannot_hijack_email_profile_id_or_duplicate(data_dir):
    db.init_db()
    _seed_profile("pf_allow1", "AllowedWin")
    _seed_profile("custom_gmail_box", "PrivateGmail")

    api = TestClient(main.app, base_url="http://127.0.0.1:8765")
    acl_tok = security.create_scoped_token(
        "single-win", ["browser-control"], profile_ids=["pf_allow1"]
    )["token"]
    acl_hdr = {"Authorization": f"Bearer {acl_tok}"}

    # 1. Non-pf_ custom email_profile_id MUST be blocked by profile ACL
    r_patch = api.patch(
        "/api/v1/profiles/pf_allow1",
        headers=acl_hdr,
        json={"email_profile_id": "custom_gmail_box"},
    )
    assert r_patch.status_code == 403, r_patch.text
    assert r_patch.json()["error"]["code"] == "PROFILE_ACL_DENIED"

    # 2. Cloning a new profile via /duplicate MUST be blocked for profile-scoped tokens
    r_dup = api.post(
        "/api/v1/profiles/pf_allow1/duplicate",
        headers=acl_hdr,
        json={"name": "ClonedOutsideACL"},
    )
    assert r_dup.status_code == 403, r_dup.text
    assert r_dup.json()["error"]["code"] == "PROFILE_ACL_DENIED"


def test_p0_3_settings_and_proxies_never_leak_internal_secrets_to_scoped_or_external_ai(data_dir):
    db.init_db()
    api = TestClient(main.app, base_url="http://127.0.0.1:8765")

    # Seed SMS gateway secret, team sync config, notification webhook, and proxy refresh_url
    sms_cfg = sms_otp.get_public_gateway_config()
    sms_secret = sms_cfg["webhook_secret"]
    assert sms_secret.startswith("smsk_")
    db.set_setting(
        team_sync._SYNC_CFG_KEY,
        {"enabled": False, "provider": "s3", "s3_access_key": "AKIA_SYNC_SECRET_TEST"},
    )
    webhook_secret = "https://open.feishu.cn/open-apis/bot/v2/hook/super-secret-hook-999"
    api.put(
        "/api/v1/settings",
        headers=_master_headers(),
        json={"social_notify_webhook_url": webhook_secret},
    ).raise_for_status()

    proxy_ref_secret = "https://vendor.example/rotate?api_key=proxy-vendor-secret-777"
    px_id = api.post(
        "/api/v1/proxies",
        headers=_master_headers(),
        json={
            "name": "RotProxy",
            "protocol": "socks5",
            "host": "198.51.100.44",
            "port": 1080,
            "refresh_url": proxy_ref_secret,
        },
    ).raise_for_status().json()["data"]["id"]

    # Desktop panel (master, no X-Moltskin-Agent): sees social_notify_webhook_url & proxy refresh_url,
    # and STILL never gets raw internal sms_gateway_config / team_sync_config dumped from /settings!
    panel_settings = api.get("/api/v1/settings", headers=_master_headers()).raise_for_status().json()["data"]
    assert panel_settings["social_notify_webhook_url"] == webhook_secret
    assert panel_settings["has_social_notify_webhook"] is True
    assert "sms_gateway_config" not in panel_settings
    assert "team_sync_config" not in panel_settings
    assert sms_secret not in str(panel_settings)
    assert "AKIA_SYNC_SECRET_TEST" not in str(panel_settings)

    # Scoped safe token & external AI master token: BOTH redacted on /settings and /proxies
    safe_tok = security.create_scoped_token("mcp-safe", ["browser-control"])["token"]
    for hdr in (
        {"Authorization": f"Bearer {safe_tok}"},
        {"Authorization": f"Bearer {safe_tok}", "X-Moltskin-Agent": "claude"},
        _master_headers(agent="claude"),
    ):
        s_data = api.get("/api/v1/settings", headers=hdr).raise_for_status().json()["data"]
        assert s_data["social_notify_webhook_url"] == ""
        assert s_data["has_social_notify_webhook"] is True
        assert "sms_gateway_config" not in s_data
        assert "team_sync_config" not in s_data
        assert sms_secret not in str(s_data)
        assert webhook_secret not in str(s_data)

        px_list = api.get("/api/v1/proxies", headers=hdr).raise_for_status().json()["data"]
        px = next(item for item in px_list if item["id"] == px_id)
        assert px["has_refresh_url"] is True
        assert px["refresh_url"] == ""
        assert proxy_ref_secret not in str(px)

    # Ensure Path import is exercised cleanly for allowed downloads root check
    assert isinstance(Path(config.DATA_DIR), Path)
