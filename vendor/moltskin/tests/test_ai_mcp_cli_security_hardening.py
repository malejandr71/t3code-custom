"""Regression tests for external AI (MCP / CLI) least-privilege security hardening."""

from __future__ import annotations

import json
import os
import stat
from types import SimpleNamespace

from fastapi.testclient import TestClient

from moltskin import browser_cli, client as moltskin_client
from moltskin.services.core import db, main, mcp_server, secret_store, security, vault


def _master_headers(*, agent: str | None = None) -> dict[str, str]:
    headers = {"Authorization": f"Bearer {security.get_token()}"}
    if agent:
        headers["X-Moltskin-Agent"] = agent
    return headers


def _seed_profile(profile_id: str, name: str) -> None:
    now = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO profiles(id, name, engine, user_data_dir, created_at, updated_at) "
            "VALUES (?, ?, 'chromium', ?, ?, ?)",
            (profile_id, name, profile_id, now, now),
        )


def test_mcp_safe_toolset_excludes_dangerous_tools_and_keeps_core_compat():
    assert "evaluate_page" not in mcp_server._MCP_SAFE_TOOLSET
    assert "get_cdp_endpoint" not in mcp_server._MCP_SAFE_TOOLSET
    assert "capture_network_json" not in mcp_server._MCP_SAFE_TOOLSET
    assert "get_cookies" not in mcp_server._MCP_SAFE_TOOLSET
    assert "set_cookies" not in mcp_server._MCP_SAFE_TOOLSET
    assert "copy_cookies" not in mcp_server._MCP_SAFE_TOOLSET
    assert "get_profile_totp" not in mcp_server._MCP_SAFE_TOOLSET

    assert {"snapshot_page", "click_page", "fill_page", "autofill_profile_login", "run_browser_steps"}.issubset(
        mcp_server._MCP_SAFE_TOOLSET
    )
    assert len(mcp_server._MCP_CORE_TOOLSET) >= 30
    assert {"evaluate_page", "get_cdp_endpoint", "capture_network_json"}.issubset(mcp_server._MCP_CORE_TOOLSET)

    fake_tools = {name: object() for name in (*mcp_server._MCP_CORE_TOOLSET, "get_cookies", "get_profile_totp")}
    dummy_server = SimpleNamespace(_tool_manager=SimpleNamespace(_tools=fake_tools))
    mcp_server.apply_toolset_filter(dummy_server, "safe")
    assert set(fake_tools.keys()) == set(mcp_server._MCP_SAFE_TOOLSET)


