"""Regression tests for Issue #234 (safe token ACL boundaries) and Issue #230 (backup quarantine/error files)."""

from __future__ import annotations

import json
from pathlib import Path

from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
import pytest

from moltskin.services.core import backup, config, cookies as cookie_store, db, main, secret_store, security


@pytest.fixture
def api(data_dir, monkeypatch):
    monkeypatch.setenv("MOLTSKIN_KEY_BACKEND", "file")
    secret_store.clear_master_key_cache()
    db.init_db()
    token = security.get_token()
    client = TestClient(
        main.app,
        base_url="http://127.0.0.1:8765",
        headers={"Authorization": f"Bearer {token}"},
    )
    yield client
    secret_store.clear_master_key_cache()


# ---------------------------------------------------------------------------
# Issue #234: safe (`browser-control`) tokens cannot invoke credential autofill
# or built-in Side Agent execution / approval endpoints.
# ---------------------------------------------------------------------------


def test_issue234_required_scopes_for_autofill_and_side_agent_routes():
    # Credential autofill routes always require explicit `vault` scope
    assert security.required_scope_for_request("POST", "/api/v1/profiles/pf_123/autofill") == "vault"
    assert security.required_scope_for_request("POST", "/api/v1/vault/item_1/autofill") == "vault"

    # Built-in Side Agent execution, self-approval, thread history & control routes require `admin`
    for method, route in (
        ("POST", "/api/v1/agent/chat"),
        ("POST", "/api/v1/agent/confirm"),
        ("POST", "/api/v1/agent/takeover"),
        ("POST", "/api/v1/agent/rewind"),
        ("POST", "/api/v1/agent/reset"),
        ("POST", "/api/v1/agent/stop"),
        ("POST", "/api/v1/agent/transcribe"),
        ("POST", "/api/v1/agent/export-data"),
        ("GET", "/api/v1/agent/threads"),
        ("GET", "/api/v1/agent/threads/th_1"),
        ("PATCH", "/api/v1/agent/threads/th_1"),
        ("DELETE", "/api/v1/agent/threads/th_1"),
        ("GET", "/api/v1/agent/config"),
        ("PUT", "/api/v1/agent/config"),
        ("POST", "/api/v1/agent/providers"),
    ):
        assert security.required_scope_for_request(method, route) == "admin", f"{method} {route}"

    # Per-profile memory & preview endpoints stay available under scoped browser-control (with profile ACL)
    assert security.required_scope_for_request("GET", "/api/v1/agent/memories/pf_123") == "read-only"
    assert security.required_scope_for_request("PUT", "/api/v1/agent/memories/pf_123") == "browser-control"
    assert security.required_scope_for_request("POST", "/api/v1/agent/preview/pf_123") == "browser-control"


def test_issue234_safe_token_blocked_on_profile_autofill_and_agent_confirm(api):
    created = api.post("/api/v1/profiles", json={"name": "SafeTokenTarget"})
    assert created.status_code == 201, created.text
    pid = created.json()["data"]["id"]

    tok = security.create_scoped_token(
        name="safe-agent",
        scopes=["browser-control"],
        profile_ids=[pid],
    )
    hdr = {"Authorization": f"Bearer {tok['token']}"}

    # Safe token cannot trigger profile vault autofill (with or without submit)
    r_af = api.post(f"/api/v1/profiles/{pid}/autofill", headers=hdr, json={"submit": True})
    assert r_af.status_code == 403, r_af.text
    assert r_af.json()["error"]["code"] == "SCOPE_DENIED"

    # Safe token cannot drive built-in Side Agent in auto mode or self-approve /agent/confirm
    for method, route, payload in (
        ("POST", "/api/v1/agent/chat", {"message": "login", "approval_mode": "auto"}),
        ("POST", "/api/v1/agent/confirm", {"decision": "approve", "thread_id": "t1"}),
        ("POST", "/api/v1/agent/takeover", {"profile_id": pid}),
        ("GET", "/api/v1/agent/threads", None),
    ):
        r = api.request(method, route, headers=hdr, json=payload) if payload is not None else api.request(method, route, headers=hdr)
        assert r.status_code == 403, f"Expected 403 on {method} {route}, got {r.status_code}: {r.text}"
        assert r.json()["error"]["code"] == "SCOPE_DENIED"

    # Whitelisted profile memory still works for the same scoped token
    assert api.put(f"/api/v1/agent/memories/{pid}", headers=hdr, json={"persona": "ok"}).status_code == 200


