"""Tests for operational Chromium switches (DNT, GPU mode, installed-kernel
ua_version array randomization) and expanded AdsPower fingerprint_config compatibility.
"""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from moltskin._chromium import native as chromium_native
from moltskin.services.core import adspower_compat, chromium, chromium_presets, config, db, main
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


def test_normalize_ua_versions():
    assert config.normalize_ua_versions(["156", 158, "159.0.0.0", "158"]) == ["156", "158", "159"]
    assert config.normalize_ua_versions("130, 132") == ["130", "132"]
    assert config.normalize_ua_versions([]) == []

    for bad_ua in ([True], ["79"], ["300"], ["159a"], {"v": "159"}):
        with pytest.raises(ValueError):
            config.normalize_ua_versions(bad_ua)


def test_prepare_launch_dnt_and_gpu_mode_preserve_native_tls(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(
        chromium,
        "resolve_build",
        lambda _ver: chromium_native.InstalledBuild(
            Path("/bin/echo"), "159.0.8154.113", chromium_native.DESKTOP_CAPABILITIES
        ),
    )
    monkeypatch.setattr(chromium, "chromium_owns_directory", lambda _dir: False)
    monkeypatch.setattr(chromium, "_host_platform_family", lambda: "macos")

    p_default = tmp_path / "pf_default"
    args_def, _ = chromium.prepare_launch(p_default, "standard", True)
    assert "--disable-gpu" not in args_def
    assert not any(a.startswith("--cipher-suite-blacklist=") for a in args_def)
    prefs_default = p_default / "Default" / "Preferences"
    if prefs_default.is_file():
        assert "enable_do_not_track" not in json.loads(prefs_default.read_text(encoding="utf-8"))

    p_on = tmp_path / "pf_ops"
    args_on, _ = chromium.prepare_launch(
        p_on,
        "standard",
        True,
        do_not_track="on",
        gpu_mode="disabled",
    )
    assert "--disable-gpu" in args_on
    assert "--enable-unsafe-swiftshader" in args_on
    assert not any(a.startswith("--cipher-suite-blacklist=") for a in args_on)
    prefs_on = json.loads((p_on / "Default" / "Preferences").read_text(encoding="utf-8"))
    assert prefs_on["enable_do_not_track"] is True

    # Switching to explicit "off" clears enable_do_not_track cleanly
    args_off, _ = chromium.prepare_launch(p_on, "standard", True, do_not_track="off", gpu_mode="enabled")
    assert "--disable-gpu" not in args_off
    prefs_off = json.loads((p_on / "Default" / "Preferences").read_text(encoding="utf-8"))
    assert prefs_off["enable_do_not_track"] is False


def test_preset_ua_versions_randomization_restricted_to_installed_kernels(api: TestClient, monkeypatch):
    fake_builds = {
        "159.0.8154.113": chromium_native.InstalledBuild(Path("/bin/c159"), "159.0.8154.113", chromium_native.DESKTOP_CAPABILITIES),
        "158.0.8127.88": chromium_native.InstalledBuild(Path("/bin/c158"), "158.0.8127.88", chromium_native.DESKTOP_CAPABILITIES),
    }
    monkeypatch.setattr(chromium_native, "build_catalog", lambda: (fake_builds, "159.0.8154.113", None))

    # 1. Exact installed kernel match via API
    res_match = api.post(
        "/api/v1/chromium/fingerprint-preset",
        json={"os_family": "windows", "seed": 42, "ua_versions": ["158"]},
    ).raise_for_status().json()["data"]
    assert res_match["ua_version_selected"] == "158"
    assert res_match["ua_version_matched_kernel"] is True
    assert res_match["matched_chromium_version"] == "158.0.8127.88"
    assert "Chrome/158.0.0.0" in res_match["chromium_user_agent"]

    # 2. Mixed pool draws ONLY from locally installed kernels (never fake uninstalled major 134)
    seen_installed = set()
    for seed in range(1, 25):
        preset = chromium_presets.generate_chromium_preset(
            "windows", seed=seed, ua_versions=["134", "158", "159"]
        )
        seen_installed.add(preset["ua_version_selected"])
        assert preset["ua_version_matched_kernel"] is True
        assert preset["matched_chromium_version"] in fake_builds
        assert f"Chrome/{preset['ua_version_selected']}.0.0.0" in preset["chromium_user_agent"]
    assert seen_installed == {"158", "159"}

    # 3. Uninstalled major version array falls back honestly to installed kernel major (no fake UA)
    preset_uninstalled = chromium_presets.generate_chromium_preset(
        "windows", seed=9, ua_versions=["132", "134", "136"]
    )
    assert preset_uninstalled["ua_version_selected"] == "159"
    assert preset_uninstalled["ua_version_matched_kernel"] is False
    assert preset_uninstalled["matched_chromium_version"] == ""
    assert "Chrome/159.0.0.0" in preset_uninstalled["chromium_user_agent"]

    # 4. Randomizing an existing profile matches installed kernel (158) and refuses to fake uninstalled (134)
    created = api.post(
        "/api/v1/profiles",
        json={"name": "UA-Rand-Profile", "chromium_platform": "windows:15.0.0:x86_64"},
    ).raise_for_status().json()["data"]
    randomized_matched = api.post(
        f"/api/v1/profiles/{created['id']}/randomize-chromium",
        json={"os_family": "windows", "seed": 7, "ua_versions": ["158"]},
    ).raise_for_status().json()["data"]
    assert randomized_matched["chromium_version"] == "158.0.8127.88"
    assert "Chrome/158.0.0.0" in randomized_matched["chromium_user_agent"]

    randomized_unmatched = api.post(
        f"/api/v1/profiles/{created['id']}/randomize-chromium",
        json={"os_family": "windows", "seed": 7, "ua_versions": ["134"]},
    ).raise_for_status().json()["data"]
    assert "Chrome/134.0.0.0" not in randomized_unmatched["chromium_user_agent"]
    assert randomized_unmatched["chromium_version"] == "158.0.8127.88"


def test_adspower_compat_full_fingerprint_config_create_update_and_meta(api: TestClient, monkeypatch):
    fake_builds = {
        "158.0.8127.88": chromium_native.InstalledBuild(Path("/bin/c158"), "158.0.8127.88", chromium_native.DESKTOP_CAPABILITIES),
    }
    monkeypatch.setattr(chromium_native, "build_catalog", lambda: (fake_builds, "158.0.8127.88", None))

    created = api.post(
        "/api/v1/compat/adspower/api/v1/user/create",
        json={
            "name": "AP-Full-FP",
            "fingerprint_config": {
                "random_ua": {
                    "ua_browser": ["chrome"],
                    "ua_version": ["158"],
                    "ua_system_version": ["Windows 11"],
                },
                "do_not_track": "true",
                "gpu": "2",
                "tls_switch": "1",
                "cipher_suites": ["C02F", "0xC030"],
                "webrtc": "disabled",
                "language": ["en-US", "en"],
                "automatic_timezone": "0",
                "timezone": "America/New_York",
                "canvas": "1",
                "audio": "1",
                "webgl": "0",
                "fonts": "all",
                "location": "allow",
                "latitude": 40.7128,
                "longitude": -74.0060,
                "mac_address_config": {"model": "2", "address": "aa-bb-cc-dd-ee-ff"},
                "device_name": "DESKTOP-OPS001",
                "flash": "block",
            },
        },
    ).raise_for_status().json()
    assert created["code"] == 0, created
    pid = created["data"]["id"]

    # Native Moltskin profile API reflects all real Chromium-backed fields cleanly
    prof = api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]
    assert prof["chromium_version"] == "158.0.8127.88"
    assert "Chrome/158.0.0.0" in prof["chromium_user_agent"]
    assert prof["chromium_do_not_track"] == "on"
    assert prof["chromium_gpu_mode"] == "disabled"
    assert "chromium_tls_cipher_blacklist" not in prof
    assert prof["webrtc_policy"] == "disabled"
    assert prof["browser_language"] == "en-US"
    assert prof["browser_timezone"] == "America/New_York"
    assert prof["chromium_canvas_noise"] is True
    assert prof["chromium_audio_noise"] is True
    assert prof["webgl_debug_info"] == "blocked"
    assert prof["local_fonts"] == "standard"
    assert prof["geolocation"] == "custom"
    assert prof["geolocation_latitude"] == pytest.approx(40.7128)
    assert prof["geolocation_longitude"] == pytest.approx(-74.0060)

    # AdsPower user/list returns both native summary and metadata-only compat fields
    listed = api.get(f"/api/v1/compat/adspower/api/v1/user/list?user_id={pid}").raise_for_status().json()
    fp_out = listed["data"]["list"][0]["fingerprint_config"]
    assert fp_out["do_not_track"] == "true"
    assert fp_out["gpu"] == "2"
    assert "tls" not in fp_out
    assert fp_out["mac_address_config"] == {"model": "2", "address": "AA:BB:CC:DD:EE:FF"}
    assert fp_out["device_name"] == "DESKTOP-OPS001"
    assert fp_out["flash"] == "block"

    # Exporting and re-importing Moltskin JSON stays clean (profile_compat_meta never pollutes profiles.fingerprint)
    exported = api.post("/api/v1/export/profiles", json={"ids": [pid]}).raise_for_status().json()
    assert exported["version"] == 19
    assert exported["profiles"][0]["fingerprint"] == {}
    reimp = api.post("/api/v1/import/profiles", json=exported).raise_for_status().json()["data"]
    assert reimp["created"] == 1 and not reimp["skipped"], reimp

    # AdsPower user/update updates fingerprint_config, auto-generates random MAC/device name, and disables TLS
    updated = api.post(
        "/api/v1/compat/adspower/api/v1/user/update",
        json={
            "user_id": pid,
            "fingerprint_config": {
                "do_not_track": "false",
                "gpu": "1",
                "tls_switch": "0",
                "mac_address_config": {"model": "1"},
                "device_name_switch": "1",
                "flash": "allow",
            },
        },
    ).raise_for_status().json()
    assert updated["code"] == 0, updated
    prof2 = api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]
    assert prof2["chromium_do_not_track"] == "off"
    assert prof2["chromium_gpu_mode"] == "enabled"

    listed2 = api.get(f"/api/v1/compat/adspower/api/v1/user/list?user_id={pid}").raise_for_status().json()
    fp_out2 = listed2["data"]["list"][0]["fingerprint_config"]
    assert fp_out2["mac_address_config"]["model"] == "1"
    assert len(fp_out2["mac_address_config"]["address"].split(":")) == 6
    assert fp_out2["device_name"].startswith("DESKTOP-")
    assert fp_out2["flash"] == "allow"

    # Invalid inputs are rejected cleanly with AdsPower error envelope (code=-1)
    for bad_fp in (
        {"do_not_track": "maybe"},
        {"gpu": "9"},
        {"mac_address_config": {"model": "2", "address": "invalid-mac"}},
        {"flash": "enabled"},
        {"random_ua": {"ua_version": ["12"]}},
    ):
        resp = api.post(
            "/api/v1/compat/adspower/api/v1/user/create",
            json={"name": "Bad-FP", "fingerprint_config": bad_fp},
        ).raise_for_status().json()
        assert resp["code"] == -1, (bad_fp, resp)