def test_install_agent_skills_and_mcp_defaults_to_safe_scoped_tokens_and_0600(data_dir, tmp_path, monkeypatch):
    db.init_db()
    fake_home = tmp_path / "home"
    (fake_home / ".claude").mkdir(parents=True)
    (fake_home / ".codex").mkdir(parents=True)
    monkeypatch.setattr(browser_cli.Path, "home", classmethod(lambda cls: fake_home))

    api_client = TestClient(main.app, base_url="http://127.0.0.1:8765")
    resp = api_client.post(
        "/api/v1/agent-skills/install",
        headers=_master_headers(),
        json={"targets": ["claude", "codex"]},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()["data"]
    mcp_res = body["mcp_result"]
    assert mcp_res["toolset"] == "safe"
    assert len(mcp_res["minted_tokens"]) == 2

    # Claude JSON MCP config uses --toolset safe and scoped msk_ token with 0600 perms
    claude_cfg_path = fake_home / ".claude.json"
    claude_cfg = json.loads(claude_cfg_path.read_text(encoding="utf-8"))
    entry = claude_cfg["mcpServers"]["moltskin"]
    assert "--toolset" in entry["args"]
    assert entry["args"][entry["args"].index("--toolset") + 1] == "safe"
    claude_tok = entry["env"]["MOLTSKIN_TOKEN"]
    assert claude_tok.startswith("msk_")
    assert claude_tok != security.get_token()
    if os.name != "nt":
        assert stat.S_IMODE(claude_cfg_path.stat().st_mode) == 0o600

    # Codex TOML config contains [mcp_servers.moltskin.env] with MOLTSKIN_TOKEN
    codex_cfg_path = fake_home / ".codex" / "config.toml"
    codex_raw = codex_cfg_path.read_text(encoding="utf-8")
    assert "[mcp_servers.moltskin]" in codex_raw
    assert '"--toolset", "safe"' in codex_raw
    assert "[mcp_servers.moltskin.env]" in codex_raw
    assert 'MOLTSKIN_TOKEN = "msk_' in codex_raw
    if os.name != "nt":
        assert stat.S_IMODE(codex_cfg_path.stat().st_mode) == 0o600

    # detect_agent_skills accurately surfaces least-privilege status
    by_id = {a["id"]: a for a in body["agents"]}
    assert by_id["claude"]["mcp_installed"] is True
    assert by_id["claude"]["mcp_scoped"] is True
    assert by_id["claude"]["mcp_toolset"] == "safe"
    assert by_id["claude"]["mcp_token_prefix"].startswith("msk_")
    assert by_id["codex"]["mcp_installed"] is True
    assert by_id["codex"]["mcp_scoped"] is True
    assert by_id["codex"]["mcp_toolset"] == "safe"

    # Re-installing rotates the auto-managed token instead of creating duplicates
    resp2 = api_client.post(
        "/api/v1/agent-skills/install-mcp",
        headers=_master_headers(),
        json={"targets": ["claude"], "toolset": "core"},
    )
    assert resp2.status_code == 200
    tokens = api_client.get("/api/v1/auth/tokens", headers=_master_headers()).json()["data"]["tokens"]
    active_claude_tokens = [t for t in tokens if t["name"] == "MCP · claude" and t["active"]]
    revoked_claude_tokens = [t for t in tokens if t["name"] == "MCP · claude" and not t["active"]]
    assert len(active_claude_tokens) == 1
    assert len(revoked_claude_tokens) == 1
    assert set(active_claude_tokens[0]["scopes"]) == {"browser-control", "evaluate"}

    # Uninstall cleanly strips both JSON entry and Codex TOML env block
    uninstall_res = api_client.post(
        "/api/v1/agent-skills/uninstall",
        headers=_master_headers(),
        json={"targets": ["claude", "codex"], "remove_mcp": True},
    )
    assert uninstall_res.status_code == 200
    codex_after = codex_cfg_path.read_text(encoding="utf-8")
    assert "[mcp_servers.moltskin]" not in codex_after
    assert "[mcp_servers.moltskin.env]" not in codex_after
    assert "MOLTSKIN_TOKEN" not in codex_after


def test_scoped_token_enforces_browser_control_boundary_and_live_probe(data_dir, monkeypatch):
    db.init_db()
    _seed_profile("pf_demo", "Demo")
    api_client = TestClient(main.app, base_url="http://127.0.0.1:8765")

    minted = security.create_scoped_token("mcp-safe-test", ["browser-control"])
    scoped_headers = {
        "Authorization": f"Bearer {minted['token']}",
        "X-Moltskin-Agent": "claude-code",
    }

    # Allowed read/browser-control endpoints
    assert api_client.get("/api/v1/engine", headers=scoped_headers).status_code == 200
    assert api_client.get("/api/v1/profiles", headers=scoped_headers).status_code == 200

    # Forbidden sensitive / elevated endpoints
    for method, path, kwargs in (
        ("POST", "/api/v1/profiles/pf_demo/pages/evaluate", {"json": {"expression": "1+1"}}),
        ("POST", "/api/v1/profiles/pf_demo/pages/capture-network", {"json": {"duration": 1}}),
        ("GET", "/api/v1/profiles/pf_demo/cdp", {}),
        ("GET", "/api/v1/profiles/pf_demo/cookies", {}),
        ("GET", "/api/v1/vault", {}),
        ("GET", "/api/v1/backup", {}),
        ("GET", "/api/v1/auth/tokens", {}),
        ("PUT", "/api/v1/settings", {"json": {"ai_block_external_secret_routes": False}}),
    ):
        res = api_client.request(method, path, headers=scoped_headers, **kwargs)
        assert res.status_code == 403, f"Expected 403 on {method} {path}, got {res.status_code}: {res.text}"
        assert res.json()["error"]["code"] in ("SCOPE_DENIED", "EXTERNAL_AI_SECRET_BLOCKED")

    # _probe_live_service works with msk_ tokens in both client.py (real TestClient) and mcp_server.py
    assert moltskin_client._probe_live_service(api_client, "http://127.0.0.1:8765", minted["token"]) is True

    def fake_httpx_get(url, headers=None, **kwargs):
        assert url.endswith("/api/v1/engine")
        assert headers and headers.get("Authorization") == f"Bearer {minted['token']}"
        return SimpleNamespace(status_code=200)

    monkeypatch.setattr(mcp_server.httpx, "get", fake_httpx_get)
    assert mcp_server._probe_live_service("http://127.0.0.1:8765", minted["token"]) is True


def test_external_ai_secret_route_hard_block_even_with_master_token(data_dir):
    db.init_db()
    _seed_profile("pf_sec", "SecretWin")
    now = db.now()
    with db.session() as conn:
        vault._ensure_table(conn)
        conn.execute(
            "INSERT INTO vault_items(id, title, platform, site_url, username, password_enc, totp_secret_enc, profile_id, notes, created_at, updated_at) "
            "VALUES ('vt_1', 'Bank', 'bank', 'https://bank.example', 'alice', ?, '', 'pf_sec', '', ?, ?)",
            (secret_store.encrypt("SuperSecretPass!"), now, now),
        )

    api_client = TestClient(main.app, base_url="http://127.0.0.1:8765")

    # Desktop panel (master token, NO X-Moltskin-Agent) works normally
    panel_reveal = api_client.post("/api/v1/vault/vt_1/reveal", headers=_master_headers())
    assert panel_reveal.status_code == 200
    assert panel_reveal.json()["data"]["password"] == "SuperSecretPass!"

    # External AI carrying X-Moltskin-Agent is hard-blocked even with master token
    ai_master = _master_headers(agent="codex")
    for method, path, kwargs in (
        ("POST", "/api/v1/vault/vt_1/reveal", {}),
        ("GET", "/api/v1/profiles/pf_sec/cookies/export", {}),
        ("GET", "/api/v1/backup", {}),
        ("POST", "/api/v1/security/rotate-key", {}),
        ("POST", "/api/v1/auth/tokens", {"json": {"name": "escalate", "scopes": ["admin"]}}),
        ("DELETE", "/api/v1/auth/tokens/tok_fake", {}),
        ("PUT", "/api/v1/settings", {"json": {"ai_block_external_secret_routes": False}}),
    ):
        r = api_client.request(method, path, headers=ai_master, **kwargs)
        assert r.status_code == 403, f"Expected 403 on {method} {path}, got {r.status_code}"
        assert r.json()["error"]["code"] == "EXTERNAL_AI_SECRET_BLOCKED"

    # Disabling ai_block_external_secret_routes via Settings restores master-token access
    upd = api_client.put(
        "/api/v1/settings",
        headers=_master_headers(),
        json={"ai_block_external_secret_routes": False},
    )
    assert upd.status_code == 200
    assert upd.json()["data"]["ai_block_external_secret_routes"] is False
    assert api_client.post("/api/v1/vault/vt_1/reveal", headers=ai_master).status_code == 200


def test_sensitive_profile_lock_and_default_browser_protection(data_dir):
    db.init_db()
    _seed_profile("pf_bank", "Bank Account")
    _seed_profile("pf_open", "Public Research")

    api_client = TestClient(main.app, base_url="http://127.0.0.1:8765")
    upd = api_client.put(
        "/api/v1/settings",
        headers=_master_headers(),
        json={"ai_blocked_profile_ids": ["pf_bank"], "ai_protect_default_browser": True},
    )
    assert upd.status_code == 200
    assert upd.json()["data"]["ai_blocked_profile_ids"] == ["pf_bank"]
    assert upd.json()["data"]["ai_protect_default_browser"] is True

    minted = security.create_scoped_token("agent-runner", ["browser-control"])
    ai_scoped = {"Authorization": f"Bearer {minted['token']}", "X-Moltskin-Agent": "antigravity"}
    ai_master = _master_headers(agent="antigravity")

    # Locked profile blocked on URL path, query param, and JSON body
    for hdrs in (ai_scoped, ai_master):
        r1 = api_client.get("/api/v1/profiles/pf_bank", headers=hdrs)
        assert r1.status_code == 403 and r1.json()["error"]["code"] == "AI_PROFILE_PROTECTED"
        r2 = api_client.get("/api/v1/profiles", params={"profile_id": "pf_bank"}, headers=hdrs)
        assert r2.status_code == 403 and r2.json()["error"]["code"] == "AI_PROFILE_PROTECTED"
        r3 = api_client.post(
            "/api/v1/profiles/batch",
            headers=hdrs,
            json={"action": "stop", "ids": ["pf_open", "pf_bank"]},
        )
        assert r3.status_code == 403 and r3.json()["error"]["code"] == "AI_PROFILE_PROTECTED"

    # Default Main Browser blocked when ai_protect_default_browser=True
    r_def = api_client.get("/api/v1/default-browser", headers=ai_scoped)
    assert r_def.status_code == 403 and r_def.json()["error"]["code"] == "AI_PROFILE_PROTECTED"
    r_def_launch = api_client.post("/api/v1/default-browser/launch", headers=ai_scoped, json={})
    assert r_def_launch.status_code == 403 and r_def_launch.json()["error"]["code"] == "AI_PROFILE_PROTECTED"

    # Unlocked profile still accessible to external AI
    assert api_client.get("/api/v1/profiles/pf_open", headers=ai_scoped).status_code == 200
    # Desktop panel (no X-Moltskin-Agent, master token) still accesses locked profile
    assert api_client.get("/api/v1/profiles/pf_bank", headers=_master_headers()).status_code == 200


def test_snapshot_secret_redaction_for_external_ai(data_dir, monkeypatch):
    db.init_db()
    _seed_profile("pf_snap", "SnapWin")

    from moltskin.services.routers import page_control

    fake_raw_snapshot = {
        "target_id": "tab_1",
        "url": "https://console.example.com/api-keys",
        "title": "API Keys",
        "text": (
            "OpenAI key: sk-proj-abcdefghijklmnopqrstuvwxyz123456\n"
            "Anthropic: sk-ant-api03-ABCDEF1234567890abcdef123456\n"
            "GitHub: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\n"
            "AWS: AKIAIOSFODNN7EXAMPLE\n"
            "Moltskin: msk_0123456789abcdef0123456789abcdef\n"
            "Auth: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig123456\n"
            "Normal text: Hello Moltskin Browser!"
        ),
        "elements": [
            {"tag": "input", "type": "password", "label": "Password", "value": "MyPlainPass999"},
            {"tag": "input", "type": "text", "label": "API Key", "value": "AIzaSyDummyGoogleApiKey123456789012345"},
        ],
    }

    async def fake_dir_async(profile_id):
        return data_dir / profile_id

    async def fake_dispatch(op, directory, **kwargs):
        assert op == "snapshot"
        return dict(fake_raw_snapshot, elements=[dict(e) for e in fake_raw_snapshot["elements"]])

    monkeypatch.setattr(page_control, "_running_chromium_dir_async", fake_dir_async)
    monkeypatch.setattr(page_control.cdp_async, "dispatch", fake_dispatch)

    api_client = TestClient(main.app, base_url="http://127.0.0.1:8765")
    minted = security.create_scoped_token("snap-agent", ["browser-control"])
    ai_headers = {"Authorization": f"Bearer {minted['token']}", "X-Moltskin-Agent": "claude-code"}

    res = api_client.post("/api/v1/profiles/pf_snap/pages/snapshot", headers=ai_headers, json={})
    assert res.status_code == 200, res.text
    snap = res.json()["data"]
    assert snap["secrets_redacted"] >= 7
    assert "sk-proj-abcdefghijklmnopqrstuvwxyz123456" not in snap["text"]
    assert "sk-ant-api03-ABCDEF1234567890abcdef123456" not in snap["text"]
    assert "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" not in snap["text"]
    assert "AKIAIOSFODNN7EXAMPLE" not in snap["text"]
    assert "msk_0123456789abcdef0123456789abcdef" not in snap["text"]
    assert "eyJhbGciOiJIUzI1NiJ9" not in snap["text"]
    assert "Hello Moltskin Browser!" in snap["text"]
    assert snap["elements"][0]["value"] == "***"
    assert "AIzaSyDummyGoogleApiKey123456789012345" not in snap["elements"][1]["value"]

    # Defense-in-depth inside MCP compact formatter
    compact = mcp_server._format_compact_snapshot(
        "pf_snap",
        {
            "target_id": "tab_1",
            "url": "https://login.example.com",
            "title": "Login",
            "elements": [{"tag": "input", "type": "password", "label": "Pass", "value": "leaked_raw"}],
            "secrets_redacted": 2,
        },
    )
    assert "leaked_raw" not in compact["digest"]
    assert "val='***'" in compact["digest"]
    assert compact["secrets_redacted"] == 2

    # When ai_redact_page_secrets=False, raw text passes through unchanged
    api_client.put("/api/v1/settings", headers=_master_headers(), json={"ai_redact_page_secrets": False})
    res_raw = api_client.post("/api/v1/profiles/pf_snap/pages/snapshot", headers=ai_headers, json={})
    assert res_raw.status_code == 200
    assert "sk-proj-abcdefghijklmnopqrstuvwxyz123456" in res_raw.json()["data"]["text"]
