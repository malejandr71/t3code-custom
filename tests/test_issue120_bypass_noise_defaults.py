"""Regression tests for Issue #120: bypass profile creation/launch paths must follow the noise tier."""

from __future__ import annotations

import json
from unittest.mock import MagicMock

from fastapi.testclient import TestClient

from chromium import native as chromium_native
from moltskin import standalone
from moltskin.services.core import agent, db, main, mcp_server
from moltskin.services.core.security import get_token


def _api(data_dir):
    db.init_db()
    return TestClient(main.app, headers={"Authorization": f"Bearer {get_token()}"})


def test_issue120_agent_create_profile_follows_global_noise_defaults(data_dir):
    with _api(data_dir) as api:
        # Default stealth tier: Canvas/Audio noise off.
        c1 = agent.execute_agent_tool("create_profile", {"name": "AI-Noise-Default", "module": "scraper"})
        pid1 = c1["result"]["profile"]["id"]
        p1 = api.get(f"/api/v1/profiles/{pid1}").raise_for_status().json()["data"]
        assert p1["chromium_canvas_noise"] is False
        assert p1["chromium_audio_noise"] is False

        # Global isolation tier configured by the user: AI-created profile must follow it.
        api.put(
            "/api/v1/settings",
            json={
                "profile_defaults": {
                    "hardware_mode": "random_auto",
                    "chromium_canvas_noise": True,
                    "chromium_audio_noise": False,
                }
            },
        ).raise_for_status()
        c2 = agent.execute_agent_tool("create_profile", {"name": "AI-Noise-Isolation", "module": "scraper"})
        pid2 = c2["result"]["profile"]["id"]
        p2 = api.get(f"/api/v1/profiles/{pid2}").raise_for_status().json()["data"]
        assert p2["chromium_canvas_noise"] is True
        assert p2["chromium_audio_noise"] is False


def test_issue120_mcp_create_profile_lets_server_apply_global_noise_defaults(monkeypatch):
    captured: dict[str, object] = {}

    def fake_request(method: str, path: str, **kwargs):
        if path == "/chromium/fingerprint-preset":
            return {
                "chromium_platform": "windows:19.0.0:x86_64",
                "chromium_user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
                "chromium_webgl": "WebGL",
                "chromium_screen": "1920x1080x24@1",
                "browser_window_size": "1280x800",
                "chromium_hardware_concurrency": 8,
                "chromium_device_memory": 8,
                "chromium_canvas_noise": False,
                "chromium_audio_noise": False,
                "geolocation": "auto",
                "webrtc_policy": "proxy",
            }
        if method == "POST" and path == "/profiles":
            captured["body"] = kwargs.get("json") or {}
            return {"id": "pf_mcp_noise"}
        raise AssertionError(f"unexpected request: {method} {path}")

    monkeypatch.setattr(mcp_server, "_request", fake_request)
    mcp_server.create_profile("MCP noise", auto_preset=True)
    body = captured["body"]
    assert isinstance(body, dict)
    assert "chromium_canvas_noise" not in body
    assert "chromium_audio_noise" not in body


def test_issue120_standalone_launch_browser_honors_fingerprint_noise_toggles(data_dir, tmp_path, monkeypatch):
    fake_bin = tmp_path / "chromium-bin"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_bin.chmod(0o755)
    fake_build = chromium_native.InstalledBuild(
        binary=fake_bin,
        version="159.0.8154.59",
        capabilities=chromium_native.DESKTOP_CAPABILITIES,
    )
    monkeypatch.setattr(standalone, "ensure_kernel", lambda **_kw: fake_build)
    monkeypatch.setattr(standalone.chromium, "resolve_build", lambda _v="": fake_build)
    monkeypatch.setattr(standalone.chromium.macos_bundle, "ensure_browser_app_branded", lambda _b: None)

    pdir, _is_temp, _name = standalone._resolve_profile_dir("noise-profile")
    standalone._load_or_create_fingerprint(
        pdir,
        os_family="windows",
        chromium_version="159.0.8154.59",
        seed=7,
        language="",
        timezone="",
        window_size="",
    )
    fp_path = pdir / ".moltskin-fingerprint.json"
    fp = json.loads(fp_path.read_text(encoding="utf-8"))
    assert fp["chromium_canvas_noise"] is False
    assert fp["chromium_audio_noise"] is False

    commands: list[list[str]] = []

    def _fake_popen(args, **_kw):
        commands.append(list(args))
        proc = MagicMock()
        proc.pid = 5150
        proc.poll.return_value = None
        return proc

    monkeypatch.setattr(standalone.subprocess, "Popen", _fake_popen)
    monkeypatch.setattr(
        standalone.cdp,
        "read_devtools_endpoint",
        lambda *_a, **_kw: (9222, "/devtools/browser/test"),
    )

    # Default stealth fingerprint: Canvas/Audio noise switches must NOT be forced on.
    with standalone.launch_browser(profile=pdir, headless=True, auto_install=False):
        pass
    assert not any(a.startswith("--moltskin-canvas-noise=") for a in commands[0])
    assert not any(a.startswith("--moltskin-audio-noise=") for a in commands[0])

    # Explicit isolation-tier fingerprint: both switches are emitted with stored seeds.
    fp["chromium_canvas_noise"] = True
    fp["chromium_audio_noise"] = True
    fp_path.write_text(json.dumps(fp), encoding="utf-8")
    with standalone.launch_browser(profile=pdir, headless=True, auto_install=False):
        pass
    assert f"--moltskin-canvas-noise={fp['canvas_noise_seed']}" in commands[1]
    assert f"--moltskin-audio-noise={fp['audio_noise_seed']}" in commands[1]


def test_issue120_starter_ecommerce_seeds_follow_global_noise_defaults(data_dir):
    with _api(data_dir) as api:
        # Default stealth tier: starter ecommerce/social/scraper bundles must NOT force noise on.
        fp_ecom = db._build_starter_fingerprint_bundle("ecommerce", ver_hint="159.0.8154.113")
        assert fp_ecom["chromium_canvas_noise"] == 0
        assert fp_ecom["chromium_audio_noise"] == 0

        with db.session() as conn:
            inserted = db.ensure_default_module_presets(conn, force=True)
            assert inserted > 0
            ecom_rows = conn.execute(
                "SELECT p.chromium_canvas_noise, p.chromium_audio_noise "
                "FROM profiles p JOIN profile_modules pm ON pm.profile_id = p.id "
                "WHERE pm.module = 'ecommerce'"
            ).fetchall()
            assert len(ecom_rows) >= 4
            assert all(r["chromium_canvas_noise"] == 0 and r["chromium_audio_noise"] == 0 for r in ecom_rows)

        # When user opts into global isolation noise, starter bundle honors it (except ai_web).
        api.put(
            "/api/v1/settings",
            json={
                "profile_defaults": {
                    "hardware_mode": "random_auto",
                    "chromium_canvas_noise": True,
                    "chromium_audio_noise": True,
                }
            },
        ).raise_for_status()
        fp_ecom_iso = db._build_starter_fingerprint_bundle("ecommerce", ver_hint="159.0.8154.113")
        assert fp_ecom_iso["chromium_canvas_noise"] == 1
        assert fp_ecom_iso["chromium_audio_noise"] == 1
        fp_ai = db._build_starter_fingerprint_bundle("ai_web", ver_hint="159.0.8154.113")
        assert fp_ai["chromium_canvas_noise"] == 0
        assert fp_ai["chromium_audio_noise"] == 0
