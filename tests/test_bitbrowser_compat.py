"""Unit & integration tests for BitBrowser Local API compatibility layer and opt-in loopback bridge."""

from __future__ import annotations

import os
from pathlib import Path
import socket

import httpx
import pytest
from fastapi.testclient import TestClient

from moltskin.services.core import (
    bitbrowser_compat,
    cookies as cookie_store,
    db,
    launcher,
    main,
    security,
    window_manager,
)


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def api(data_dir):
    try:
        with TestClient(main.app, headers={"Authorization": f"Bearer {security.get_token()}"}) as client:
            yield client
    finally:
        bitbrowser_compat.bridge.stop()


def test_bitbrowser_compat_crud_open_close_pids_and_windowbounds(api, monkeypatch):
    # 1. Health check
    h = api.post("/api/v1/compat/bitbrowser/health").raise_for_status().json()
    assert h["success"] is True
    assert h["data"]["compat"] == "bitbrowser"

    # 2. Create via /browser/update (BitBrowser creates when id is omitted)
    create_resp = api.post(
        "/api/v1/compat/bitbrowser/browser/update",
        json={
            "name": "BB-Script-Win-01",
            "groupName": "RPA自动化组",
            "remark": "Playwright测试窗口",
            "proxyType": "socks5",
            "host": "33.44.55.66",
            "port": 10808,
            "proxyUserName": "bbuser",
            "proxyPassword": "SuperSecretBBProxyPass!",
            "userName": "shop@example.com",
            "password": "SuperSecretBBAccountPass!",
            "url": "https://example.com/login",
            "cookie": [
                {"name": "sid", "value": "bb_cookie_1", "domain": ".example.com", "path": "/", "sameSite": None}
            ],
            "browserFingerPrint": {
                "ostype": "Win32",
                "userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36",
            },
        },
    ).raise_for_status()
    assert "SuperSecretBBProxyPass!" not in create_resp.text
    assert "SuperSecretBBAccountPass!" not in create_resp.text
    created = create_resp.json()
    assert created["success"] is True
    pid = created["data"]["id"]
    assert pid.startswith("pf_")
    assert created["data"]["proxyType"] == "socks5"
    assert created["data"]["host"] == "33.44.55.66"
    assert created["data"]["port"] == "10808"
    assert created["data"]["groupName"] == "RPA自动化组"

    # Verify cookies landed cleanly on disk
    with db.session() as conn:
        udir = Path(conn.execute("SELECT user_data_dir FROM profiles WHERE id=?", (pid,)).fetchone()["user_data_dir"])
    loaded = cookie_store.read_cookies(udir, engine="chromium")
    assert any(c["name"] == "sid" and c["value"] == "bb_cookie_1" for c in loaded)

    # 3. List & Detail (by id, seq, and name)
    lst = api.post(
        "/api/v1/compat/bitbrowser/browser/list",
        json={"page": 0, "pageSize": 10, "name": "BB-Script"},
    ).raise_for_status().json()
    assert lst["success"] is True
    assert lst["data"]["totalNum"] == 1
    assert lst["data"]["list"][0]["id"] == pid

    det_by_name = api.post(
        "/api/v1/compat/bitbrowser/browser/detail",
        json={"id": "BB-Script-Win-01"},
    ).raise_for_status().json()
    assert det_by_name["success"] is True
    assert det_by_name["data"]["id"] == pid

    # 4. Partial update: remark + switch to noproxy
    upd = api.post(
        "/api/v1/compat/bitbrowser/browser/update/partial",
        json={"ids": [pid], "remark": "已切直连", "proxyType": "noproxy"},
    ).raise_for_status().json()
    assert upd["success"] is True
    assert upd["data"]["remark"] == "已切直连"
    assert upd["data"]["proxyType"] == "noproxy"
    assert upd["data"]["host"] == ""

    # 5. Open -> launches & returns ws + http + pid
    fake_pid = os.getpid()

    def fake_launch(profile_id: str, actor: str = "local", *, background: bool = False):
        ts = db.now()
        sid = "ss_fake_bb_01"
        with db.session() as conn:
            conn.execute(
                "INSERT INTO sessions(id, profile_id, pid, state, started_at) VALUES (?, ?, ?, 'running', ?)",
                (sid, profile_id, fake_pid, ts),
            )
            conn.execute("UPDATE profiles SET status='running', last_session_id=? WHERE id=?", (sid, profile_id))
            pdir = Path(conn.execute("SELECT user_data_dir FROM profiles WHERE id=?", (profile_id,)).fetchone()["user_data_dir"])
        pdir.mkdir(parents=True, exist_ok=True)
        (pdir / "DevToolsActivePort").write_text("49123\n/devtools/browser/fake-guid-123\n", encoding="utf-8")
        return {"session_id": sid, "profile_id": profile_id, "state": "running"}

    def fake_stop(session_id: str, actor: str = "local"):
        with db.session() as conn:
            row = conn.execute("SELECT profile_id FROM sessions WHERE id=?", (session_id,)).fetchone()
            conn.execute("UPDATE sessions SET state='stopped', ended_at=? WHERE id=?", (db.now(), session_id))
            if row is not None:
                conn.execute("UPDATE profiles SET status='ready' WHERE id=?", (row["profile_id"],))
        return {"session_id": session_id, "state": "stopped"}

    monkeypatch.setattr(launcher, "launch", fake_launch)
    monkeypatch.setattr(launcher, "stop", fake_stop)
    monkeypatch.setattr(launcher, "_session_alive", lambda sess: True)

    opened = api.post("/api/v1/compat/bitbrowser/browser/open", json={"id": pid}).raise_for_status().json()
    assert opened["success"] is True
    assert opened["data"]["ws"] == "ws://127.0.0.1:49123/devtools/browser/fake-guid-123"
    assert opened["data"]["http"] == "127.0.0.1:49123"
    assert opened["data"]["pid"] == fake_pid
    assert opened["data"]["id"] == pid

    # 6. Pids & Alive Pids
    pids_res = api.post("/api/v1/compat/bitbrowser/browser/pids/alive", json={"ids": [pid]}).raise_for_status().json()
    assert pids_res["success"] is True
    assert pids_res["data"] == {pid: fake_pid}

    # 7. Windowbounds
    arranged_calls: list[dict] = []
    with db.session() as conn:
        conn.execute("UPDATE profiles SET status='running', headless=0 WHERE id=?", (pid,))
    monkeypatch.setattr(
        window_manager,
        "arrange_browser_windows",
        lambda targets, layout="grid", columns=0: (
            arranged_calls.append({"profile_ids": [t[0] for t in targets], "layout": layout, "columns": columns})
            or [{"profile_id": pid, "ok": True}]
        ),
    )
    wb = api.post(
        "/api/v1/compat/bitbrowser/windowbounds",
        json={"type": "diagonal", "ids": [pid], "col": 2},
    ).raise_for_status().json()
    assert wb["success"] is True
    assert wb["data"]["count"] == 1
    assert arranged_calls[-1] == {"profile_ids": [pid], "layout": "cascade", "columns": 2}

    # 8. Close & Delete (soft archive to recycle bin)
    closed = api.post("/api/v1/compat/bitbrowser/browser/close", json={"id": pid}).raise_for_status().json()
    assert closed["success"] is True
    assert closed["data"]["closed"] is True

    deleted = api.post("/api/v1/compat/bitbrowser/browser/delete", json={"id": pid}).raise_for_status().json()
    assert deleted["success"] is True
    assert pid in deleted["data"]["ids"]


