"""Regression tests for v118 kernel & core fixes: Issues #99, #105, #106, #111."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from moltskin._chromium import native
from moltskin.services.core import chromium, db, main, security

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def api(data_dir):
    db.init_db()
    with TestClient(
        main.app,
        headers={"Authorization": f"Bearer {security.get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client


def test_issue_99_speech_factory_only_api_roundtrip_clone_and_launch_flag(api, tmp_path, monkeypatch):
    # Default is False (preserve native same-OS voices unless user opts in)
    created = api.post("/api/v1/profiles", json={"name": "Speech-Default"}).raise_for_status().json()["data"]
    assert created["chromium_speech_factory_only"] is False

    # PATCH toggles it on cleanly
    patched = api.patch(
        f"/api/v1/profiles/{created['id']}",
        json={"chromium_speech_factory_only": True},
    ).raise_for_status().json()["data"]
    assert patched["chromium_speech_factory_only"] is True

    # Clone preserves chromium_speech_factory_only
    cloned = api.post(
        f"/api/v1/profiles/{created['id']}/duplicate",
        json={"name": "Speech-Clone"},
    ).raise_for_status().json()["data"]
    assert cloned["chromium_speech_factory_only"] is True

    # prepare_launch emits --moltskin-speech-factory-only ONLY when enabled & capability supported
    fake_bin = tmp_path / "Chromium"
    fake_bin.write_text("", encoding="utf-8")
    pdir = tmp_path / "pf_speech"
    caps_with = native.DESKTOP_CAPABILITIES | {native.SPEECH_FACTORY_ONLY_CAPABILITY}
    monkeypatch.setattr(chromium, "resolve_build", lambda _v="": (fake_bin, "159.0.8154.113", caps_with))

    args_off, _ = chromium.prepare_launch(pdir, "standard", True, speech_factory_only=False)
    assert "--moltskin-speech-factory-only" not in args_off

    args_on, _ = chromium.prepare_launch(pdir, "standard", True, speech_factory_only=True)
    assert "--moltskin-speech-factory-only" in args_on

    # Older kernel without capability must not receive unknown flag
    monkeypatch.setattr(chromium, "resolve_build", lambda _v="": (fake_bin, "159.0.8154.113", native.DESKTOP_CAPABILITIES))
    args_old, _ = chromium.prepare_launch(pdir, "standard", True, speech_factory_only=True)
    assert "--moltskin-speech-factory-only" not in args_old


def test_issue_99_105_106_patch_invariants():
    p0001 = (ROOT / "chromium" / "patches" / "0001-moltskin-switches-and-flags.patch").read_text(encoding="utf-8")
    p0005 = (ROOT / "chromium" / "patches" / "0005-webgl-and-webgpu-fingerprint.patch").read_text(encoding="utf-8")
    p0008 = (ROOT / "chromium" / "patches" / "0008-navigator-screen-platform-and-mobile.patch").read_text(encoding="utf-8")
    p0009 = (ROOT / "chromium" / "patches" / "0009-locale-speech-and-timezone.patch").read_text(encoding="utf-8")

    # #99: switch + capability + factory-only branch + 19 Google desktop TTS voices
    assert "kMoltskinSpeechFactoryOnly" in p0001
    assert 'puts("moltskin-speech-factory-only")' in p0001
    assert "IsMoltskinSpeechFactoryOnly()" in p0009
    assert "AppendChromeDesktopGoogleVoices" in p0009

    # #106: all simulated desktop platforms return 0 in NavigatorEvents::maxTouchPoints
    assert 'if (platform->platform == "macos")' not in p0008.split("NavigatorEvents::maxTouchPoints")[1][:500]
    assert "return 0;" in p0008.split("NavigatorEvents::maxTouchPoints")[1][:500]

    # #105: dynamic GLSL->HLSL translation + PS_INPUT + Texture2D/SamplerState + ANGLE clip transform
    assert "TranslateGlslStatementToHlsl" in p0005
    assert "struct PS_INPUT" in p0005
    assert "dx_ViewAdjust.z" in p0005
    assert "SamplerState sampler_" in p0005
