"""Regression tests for Issues #118 and #119:
- #119: High-Risk Stealth (no noise) must disable ClientRects/TextMetrics noise (--moltskin-client-rects-noise)
  across launcher.py, standalone.py, and selftest.py so FingerprintJS Pro never flags subpixel tampering on reload.
- #118: Batch noise tier switching (`POST /api/v1/profiles/batch` with `action='noise'`) supports both selected IDs
  and `apply_all=True` for hundreds of legacy profiles while protecting `pf_default_personal` from noise injection.
"""

from __future__ import annotations

import json
from unittest.mock import MagicMock

from fastapi.testclient import TestClient

from chromium import native as chromium_native
from moltskin import standalone
from moltskin.services.core import chromium, db, launcher, main, security
from moltskin.services.core.security import get_token


def _api(data_dir):
    db.init_db()
    return TestClient(main.app, headers={"Authorization": f"Bearer {get_token()}"})


def test_issue119_stealth_profile_omits_client_rects_noise_in_launcher_and_standalone(
    data_dir, tmp_path, monkeypatch
):
    fake_bin = tmp_path / "chromium-bin"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_bin.chmod(0o755)
    fake_build = chromium_native.InstalledBuild(
        binary=fake_bin,
        version="159.0.8154.113",
        capabilities=chromium_native.DESKTOP_CAPABILITIES,
    )
    monkeypatch.setattr(chromium, "resolve_build", lambda _v="": fake_build)
    monkeypatch.setattr(chromium, "owns_lock", lambda *_a, **_kw: True)
    monkeypatch.setattr(chromium.macos_bundle, "ensure_browser_app_branded", lambda _b: None)
    monkeypatch.setattr(standalone, "ensure_kernel", lambda **_kw: fake_build)

    captured_prepare: list[dict[str, object]] = []
    real_prepare = chromium.prepare_launch

    def _spy_prepare(*args, **kwargs):
        cmd, ver = real_prepare(*args, **kwargs)
        captured_prepare.append({"kwargs": dict(kwargs), "cmd": list(cmd)})
        return cmd, ver

    monkeypatch.setattr(chromium, "prepare_launch", _spy_prepare)
    monkeypatch.setattr(
        launcher.cdp,
        "read_devtools_endpoint",
        lambda *_a, **_kw: (9222, "/devtools/browser/test"),
    )

    real_popen = launcher.subprocess.Popen

    def _fake_popen(args, *rest, **kw):
        cmd0 = str(args[0]) if isinstance(args, (list, tuple)) and args else str(args)
        if str(fake_bin) not in cmd0:
            return real_popen(args, *rest, **kw)
        proc = MagicMock()
        proc.pid = 42424
        proc.returncode = None
        proc.poll.return_value = None
        proc.communicate.return_value = ("", "")
        return proc

    monkeypatch.setattr(launcher.subprocess, "Popen", _fake_popen)
    monkeypatch.setattr(standalone.subprocess, "Popen", _fake_popen)
    monkeypatch.setattr(
        standalone.cdp,
        "read_devtools_endpoint",
        lambda *_a, **_kw: (9222, "/devtools/browser/test"),
    )

    with _api(data_dir) as api:
        # 1. Default High-Risk Stealth profile (canvas=False, audio=False) -> ZERO noise flags (including client-rects!)
        stealth_prof = api.post(
            "/api/v1/profiles",
            json={"name": "Stealth-Zero-Noise", "headless": True, "startup_page": "blank"},
        ).raise_for_status().json()["data"]
        assert stealth_prof["chromium_canvas_noise"] is False
        assert stealth_prof["chromium_audio_noise"] is False

        sess = launcher.launch(stealth_prof["id"], background=True)
        try:
            cmd_stealth = captured_prepare[-1]["cmd"]
            assert not any(str(a).startswith("--moltskin-canvas-noise=") for a in cmd_stealth)
            assert not any(str(a).startswith("--moltskin-client-rects-noise=") for a in cmd_stealth)
            assert not any(str(a).startswith("--moltskin-audio-noise=") for a in cmd_stealth)
        finally:
            launcher.stop(sess["session_id"])

        # 2. Multi-Account Isolation profile (canvas=True, audio=True) -> all 3 noise switches emitted
        iso_prof = api.post(
            "/api/v1/profiles",
            json={
                "name": "Isolation-With-Noise",
                "headless": True,
                "startup_page": "blank",
                "chromium_canvas_noise": True,
                "chromium_audio_noise": True,
            },
        ).raise_for_status().json()["data"]
        sess_iso = launcher.launch(iso_prof["id"], background=True)
        try:
            cmd_iso = captured_prepare[-1]["cmd"]
            assert any(str(a).startswith("--moltskin-canvas-noise=") for a in cmd_iso)
            assert any(str(a).startswith("--moltskin-client-rects-noise=") for a in cmd_iso)
            assert any(str(a).startswith("--moltskin-audio-noise=") for a in cmd_iso)
        finally:
            launcher.stop(sess_iso["session_id"])

    # 3. Standalone launcher also omits --moltskin-client-rects-noise in default stealth mode
    pdir, _, _ = standalone._resolve_profile_dir("standalone-stealth-119")
    standalone._load_or_create_fingerprint(
        pdir,
        os_family="macos",
        chromium_version="159.0.8154.113",
        seed=42,
        language="",
        timezone="",
        window_size="",
    )
    with standalone.launch_browser(profile=pdir, headless=True, auto_install=False):
        pass
    cmd_sa_stealth = captured_prepare[-1]["cmd"]
    assert not any(str(a).startswith("--moltskin-client-rects-noise=") for a in cmd_sa_stealth)

    fp_path = pdir / ".moltskin-fingerprint.json"
    fp = json.loads(fp_path.read_text(encoding="utf-8"))
    fp["chromium_audio_noise"] = True
    fp_path.write_text(json.dumps(fp), encoding="utf-8")
    with standalone.launch_browser(profile=pdir, headless=True, auto_install=False):
        pass
    cmd_sa_audio = captured_prepare[-1]["cmd"]
    assert any(str(a).startswith("--moltskin-client-rects-noise=") for a in cmd_sa_audio)


