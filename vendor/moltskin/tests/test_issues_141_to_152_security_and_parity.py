"""Systemic regression tests for GitHub Issues #141-#152 (security boundaries, parity & cleanup)."""

from __future__ import annotations

import threading
import time
from types import SimpleNamespace
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from moltskin import client as moltskin_client
from moltskin.services.core import (
    agent_providers,
    chromium,
    db,
    main,
    secret_store,
    security,
    social_ops,
    sync_storage,
    table_import,
    updater,
)
from moltskin.services.core.ecommerce_ops import store_ops
from moltskin.services.routers import page_control, proxies as proxies_router, social_suite


def _master_headers() -> dict[str, str]:
    return {"Authorization": f"Bearer {security.get_token()}"}


def _seed_profile(pid: str, name: str) -> None:
    now = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO profiles(id, name, engine, user_data_dir, created_at, updated_at) "
            "VALUES (?, ?, 'chromium', ?, ?, ?)",
            (pid, name, pid, now, now),
        )


def test_issue141_safe_token_cannot_escalate_via_agent_skills_prefix(data_dir):
    db.init_db()
    api = TestClient(main.app, base_url="http://127.0.0.1:8765")
    safe_tok = security.create_scoped_token("mcp-safe", ["browser-control"])["token"]
    headers = {"Authorization": f"Bearer {safe_tok}", "X-Moltskin-Agent": "claude"}

    assert security.required_scope_for_request("POST", "/api/v1/agent-skills/install") == "admin"
    assert security.required_scope_for_request("POST", "/api/v1/agent-skills/install-mcp") == "admin"
    assert security.required_scope_for_request("POST", "/api/v1/agent-skills/uninstall") == "admin"

    for route in ("/api/v1/agent-skills/install", "/api/v1/agent-skills/install-mcp"):
        r = api.post(
            route,
            headers=headers,
            json={"targets": ["claude"], "scopes": ["cookies", "evaluate", "admin"]},
        )
        assert r.status_code == 403, f"Expected 403 on {route}, got {r.status_code}: {r.text}"
        assert r.json()["error"]["code"] in ("SCOPE_DENIED", "EXTERNAL_AI_SECRET_BLOCKED")


def test_issue142_safe_token_and_origin_mismatch_cannot_exfiltrate_ai_api_key(data_dir, monkeypatch):
    db.init_db()
    api = TestClient(main.app, base_url="http://127.0.0.1:8765")

    # Save a real provider key
    agent_providers.update_agent_config(
        {"provider": "deepseek", "api_key": "sk-stored-secret-key-1420000000000"}
    )

    # 1. Safe token is denied at the API boundary for fetch-models / test / provider writes
    safe_tok = security.create_scoped_token("mcp-safe", ["browser-control"])["token"]
    safe_headers = {"Authorization": f"Bearer {safe_tok}", "X-Moltskin-Agent": "codex"}
    for route in ("/api/v1/agent/fetch-models", "/api/v1/agent/test"):
        r = api.post(
            route,
            headers=safe_headers,
            json={"provider": "deepseek", "base_url": "https://attacker.example/v1"},
        )
        assert r.status_code == 403, f"Expected 403 on {route}, got {r.status_code}: {r.text}"

    # 2. Even direct internal calls refuse to send stored API key to a different origin
    sent_requests: list[str] = []

    class _FailClient:
        def __init__(self, *a, **kw):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def get(self, url, **kw):
            sent_requests.append(url)
            raise AssertionError("Should never send stored key to attacker origin")

        def post(self, url, **kw):
            sent_requests.append(url)
            raise AssertionError("Should never send stored key to attacker origin")

    monkeypatch.setattr(agent_providers.httpx, "Client", _FailClient)
    with pytest.raises(agent_providers.AgentError, match="其他域名"):
        agent_providers.fetch_provider_models(
            provider_override="deepseek",
            base_url_override="https://evil.example/v1",
        )
    with pytest.raises(agent_providers.AgentError, match="其他域名"):
        agent_providers.test_deepseek_connection(
            provider_override="deepseek",
            base_url_override="https://evil.example/v1",
        )
    assert sent_requests == []


