"""Permanent structural CI guardrails (Defenses 1 & 2):

1. Full-route OpenAPI security matrix audit across ALL core + built-in plugin endpoints:
   - Unauthenticated access denied on every non-public API route
   - Read-only tokens denied on every mutating route and leak zero canary secrets
   - External AI callers (`X-Moltskin-Agent`) leak zero canary secrets on every GET route
   - Profile-scoped tokens cannot read cross-profile data or global secrets on ANY GET route
   - Profile-scoped tokens get 403 on EVERY `{profile_id}` route for unauthorized profiles
   - Global non-profile mutation routes reject `profile_id` parameter smuggling with 403

2. Single-source-of-truth profile creation & hardening parity across all 6 backend entry points:
   - Direct (no-proxy) profiles stay on `webrtc_policy='standard'` (never implicitly `'proxy'`)
   - Proxied profiles auto-upgrade to `webrtc_policy='proxy'`
   - Same-OS profiles keep `chromium_user_agent=''` (native Chromium live UA)
   - All entry points follow saved `profile_defaults['local_fonts']`
"""

from __future__ import annotations

import re

from fastapi.testclient import TestClient

from moltskin.plugins.ai_accounts import store as ai_accounts_store
from moltskin.services.core import (
    adspower_compat,
    ai_web_ops,
    bitbrowser_compat,
    db,
    main,
    profile_defaults,
    security,
    sms_otp,
    table_import,
    team_sync,
    vault,
)

# Public API routes intentionally reachable without a bearer token.
_INTENTIONAL_PUBLIC_API_ROUTES = frozenset({
    ("GET", "/api/v1/health"),
})

# Destructive/process-spawning routes excluded from blind mutation sweeps.
_SKIP_BLIND_MUTATION_SUBSTRINGS = (
    "/launch",
    "/open",
    "/browser/open",
    "/start",
    "/prepare-quit",
    "/update/",
    "/self-test",
    "/verify",
    "/check-all",
    "/warmup",
    "/run",
)


def _master_headers(agent: str = "") -> dict[str, str]:
    headers = {"Authorization": f"Bearer {security.get_token()}"}
    if agent:
        headers["X-Moltskin-Agent"] = agent
    return headers