def test_adspower_rejected_update_does_not_create_proxy(api):
    profile = api.post("/api/v1/profiles", json={"name": "Original"}).raise_for_status().json()["data"]
    profile_id = profile["id"]
    payload = {
        "user_id": profile_id,
        "name": "Updated",
        "user_proxy_config": {
            "proxy_type": "http",
            "proxy_host": "proxy.example",
            "proxy_port": "8080",
        },
    }
    endpoint = "/api/v1/compat/adspower/api/v1/user/update"
    rejected = api.post(endpoint, json={**payload, "fingerprint_config": []}).raise_for_status().json()
    assert rejected["code"] != 0
    assert "fingerprint_config must be an object" in rejected["msg"]

    with db.session() as conn:
        row = conn.execute("SELECT name, proxy_id FROM profiles WHERE id=?", (profile_id,)).fetchone()
        assert (row["name"], row["proxy_id"]) == ("Original", None)
        assert conn.execute("SELECT 1 FROM proxies WHERE host=?", ("proxy.example",)).fetchone() is None

    accepted = api.post(endpoint, json=payload).raise_for_status().json()
    assert accepted["code"] == 0
    with db.session() as conn:
        row = conn.execute(
            "SELECT p.name, px.host, px.port FROM profiles p JOIN proxies px ON px.id=p.proxy_id WHERE p.id=?",
            (profile_id,),
        ).fetchone()
        assert tuple(row) == ("Updated", "proxy.example", 8080)