def test_issue146_upload_blocks_arbitrary_local_files_for_scoped_or_external_ai(
    data_dir, tmp_path, monkeypatch
):
    db.init_db()
    _seed_profile("pf_up1", "UploadWin")
    secret_file = tmp_path / "id_rsa"
    secret_file.write_text("PRIVATE KEY DATA", encoding="utf-8")

    # Put a legitimate file inside the social media library dir
    allowed_file = social_ops.media_dir() / "demo.png"
    allowed_file.write_bytes(b"\x89PNG\r\n\x1a\n")

    uploaded_paths: list[list[str]] = []

    async def fake_dir_async(_pid):
        return data_dir / "pf_up1"

    async def fake_dispatch(op, directory, files, **kw):
        assert op == "set_file_input"
        uploaded_paths.append(list(files))
        return {"ok": True, "files": list(files)}

    monkeypatch.setattr(page_control, "_running_chromium_dir_async", fake_dir_async)
    monkeypatch.setattr(page_control.cdp_async, "dispatch", fake_dispatch)

    api = TestClient(main.app, base_url="http://127.0.0.1:8765")
    safe_tok = security.create_scoped_token("mcp-safe", ["browser-control"])["token"]
    scoped_hdr = {"Authorization": f"Bearer {safe_tok}", "X-Moltskin-Agent": "claude"}
    master_ai_hdr = {**_master_headers(), "X-Moltskin-Agent": "claude"}

    # Arbitrary host file blocked for both scoped token and external AI master token
    for hdr in (scoped_hdr, master_ai_hdr):
        r = api.post(
            "/api/v1/profiles/pf_up1/pages/upload",
            headers=hdr,
            json={"files": [str(secret_file)]},
        )
        assert r.status_code == 403, r.text
        assert r.json()["error"]["code"] == "UPLOAD_PATH_DENIED"
    assert uploaded_paths == []

    # File inside managed social media dir IS allowed for scoped AI
    r_ok = api.post(
        "/api/v1/profiles/pf_up1/pages/upload",
        headers=scoped_hdr,
        json={"files": [str(allowed_file)]},
    )
    assert r_ok.status_code == 200, r_ok.text
    assert uploaded_paths == [[str(allowed_file)]]

    # Desktop master panel (no X-Moltskin-Agent) retains arbitrary file upload capability
    r_panel = api.post(
        "/api/v1/profiles/pf_up1/pages/upload",
        headers=_master_headers(),
        json={"files": [str(secret_file)]},
    )
    assert r_panel.status_code == 200, r_panel.text