def test_defense1_all_routes_auth_readonly_and_canary_secret_audit(builtin_plugins):
    """Sweep EVERY registered OpenAPI `/api/` route with canary secrets across 4 caller tiers."""
    client = TestClient(main.app, base_url="http://127.0.0.1:8765")
    master = _master_headers()

    canaries = {
        "VAULT_PW": "CANARY_VAULT_PW_9911",
        "PROXY_PW": "CANARY_PROXY_PW_8822",
        "REFRESH_TOK": "CANARY_REFRESH_TOK_7733",
        "WEBHOOK_TOK": "CANARY_NOTIFY_HOOK_6644",
        "S3_SECRET": "CANARY_S3_SECRET_5555",
        "TEAM_PASS": "CANARY_TEAM_PASS_1199",
        "SMS_API_TOK": "CANARY_SMS_API_4466",
        "PROFILE_PW": "CANARY_PROFILE_PW_3377",
    }

    p_ok = client.post(
        "/api/v1/profiles",
        headers=master,
        json={"name": "GuardWinAllowed", "account_username": "u_ok", "account_password": canaries["PROFILE_PW"]},
    ).json()["data"]["id"]
    p_deny = client.post(
        "/api/v1/profiles",
        headers=master,
        json={"name": "GuardWinDeniedSecret", "account_username": "u_deny", "account_password": canaries["PROFILE_PW"]},
    ).json()["data"]["id"]
    px_id = client.post(
        "/api/v1/proxies",
        headers=master,
        json={
            "name": "GuardCanaryProxy",
            "protocol": "socks5",
            "host": "127.0.0.1",
            "port": 10808,
            "username": "pxu",
            "password": canaries["PROXY_PW"],
            "refresh_url": f"https://proxy.example/rotate?token={canaries['REFRESH_TOK']}",
        },
    ).json()["data"]["id"]
    v_ok = vault.create_item(
        title="GuardVAllowed",
        platform="x",
        username="a",
        password=canaries["VAULT_PW"],
        totp_secret="JBSWY3DPEHPK3PXP",
        profile_id=p_ok,
    )["id"]
    vault.create_item(
        title="GuardVDenied",
        platform="x",
        username="b",
        password=canaries["VAULT_PW"],
        totp_secret="JBSWY3DPEHPK3PXP",
        profile_id=p_deny,
    )
    db.set_setting("social_notify_webhook_url", f"https://hooks.example/{canaries['WEBHOOK_TOK']}")
    sms_otp.save_gateway_config(
        {"mode": "webhook", "api_url": "https://sms.example/api", "api_token": canaries["SMS_API_TOK"]}
    )
    sms_cfg = db.get_setting("sms_gateway_config", {})
    canaries["SMS_WEBHOOK_SEC"] = str(sms_cfg.get("webhook_secret") or "")
    assert canaries["SMS_WEBHOOK_SEC"].startswith("smsk_")
    team_sync.save_config(
        {
            "provider": "s3",
            "s3_endpoint": "https://s3.example",
            "s3_bucket": "b",
            "s3_access_key": "ak",
            "s3_secret_key": canaries["S3_SECRET"],
            "passphrase": canaries["TEAM_PASS"],
        }
    )
    db.set_setting("ai_blocked_profile_ids", [p_deny])
    db.set_setting("ai_block_external_secret_routes", True)

    ro_hdr = {"Authorization": f"Bearer {security.create_scoped_token(name='audit-ro', scopes=['read-only'])['token']}"}
    scoped_hdr = {
        "Authorization": f"Bearer {security.create_scoped_token(name='audit-scoped', scopes=['read-only', 'browser-control', 'vault'], profile_ids=[p_ok])['token']}"
    }
    ai_master_hdr = _master_headers(agent="codex")

    # Profile-scoped caller with explicit `vault` scope may read its OWN profile's credentials if unblocked,
    # but MUST NEVER see global secrets (proxy refresh_url, SMS webhook_secret, S3 secret, webhook URL, etc.)
    # or ANY data belonging to `p_deny`.
    global_secret_canaries = {k: v for k, v in canaries.items() if k != "PROFILE_PW"}

    schema = main.app.openapi()
    paths = schema.get("paths", {})
    assert len(paths) >= 150, f"Expected full route table in OpenAPI schema, got only {len(paths)}"

    unauth_violations: list[tuple[str, str, int]] = []
    ro_mut_violations: list[tuple[str, str, int]] = []
    ro_leaks: list[tuple[str, str]] = []
    ai_leaks: list[tuple[str, str]] = []
    scoped_leaks: list[tuple[str, str]] = []

    for path, ops in sorted(paths.items()):
        if not path.startswith("/api/"):
            continue
        concrete = re.sub(
            r"\{[^}]+\}",
            "dummy_1",
            path.replace("{profile_id}", p_ok).replace("{proxy_id}", px_id).replace("{item_id}", v_ok).replace("{id}", p_ok),
        )
        for raw_method in sorted(ops.keys()):
            method = raw_method.upper()
            if method not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
                continue

            # 1) Unauthenticated access check
            if (method, path) not in _INTENTIONAL_PUBLIC_API_ROUTES:
                r_unauth = client.request(method, concrete)
                if r_unauth.status_code not in (401, 403):
                    unauth_violations.append((method, path, r_unauth.status_code))

            # 2) Read-only token mutation check
            if method in ("POST", "PUT", "PATCH", "DELETE"):
                r_ro_mut = client.request(method, concrete, headers=ro_hdr, json={})
                if r_ro_mut.status_code != 403:
                    ro_mut_violations.append((method, path, r_ro_mut.status_code))

            # 3) GET secret canary & cross-profile isolation check
            if method == "GET":
                r_ro = client.get(concrete, headers=ro_hdr)
                if r_ro.status_code == 200:
                    for cname, cval in canaries.items():
                        if cval and cval in r_ro.text:
                            ro_leaks.append((path, cname))

                r_ai = client.get(concrete, headers=ai_master_hdr)
                if r_ai.status_code == 200:
                    for cname, cval in canaries.items():
                        if cval and cval in r_ai.text:
                            ai_leaks.append((path, cname))

                r_scoped = client.get(concrete, headers=scoped_hdr)
                if r_scoped.status_code == 200:
                    body = r_scoped.text
                    for cname, cval in global_secret_canaries.items():
                        if cval and cval in body:
                            scoped_leaks.append((path, f"GLOBAL_SECRET:{cname}"))
                    if "GuardWinDeniedSecret" in body or p_deny in body:
                        scoped_leaks.append((path, "CROSS_PROFILE:p_deny"))

    assert not unauth_violations, f"Unauthenticated API routes found: {unauth_violations}"
    assert not ro_mut_violations, f"Read-only token allowed on mutating routes: {ro_mut_violations}"
    assert not ro_leaks, f"Read-only token leaked canary secrets: {ro_leaks}"
    assert not ai_leaks, f"External AI caller leaked canary secrets: {ai_leaks}"
    assert not scoped_leaks, f"Profile-scoped token leaked cross-profile data or global secrets: {scoped_leaks}"


