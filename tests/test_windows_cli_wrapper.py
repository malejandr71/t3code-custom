"""Windows offline coverage for the ``.cmd`` CLI wrappers and ``install-skills``.

These tests mock ``sys.platform`` and the Win32 registry broadcast so the
Windows-only branches of ``moltskin.browser_cli`` run on every host without
touching the real user PATH/registry or requiring a Windows runner.
"""

from __future__ import annotations

import ctypes
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from moltskin import browser_cli


class _FakeKey:
    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class _FakeWinReg:
    """Minimal stand-in for the stdlib ``winreg`` module used by browser_cli."""

    HKEY_CURRENT_USER = 0x80000001
    KEY_READ = 0x20019
    KEY_WRITE = 0x20006
    REG_SZ = 1
    REG_EXPAND_SZ = 2

    def __init__(self, path_value: str | None, path_type: int = REG_SZ) -> None:
        self.path_value = path_value
        self.path_type = path_type
        self.open_calls: list[tuple] = []
        self.query_calls: list[tuple] = []
        self.set_calls: list[tuple] = []

    def OpenKey(self, key, sub_key, reserved=0, access=0):
        self.open_calls.append((key, sub_key, reserved, access))
        if getattr(self, "_open_raises", False):
            raise PermissionError("access denied")
        return _FakeKey()

    def QueryValueEx(self, _key, name):
        self.query_calls.append(name)
        if self.path_value is None:
            raise FileNotFoundError(name)
        return self.path_value, self.path_type

    def SetValueEx(self, _key, name, reserved, value_type, value):
        self.set_calls.append((name, reserved, value_type, value))
        self.path_value = value
        self.path_type = value_type


@pytest.fixture
def fake_environment(monkeypatch):
    """Install mocked winreg/ctypes.windll and a Windows-like PATH."""
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setenv("PATH", r"C:\Windows\System32")

    def install(path_value: str | None, path_type: int = _FakeWinReg.REG_SZ):
        fake_winreg = _FakeWinReg(path_value, path_type)
        broadcast_calls: list[tuple] = []

        def send_message_timeout(*args):
            broadcast_calls.append(args)
            return 1

        monkeypatch.setitem(sys.modules, "winreg", fake_winreg)
        monkeypatch.setattr(
            ctypes,
            "windll",
            SimpleNamespace(user32=SimpleNamespace(SendMessageTimeoutW=send_message_timeout)),
            raising=False,
        )
        return fake_winreg, broadcast_calls

    return install