def test_issue118_batch_noise_switches_selected_and_all_legacy_profiles(data_dir):
    with _api(data_dir) as api:
        # Ensure personal browser exists plus 12 legacy profiles with noise ON
        api.get("/api/v1/profiles?include_personal=true").raise_for_status()
        legacy_ids: list[str] = []
        for idx in range(12):
            created = api.post(
                "/api/v1/profiles",
                json={
                    "name": f"Legacy-Noisy-{idx + 1}",
                    "chromium_canvas_noise": True,
                    "chromium_audio_noise": True,
                },
            ).raise_for_status().json()["data"]
            assert created["chromium_canvas_noise"] is True
            assert created["chromium_audio_noise"] is True
            legacy_ids.append(created["id"])

        # 1. Switch first 3 selected profiles to stealth (no noise)
        r_sel = api.post(
            "/api/v1/profiles/batch",
            json={"action": "noise", "ids": legacy_ids[:3], "noise_mode": "stealth"},
        ).raise_for_status().json()["data"]
        assert r_sel["ok"] == 3
        assert r_sel["failed"] == 0
        for pid in legacy_ids[:3]:
            p = api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]
            assert p["chromium_canvas_noise"] is False
            assert p["chromium_audio_noise"] is False
        # Remaining 9 still noisy
        p4 = api.get(f"/api/v1/profiles/{legacy_ids[3]}").raise_for_status().json()["data"]
        assert p4["chromium_canvas_noise"] is True

        # 2. One-click apply_all=True -> switches all remaining profiles to stealth in one transaction
        r_all = api.post(
            "/api/v1/profiles/batch",
            json={"action": "noise", "ids": ["*"], "apply_all": True, "noise_mode": "stealth"},
        ).raise_for_status().json()["data"]
        assert r_all["ok"] >= 12
        for pid in legacy_ids:
            p = api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]
            assert p["chromium_canvas_noise"] is False
            assert p["chromium_audio_noise"] is False

        # 3. One-click apply_all=True with isolation -> turns noise ON for work profiles,
        #    while keeping pf_default_personal strictly zero-noise!
        r_iso = api.post(
            "/api/v1/profiles/batch",
            json={"action": "noise", "ids": ["*"], "apply_all": True, "noise_mode": "isolation"},
        ).raise_for_status().json()["data"]
        assert r_iso["ok"] == 12
        personal = api.get("/api/v1/profiles/pf_default_personal").raise_for_status().json()["data"]
        assert personal["chromium_canvas_noise"] is False
        assert personal["chromium_audio_noise"] is False

        # 4. Scoped sub-token cannot invoke apply_all=True across all profiles
        sub = security.create_scoped_token(
            name="scoped-worker",
            scopes=[s for s in security.VALID_SCOPES if s != "admin"],
            profile_ids=[legacy_ids[0]],
        )
        scoped_client = TestClient(main.app, headers={"Authorization": f"Bearer {sub['token']}"})
        denied = scoped_client.post(
            "/api/v1/profiles/batch",
            json={"action": "noise", "ids": ["*"], "apply_all": True, "noise_mode": "stealth"},
        )
        assert denied.status_code in (401, 403)