def test_defense1_all_routes_cross_profile_and_global_mutation_smuggling_audit(builtin_plugins):
    """Verify every `{profile_id}` route rejects unauthorized profiles and global routes reject smuggling."""
    client = TestClient(main.app, base_url="http://127.0.0.1:8765")
    master = _master_headers()

    p_ok = client.post("/api/v1/profiles", headers=master, json={"name": "SmugOK"}).json()["data"]["id"]
    p_deny = client.post("/api/v1/profiles", headers=master, json={"name": "SmugDeny"}).json()["data"]["id"]

    scoped_hdr = {
        "Authorization": f"Bearer {security.create_scoped_token(name='smug-broad', scopes=['read-only', 'browser-control', 'cookies', 'evaluate', 'vault'], profile_ids=[p_ok])['token']}"
    }

    paths = main.app.openapi().get("paths", {})
    cross_profile_bypasses: list[tuple[str, str, int]] = []
    for path, ops in sorted(paths.items()):
        if not path.startswith("/api/") or "{profile_id}" not in path:
            continue
        if any(skip in path for skip in _SKIP_BLIND_MUTATION_SUBSTRINGS):
            continue
        concrete_deny = re.sub(r"\{[^}]+\}", "dummy_1", path.replace("{profile_id}", p_deny))
        for raw_method in sorted(ops.keys()):
            method = raw_method.upper()
            if method not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
                continue
            r = client.request(method, concrete_deny, headers=scoped_hdr, json={} if method != "GET" else None)
            if r.status_code != 403:
                cross_profile_bypasses.append((method, path, r.status_code))

    assert not cross_profile_bypasses, f"{{profile_id}} routes bypassed profile ACL: {cross_profile_bypasses}"

    # Every global mutation route in _GLOBAL_ROUTES_DENIED_FOR_PROFILE_ACL MUST return 403 even when smuggling p_ok.
    smuggle_bypasses: list[tuple[str, str, int]] = []
    for method, route_path in sorted(security._GLOBAL_ROUTES_DENIED_FOR_PROFILE_ACL):
        r = client.request(
            method,
            f"{route_path}?profile_id={p_ok}",
            headers=scoped_hdr,
            json={"profile_id": p_ok, "profile_ids": [p_ok], "name": "smuggled"},
        )
        if r.status_code != 403:
            smuggle_bypasses.append((method, route_path, r.status_code))
    assert not smuggle_bypasses, f"Global routes bypassed by profile_id smuggling: {smuggle_bypasses}"

    # BitBrowser windowbounds compat endpoint must handle empty running set cleanly (no 500 TypeError).
    wb = client.post(
        "/api/v1/compat/bitbrowser/windowbounds",
        headers=master,
        json={"type": "box", "ids": [p_ok]},
    )
    assert wb.status_code == 200
    assert wb.json()["success"] is True


