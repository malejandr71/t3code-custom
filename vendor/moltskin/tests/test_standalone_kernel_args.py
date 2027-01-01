"""Unit tests for standalone bare-kernel `build_kernel_args` and `moltskin kernel-args` CLI."""

from __future__ import annotations

import json

import pytest

from moltskin import build_kernel_args
from moltskin.cli import main as cli_main


def test_build_kernel_args_is_deterministic_and_emits_coherent_windows_flags(tmp_path):
    first = build_kernel_args(
        os_family="windows",
        seed=1000,
        language="en-US",
        timezone="America/New_York",
        proxy_server="socks5://127.0.0.1:1080",
        webrtc_policy="proxy",
        webrtc_public_ip="203.0.113.10",
        geolocation="40.7128,-74.0060,30",
        profile_dir=tmp_path / "win-1000",
    )
    second = build_kernel_args(
        os_family="windows",
        seed="1000",
        language="en-US",
        timezone="America/New_York",
        proxy_server="socks5://127.0.0.1:1080",
        webrtc_policy="proxy",
        webrtc_public_ip="203.0.113.10",
        geolocation="40.7128,-74.0060,30",
        profile_dir=tmp_path / "win-1000",
    )
    assert first["args"] == second["args"]
    assert first["env"] == {"TZ": "America/New_York"}
    assert first["os_family"] == "windows"

    args = first["args"]
    assert "--moltskin-hide-webdriver" in args
    assert "--moltskin-brand=chrome" in args
    assert any(a.startswith("--moltskin-platform=windows:") for a in args)
    assert any(a.startswith("--moltskin-webgl-vendor=") for a in args)
    assert any(a.startswith("--moltskin-webgl-renderer=") for a in args)
    assert any(a.startswith("--moltskin-webgl-profile=windows-") for a in args)
    assert any(a.startswith("--moltskin-screen-metrics=") for a in args)
    assert any(a.startswith("--moltskin-hardware-seed=") for a in args)
    assert any(a.startswith("--moltskin-canvas-noise=") for a in args)
    assert any(a.startswith("--moltskin-client-rects-noise=") for a in args)
    assert any(a.startswith("--moltskin-audio-noise=") for a in args)
    assert "--moltskin-font-filter=windows" in args
    assert "--moltskin-disable-local-font-access" in args
    assert "--moltskin-locale=en-US" in args
    assert "--moltskin-speech-voices=en-US" in args
    assert "--proxy-server=socks5://127.0.0.1:1080" in args
    assert "--force-webrtc-ip-handling-policy=disable_non_proxied_udp" in args
    assert "--moltskin-webrtc-public-ip=203.0.113.10" in args
    assert "--moltskin-geolocation=40.712800,-74.006000,30.0" in args
    assert "--moltskin-port-scan-protection=1" in args
    assert any(a.startswith("--user-data-dir=") for a in args)


def test_build_kernel_args_validates_bad_inputs():
    with pytest.raises(ValueError, match="geolocation"):
        build_kernel_args(os_family="macos", seed=1, geolocation="999,0")
    with pytest.raises(ValueError, match="local_fonts"):
        build_kernel_args(os_family="macos", seed=1, local_fonts="invalid")


def test_cli_kernel_args_supports_json_lines_and_shell_formats(capsys):
    rc_json = cli_main(["kernel-args", "--os", "macos", "--seed", "acc-01", "--timezone", "Asia/Tokyo", "--format", "json"])
    assert rc_json == 0
    data = json.loads(capsys.readouterr().out)
    assert data["os_family"] == "macos"
    assert data["env"] == {"TZ": "Asia/Tokyo"}
    assert "--moltskin-hide-webdriver" in data["args"]

    rc_lines = cli_main(["kernel-args", "--os", "linux", "--seed", "7", "--no-canvas-noise", "--no-audio-noise", "--format", "lines"])
    assert rc_lines == 0
    lines = capsys.readouterr().out.strip().splitlines()
    assert "--moltskin-hide-webdriver" in lines
    assert not any(ln.startswith("--moltskin-canvas-noise=") for ln in lines)
    assert not any(ln.startswith("--moltskin-audio-noise=") for ln in lines)

    rc_shell = cli_main(["kernel-args", "--os", "windows", "--seed", "42", "--timezone", "UTC", "--format", "shell"])
    assert rc_shell == 0
    sh_line = capsys.readouterr().out.strip()
    assert sh_line.startswith("TZ=UTC ")
    assert "--moltskin-hide-webdriver" in sh_line
