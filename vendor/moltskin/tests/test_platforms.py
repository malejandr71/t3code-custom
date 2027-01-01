"""Host platform adapter contract."""

import os
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

from platforms import current, detect_platform
from platforms.linux import LinuxPlatform
from platforms.macos import MacOSPlatform
from platforms.windows import WindowsPlatform


def test_current_platform_family_matches_host():
    expected = "macos" if sys.platform == "darwin" else "linux" if sys.platform.startswith("linux") else "windows"
    assert current.family == expected


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS app bundle behavior")
def test_macos_resolves_app_bundle(tmp_path):
    program = tmp_path / "Chromium.app" / "Contents" / "MacOS" / "Chromium"
    program.parent.mkdir(parents=True)
    program.touch()
    adapter = MacOSPlatform()
    assert adapter.resolve_chromium_binary(tmp_path / "Chromium.app") == program


def test_macos_prefers_current_incremental_build_to_legacy_outputs(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.delenv("MOLTSKIN_CHROMIUM_BINARY", raising=False)
    out = tmp_path / "chromium-baseline/src/out"
    for name in ("MoltskinHardwarePrivacy", "Moltskin"):
        app = out / name / "Chromium.app"
        executable = app / "Contents/MacOS/Chromium"
        executable.parent.mkdir(parents=True)
        executable.touch()
    assert MacOSPlatform().default_chromium_binary() == out / "Moltskin/Chromium.app"


def test_linux_resolves_plain_executable(tmp_path):
    binary = tmp_path / "chrome"
    binary.touch()
    assert LinuxPlatform().resolve_chromium_binary(binary) == binary


def test_windows_adapter_is_enabled_for_native_build():
    adapter = WindowsPlatform()
    assert adapter.family == "windows"
    assert adapter.supports_chromium is True
    assert adapter.unsupported_chromium_message == ""
    assert adapter.disposable_keychain_args() == []
    assert adapter.chromium_catalog_glob() == "*/chrome.exe"


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX process checks")
def test_posix_process_contract():
    assert current.pid_alive(os.getpid()) is True
    assert current.pid_alive(None) is False
    assert current.process_start_kwargs() == {"start_new_session": True}
    command = current.process_command(os.getpid())
    assert command is not None
    assert "pytest" in command or "python" in command


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX process checks")
def test_read_process_argv_does_not_cache_ownership_or_spawn_ps(monkeypatch, tmp_path):
    from moltskin._platforms import posix

    psutil = pytest.importorskip("psutil")
    owner = (tmp_path / "my profile").resolve()
    args = ["browser", f"--user-data-dir={owner}", "--no-first-run", "--no-default-browser-check"]
    process = Mock()
    process.cmdline.return_value = args
    monkeypatch.setattr(psutil, "Process", Mock(return_value=process))
    monkeypatch.setattr(posix.subprocess, "run", lambda *a, **kw: pytest.fail("unexpected ps process"))
    assert current.matches_process(owner, 123)
    args[1] += "-other"
    assert not current.matches_process(owner, 123)
    process.cmdline.side_effect = psutil.NoSuchProcess(123)
    assert current.process_command(123) is None


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX process checks")
def test_process_command_has_ps_fallback(monkeypatch):
    from moltskin._platforms import posix

    monkeypatch.setattr(posix, "psutil", None)
    command = current.process_command(os.getpid())
    assert command and ("python" in command.lower() or "pytest" in command)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX timezone environment")
def test_launch_environment_adds_timezone():
    environment = current.launch_environment("Asia/Tokyo")
    assert environment is not None
    assert environment["TZ"] == "Asia/Tokyo"
    assert current.launch_environment("") is None


def test_platform_resolution_with_configured_binary(monkeypatch, tmp_path):
    binary = tmp_path / "Chromium.app"
    monkeypatch.setenv("MOLTSKIN_CHROMIUM_BINARY", str(binary))
    assert current.default_chromium_binary() == binary


def test_detect_platform_returns_windows_on_win32(monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    assert isinstance(detect_platform(), WindowsPlatform)