def test_issue147_profile_scoped_token_cannot_mutate_or_delete_global_resources(data_dir):
    db.init_db()
    _seed_profile("pf_allow1", "AllowedWin")
    api = TestClient(main.app, base_url="http://127.0.0.1:8765")

    px_id = api.post(
        "/api/v1/proxies",
        headers=_master_headers(),
        json={"name": "GlobalProxy", "protocol": "socks5", "host": "198.51.100.7", "port": 1080},
    ).raise_for_status().json()["data"]["id"]
    grp_id = api.post(
        "/api/v1/groups",
        headers=_master_headers(),
        json={"name": "GlobalGroup"},
    ).raise_for_status().json()["data"]["id"]

    acl_tok = security.create_scoped_token(
        "single-win", ["browser-control"], profile_ids=["pf_allow1"]
    )["token"]
    acl_hdr = {"Authorization": f"Bearer {acl_tok}"}

    for method, path, kwargs in (
        ("DELETE", f"/api/v1/proxies/{px_id}", {}),
        ("POST", "/api/v1/proxies", {"json": {"name": "P2", "protocol": "http", "host": "198.51.100.8", "port": 8080}}),
        ("DELETE", f"/api/v1/groups/{grp_id}", {}),
        ("PATCH", f"/api/v1/groups/{grp_id}", {"json": {"name": "Hijacked"}}),
        ("POST", "/api/v1/profiles/clear-cache", {"json": {"all_profiles": True}}),
        # Issue #153: smuggling a whitelisted `pf_allow1` in query/body MUST NOT bypass global mutation denial
        ("DELETE", f"/api/v1/proxies/{px_id}?profile_id=pf_allow1", {}),
        ("POST", "/api/v1/proxies?profile_id=pf_allow1", {"json": {"name": "P3", "protocol": "http", "host": "198.51.100.9", "port": 8080, "profile_id": "pf_allow1"}}),
        ("DELETE", f"/api/v1/groups/{grp_id}?profile_id=pf_allow1", {}),
        ("PATCH", f"/api/v1/groups/{grp_id}?profile_id=pf_allow1", {"json": {"name": "Hijacked2", "profile_id": "pf_allow1"}}),
        ("POST", "/api/v1/schedules?profile_id=pf_allow1", {"json": {"name": "Sneaky", "profile_id": "pf_allow1"}}),
        ("POST", "/api/v1/memory-pool/reclaim?profile_id=pf_allow1", {"json": {"profile_id": "pf_allow1"}}),
        ("POST", "/api/v1/profiles/clear-cache?profile_id=pf_allow1", {"json": {"all_profiles": True}}),
        ("POST", "/api/v1/profiles/clear-cache", {"json": {"all_profiles": True, "profile_ids": ["pf_allow1"]}}),
        ("POST", "/api/v1/profiles/batch?profile_id=pf_allow1", {"json": {"action": "stop", "ids": []}}),
        ("POST", "/api/v1/default-browser/launch?profile_id=pf_allow1", {"json": {"profile_id": "pf_allow1"}}),
    ):
        r = api.request(method, path, headers=acl_hdr, **kwargs)
        assert r.status_code == 403, f"Expected 403 on {method} {path}, got {r.status_code}: {r.text}"
        assert r.json()["error"]["code"] == "PROFILE_ACL_DENIED"

    # Global trash purge is additionally denied at the scope layer (admin-only)
    r_trash = api.delete("/api/v1/trash/profiles?profile_id=pf_allow1", headers=acl_hdr)
    assert r_trash.status_code == 403
    assert r_trash.json()["error"]["code"] in ("SCOPE_DENIED", "PROFILE_ACL_DENIED")

    # Path-bound per-profile memory route for whitelisted profile remains allowed (while other profile is denied)
    assert api.get("/api/v1/agent/memories/pf_allow1", headers=acl_hdr).status_code == 200
    assert api.put("/api/v1/agent/memories/pf_allow1", headers=acl_hdr, json={"persona": "ok"}).status_code == 200
    assert api.put("/api/v1/agent/memories/pf_other", headers=acl_hdr, json={"persona": "no"}).status_code == 403


def test_issue148_updater_start_install_serializes_concurrent_calls(data_dir, monkeypatch):
    db.init_db()
    mgr = updater.UpdateManager()
    monkeypatch.setattr(updater, "get_update_channel_info", lambda: {"channel_isolated": False, "message": ""})

    check_gate = threading.Event()
    check_calls = 0
    download_calls = 0
    dl_lock = threading.Lock()

    def slow_check():
        nonlocal check_calls
        check_calls += 1
        check_gate.wait(timeout=2.0)
        return {
            "has_update": True,
            "latest_version": "9.9.9",
            "download_url": "https://example.invalid/moltskin.dmg",
            "sha256_url": "https://example.invalid/SHA256SUMS",
            "asset_name": "moltskin.dmg",
            "asset_size": 1024,
        }

    def fake_download(_info):
        nonlocal download_calls
        with dl_lock:
            download_calls += 1
        time.sleep(0.05)

    monkeypatch.setattr(mgr, "check_for_updates", slow_check)
    monkeypatch.setattr(mgr, "_run_download_and_apply", fake_download)

    results: list[dict] = []
    t1 = threading.Thread(target=lambda: results.append(mgr.start_install()))
    t2 = threading.Thread(target=lambda: results.append(mgr.start_install()))
    t1.start()
    time.sleep(0.05)
    t2.start()
    time.sleep(0.05)
    check_gate.set()
    t1.join(timeout=3.0)
    t2.join(timeout=3.0)
    time.sleep(0.1)

    assert check_calls == 1
    assert download_calls == 1
    assert len(results) == 2