def test_windows_skill_and_mcp_bin_paths_use_cmd_suffix(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    assert browser_cli._skill_bin_path(tmp_path) == tmp_path / ".local" / "bin" / "moltskin-browser.cmd"
    assert browser_cli._mcp_bin_path(tmp_path) == tmp_path / ".local" / "bin" / "moltskin-mcp.cmd"


def test_windows_cli_wrapper_is_batch_file_with_crlf_and_no_posix_exports(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    py_exec = r"C:\Program Files\Moltskin\python\python.exe"
    monkeypatch.setattr(browser_cli, "_find_python_executable", lambda: py_exec)
    monkeypatch.setenv("PYTHONHOME", r"C:\Program Files\Moltskin\python")
    monkeypatch.setenv("LD_LIBRARY_PATH", "/should/not/leak")

    wrapper_path = tmp_path / "moltskin-browser.cmd"
    browser_cli._write_cli_wrapper(wrapper_path, "moltskin.browser_cli")

    raw = wrapper_path.read_bytes()
    expected = (
        "@echo off\r\n"
        "chcp 65001 >nul\r\n"
        f'set "PYTHONPATH={browser_cli.ROOT};%PYTHONPATH%"\r\n'
        f'"{py_exec}" -m moltskin.browser_cli %*\r\n'
    )
    assert raw == expected.encode("utf-8")
    assert raw.count(b"\r\n") == 4
    assert b"\n" not in raw.replace(b"\r\n", b"")
    text = raw.decode("utf-8")
    for posix_only in ("#!/usr/bin/env bash", "export ", '"$@"', "LD_LIBRARY_PATH", "PYTHONHOME"):
        assert posix_only not in text


def test_install_skills_on_windows_writes_cmd_wrappers_and_copies_skill_dirs(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    py_exec = r"C:\Users\Test User\AppData\Local\Programs\Moltskin\python\python.exe"
    monkeypatch.setattr(browser_cli, "_find_python_executable", lambda: py_exec)
    monkeypatch.setattr(browser_cli.shutil, "which", lambda _cmd: None)

    res = browser_cli.install_skills(targets=["claude"], home=tmp_path, install_bin=True)

    assert res["path_configured"] is False  # isolated home: must not touch the registry
    assert Path(res["bin"]) == tmp_path / ".local" / "bin" / "moltskin-browser.cmd"
    assert Path(res["mcp_bin"]) == tmp_path / ".local" / "bin" / "moltskin-mcp.cmd"
    browser_wrapper = Path(res["bin"]).read_bytes().decode("utf-8")
    mcp_wrapper = Path(res["mcp_bin"]).read_bytes().decode("utf-8")
    assert browser_wrapper.endswith("-m moltskin.browser_cli %*\r\n")
    assert mcp_wrapper.endswith("-m moltskin.services.core.mcp_server %*\r\n")
    assert browser_wrapper.startswith("@echo off\r\n")
    assert mcp_wrapper.startswith("@echo off\r\n")
    assert f'set "PYTHONPATH={browser_cli.ROOT};%PYTHONPATH%"' in browser_wrapper
    assert f'set "PYTHONPATH={browser_cli.ROOT};%PYTHONPATH%"' in mcp_wrapper
    for wrapper in (browser_wrapper, mcp_wrapper):
        assert "#!/usr/bin/env bash" not in wrapper
        assert "\n" not in wrapper.replace("\r\n", "")
        assert "export " not in wrapper

    skill_dest = Path(res["installed"]["claude"])
    assert skill_dest == tmp_path / ".claude" / "skills" / "moltskin-browser"
    assert skill_dest.is_dir() and not skill_dest.is_symlink()
    assert (skill_dest / "SKILL.md").read_bytes() == (
        browser_cli.SKILL_SOURCE_DIR / "SKILL.md"
    ).read_bytes()

    status = browser_cli.detect_agent_skills(home=tmp_path)
    assert status["bin_path"] == res["bin"] and status["bin_installed"] is True
    assert status["mcp_bin_path"] == res["mcp_bin"] and status["mcp_bin_installed"] is True
    claude = next(a for a in status["agents"] if a["id"] == "claude")
    assert claude["installed"] is True


def test_windows_path_registration_appends_missing_entry_and_broadcasts(tmp_path, fake_environment):
    bin_dir = tmp_path / ".local" / "bin"
    existing = r"C:\Users\Test\AppData\Local\Microsoft\WindowsApps"
    fake_winreg, broadcast_calls = fake_environment(existing)

    assert browser_cli._ensure_bin_dir_on_user_path(bin_dir) is True
    assert fake_winreg.query_calls == ["Path"]
    assert fake_winreg.open_calls == [
        (fake_winreg.HKEY_CURRENT_USER, "Environment", 0, fake_winreg.KEY_READ | fake_winreg.KEY_WRITE)
    ]
    assert fake_winreg.set_calls == [
        ("Path", 0, fake_winreg.REG_SZ, f"{existing};{bin_dir}"),
    ]
    assert broadcast_calls == [(0xFFFF, 0x001A, 0, "Environment", 0x0002, 1000, None)]
    assert os.environ["PATH"].split(os.pathsep)[0] == str(bin_dir)


def test_windows_path_registration_is_idempotent_and_creates_missing_value(tmp_path, fake_environment):
    bin_dir = tmp_path / ".local" / "bin"

    # Existing entry (among others) -> no write and no broadcast.
    fake_winreg, broadcast_calls = fake_environment(f"C:\\Tools;{bin_dir}")
    assert browser_cli._ensure_bin_dir_on_user_path(bin_dir) is True
    assert fake_winreg.set_calls == []
    assert broadcast_calls == []
    assert fake_winreg.path_value == f"C:\\Tools;{bin_dir}"

    # Missing Path value -> create it as REG_EXPAND_SZ with just the new entry.
    fake_winreg, broadcast_calls = fake_environment(None)
    assert browser_cli._ensure_bin_dir_on_user_path(bin_dir) is True
    assert fake_winreg.set_calls == [
        ("Path", 0, fake_winreg.REG_EXPAND_SZ, str(bin_dir)),
    ]
    assert len(broadcast_calls) == 1


def test_windows_path_registration_swallows_registry_errors(tmp_path, fake_environment, monkeypatch):
    bin_dir = tmp_path / ".local" / "bin"
    fake_winreg, broadcast_calls = fake_environment(r"C:\Users\Test")
    fake_winreg._open_raises = True
    fake_winreg.path_value = None

    assert browser_cli._ensure_bin_dir_on_user_path(bin_dir) is False
    assert fake_winreg.set_calls == []
    assert broadcast_calls == []

    # If the directory is already on the session PATH, an unwritable registry still reports configured.
    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}C:\\Windows\\System32")
    assert browser_cli._ensure_bin_dir_on_user_path(bin_dir) is True
