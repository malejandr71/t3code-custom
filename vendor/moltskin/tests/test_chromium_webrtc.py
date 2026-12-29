"""Tests for WebRTC modes (standard, proxy, forward, local, disabled) and custom public IP."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from moltskin._chromium import native as chromium_native
from moltskin.services.core import adspower_compat, chromium, config, db, main
from moltskin.services.core.security import get_token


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


def _patch_chromium_stub(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(
        chromium,
        "resolve_build",
        lambda version: (tmp_path / "Chromium", "159.0.8154.113", chromium_native.DESKTOP_CAPABILITIES),
    )
    monkeypatch.setattr(chromium, "chromium_owns_directory", lambda path: False)


def test_proxy_profile_disables_non_proxied_webrtc(tmp_path, monkeypatch):
    _patch_chromium_stub(tmp_path, monkeypatch)
    args, _ = chromium.prepare_launch(
        tmp_path,
        "standard",
        True,
        proxy_server="http://127.0.0.1:8080",
    )
    assert "--force-webrtc-ip-handling-policy=disable_non_proxied_udp" in args
    assert "--webrtc-ip-handling-policy=disable_non_proxied_udp" in args


def test_direct_profile_keeps_default_webrtc_policy(tmp_path, monkeypatch):
    _patch_chromium_stub(tmp_path, monkeypatch)
    args, _ = chromium.prepare_launch(tmp_path, "standard", True)
    assert not any(a.startswith("--force-webrtc-ip-handling-policy=") for a in args)
    assert not any(a.startswith("--webrtc-ip-handling-policy=") for a in args)


def test_webrtc_five_modes_launch_flags(tmp_path, monkeypatch):
    _patch_chromium_stub(tmp_path, monkeypatch)

    # 1. forward + direct -> default_public_interface_only (no synthesized srflx)
    args_fwd_direct, _ = chromium.prepare_launch(
        tmp_path / "fwd_direct",
        "standard",
        True,
        webrtc_policy="forward",
        webrtc_public_ip="198.51.100.88",
    )
    assert "--force-webrtc-ip-handling-policy=default_public_interface_only" in args_fwd_direct
    assert "--webrtc-ip-handling-policy=default_public_interface_only" in args_fwd_direct
    assert not any(a.startswith("--moltskin-webrtc-public-ip=") for a in args_fwd_direct)

    # 2. forward + proxy -> disable_non_proxied_udp without synthesized srflx
    args_fwd_proxy, _ = chromium.prepare_launch(
        tmp_path / "fwd_proxy",
        "standard",
        True,
        proxy_server="http://127.0.0.1:8080",
        webrtc_policy="forward",
        webrtc_public_ip="198.51.100.88",
    )
    assert "--force-webrtc-ip-handling-policy=disable_non_proxied_udp" in args_fwd_proxy
    assert "--webrtc-ip-handling-policy=disable_non_proxied_udp" in args_fwd_proxy
    assert not any(a.startswith("--moltskin-webrtc-public-ip=") for a in args_fwd_proxy)

    # 3. local + proxy -> explicit opt-in allows real interfaces (no disable_non_proxied_udp)
    args_local_proxy, _ = chromium.prepare_launch(
        tmp_path / "local_proxy",
        "standard",
        True,
        proxy_server="http://127.0.0.1:8080",
        webrtc_policy="local",
    )
    assert not any(a.startswith("--force-webrtc-ip-handling-policy=") for a in args_local_proxy)
    assert not any(a.startswith("--webrtc-ip-handling-policy=") for a in args_local_proxy)
    assert not any(a.startswith("--moltskin-webrtc-public-ip=") for a in args_local_proxy)

    # 4. proxy + custom IP -> disable_non_proxied_udp + --moltskin-webrtc-public-ip
    args_proxy_custom, _ = chromium.prepare_launch(
        tmp_path / "proxy_custom",
        "standard",
        True,
        webrtc_policy="proxy",
        webrtc_public_ip="198.51.100.99",
    )
    assert "--force-webrtc-ip-handling-policy=disable_non_proxied_udp" in args_proxy_custom
    assert "--moltskin-webrtc-public-ip=198.51.100.99" in args_proxy_custom

    # 5. disabled -> disable_non_proxied_udp without synthesized srflx
    args_disabled, _ = chromium.prepare_launch(
        tmp_path / "disabled",
        "standard",
        True,
        webrtc_policy="disabled",
        webrtc_public_ip="198.51.100.99",
    )
    assert "--force-webrtc-ip-handling-policy=disable_non_proxied_udp" in args_disabled
    assert not any(a.startswith("--moltskin-webrtc-public-ip=") for a in args_disabled)


def test_webrtc_public_ip_validation():
    assert config.validate_webrtc_public_ip("") == ""
    assert config.validate_webrtc_public_ip(" 198.51.100.77 ") == "198.51.100.77"
    assert config.validate_webrtc_public_ip("2001:0db8::0077") == "2001:db8::77"
    for bad in ("not-an-ip", "999.1.1.1", "fe80::1%en0", "198.51.100.1 --bad"):
        with pytest.raises(ValueError, match="WebRTC 公网 IP 格式无效"):
            config.validate_webrtc_public_ip(bad)


def test_webrtc_modes_and_custom_ip_api_and_adspower_compat(api: TestClient):
    # Profile CRUD + export version 18 for new modes & custom IP
    created = api.post(
        "/api/v1/profiles",
        json={
            "name": "WebRTC-Forward",
            "webrtc_policy": "forward",
            "webrtc_public_ip": "198.51.100.55",
        },
    ).raise_for_status().json()["data"]
    assert created["webrtc_policy"] == "forward"
    assert created["webrtc_public_ip"] == "198.51.100.55"

    bad_ip = api.post(
        "/api/v1/profiles",
        json={"name": "Bad-WebRTC-IP", "webrtc_policy": "proxy", "webrtc_public_ip": "bad-ip"},
    )
    assert bad_ip.status_code == 422

    exported = api.post("/api/v1/export/profiles", json={"ids": [created["id"]]}).raise_for_status().json()
    assert exported["version"] == 18
    assert exported["profiles"][0]["webrtc_policy"] == "forward"
    assert exported["profiles"][0]["webrtc_public_ip"] == "198.51.100.55"

    # Global profile_defaults accepts forward & local
    upd_defs = api.put(
        "/api/v1/settings",
        json={"profile_defaults": {"webrtc_policy": "forward"}},
    ).raise_for_status().json()["data"]
    assert upd_defs["profile_defaults"]["webrtc_policy"] == "forward"

    # AdsPower compat maps all five modes + custom IP on create and update
    for raw_mode, expected_mode in (
        ("disabled", "disabled"),
        ("forward", "forward"),
        ("Proxy UDP", "forward"),
        ("proxy", "proxy"),
        ("replace", "proxy"),
        ("local", "local"),
    ):
        res = api.post(
            "/api/v1/compat/adspower/api/v1/user/create",
            json={
                "name": f"AP-WebRTC-{raw_mode}",
                "fingerprint_config": {
                    "webrtc": raw_mode,
                    "webrtc_public_ip": "198.51.100.66" if expected_mode == "proxy" else "",
                },
            },
        ).raise_for_status().json()
        assert res["code"] == 0, res
        prof = api.get(f"/api/v1/profiles/{res['data']['id']}").raise_for_status().json()["data"]
        assert prof["webrtc_policy"] == expected_mode
        if expected_mode == "proxy":
            assert prof["webrtc_public_ip"] == "198.51.100.66"

    # AdsPower user/update switches mode and updates custom IP
    ap_upd = api.post(
        "/api/v1/compat/adspower/api/v1/user/update",
        json={
            "user_id": created["id"],
            "fingerprint_config": {"webrtc": "local", "webrtc_ip": "203.0.113.10"},
        },
    ).raise_for_status().json()
    assert ap_upd["code"] == 0, ap_upd
    prof_after = api.get(f"/api/v1/profiles/{created['id']}").raise_for_status().json()["data"]
    assert prof_after["webrtc_policy"] == "local"
    assert prof_after["webrtc_public_ip"] == "203.0.113.10"


def test_legacy_db_check_constraint_upgrades_for_forward_and_local(api: TestClient):
    # Seed an existing row, then simulate an older database whose profiles table still has
    # the 3-value webrtc_policy CHECK and an older schema signature.
    existing = api.post("/api/v1/profiles", json={"name": "Before-Upgrade", "webrtc_policy": "proxy"}).raise_for_status().json()["data"]
    with db.session() as conn:
        ddl = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='profiles'"
        ).fetchone()["sql"]
        assert "'forward'" in ddl and "'local'" in ddl
        conn.commit()
        conn.execute("PRAGMA foreign_keys=OFF")
        legacy_ddl = ddl.replace(
            "CHECK (webrtc_policy IN ('standard','proxy','forward','local','disabled'))",
            "CHECK (webrtc_policy IN ('standard','proxy','disabled'))",
        )
        conn.execute("CREATE TABLE profiles__legacy AS SELECT * FROM profiles")
        conn.execute("DROP TABLE profiles")
        conn.execute(legacy_ddl)
        conn.execute("INSERT INTO profiles SELECT * FROM profiles__legacy")
        conn.execute("DROP TABLE profiles__legacy")
        conn.execute("DELETE FROM settings WHERE key = ?", (db._SCHEMA_SIGNATURE_KEY,))
        conn.commit()
        conn.execute("PRAGMA foreign_keys=ON")

    db.init_db()
    preserved = api.get(f"/api/v1/profiles/{existing['id']}").raise_for_status().json()["data"]
    assert preserved["name"] == "Before-Upgrade"
    assert preserved["webrtc_policy"] == "proxy"

    res = api.post("/api/v1/profiles", json={"name": "After-Check-Upgrade", "webrtc_policy": "local"})
    assert res.status_code == 201, res.text
    assert res.json()["data"]["webrtc_policy"] == "local"
