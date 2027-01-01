"""Regression tests for Issue #121: randomizing a fingerprint preserves WebRTC policy and UA."""

from __future__ import annotations

from fastapi.testclient import TestClient

from moltskin.services.core import chromium_presets, db, main
from moltskin.services.core.security import get_token


def _api(data_dir):
    db.init_db()
    return TestClient(main.app, headers={"Authorization": f"Bearer {get_token()}"})


def test_issue121_randomize_preserves_direct_webrtc_policy_and_same_os_ua(data_dir, monkeypatch):
    monkeypatch.setattr(chromium_presets.host_platform, "family", "windows")
    preset = chromium_presets.generate_chromium_preset("windows", seed=5)
    with _api(data_dir) as api:
        api.put(
            "/api/v1/settings",
            json={"profile_defaults": {"hardware_mode": "manual", "webrtc_policy": "standard"}},
        ).raise_for_status()

        # Same-OS profile with blank UA (tracks the kernel's native reduced UA) and standard WebRTC.
        created = api.post(
            "/api/v1/profiles",
            json={
                "name": "Direct-Standard-121",
                "chromium_platform": preset["chromium_platform"],
                "chromium_webgl": preset["chromium_webgl"],
                "chromium_screen": preset["chromium_screen"],
                "browser_window_size": preset["browser_window_size"],
                "chromium_hardware_concurrency": preset["chromium_hardware_concurrency"],
                "chromium_device_memory": preset["chromium_device_memory"],
                "chromium_canvas_noise": False,
                "chromium_audio_noise": False,
                "webrtc_policy": "standard",
            },
        ).raise_for_status().json()["data"]
        pid = created["id"]
        assert created["chromium_user_agent"] == ""
        assert created["webrtc_policy"] == "standard"

        randomized = api.post(
            f"/api/v1/profiles/{pid}/randomize-chromium",
            json={"os_family": "windows", "seed": 9},
        ).raise_for_status().json()["data"]
        assert randomized["webrtc_policy"] == "standard"
        assert randomized["chromium_user_agent"] == ""
        assert randomized["chromium_canvas_noise"] is False
        assert randomized["chromium_audio_noise"] is False

        # reset-fingerprint shares the same path and must preserve both settings too.
        reset = api.post(
            f"/api/v1/profiles/{pid}/reset-fingerprint",
            json={"os_family": "auto", "seed": 11},
        ).raise_for_status().json()["data"]
        assert reset["webrtc_policy"] == "standard"
        assert reset["chromium_user_agent"] == ""

        # A same-OS profile with an explicit UA keeps that exact UA across randomization.
        custom_ua = preset["chromium_user_agent"]
        created_custom = api.post(
            "/api/v1/profiles",
            json={
                "name": "Direct-CustomUA-121",
                "chromium_platform": preset["chromium_platform"],
                "chromium_webgl": preset["chromium_webgl"],
                "chromium_screen": preset["chromium_screen"],
                "browser_window_size": preset["browser_window_size"],
                "chromium_hardware_concurrency": preset["chromium_hardware_concurrency"],
                "chromium_device_memory": preset["chromium_device_memory"],
                "chromium_user_agent": custom_ua,
                "webrtc_policy": "standard",
            },
        ).raise_for_status().json()["data"]
        rerolled_custom = api.post(
            f"/api/v1/profiles/{created_custom['id']}/randomize-chromium",
            json={"os_family": "windows", "seed": 13},
        ).raise_for_status().json()["data"]
        assert rerolled_custom["chromium_user_agent"] == custom_ua
        assert rerolled_custom["webrtc_policy"] == "standard"
