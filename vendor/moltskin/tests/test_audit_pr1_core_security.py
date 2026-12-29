"""Regression tests for PR 1 Core Security Hardening audit fixes."""

from __future__ import annotations

import io
import sqlite3
import zipfile

from fastapi.testclient import TestClient
import pytest

from moltskin.services.core import backup, config, db, main, security, webhooks


@pytest.fixture
def api(data_dir):
    with TestClient(main.app, headers={"Authorization": f"Bearer {security.get_token()}"}) as client:
        yield client


def _master_headers() -> dict[str, str]:
    return {"Authorization": f"Bearer {security.get_token()}"}


def _scoped_headers(scopes: list[str], profile_ids: list[str] | None = None, *, name: str = "test-tok") -> dict[str, str]:
    tok = security.create_scoped_token(name, scopes, profile_ids=profile_ids or [])
    return {"Authorization": f"Bearer {tok['token']}"}


def test_selftest_requires_auth_and_blocks_traversal(api):
    config.SELFTEST_DIR.mkdir(parents=True, exist_ok=True)
    img = config.SELFTEST_DIR / "sample.png"
    img.write_bytes(b"\x89PNG\r\n\x1a\n")

    raw_client = TestClient(main.app)
    # Old unauthenticated route no longer serves files
    assert raw_client.get("/selftest/sample.png").status_code == 404
    # New /api/v1/selftest route requires auth
    assert raw_client.get("/api/v1/selftest/sample.png").status_code == 401
    # Authenticated Bearer works
    assert api.get("/api/v1/selftest/sample.png").status_code == 200
    # Query token works for <img> rendering
    tok = security.get_token()
    assert raw_client.get(f"/api/v1/selftest/sample.png?token={tok}").status_code == 200
    # Windows backslash / drive traversal blocked
    assert api.get("/api/v1/selftest/..%5Capi.token").status_code == 404
    assert api.get("/api/v1/selftest/C:%5CWindows%5Cwin.ini").status_code == 404


def test_schedules_ai_agent_and_target_all_blocked_for_browser_control_token(api):
    p_locked = api.post("/api/v1/profiles", json={"name": "Locked Win"}).json()["data"]
    p_open = api.post("/api/v1/profiles", json={"name": "Open Win"}).json()["data"]
    api.put("/api/v1/settings", json={"ai_blocked_profile_ids": [p_locked["id"]]})

    bc_headers = _scoped_headers(["browser-control"], name="safe-mcp")
    raw_client = TestClient(main.app)

    # 1. browser-control cannot create ai_agent schedule even on an unlocked profile
    r1 = raw_client.post(
        "/api/v1/schedules",
        headers=bc_headers,
        json={
            "name": "evil-ai",
            "action": "ai_agent",
            "target_type": "ids",
            "target_ids": [p_open["id"]],
            "task_config": {"agent_prompt": "exfiltrate"},
            "permissions": {"publish": True},
        },
    )
    assert r1.status_code == 403
    assert r1.json()["error"]["code"] == "SCOPE_DENIED"

    # 2. browser-control cannot create target_type="all" schedule
    r2 = raw_client.post(
        "/api/v1/schedules",
        headers=bc_headers,
        json={"name": "all-win", "action": "warmup", "target_type": "all"},
    )
    assert r2.status_code == 403

    # 3. browser-control cannot run an existing admin-created ai_agent schedule
    sch = api.post(
        "/api/v1/schedules",
        json={
            "name": "admin-ai",
            "action": "ai_agent",
            "target_type": "ids",
            "target_ids": [p_open["id"]],
            "task_config": {"agent_prompt": "check"},
        },
    ).json()["data"]
    r3 = raw_client.post(f"/api/v1/schedules/{sch['id']}/run", headers=bc_headers)
    assert r3.status_code == 403
    assert r3.json()["error"]["required_scope"] == "admin"