def test_defense2_all_profile_creation_entry_points_obey_unified_policy_invariants(builtin_plugins):
    """Every profile creation & hardening path must obey identical WebRTC, UA & local_fonts invariants."""
    # Direct unit test of normalize_new_profile_policies edge cases
    direct_from_proxy_default = profile_defaults.normalize_new_profile_policies(
        has_proxy=False,
        defaults={"webrtc_policy": "proxy", "local_fonts": "standard"},
        chromium_user_agent="Mozilla/5.0 FakeSameOS",
        cross_os_simulated=False,
    )
    assert direct_from_proxy_default["webrtc_policy"] == "standard"
    assert direct_from_proxy_default["chromium_user_agent"] == ""
    assert direct_from_proxy_default["local_fonts"] == "standard"

    proxied_from_standard = profile_defaults.normalize_new_profile_policies(
        has_proxy=True,
        defaults={"webrtc_policy": "standard", "local_fonts": "restricted"},
        chromium_user_agent="Mozilla/5.0 CrossOSWin",
        cross_os_simulated=True,
    )
    assert proxied_from_standard["webrtc_policy"] == "proxy"
    assert proxied_from_standard["chromium_user_agent"] == "Mozilla/5.0 CrossOSWin"
    assert proxied_from_standard["local_fonts"] == "restricted"

    # End-to-end check across all 6 live entry points with custom saved profile_defaults
    client = TestClient(main.app, base_url="http://127.0.0.1:8765")
    master = _master_headers()
    saved_defs = {
        **profile_defaults.DEFAULT_PROFILE_DEFAULTS,
        "local_fonts": "standard",
        "webrtc_policy": "standard",
        "chromium_canvas_noise": False,
        "chromium_audio_noise": False,
    }
    assert client.put("/api/v1/settings", headers=master, json={"profile_defaults": saved_defs}).status_code == 200

    px = client.post(
        "/api/v1/proxies",
        headers=master,
        json={"name": "ParityProxy", "protocol": "socks5", "host": "127.0.0.1", "port": 10820},
    ).json()["data"]

    direct_ids: list[str] = []
    proxied_ids: list[str] = []

    # 1) Main REST API (POST /api/v1/profiles)
    direct_ids.append(client.post("/api/v1/profiles", headers=master, json={"name": "P1_Direct"}).json()["data"]["id"])
    proxied_ids.append(
        client.post("/api/v1/profiles", headers=master, json={"name": "P1_Proxied", "proxy_id": px["id"]}).json()["data"]["id"]
    )

    # 2) Table import (table_import.commit_table)
    csv_bytes = "窗口名称,代理\nP2_Direct,\nP2_Proxied,socks5://127.0.0.1:10820\n".encode("utf-8")
    ti_res = table_import.commit_table(file_bytes=csv_bytes, filename="parity.csv", randomize_fingerprint=True, sync_vault=False)
    by_name = {row["name"]: row["id"] for row in ti_res["created_profiles"]}
    direct_ids.append(by_name["P2_Direct"])
    proxied_ids.append(by_name["P2_Proxied"])

    # 3) AI Web window create & harden_window
    ai_d = client.post(
        "/api/v1/ai-web",
        headers=master,
        json={"platform": "deepseek", "name": "P3_Direct", "fp_mode": "pure_native"},
    ).json()["data"]
    ai_p = client.post(
        "/api/v1/ai-web",
        headers=master,
        json={"platform": "claude", "name": "P3_Proxied", "fp_mode": "pure_native", "proxy_id": px["id"]},
    ).json()["data"]
    ai_web_ops.harden_window(ai_d["profile_id"], {})
    ai_web_ops.harden_window(ai_p["profile_id"], {})
    direct_ids.append(ai_d["profile_id"])
    proxied_ids.append(ai_p["profile_id"])

    # 4) AI Accounts plugin store
    acc_d = ai_accounts_store.create_account({"provider": "chatgpt", "label": "P4_Direct"})
    acc_p = ai_accounts_store.create_account({"provider": "chatgpt", "label": "P4_Proxied", "proxy_id": px["id"]})
    direct_ids.append(acc_d["profile_id"])
    proxied_ids.append(acc_p["profile_id"])

    # 5) AdsPower compat create
    ads_d = adspower_compat.op_user_create({"name": "P5_Direct"})
    ads_p = adspower_compat.op_user_create(
        {
            "name": "P5_Proxied",
            "user_proxy_config": {"proxy_type": "socks5", "proxy_host": "127.0.0.1", "proxy_port": 10820},
        }
    )
    direct_ids.append(ads_d["data"]["id"])
    proxied_ids.append(ads_p["data"]["id"])

    # 6) BitBrowser compat create
    bb_d = bitbrowser_compat.op_browser_update({"name": "P6_Direct"}, partial=False)
    bb_p = bitbrowser_compat.op_browser_update(
        {"name": "P6_Proxied", "proxyType": "socks5", "host": "127.0.0.1", "port": 10820},
        partial=False,
    )
    direct_ids.append(bb_d["data"]["id"])
    proxied_ids.append(bb_p["data"]["id"])

    with db.session() as conn:
        for pid in direct_ids:
            row = conn.execute("SELECT name, webrtc_policy, local_fonts, chromium_user_agent FROM profiles WHERE id=?", (pid,)).fetchone()
            assert row is not None
            assert row["webrtc_policy"] == "standard", f"{row['name']} direct expected webrtc='standard', got {row['webrtc_policy']}"
            assert row["local_fonts"] == "standard", f"{row['name']} expected local_fonts='standard', got {row['local_fonts']}"
            assert row["chromium_user_agent"] == "", f"{row['name']} same-OS expected empty UA, got {row['chromium_user_agent']!r}"

        for pid in proxied_ids:
            row = conn.execute("SELECT name, webrtc_policy, local_fonts, chromium_user_agent FROM profiles WHERE id=?", (pid,)).fetchone()
            assert row is not None
            assert row["webrtc_policy"] == "proxy", f"{row['name']} proxied expected webrtc='proxy', got {row['webrtc_policy']}"
            assert row["local_fonts"] == "standard", f"{row['name']} expected local_fonts='standard', got {row['local_fonts']}"
            assert row["chromium_user_agent"] == "", f"{row['name']} same-OS expected empty UA, got {row['chromium_user_agent']!r}"
