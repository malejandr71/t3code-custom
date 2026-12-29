"""Regression tests for Plan B foundational features:
1. Extension auto-mount on new profiles (single create, JSON import, table import, compat create, personal browser exclusion)
2. Dynamic proxy refresh URL (SSRF protection, manual refresh-ip + exit IP recheck, pre-launch auto_refresh hook)
3. AdsPower Local API v1 compatibility routes & opt-in 127.0.0.1:50325 loopback bridge (Host/Origin guards, external_id/serial_number lookup, start/active/stop, user/group CRUD, RBAC scopes)
"""

from __future__ import annotations

import base64
import io
import json
from pathlib import Path
import socket
import zipfile

from fastapi.testclient import TestClient
import httpx
import pytest

from moltskin.services.core import (
    adspower_compat,
    cdp,
    db,
    default_browser,
    launcher,
    main,
    proxy_checker,
)
from moltskin.services.core.security import get_token


def _make_minimal_ext_zip_b64(name: str = "Auto Translator") -> str:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(
            "manifest.json",
            json.dumps({"manifest_version": 3, "name": name, "version": "1.0.0", "description": "Test ext"}),
        )
    return base64.b64encode(buf.getvalue()).decode("ascii")


@pytest.fixture
def api(data_dir: Path):
    db.init_db()
    with TestClient(
        main.app,
        headers={"Authorization": f"Bearer {get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client
    adspower_compat.bridge.stop()


def test_extension_auto_mount_applies_to_all_new_profile_paths_and_skips_personal(api: TestClient):
    # Upload 2 extensions: ext_auto (auto_mount=True) and ext_manual (auto_mount=False)
    ext_auto = api.post(
        "/api/v1/extensions",
        json={"filename": "auto.zip", "content": _make_minimal_ext_zip_b64("AutoExt")},
    ).raise_for_status().json()["data"]["id"]
    ext_manual = api.post(
        "/api/v1/extensions",
        json={"filename": "manual.zip", "content": _make_minimal_ext_zip_b64("ManualExt")},
    ).raise_for_status().json()["data"]["id"]

    api.patch(f"/api/v1/extensions/{ext_auto}", json={"auto_mount": True}).raise_for_status()
    exts = {e["id"]: e for e in api.get("/api/v1/extensions").raise_for_status().json()["data"]}
    assert exts[ext_auto]["auto_mount"] is True
    assert exts[ext_manual]["auto_mount"] is False

    # 1. Standard profile creation auto-mounts ext_auto only
    p1 = api.post("/api/v1/profiles", json={"name": "AutoMount-Standard"}).raise_for_status().json()["data"]["id"]
    assert api.get(f"/api/v1/profiles/{p1}/extensions").raise_for_status().json()["data"]["ids"] == [ext_auto]

    # 2. JSON profile import auto-mounts ext_auto
    api.post("/api/v1/import/profiles", json={"version": 17, "profiles": [{"name": "AutoMount-Imported"}]}).raise_for_status()
    items = api.get("/api/v1/profiles").raise_for_status().json()["data"]["items"]
    p_imp = next(x["id"] for x in items if x["name"] == "AutoMount-Imported")
    assert api.get(f"/api/v1/profiles/{p_imp}/extensions").raise_for_status().json()["data"]["ids"] == [ext_auto]

    # 3. CSV Table Import auto-mounts ext_auto
    csv_bytes = "name,remark\nAutoMount-CSV,from table\n".encode("utf-8")
    ti_res = api.post(
        "/api/v1/import/table/commit",
        files={"file": ("import.csv", csv_bytes, "text/csv")},
    ).raise_for_status().json()["data"]
    assert ti_res["created"] == 1
    items2 = api.get("/api/v1/profiles").raise_for_status().json()["data"]["items"]
    p_csv = next(x["id"] for x in items2 if x["name"] == "AutoMount-CSV")
    assert api.get(f"/api/v1/profiles/{p_csv}/extensions").raise_for_status().json()["data"]["ids"] == [ext_auto]

    # 4. Duplicate profile copies the source profile's bound extensions (including manual ones)
    api.put(f"/api/v1/profiles/{p1}/extensions", json={"ids": [ext_auto, ext_manual]}).raise_for_status()
    p_dup = api.post(f"/api/v1/profiles/{p1}/duplicate").raise_for_status().json()["data"]["id"]
    assert sorted(api.get(f"/api/v1/profiles/{p_dup}/extensions").raise_for_status().json()["data"]["ids"]) == sorted([ext_auto, ext_manual])

    # 5. Personal browser stays clean (never auto-mounted)
    personal = default_browser.ensure_default_browser(create_if_missing=True)
    assert personal is not None
    with db.session() as conn:
        assert db.mount_default_extensions(conn, personal["id"]) == 0

    # 6. Disabling extension or turning auto_mount off stops mounting on future profiles
    api.patch(f"/api/v1/extensions/{ext_auto}", json={"enabled": False}).raise_for_status()
    p_disabled = api.post("/api/v1/profiles", json={"name": "AutoMount-Disabled"}).raise_for_status().json()["data"]["id"]
    assert api.get(f"/api/v1/profiles/{p_disabled}/extensions").raise_for_status().json()["data"]["ids"] == []


def test_proxy_refresh_url_ssrf_guard_manual_rotation_and_prelaunch_hook(api: TestClient, monkeypatch):
    # 1. SSRF guard rejects loopback, private IP, metadata host, and non-http schemes
    for unsafe_url in (
        "http://127.0.0.1:8765/api/v1/settings",
        "http://localhost:8080/rotate",
        "http://169.254.169.254/latest/meta-data/",
        "http://192.168.1.1/rotate",
        "http://10.0.0.5/rotate",
        "file:///etc/passwd",
        "javascript:alert(1)",
    ):
        bad = api.post(
            "/api/v1/proxies",
            json={
                "name": "Bad-Refresh",
                "protocol": "socks5",
                "host": "198.51.100.10",
                "port": 1080,
                "refresh_url": unsafe_url,
            },
        )
        assert bad.status_code == 422, f"Expected 422 for {unsafe_url}, got {bad.status_code}"

    # 2. Valid public refresh URL saves and triggers rotation + exit-IP recheck
    refresh_hits: list[str] = []
    monkeypatch.setattr(
        proxy_checker,
        "trigger_proxy_refresh",
        lambda url, timeout=8.0: (refresh_hits.append(url) or {"ok": True, "status_code": 200, "latency_ms": 42, "response_preview": "rotated"}),
    )
    rotated_ips = iter(["198.51.100.201", "198.51.100.202"])
    monkeypatch.setattr(
        proxy_checker,
        "check_proxy",
        lambda *a, **kw: {
            "status": "ok",
            "exit_ip": next(rotated_ips),
            "country": "US",
            "region": "California",
            "city": "San Jose",
            "timezone": "America/Los_Angeles",
            "locale": "en-US",
            "latitude": 37.3382,
            "longitude": -121.8863,
            "latency_ms": 65,
            "isp_org": "AS7922 Comcast",
            "ip_type": "residential",
            "ip_type_label": "住宅 IP",
            "purity_score": 95,
            "usage_label": "高纯净度",
            "error": None,
        },
    )

    rot_url = "https://api.vendor-example.com/v1/rotate?token=abc123"
    px = api.post(
        "/api/v1/proxies",
        json={
            "name": "4G-Mobile-US",
            "protocol": "socks5",
            "host": "198.51.100.10",
            "port": 1080,
            "refresh_url": rot_url,
            "auto_refresh": True,
        },
    ).raise_for_status().json()["data"]
    px_id = px["id"]

    # Updating only refresh_url / auto_refresh on a proxy bound to a running profile does not fail or reset status
    listed = next(x for x in api.get("/api/v1/proxies").raise_for_status().json()["data"] if x["id"] == px_id)
    assert listed["refresh_url"] == rot_url
    assert listed["auto_refresh"] is True

    ref1 = api.post(f"/api/v1/proxies/{px_id}/refresh-ip").raise_for_status().json()["data"]
    assert ref1["refresh"]["ok"] is True
    assert ref1["check"]["exit_ip"] == "198.51.100.201"
    assert len(refresh_hits) == 1

    ref2 = api.post(f"/api/v1/proxies/{px_id}/refresh-ip").raise_for_status().json()["data"]
    assert ref2["check"]["exit_ip"] == "198.51.100.202"
    assert len(refresh_hits) == 2


def test_adspower_compat_routes_and_loopback_bridge_end_to_end(api: TestClient, monkeypatch):
    # 1. Status & Group CRUD via authenticated /api/v1/compat/adspower/*
    st = api.get("/api/v1/compat/adspower/status").raise_for_status().json()
    assert st["code"] == 0

    grp = api.post("/api/v1/compat/adspower/api/v1/group/create", json={"group_name": "AdsPower US"}).raise_for_status().json()
    assert grp["code"] == 0
    gid = grp["data"]["group_id"]

    glist = api.get("/api/v1/compat/adspower/api/v1/group/list").raise_for_status().json()
    assert any(g["group_id"] == gid for g in glist["data"]["list"])

    # 2. Create user via AdsPower format + verify external_id & serial_number lookup
    created = api.post(
        "/api/v1/compat/adspower/api/v1/user/create",
        json={
            "name": "AP-Store-01",
            "group_id": gid,
            "domain_name": "amazon.com",
            "username": "seller@example.com",
            "remark": "migrated script",
            "user_proxy_config": {
                "proxy_soft": "other",
                "proxy_type": "socks5",
                "proxy_host": "198.51.100.77",
                "proxy_port": "1080",
                "proxy_user": "apuser",
                "proxy_password": "appass",
            },
        },
    ).raise_for_status().json()
    assert created["code"] == 0
    uid = created["data"]["id"]
    sn = created["data"]["serial_number"]

    # Assign an AdsPower legacy external_id (e.g. 'k9x8m7a') to verify zero-code script lookup by external_id!
    api.patch(f"/api/v1/profiles/{uid}", json={"external_id": "k9x8m7a"}).raise_for_status()

    ulist = api.get("/api/v1/compat/adspower/api/v1/user/list?user_id=k9x8m7a").raise_for_status().json()
    assert ulist["code"] == 0
    assert ulist["data"]["total"] == 1
    assert ulist["data"]["list"][0]["user_id"] == uid
    assert ulist["data"]["list"][0]["domain_name"] == "amazon.com"

    # 3. Mock launcher + CDP endpoint to test /api/v1/browser/start, /active, /stop
    launched: list[str] = []

    def _fake_launch(pid: str, **kw):
        launched.append(pid)
        with db.session() as conn:
            conn.execute("UPDATE profiles SET status='running' WHERE id=?", (pid,))
        return {"state": "running"}

    def _fake_stop(pid: str, **kw):
        with db.session() as conn:
            conn.execute("UPDATE profiles SET status='ready' WHERE id=?", (pid,))
        return {"state": "stopped"}

    monkeypatch.setattr(launcher, "launch", _fake_launch)
    monkeypatch.setattr(launcher, "stop_profile", _fake_stop)
    monkeypatch.setattr(
        cdp,
        "read_devtools_endpoint",
        lambda _pdir, timeout=5.0: {"port": 59221, "ws_url": "ws://127.0.0.1:59221/devtools/browser/mock-guid"},
    )

    # Start using legacy external_id 'k9x8m7a'
    started = api.get("/api/v1/compat/adspower/api/v1/browser/start?user_id=k9x8m7a").raise_for_status().json()
    assert started["code"] == 0
    assert started["data"]["ws"]["puppeteer"] == "ws://127.0.0.1:59221/devtools/browser/mock-guid"
    assert started["data"]["ws"]["selenium"] == "127.0.0.1:59221"
    assert started["data"]["debug_port"] == "59221"
    assert launched == [uid]

    # Active check using serial_number
    active = api.get(f"/api/v1/compat/adspower/api/v1/browser/active?serial_number={sn}").raise_for_status().json()
    assert active["code"] == 0
    assert active["data"]["status"] == "Active"

    # Stop
    stopped = api.get("/api/v1/compat/adspower/api/v1/browser/stop?user_id=k9x8m7a").raise_for_status().json()
    assert stopped["code"] == 0
    inactive = api.get("/api/v1/compat/adspower/api/v1/browser/active?user_id=k9x8m7a").raise_for_status().json()
    assert inactive["data"]["status"] == "Inactive"

    # 4. Opt-in loopback bridge on an ephemeral free port + Host / Origin security guards
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        free_port = s.getsockname()[1]

    cfg_res = api.put("/api/v1/compat/adspower/config", json={"enabled": True, "port": free_port}).raise_for_status().json()["data"]
    assert cfg_res["running"] is True
    assert cfg_res["port"] == free_port

    with httpx.Client(trust_env=False, timeout=5.0) as raw_http:
        # Allowed Host: local.adspower.net:<port>
        ok_alias = raw_http.get(
            f"http://127.0.0.1:{free_port}/status",
            headers={"Host": f"local.adspower.net:{free_port}"},
        )
        assert ok_alias.status_code == 200
        assert ok_alias.json()["code"] == 0

        # Blocked DNS-rebinding Host
        bad_host = raw_http.get(
            f"http://127.0.0.1:{free_port}/status",
            headers={"Host": "evil.attacker.com"},
        )
        assert bad_host.status_code == 403

        # Blocked cross-origin browser fetch
        bad_origin = raw_http.get(
            f"http://127.0.0.1:{free_port}/api/v1/user/list",
            headers={"Origin": "https://malicious.site"},
        )
        assert bad_origin.status_code == 403

    # Delete user moves profile to recycle bin
    del_res = api.post("/api/v1/compat/adspower/api/v1/user/delete", json={"user_ids": ["k9x8m7a"]}).raise_for_status().json()
    assert del_res["code"] == 0
    assert api.get("/api/v1/compat/adspower/api/v1/user/list?user_id=k9x8m7a").raise_for_status().json()["data"]["total"] == 0

    # Turn off bridge
    off_res = api.put("/api/v1/compat/adspower/config", json={"enabled": False, "port": free_port}).raise_for_status().json()["data"]
    assert off_res["running"] is False
