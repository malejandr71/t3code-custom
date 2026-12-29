"""Windows host adapter: pure helpers plus real Win32 process checks."""

import ctypes
import os
import sys

import pytest

from platforms.windows import (
    WindowsPlatform,
    command_belongs_to_profile,
    normalized_path,
    user_data_dir_argument,
)


def test_windows_adapter_enables_chromium():
    adapter = WindowsPlatform()
    assert adapter.family == "windows"
    assert adapter.supports_chromium is True
    assert adapter.unsupported_chromium_message == ""


def test_user_data_dir_argument_handles_quotes():
    assert user_data_dir_argument(
        'chrome.exe --user-data-dir="C:\\Users\\a b\\profiles\\p1" --no-first-run'
    ) == "C:\\Users\\a b\\profiles\\p1"
    assert user_data_dir_argument(
        "chrome.exe --user-data-dir=C:\\profiles\\p1 --no-first-run"
    ) == "C:\\profiles\\p1"
    assert user_data_dir_argument("chrome.exe --no-first-run") is None
    assert user_data_dir_argument("") is None


def test_command_belongs_to_profile_ignores_helpers_and_quotes(tmp_path):
    profile = tmp_path / "profiles" / "p1"
    quoted = f'chrome.exe --user-data-dir="{profile}" --no-first-run --no-default-browser-check'
    plain = f"chrome.exe --user-data-dir={profile} --no-first-run --no-default-browser-check"
    assert command_belongs_to_profile(quoted, profile)
    assert command_belongs_to_profile(plain, profile)
    helper = f'chrome.exe --type=renderer --user-data-dir="{profile}"'
    assert not command_belongs_to_profile(helper, profile)
    assert not command_belongs_to_profile(plain, tmp_path / "profiles" / "p2")


@pytest.mark.skipif(sys.platform != "win32", reason="Windows path semantics")
def test_normalized_path_is_case_insensitive_on_windows():
    left = normalized_path("C:\\Users\\Moltskin\\Profile")
    right = normalized_path("c:\\users\\moltskin\\profile")
    assert left == right


def test_default_binary_prefers_configured_path(monkeypatch, tmp_path):
    binary = tmp_path / "Chromium" / "chrome.exe"
    monkeypatch.setenv("MOLTSKIN_CHROMIUM_BINARY", str(binary))
    assert WindowsPlatform().default_chromium_binary() == binary


def test_default_binary_falls_back_to_local_app_data(monkeypatch, tmp_path):
    monkeypatch.delenv("MOLTSKIN_CHROMIUM_BINARY", raising=False)
    monkeypatch.setattr("platforms.windows.__file__", str(tmp_path / "repo" / "platforms" / "windows.py"))
    local = tmp_path / "LocalAppData"
    monkeypatch.setenv("LOCALAPPDATA", str(local))
    expected = local / "Moltskin" / "Chromium" / "chrome.exe"
    assert WindowsPlatform().default_chromium_binary() == expected


def test_resolve_chromium_binary_accepts_directory(tmp_path):
    directory = tmp_path / "Chromium"
    directory.mkdir()
    assert WindowsPlatform().resolve_chromium_binary(directory) == directory / "chrome.exe"


@pytest.mark.skipif(sys.platform != "win32", reason="Win32 process API")
def test_pid_alive_and_process_metadata():
    adapter = WindowsPlatform()
    assert adapter.pid_alive(os.getpid())
    assert not adapter.pid_alive(None)
    assert not adapter.pid_alive(2**31 - 1)
    executable = adapter.process_executable(os.getpid())
    assert executable and executable.lower().endswith(".exe")
    command = adapter.process_command(os.getpid())
    assert command is not None


@pytest.mark.skipif(sys.platform != "win32", reason="Win32 process API")
def test_process_list_contains_current_process():
    rows = WindowsPlatform().process_list()
    assert any(pid == os.getpid() for pid, _ in rows)


@pytest.mark.skipif(sys.platform != "win32", reason="Win32 file sharing")
def test_chromium_owns_directory_detects_exclusive_lockfile(tmp_path):
    profile = tmp_path / "profile"
    profile.mkdir()
    assert WindowsPlatform().chromium_owns_directory(profile) is False
    lockfile = profile / "lockfile"
    lockfile.write_text("", encoding="ascii")
    assert WindowsPlatform().chromium_owns_directory(profile) is False

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateFileW.restype = ctypes.c_void_p
    handle = kernel32.CreateFileW(str(lockfile), 0x80000000 | 0x40000000, 0, None, 3, 0x80, None)
    invalid = ctypes.c_void_p(-1).value
    assert handle not in (None, invalid)
    try:
        assert WindowsPlatform().chromium_owns_directory(profile) is True
    finally:
        kernel32.CloseHandle(ctypes.c_void_p(handle))
    assert WindowsPlatform().chromium_owns_directory(profile) is False


@pytest.mark.skipif(sys.platform != "win32", reason="Win32 timezone environment")
def test_windows_launch_environment_sets_timezone():
    adapter = WindowsPlatform()
    environment = adapter.launch_environment("Asia/Tokyo")
    assert environment is not None
    assert environment["TZ"] == "Asia/Tokyo"
    assert environment["PATH"] == os.environ["PATH"]
    assert adapter.launch_environment("") is None


def test_windows_adapter_uses_lists_for_keychain():
    assert WindowsPlatform().disposable_keychain_args() == []


def test_windows_catalog_glob_targets_chrome_exe():
    assert WindowsPlatform().chromium_catalog_glob() == "*/chrome.exe"
