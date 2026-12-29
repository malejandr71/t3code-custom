"""Regression tests for Issues #157, #158, #160, #161, and #163."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from moltskin.services.core import db, main, secret_store, security, table_import, vault

REPO_ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def api(builtin_plugins):
    token = security.get_token()
    with TestClient(
        main.app,
        base_url="http://127.0.0.1:8765",
        headers={"Authorization": f"Bearer {token}"},
    ) as client:
        yield client


def _master_headers(agent: str = "") -> dict[str, str]:
    headers = {"Authorization": f"Bearer {security.get_token()}"}
    if agent:
        headers["X-Moltskin-Agent"] = agent
    return headers


def _seed_profile(api_client: TestClient, name: str, *, tags: list[str] | None = None, **extra) -> dict:
    payload = {"name": name, "tags": tags or [], **extra}
    res = api_client.post("/api/v1/profiles", headers=_master_headers(), json=payload)
    assert res.status_code == 201, res.text
    return res.json()["data"]


def test_issue_157_table_import_direct_keeps_webrtc_standard_and_proxied_uses_proxy(api):
    csv_bytes = (
        "窗口名称,代理,平台\n"
        "DirectImportWin,,chatgpt\n"
        "ProxiedImportWin,socks5://127.0.0.1:10808,chatgpt\n"
    ).encode("utf-8")

    committed = table_import.commit_table(
        file_bytes=csv_bytes,
        filename="batch.csv",
        randomize_fingerprint=True,
        sync_vault=False,
    )
    assert len(committed["created_profiles"]) == 2

    profiles = {p["name"]: p for p in api.get("/api/v1/profiles").json()["data"]["items"]}
    direct = profiles["DirectImportWin"]
    proxied = profiles["ProxiedImportWin"]

    assert direct["proxy"] is None
    assert direct["webrtc_policy"] == "standard"
    assert proxied["proxy"] is not None
    assert proxied["webrtc_policy"] == "proxy"


def test_issue_158_profile_edit_omitting_tags_preserves_existing_tags_and_ui_guards_ftags(api):
    profiles_js = (REPO_ROOT / "web/js/profiles.js").read_text(encoding="utf-8")
    assert 'if ($("fTags"))' in profiles_js
    assert 'tags: ($("fTags")?.value || "")' not in profiles_js

    created = api.post(
        "/api/v1/profiles",
        json={"name": "TaggedWin", "tags": ["vip", "us-west"]},
    )
    assert created.status_code == 201
    pid = created.json()["data"]["id"]
    assert created.json()["data"]["tags"] == ["vip", "us-west"]

    # Editing remark without passing `tags` must keep existing tags intact.
    patched = api.patch(f"/api/v1/profiles/{pid}", json={"remark": "edited remark"})
    assert patched.status_code == 200
    assert patched.json()["data"]["tags"] == ["vip", "us-west"]
    assert patched.json()["data"]["remark"] == "edited remark"


def test_issue_160_vault_enforces_profile_acl_and_masks_totp_for_external_ai(data_dir):
    db.init_db()
    api_client = TestClient(main.app, base_url="http://127.0.0.1:8765")

    prof_a = _seed_profile(api_client, "VaultWinA")
    prof_b = _seed_profile(api_client, "VaultWinB")
    pid_a = prof_a["id"]
    pid_b = prof_b["id"]

    totp_secret = "JBSWY3DPEHPK3PXP"
    item_a = vault.create_item(
        title="Account A",
        platform="x",
        username="alice",
        password="pwA",
        totp_secret=totp_secret,
        profile_id=pid_a,
    )
    item_b = vault.create_item(
        title="Account B",
        platform="x",
        username="bob",
        password="pwB",
        totp_secret=totp_secret,
        profile_id=pid_b,
    )
    item_global = vault.create_item(
        title="Global Unbound",
        platform="github",
        username="root",
        password="pwG",
        totp_secret=totp_secret,
        profile_id="",
    )

    # Mint a profile-scoped token with `vault` scope restricted strictly to pid_a.
    minted = security.create_scoped_token(
        name="vault-scoped-a",
        scopes=["vault"],
        profile_ids=[pid_a],
    )
    scoped_headers = {"Authorization": f"Bearer {minted['token']}"}

    # 1) GET /api/v1/vault must return ONLY pid_a's items (never pid_b or unbound global entries).
    listed = api_client.get("/api/v1/vault", headers=scoped_headers)
    assert listed.status_code == 200, listed.text
    rows = listed.json()["data"]
    assert [r["id"] for r in rows] == [item_a["id"]]
    assert len(rows[0]["totp_code"]) == 6

    # 2) Querying another profile explicitly is forbidden.
    assert api_client.get(f"/api/v1/vault?profile_id={pid_b}", headers=scoped_headers).status_code == 403

    # 3) Single-item operations on pid_b or unbound global items must return 403 PROFILE_ACL_DENIED.
    for blocked_id in (item_b["id"], item_global["id"]):
        for method, suffix, body in (
            ("PATCH", "", {"title": "hijacked"}),
            ("DELETE", "", None),
            ("POST", "/reveal", None),
            ("POST", "/autofill", {"profile_id": pid_a}),
        ):
            r = api_client.request(
                method,
                f"/api/v1/vault/{blocked_id}{suffix}",
                headers=scoped_headers,
                json=body,
            )
            assert r.status_code == 403, f"Expected 403 on {method} /vault/{blocked_id}{suffix}, got {r.status_code}"
            assert r.json()["error"]["code"] in ("PROFILE_ACL_DENIED", "EXTERNAL_AI_SECRET_BLOCKED")

    # 4) Creating unbound or cross-profile items, or reassigning item_a to pid_b, must fail with 403.
    for bad_payload in (
        {"title": "Unbound", "profile_id": ""},
        {"title": "Cross", "profile_id": pid_b},
    ):
        r = api_client.post("/api/v1/vault", headers=scoped_headers, json=bad_payload)
        assert r.status_code == 403
        assert r.json()["error"]["code"] == "PROFILE_ACL_DENIED"

    r_reassign = api_client.patch(
        f"/api/v1/vault/{item_a['id']}",
        headers=scoped_headers,
        json={"profile_id": pid_b},
    )
    assert r_reassign.status_code == 403
    assert r_reassign.json()["error"]["code"] == "PROFILE_ACL_DENIED"

    # 5) Creating within allowed pid_a succeeds; and even with ai_block_external_secret_routes disabled,
    #    reveal works ONLY for pid_a and STILL fails with PROFILE_ACL_DENIED for pid_b & unbound items.
    r_create_ok = api_client.post(
        "/api/v1/vault",
        headers=scoped_headers,
        json={"title": "Allowed New", "profile_id": pid_a, "username": "alice2"},
    )
    assert r_create_ok.status_code == 201
    assert api_client.put(
        "/api/v1/settings",
        headers=_master_headers(),
        json={"ai_block_external_secret_routes": False},
    ).status_code == 200
    r_reveal_ok = api_client.post(f"/api/v1/vault/{item_a['id']}/reveal", headers=scoped_headers)
    assert r_reveal_ok.status_code == 200
    assert r_reveal_ok.json()["data"]["password"] == "pwA"
    for blocked_id in (item_b["id"], item_global["id"]):
        r_rev_deny = api_client.post(f"/api/v1/vault/{blocked_id}/reveal", headers=scoped_headers)
        assert r_rev_deny.status_code == 403
        assert r_rev_deny.json()["error"]["code"] == "PROFILE_ACL_DENIED"

    # 6) Global import-from-profiles is blocked for profile-scoped tokens.
    assert api_client.post("/api/v1/vault/import-from-profiles", headers=scoped_headers).status_code == 403

    # 7) External AI (X-Moltskin-Agent) cannot see locked profiles or live TOTP codes via GET /vault.
    assert api_client.put(
        "/api/v1/settings",
        headers=_master_headers(),
        json={"ai_blocked_profile_ids": [pid_b], "ai_block_external_secret_routes": True},
    ).status_code == 200

    ai_list = api_client.get("/api/v1/vault", headers=_master_headers(agent="codex"))
    assert ai_list.status_code == 200
    ai_items = ai_list.json()["data"]
    assert all(it["profile_id"] != pid_b for it in ai_items)
    a_entry = next(it for it in ai_items if it["id"] == item_a["id"])
    assert a_entry["has_totp"] is True
    assert a_entry["totp_code"] == ""
    assert a_entry["totp_remaining"] == 0

    # Desktop panel (no X-Moltskin-Agent) still receives all items and live TOTP codes.
    panel_list = api_client.get("/api/v1/vault", headers=_master_headers()).json()["data"]
    panel_b = next(it for it in panel_list if it["id"] == item_b["id"])
    assert len(panel_b["totp_code"]) == 6
    with db.session() as conn:
        enc_pw = conn.execute("SELECT password_enc FROM vault_items WHERE id=?", (item_b["id"],)).fetchone()["password_enc"]
    assert secret_store.decrypt(enc_pw) == "pwB"


def test_issue_161_ai_import_defaults_to_create_new_and_preserves_existing_session(api):
    modals_html = (REPO_ROOT / "moltskin/plugins/ai_web/web/partials/modals.html").read_text(encoding="utf-8")
    assert '<option value="create_new" selected>' in modals_html

    # Existing Claude window with live session cookie
    existing = api.post("/api/v1/ai-web", json={"platform": "claude", "fp_mode": "pure_native"}).json()["data"]
    existing_pid = existing["profile_id"]
    ck_seed = api.put(
        f"/api/v1/profiles/{existing_pid}/cookies",
        json={
            "mode": "replace",
            "cookies": [
                {
                    "domain": ".claude.ai",
                    "name": "sessionKey",
                    "value": "existing_live_session",
                    "path": "/",
                    "secure": True,
                    "httpOnly": True,
                    "expires": 1999999999,
                }
            ],
        },
    )
    assert ck_seed.status_code == 200, ck_seed.text

    # Import a different Claude cookie bundle without specifying overwrite_existing -> MUST create new window!
    bundle = {
        "kind": "moltskin_ai_env_bundle",
        "environments": [
            {
                "name": existing["name"],
                "ai_guard": {"platform": "claude", "fp_mode": "pure_native"},
                "cookies": [
                    {
                        "domain": ".claude.ai",
                        "name": "sessionKey",
                        "value": "imported_other_session",
                        "path": "/",
                        "secure": True,
                        "httpOnly": True,
                        "expires": 1999999999,
                    }
                ],
            }
        ],
    }
    res = api.post("/api/v1/ai-web/import", json={"bundle": bundle})
    assert res.status_code == 200, res.text
    data = res.json()["data"]
    assert data["created"] == 1
    assert data["updated"] == 0
    new_pid = data["items"][0]["profile_id"]
    assert new_pid != existing_pid

    # Existing window's cookies MUST remain intact!
    existing_cks = api.get(f"/api/v1/profiles/{existing_pid}/cookies").json()["data"]["cookies"]
    assert any(c["name"] == "sessionKey" and c["value"] == "existing_live_session" for c in existing_cks)

    new_cks = api.get(f"/api/v1/profiles/{new_pid}/cookies").json()["data"]["cookies"]
    assert any(c["name"] == "sessionKey" and c["value"] == "imported_other_session" for c in new_cks)


def test_issue_163_harden_window_respects_proxy_presence_for_webrtc_policy(api):
    # 1) Direct-connect profile (no proxy) stuck with webrtc_policy="proxy" is flagged at_risk and repaired to "standard".
    direct = api.post(
        "/api/v1/profiles",
        json={"name": "DirectDeepSeek", "social_platform": "deepseek", "webrtc_policy": "proxy"},
    ).json()["data"]
    direct_id = direct["id"]

    before_list = api.get("/api/v1/ai-web?platform=deepseek").json()["data"]["windows"]
    before_direct = next(w for w in before_list if w["profile_id"] == direct_id)
    assert before_direct["webrtc_ok"] is False
    assert before_direct["stability_grade"] == "at_risk"

    hardened_direct = api.post(f"/api/v1/ai-web/{direct_id}/harden", json={}).json()["data"]
    assert hardened_direct["webrtc_policy"] == "standard"
    assert hardened_direct["webrtc_ok"] is True
    assert hardened_direct["persona_ok"] is True
    assert hardened_direct["needs_harden"] is False
    assert hardened_direct["stability_grade"] == "hardened"

    # Verify DB persisted "standard"
    direct_prof = api.get(f"/api/v1/profiles/{direct_id}").json()["data"]
    assert direct_prof["webrtc_policy"] == "standard"

    # 2) Proxied profile hardened via 1-click harden MUST set webrtc_policy="proxy".
    px = api.post(
        "/api/v1/proxies",
        json={"name": "US Proxy", "protocol": "socks5", "host": "127.0.0.1", "port": 10809},
    ).json()["data"]
    proxied = api.post(
        "/api/v1/profiles",
        json={"name": "ProxiedClaude", "social_platform": "claude", "proxy_id": px["id"], "webrtc_policy": "standard"},
    ).json()["data"]
    proxied_id = proxied["id"]

    hardened_proxied = api.post(f"/api/v1/ai-web/{proxied_id}/harden", json={}).json()["data"]
    assert hardened_proxied["webrtc_policy"] == "proxy"
    assert hardened_proxied["webrtc_ok"] is True
    assert hardened_proxied["needs_harden"] is False
    assert api.get(f"/api/v1/profiles/{proxied_id}").json()["data"]["webrtc_policy"] == "proxy"
