"""Smoke tests for Moltskin Chromium API and fingerprint preview."""

from __future__ import annotations

import hmac
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi.testclient import TestClient  # noqa: E402

from moltskin.services.core import main  # noqa: E402
from moltskin.services.core.main import _ua_os, chromium_fingerprint_preview  # noqa: E402
from moltskin.services.core.security import get_token  # noqa: E402

pytestmark = pytest.mark.usefixtures("data_dir")


def _client() -> TestClient:
    return TestClient(main.app)


def _auth_headers() -> dict[str, str]:
    return {"Authorization": f"Bearer {get_token()}"}


def test_health_is_public():
    with _client() as client:
        response = client.get("/api/v1/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_panel_health_proof():
    challenge = "0123456789abcdef" * 2
    with _client() as client:
        plain = client.get("/api/v1/health").json()
        assert "panel_proof" not in plain
        for invalid in (challenge.upper(), challenge[:-1], challenge + "0"):
            assert client.get("/api/v1/health", params={"panel_challenge": invalid}).json() == plain
        data = client.get("/api/v1/health", params={"panel_challenge": challenge}).json()
        proof = hmac.digest(get_token().strip().encode(), b"moltskin-panel-v1\x00" + challenge.encode(), "sha256").hex()
        assert data == {**plain, "panel_proof": proof}


def test_api_requires_token():
    with _client() as client:
        response = client.get("/api/v1/profiles")
    assert response.status_code == 401


def test_ua_os_detection():
    assert _ua_os("Mozilla/5.0 (Windows NT 10.0; Win64; x64)") == "windows"
    assert _ua_os("Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15)") == "macos"
    assert _ua_os("Mozilla/5.0 (X11; Linux x86_64)") == "linux"
    assert _ua_os("curl/8.0") is None


def test_fingerprint_preview():
    preview = chromium_fingerprint_preview({
        "chromium_user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/158.0.0.0 Safari/537.36",
        "chromium_platform": "windows:10.0.0:x86_64",
        "chromium_screen": "1920x1080x24@1",
        "chromium_webgl": "Intel UHD 630|Google Inc. (Intel)|ANGLE (Intel)",
        "chromium_hardware_concurrency": 8,
    })
    assert preview is not None
    assert preview["platform"] == "Win32"
    assert preview["screen"] == "1920x1080"
    assert preview["webgl_renderer"] == "ANGLE (Intel)"


def test_create_profile_with_chromium_preset_generates_preview():
    with _client() as client:
        preset = client.post(
            "/api/v1/chromium/fingerprint-preset",
            headers=_auth_headers(),
            json={"os_family": "windows", "seed": 42},
        ).raise_for_status().json()["data"]
        response = client.post(
            "/api/v1/profiles",
            headers=_auth_headers(),
            json={
                "name": "smoke-test",
                "chromium_platform": preset["chromium_platform"],
                "chromium_user_agent": preset["chromium_user_agent"],
                "chromium_webgl": preset["chromium_webgl"],
                "chromium_screen": preset["chromium_screen"],
                "browser_window_size": preset["browser_window_size"],
                "chromium_hardware_concurrency": preset["chromium_hardware_concurrency"],
                "chromium_device_memory": preset["chromium_device_memory"],
            },
        )
        assert response.status_code == 201
        profile = response.json()["data"]
        assert profile["engine"] == "chromium"
        assert profile["fingerprint_preview"] is not None
        assert profile["fingerprint_preview"]["platform"] == "Win32"

        deleted = client.delete(f"/api/v1/profiles/{profile['id']}?delete_data=true", headers=_auth_headers())
        assert deleted.status_code == 200