def test_bitbrowser_compat_scopes_and_opt_in_loopback_bridge(api):
    # 1. Default bridge state MUST be OFF
    st0 = api.get("/api/v1/compat/bitbrowser/status").raise_for_status().json()["data"]
    assert st0["enabled"] is False
    assert st0["running"] is False

    # 2. Scope isolation checks
    ro = security.create_scoped_token(name="ro-bb", scopes=["read-only"])
    ro_hdr = {"Authorization": f"Bearer {ro['token']}"}
    assert api.get("/api/v1/compat/bitbrowser/status", headers=ro_hdr).status_code == 200
    deny_open = api.post("/api/v1/compat/bitbrowser/browser/list", json={}, headers=ro_hdr)
    assert deny_open.status_code == 403
    assert deny_open.json()["error"]["required_scope"] == "browser-control"

    bc = security.create_scoped_token(name="bc-bb", scopes=["browser-control"])
    bc_hdr = {"Authorization": f"Bearer {bc['token']}"}
    assert api.post("/api/v1/compat/bitbrowser/browser/list", json={}, headers=bc_hdr).status_code == 200
    deny_cfg = api.put("/api/v1/compat/bitbrowser/config", json={"enabled": True}, headers=bc_hdr)
    assert deny_cfg.status_code == 403
    assert deny_cfg.json()["error"]["required_scope"] == "admin"

    # 3. Explicitly opt in to loopback bridge on an ephemeral 127.0.0.1 port
    port = _free_loopback_port()
    cfg_on = api.put(
        "/api/v1/compat/bitbrowser/config",
        json={"enabled": True, "port": port},
    ).raise_for_status().json()["data"]
    assert cfg_on["enabled"] is True
    assert cfg_on["running"] is True
    assert cfg_on["port"] == port

    # Seed a profile and hit the legacy BitBrowser endpoint directly without Bearer token
    api.post("/api/v1/profiles", json={"name": "Bridge-Visible-Win"}).raise_for_status()
    base = f"http://127.0.0.1:{port}"
    with httpx.Client(timeout=5.0, trust_env=False) as client:
        r_health = client.get(f"{base}/health")
        assert r_health.status_code == 200
        assert r_health.json()["success"] is True

        r_list = client.post(f"{base}/browser/list", json={"page": 0, "pageSize": 10})
        assert r_list.status_code == 200
        j_list = r_list.json()
        assert j_list["success"] is True
        assert any(item["name"] == "Bridge-Visible-Win" for item in j_list["data"]["list"])

        # Anti-CSRF & anti-DNS-rebinding guards must reject browser cross-site / bad Host calls
        r_evil_origin = client.post(
            f"{base}/browser/list",
            json={},
            headers={"Origin": "https://evil.attacker.example"},
        )
        assert r_evil_origin.status_code == 403

        r_cross_site = client.post(
            f"{base}/browser/list",
            json={},
            headers={"Sec-Fetch-Site": "cross-site"},
        )
        assert r_cross_site.status_code == 403

        r_bad_host = client.post(
            f"{base}/browser/list",
            json={},
            headers={"Host": "rebind.attacker.example"},
        )
        assert r_bad_host.status_code == 403

    # 4. Turn bridge OFF cleanly
    cfg_off = api.put(
        "/api/v1/compat/bitbrowser/config",
        json={"enabled": False, "port": port},
    ).raise_for_status().json()["data"]
    assert cfg_off["enabled"] is False
    assert cfg_off["running"] is False


def test_store_and_bitbrowser_compat_ui_markup_rendered():
    from moltskin.services.core.web_templates import render_index_html

    html = render_index_html(Path(__file__).resolve().parents[1] / "web")
    for marker in (
        'id="extStoreBar"',
        'id="extStoreInput"',
        'id="extStoreInstallBtn"',
        'id="bitbrowserCompatCard"',
        'id="bbCompatEnabled"',
        'id="bbCompatPort"',
        'id="bbCompatSaveBtn"',
    ):
        assert marker in html, f"Missing UI element {marker}"

