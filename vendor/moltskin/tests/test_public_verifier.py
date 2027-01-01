"""Offline unit tests for the standalone public verification script (scripts/verify_moltskin.py)."""

from __future__ import annotations

import importlib.util
from pathlib import Path

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "scripts" / "verify_moltskin.py"


def _load_verifier():
    spec = importlib.util.spec_from_file_location("verify_moltskin", SCRIPT_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_detect_anti_bot_gate_and_markdown_rendering(tmp_path):
    mod = _load_verifier()
    assert mod._detect_anti_bot_gate("Just a moment... Verify you are human") is True
    assert mod._detect_anti_bot_gate("BrowserScan 100% Authenticity") is False

    report = {
        "timestamp_utc": "2026-12-09T05:00:00Z",
        "host": {"system": "Darwin", "release": "24.0", "machine": "arm64", "python": "3.12.0"},
        "binary_probe": {
            "binary": "/Applications/Moltskin.app/.../Chromium",
            "sha256": "a" * 64,
            "chromium_version": "159.0.8154.59",
            "capabilities_count": 31,
            "capabilities": [],
            "min_capabilities_met": True,
            "codesign_status": "valid",
            "passed": True,
        },
        "offline_isolation": {
            "passed": True,
            "checks": {"webdriver_hidden": True, "cookie_isolated": True},
            "profile_a": {"hardwareConcurrency": 4, "screen": "1440x900", "language": "en-US", "canvas_sha256_16": "1111", "canvas_reload_sha256_16": "1111"},
            "profile_b": {"hardwareConcurrency": 12, "screen": "1920x1080", "language": "ja-JP", "canvas_sha256_16": "2222"},
        },
        "live_sites": [
            {"site": "sannysoft", "status": "PASS", "summary": "31 passed, 0 failed", "screenshot": str(tmp_path / "sannysoft.png")},
            {"site": "browserscan", "status": "BLOCKED", "summary": "Blocked by Cloudflare", "screenshot": str(tmp_path / "browserscan.png")},
        ],
        "api_security": {
            "reachable": True,
            "passed": True,
            "checks": {"health_200": True, "unauth_api_401": True, "font_traversal_blocked": True},
        },
    }
    md = mod.render_markdown(report)
    assert "Moltskin Independent Verification Report" in md
    assert "31 passed, 0 failed" in md
    assert "BLOCKED" in md
    assert "not a formal third-party cryptographic/security audit" in md