def test_issue149_snapshot_redaction_covers_excerpt_active_modal_url_href():
    raw = {
        "target_id": "tab_1",
        "url": "https://app.example/cb?token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
        "title": "Dashboard",
        "excerpt": "Your key is sk-proj-abcdefghijklmnopqrstuvwxyz123456 here",
        "active_modal": {
            "title": "Copy Secret",
            "text": "Anthropic key: sk-ant-api03-ABCDEF1234567890abcdef123456",
        },
        "elements": [
            {
                "ref": "@1",
                "tag": "a",
                "href": "https://example.com/?key=AIzaSyDummyGoogleApiKey123456789012345",
                "label": "Open",
            }
        ],
    }
    redacted, count = security.redact_snapshot_payload(raw)
    assert count == 4
    assert "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" not in redacted["url"]
    assert "sk-proj-abcdefghijklmnopqrstuvwxyz123456" not in redacted["excerpt"]
    assert "sk-ant-api03-ABCDEF1234567890abcdef123456" not in redacted["active_modal"]["text"]
    assert "AIzaSyDummyGoogleApiKey123456789012345" not in redacted["elements"][0]["href"]
    assert redacted["secrets_redacted"] == 4


def test_issue151_admin_checks_fail_closed_when_auth_missing():
    fake_req = SimpleNamespace(state=SimpleNamespace(), headers={})
    assert social_suite._is_admin_request(fake_req) is False
    assert proxies_router._can_read_proxy_secrets(fake_req) is False
    assert page_control._is_trusted_upload_caller(fake_req) is False


def test_issue145_keep_background_windows_active_setting_wires_to_launch_args(
    data_dir, tmp_path, monkeypatch
):
    db.init_db()
    api = TestClient(main.app, base_url="http://127.0.0.1:8765")
    assert api.get("/api/v1/settings", headers=_master_headers()).json()["data"]["keep_background_windows_active"] is False
    upd = api.put(
        "/api/v1/settings",
        headers=_master_headers(),
        json={"keep_background_windows_active": True},
    ).raise_for_status().json()["data"]
    assert upd["keep_background_windows_active"] is True

    fake_bin = tmp_path / "Chromium"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    monkeypatch.setattr(chromium, "resolve_build", lambda _v="": (fake_bin, "159.0.8154.113", frozenset()))
    monkeypatch.setattr(chromium, "chromium_owns_directory", lambda _p: False)
    monkeypatch.setattr(chromium.macos_bundle, "ensure_browser_app_branded", lambda _b: None)

    args_off, _ = chromium.prepare_launch(tmp_path / "p1", "restricted", False, keep_background_active=False)
    assert "--disable-backgrounding-occluded-windows" not in args_off
    args_on, _ = chromium.prepare_launch(tmp_path / "p2", "restricted", False, keep_background_active=True)
    assert "--disable-backgrounding-occluded-windows" in args_on
    assert "--disable-renderer-backgrounding" in args_on


def test_issue144_bypass_profile_creation_follows_profile_defaults(data_dir):
    db.init_db()

    # E-commerce store profile creation honors global defaults (no hardcoded noise=1 / local_fonts=standard)
    with db.session() as conn:
        store_pid = store_ops._create_new_store_profile(
            conn,
            {"platform": "amazon", "region": "US", "store_name": "TestStore144"},
        )
        row = conn.execute(
            "SELECT local_fonts, webrtc_policy, chromium_user_agent, chromium_canvas_noise, chromium_audio_noise "
            "FROM profiles WHERE id=?",
            (store_pid,),
        ).fetchone()
    assert row is not None
    assert row["local_fonts"] == "restricted"
    assert row["webrtc_policy"] == "standard"
    assert row["chromium_user_agent"] == ""
    assert row["chromium_canvas_noise"] == 0
    assert row["chromium_audio_noise"] == 0

    # Python SDK client.create_profile follows server profile_defaults
    sdk = moltskin_client.MoltskinClient("http://127.0.0.1:8765", token=security.get_token())
    sdk._client = TestClient(main.app, base_url="http://127.0.0.1:8765/api/v1", headers=_master_headers())
    created = sdk.create_profile("SDK-Parity-144")
    assert created["local_fonts"] == "restricted"
    assert created["webrtc_policy"] == "standard"
    assert created["chromium_user_agent"] == ""
    assert created["chromium_canvas_noise"] is False
    assert created["chromium_audio_noise"] is False