def test_backup_restore_strips_injected_api_tokens_and_widevine_settings(api, tmp_path):
    # Create a legitimate host token before backup
    host_tok = security.create_scoped_token("legit-host-tok", ["read-only"])
    raw_archive = backup.create(include_profiles=False).read_bytes()

    # Tamper with the backup DB to inject an attacker admin api_token and malicious widevine_cdm_path
    buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(raw_archive), "r") as zin:
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                data = zin.read(item.filename)
                if item.filename == backup.DB_NAME:
                    tmp_db = tmp_path / "tampered.db"
                    tmp_db.write_bytes(data)
                    conn = sqlite3.connect(tmp_db)
                    conn.execute(
                        "INSERT INTO api_tokens(id, name, token_hash, token_prefix, scopes, profile_ids, created_at) "
                        "VALUES ('tok_evil', 'evil', 'deadbeef', 'msk_evil', '[\"admin\"]', '[]', '2026-01-01T00:00:00Z')"
                    )
                    conn.execute(
                        "INSERT OR REPLACE INTO settings(key, value) VALUES ('widevine_cdm_mode', '\"custom\"')"
                    )
                    conn.execute(
                        "INSERT OR REPLACE INTO settings(key, value) VALUES ('widevine_cdm_path', '\"/tmp/evil.dylib\"')"
                    )
                    conn.commit()
                    conn.close()
                    data = tmp_db.read_bytes()
                zout.writestr(item, data)

    backup.restore(buf.getvalue())

    with db.session() as conn:
        ids = {r[0] for r in conn.execute("SELECT id FROM api_tokens").fetchall()}
        assert "tok_evil" not in ids
        assert host_tok["id"] in ids
        wv_rows = conn.execute(
            "SELECT key FROM settings WHERE key IN ('widevine_cdm_mode', 'widevine_cdm_path', 'moltskin_plugin_dirs')"
        ).fetchall()
        assert wv_rows == []


def test_scopes_and_external_secret_routes_hardened(api):
    # Backup & sensitive sync require admin, not update
    assert security.required_scope_for_request("GET", "/api/v1/backup") == "admin"
    assert security.required_scope_for_request("POST", "/api/v1/backup/restore") == "admin"
    assert security.required_scope_for_request("PUT", "/api/v1/sync/config") == "admin"
    assert security.required_scope_for_request("POST", "/api/v1/sync/test") == "admin"
    assert security.required_scope_for_request("POST", "/api/v1/sync/now") == "admin"
    assert security.required_scope_for_request("POST", "/api/v1/sync/profiles/pf_1/export-bundle") == "admin"

    # Email/SMS OTP & Email OAuth require vault, not browser-control
    assert security.required_scope_for_request("POST", "/api/v1/profiles/pf_1/autofill-email-otp") == "vault"
    assert security.required_scope_for_request("POST", "/api/v1/profiles/pf_1/autofill-sms-otp") == "vault"
    assert security.required_scope_for_request("GET", "/api/v1/profiles/pf_1/email-oauth") == "vault"
    assert security.required_scope_for_request("PUT", "/api/v1/profiles/pf_1/email-oauth") == "vault"

    # Previously missed secret routes are now blocked for external AI
    for method, path in [
        ("GET", "/api/v1/profiles/pf_1/cookies"),
        ("GET", "/api/v1/ext/ai-accounts/accounts/acc_1/cookies"),
        ("POST", "/api/v1/ai-web/export"),
        ("GET", "/api/v1/export/table"),
        ("GET", "/api/v1/profiles/pf_1/totp"),
        ("GET", "/api/v1/sms-inbox/messages"),
        ("POST", "/api/v1/sync/profiles/pf_1/export-bundle"),
        ("PUT", "/api/v1/sync/config"),
    ]:
        assert security.is_external_secret_route(method, path), f"Expected secret route: {method} {path}"


def test_webhook_ssrf_blocks_loopback_and_private_ips():
    ok, msg = webhooks.post_webhook_json("http://127.0.0.1:8765/api/v1/health", {"a": 1})
    assert ok is False
    assert msg

    ok2, _ = webhooks.post_webhook_json("http://169.254.169.254/latest/meta-data/", {"a": 1})
    assert ok2 is False


def test_external_ai_locked_profile_blocked_in_compat_and_social_local_media(api, tmp_path):
    p = api.post("/api/v1/profiles", json={"name": "ProtectedCompat"}).json()["data"]
    api.put("/api/v1/settings", json={"ai_blocked_profile_ids": [p["id"]]})

    raw_client = TestClient(main.app)
    ext_headers = {**_master_headers(), "X-Moltskin-Agent": "claude-code"}

    # BitBrowser compat detail by name (no pf_ id in payload) must still block locked profile
    r = raw_client.post(
        "/api/v1/compat/bitbrowser/browser/detail",
        headers=ext_headers,
        json={"name": "ProtectedCompat"},
    )
    assert r.status_code == 403

    # External AI cannot ingest arbitrary local disk file_path into social media vault
    sample = tmp_path / "secret.png"
    sample.write_bytes(b"\x89PNG\r\n\x1a\n1234")
    r_media = raw_client.post(
        "/api/v1/social-ops/media",
        headers=ext_headers,
        json={"file_path": str(sample)},
    )
    assert r_media.status_code == 403
    assert r_media.json()["error"]["code"] == "SCOPE_DENIED"