# ---------------------------------------------------------------------------
# Issue #230: backup includes & re-encrypts quarantined cookies and pending errors,
# and restore removes stale quarantined/error files absent from the backup archive.
# ---------------------------------------------------------------------------


def _seed_profile(api, name: str = "QuarantineProfile") -> tuple[str, Path]:
    res = api.post("/api/v1/profiles", json={"name": name})
    assert res.status_code == 201, res.text
    pid = res.json()["data"]["id"]
    pdir = config.profile_directory(pid)
    pdir.mkdir(parents=True, exist_ok=True)
    return pid, pdir


def test_issue230_backup_and_cross_key_restore_preserve_quarantined_and_pending_errors(api):
    pid, pdir = _seed_profile(api, "CrossKeyQuarantine")

    # Seed quarantined cookie + pending error metadata under Key A
    cookie_store._save_quarantined_cookies(
        pdir,
        [
            {
                "cookie": {
                    "name": "bad_tok",
                    "value": "secret-val-123",
                    "domain": ".example.com",
                    "path": "/",
                },
                "reason": "CDP rejected",
                "quarantined_at": "2026-12-29T00:00:00+00:00",
            }
        ],
    )
    cookie_store._write_pending_cookie_errors(
        pdir,
        {
            ".example.com\t/\tbad_tok": {
                "domain": ".example.com",
                "path": "/",
                "name": "bad_tok",
                "reason": "invalid attribute",
            }
        },
    )

    archive_path = backup.create(include_profiles=True, passphrase="strong-backup-passphrase")
    archive_bytes = archive_path.read_bytes()

    # Simulate restoring onto a machine with a brand-new host master key
    new_key = Fernet.generate_key()
    secret_store.key_path().write_bytes(new_key)
    secret_store.clear_master_key_cache()
    (pdir / cookie_store.QUARANTINED_COOKIES_FILENAME).unlink()
    (pdir / cookie_store.PENDING_ERRORS_FILENAME).unlink()

    result = backup.restore(archive_bytes, passphrase="strong-backup-passphrase")
    assert result["profiles"] >= 1

    # Quarantined cookies were re-encrypted under the NEW host master key and decrypt cleanly
    restored_q = cookie_store.read_quarantined_cookies(pdir, strict=True)
    assert len(restored_q) == 1
    assert restored_q[0]["cookie"]["name"] == "bad_tok"
    assert restored_q[0]["cookie"]["value"] == "secret-val-123"
    # Confirm old key cannot decrypt the re-encrypted live file (it's bound to new_key)
    with pytest.raises(cookie_store.CookieSnapshotError):
        cookie_store.read_quarantined_cookies(pdir, key=Fernet.generate_key(), strict=True)

    restored_errs = cookie_store.read_pending_cookie_errors(pdir)
    assert len(restored_errs) == 1
    assert restored_errs[".example.com\t/\tbad_tok"]["name"] == "bad_tok"


def test_issue230_restore_clean_backup_removes_stale_quarantined_and_pending_errors(api):
    pid, pdir = _seed_profile(api, "CleanRestoreProfile")
    cookie_store.write_chromium_cookies(
        pdir,
        [{"name": "sid", "value": "clean-v1", "domain": ".example.com", "path": "/"}],
        mode="replace",
    )

    # Take a clean backup before any quarantine/error files exist
    clean_archive = backup.create(include_profiles=True).read_bytes()

    # Later, stale quarantined cookies (even encrypted with a foreign key) and pending errors appear
    foreign_key = Fernet.generate_key()
    cookie_store._save_quarantined_cookies(
        pdir,
        [{"name": "stale_q", "value": "dirty", "domain": ".dirty.test", "path": "/"}],
        key=foreign_key,
    )
    (pdir / cookie_store.PENDING_ERRORS_FILENAME).write_text(
        json.dumps([{"domain": ".dirty.test", "name": "stale_q", "error": "stale"}]),
        encoding="utf-8",
    )
    assert (pdir / cookie_store.QUARANTINED_COOKIES_FILENAME).is_file()
    assert (pdir / cookie_store.PENDING_ERRORS_FILENAME).is_file()

    # Restoring the clean backup must remove both stale files rather than leaving them behind
    backup.restore(clean_archive)
    assert not (pdir / cookie_store.QUARANTINED_COOKIES_FILENAME).exists()
    assert not (pdir / cookie_store.PENDING_ERRORS_FILENAME).exists()
    assert cookie_store.read_quarantined_cookies(pdir, strict=True) == []
    assert cookie_store.read_pending_cookie_errors(pdir) == {}