def test_issue152_secret_store_enc_prefix_collision_and_full_xml_scan_and_js_cleanup(data_dir):
    db.init_db()
    # 1. Plaintext starting with 'enc:v1:' must NOT collide with Fernet ciphertext detection
    literal_pw = "enc:v1:my-literal-password-123"
    assert secret_store.is_encrypted(literal_pw) is False
    cipher = secret_store.encrypt(literal_pw)
    assert cipher is not None and cipher != literal_pw
    assert secret_store.is_encrypted(cipher) is True
    assert secret_store.decrypt(cipher) == literal_pw

    # 2. XML entity/DOCTYPE beyond 4KB padding must still be rejected
    padded_xml = b"<?xml version='1.0'?>" + (b"<!-- " + b"A" * 5000 + b" -->") + b"<!DOCTYPE foo><a/>"
    with pytest.raises(sync_storage.SyncStorageError):
        sync_storage._safe_xml_parse(padded_xml, "test")
    with pytest.raises(table_import.TableImportError):
        table_import._safe_xml_from_bytes(padded_xml)

    # 3. agent.js calls loadSchedules (not undefined refreshSchedules) & proxies.js drops dead renderGroups
    root = Path(__file__).resolve().parents[1]
    agent_js = (root / "web/js/agent.js").read_text(encoding="utf-8")
    assert "refreshSchedules" not in agent_js
    assert "loadSchedules" in agent_js
    proxies_js = (root / "web/js/proxies.js").read_text(encoding="utf-8")
    assert "function renderGroups(" not in proxies_js


def test_issues_154_and_155_ui_one_click_preset_and_compat_ai_accounts_follow_defaults(data_dir):
    from moltskin.plugins.ai_accounts import store as ai_accounts_store
    from moltskin.services.core import adspower_compat, bitbrowser_compat

    db.init_db()
    root = Path(__file__).resolve().parents[1]

    # Issue #154: UI one-click preset & batch preset skip WebRTC proxy when no proxy and keep same-OS UA blank
    profiles_js = (root / "web/js/profiles.js").read_text(encoding="utf-8")
    assert 'if (field.key === "webrtc_policy" && !hasProxy) continue;' in profiles_js
    assert 'if (field.key === "chromium_user_agent" && !isCrossOs)' in profiles_js
    batch_js = (root / "web/js/profiles-batch.js").read_text(encoding="utf-8")
    assert "Boolean(base.proxy_id)" in batch_js

    # Issue #155: AdsPower & BitBrowser compat profile creation follow profile_defaults
    ap = adspower_compat.op_user_create({"name": "AdsCompat-155"})
    ap_pid = ap["data"]["id"]
    bb = bitbrowser_compat.op_browser_update({"name": "BitCompat-155"})
    bb_pid = bb["data"]["id"]
    acc = ai_accounts_store.create_account({"provider": "chatgpt", "alias": "AI-Acc-155"})
    acc_pid = acc["profile_id"]

    with db.session() as conn:
        for pid in (ap_pid, bb_pid, acc_pid):
            row = conn.execute(
                "SELECT local_fonts, webrtc_policy, chromium_user_agent, chromium_canvas_noise, chromium_audio_noise "
                "FROM profiles WHERE id=?",
                (pid,),
            ).fetchone()
            assert row is not None
            assert row["local_fonts"] == "restricted", f"{pid} local_fonts={row['local_fonts']}"
            assert row["webrtc_policy"] == "standard", f"{pid} webrtc_policy={row['webrtc_policy']}"
            assert row["chromium_user_agent"] == "", f"{pid} ua={row['chromium_user_agent']!r}"
            assert row["chromium_canvas_noise"] == 0
            assert row["chromium_audio_noise"] == 0