def test_issue118_119_screen_dpr_compositor_alignment_and_host_dpr_preset(tmp_path, monkeypatch):
    from moltskin.services.core import chromium_presets

    fake_bin = tmp_path / "Chromium"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    pdir = tmp_path / "pf_dpr"

    # v118+ kernel (with SPEECH_FACTORY_ONLY_CAPABILITY) aligns compositor scale to chromium_screen @dpr
    v118_caps = chromium_native.DESKTOP_CAPABILITIES | {chromium_native.SPEECH_FACTORY_ONLY_CAPABILITY}
    monkeypatch.setattr(chromium, "resolve_build", lambda _v="": (fake_bin, "159.0.8154.113", v118_caps))
    args_v118, _ = chromium.prepare_launch(
        pdir,
        "restricted",
        True,
        chromium_screen="1512x982x24@2",
        chromium_platform="macos:15.4.1:arm64",
    )
    assert "--force-device-scale-factor=2" in args_v118

    # Pre-v118 kernel does NOT emit --force-device-scale-factor (avoids double-multiplying DPR)
    monkeypatch.setattr(
        chromium,
        "resolve_build",
        lambda _v="": (fake_bin, "159.0.8154.59", chromium_native.DESKTOP_CAPABILITIES),
    )
    args_old, _ = chromium.prepare_launch(
        pdir,
        "restricted",
        True,
        chromium_screen="1512x982x24@2",
        chromium_platform="macos:15.4.1:arm64",
    )
    assert not any(a.startswith("--force-device-scale-factor=") for a in args_old)

    # Same-OS preset generator prefers host display DPR when detected (1.0 vs 2.0)
    monkeypatch.setattr(chromium_presets.host_platform, "family", "macos")
    monkeypatch.setattr(chromium_presets, "_host_display_scale_factor", lambda: 2.0)
    for s in range(1, 15):
        p2 = chromium_presets.generate_chromium_preset("macos", seed=s)
        assert p2["chromium_screen"].endswith("@2")

    monkeypatch.setattr(chromium_presets, "_host_display_scale_factor", lambda: 1.0)
    for s in range(1, 15):
        p1 = chromium_presets.generate_chromium_preset("macos", seed=s)
        assert p1["chromium_screen"].endswith("@1")

