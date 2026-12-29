"""Shared POSIX process and singleton-lock operations."""

from __future__ import annotations

import os
import signal
import socket
import subprocess
from pathlib import Path

from .base import PlatformAdapter

try:
    import psutil
except ImportError:  # Older source checkouts and minimal installations still have ps.
    psutil = None


class PosixPlatformAdapter(PlatformAdapter):
    supports_chromium = True
    unsupported_chromium_message = ""

    def __init__(self, family: str) -> None:
        self.family = family

    def pid_alive(self, pid: int | None) -> bool:
        if not isinstance(pid, int) or not 0 < pid <= 2**31 - 1:
            return False
        try:
            os.kill(pid, 0)
            return True
        except (OSError, TypeError):
            return False

    def process_command(self, pid: int) -> str | None:
        # Every page action verifies process ownership. Read the live argv each
        # time, without spawning ps or caching a PID that could be recycled.
        if psutil is not None:
            try:
                argv = psutil.Process(pid).cmdline()
                if argv:
                    return " ".join(argv)
            except psutil.NoSuchProcess:
                return None
            except (psutil.Error, OSError, ValueError):
                pass
        try:
            result = subprocess.run(
                ["ps", "-ww", "-p", str(pid), "-o", "command="],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=3,
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise OSError(f"无法读取进程 {pid} 的命令行") from exc
        return result.stdout.rstrip("\n") if result.returncode == 0 else None

    def process_list(self) -> list[tuple[int, str]]:
        try:
            output = subprocess.check_output(
                ["ps", "-ww", "-axo", "pid=,command="],
                text=True,
                timeout=10,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise OSError("无法枚举本机进程") from exc
        rows: list[tuple[int, str]] = []
        for line in output.splitlines():
            try:
                pid, command = line.strip().split(None, 1)
                rows.append((int(pid), command))
            except (ValueError, IndexError):
                continue
        return rows

    def process_executable(self, pid: int) -> str | None:
        try:
            result = subprocess.run(
                ["ps", "-p", str(pid), "-o", "comm="],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=3,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        if result.returncode != 0:
            return None
        return Path(result.stdout.strip()).name or None

    def process_start_kwargs(self) -> dict:
        return {"start_new_session": True}

    def send_stop(self, pid: int, engine: str) -> None:
        try:
            os.kill(pid, signal.SIGINT if engine == "chromium" else signal.SIGTERM)
        except ProcessLookupError:
            pass

    def send_kill(self, pid: int) -> None:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    def launch_environment(self, timezone: str) -> dict[str, str] | None:
        if not timezone:
            return None
        return {**os.environ, "TZ": timezone}

    def disposable_keychain_args(self) -> list[str]:
        return []

    def owns_lock(self, profile_dir: Path, pid: int) -> bool:
        try:
            owner = os.readlink(profile_dir / "SingletonLock")
        except OSError:
            return False
        if owner == f"{socket.gethostname()}-{pid}":
            return True
        host, sep, pid_str = owner.rpartition("-")
        if sep == "-" and pid_str == str(pid) and self._host_matches_local(host):
            return bool(self._pid_owns_user_data(pid, profile_dir))
        return False

    def matches_process(self, profile_dir: Path, pid: int) -> bool:
        command = self.process_command(pid)
        if command is None:
            return False
        # Our first switch identifies the directory. Later user-supplied text
        # may resemble switches.
        _, marker, options = command.partition(" --user-data-dir=")
        expected = f"{profile_dir.resolve()} --no-first-run --no-default-browser-check"
        return bool(marker) and options.startswith(expected)

    @staticmethod
    def _candidate_user_data_paths(user_data: Path) -> tuple[str, ...]:
        raw = str(user_data)
        try:
            resolved = str(user_data.resolve())
        except OSError:
            resolved = raw
        return (raw,) if resolved == raw else (raw, resolved)

    @classmethod
    def _argv_uses_user_data(cls, argv: list[str], user_data: Path) -> bool:
        candidates = set(cls._candidate_user_data_paths(user_data))
        for idx, arg in enumerate(argv):
            if arg.startswith("--user-data-dir=") and arg[len("--user-data-dir="):] in candidates:
                return True
            if arg == "--user-data-dir" and idx + 1 < len(argv) and argv[idx + 1] in candidates:
                return True
        return False

    @classmethod
    def _command_uses_user_data(cls, command: str, user_data: Path) -> bool:
        if not command:
            return False
        for cand in cls._candidate_user_data_paths(user_data):
            needle = f"--user-data-dir={cand}"
            start = 0
            while True:
                pos = command.find(needle, start)
                if pos == -1:
                    break
                before_ok = pos == 0 or command[pos - 1].isspace()
                after_pos = pos + len(needle)
                after_ok = after_pos == len(command) or command[after_pos].isspace()
                if before_ok and after_ok:
                    return True
                start = pos + 1
        return False

    @staticmethod
    def _host_matches_local(host: str) -> bool:
        norm = (host or "").strip().rstrip(".").lower()
        if not norm:
            return False
        local_names = {
            socket.gethostname().strip().rstrip(".").lower(),
            os.uname().nodename.strip().rstrip(".").lower(),
        }
        local_short = {name.split(".", 1)[0] for name in local_names if name}
        return norm in local_names or norm.split(".", 1)[0] in local_short

    @staticmethod
    def _singleton_socket_alive(user_data: Path) -> bool:
        sock_link = user_data / "SingletonSocket"
        try:
            if sock_link.is_symlink():
                target = os.readlink(sock_link)
                if not os.path.isabs(target):
                    target = str(user_data / target)
            elif sock_link.exists():
                target = str(sock_link)
            else:
                return False
        except OSError:
            return False

        import errno

        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            client.settimeout(0.2)
            client.connect(target)
            return True
        except OSError as exc:
            if exc.errno in (
                errno.ENOENT,
                errno.ECONNREFUSED,
                errno.ENOTDIR,
                errno.ENOTSOCK,
                errno.EINVAL,
                errno.EPROTOTYPE,
            ):
                return False
            # Permission or timeout on an existing socket: fail closed to avoid double-launch.
            return True
        finally:
            try:
                client.close()
            except OSError:
                pass

    def _pid_owns_user_data(self, pid: int, user_data: Path) -> bool | None:
        """Return True if live non-zombie ``pid`` uses ``user_data``, False if dead/unrelated, None if unverifiable."""
        if psutil is not None:
            try:
                proc = psutil.Process(pid)
                if proc.status() == psutil.STATUS_ZOMBIE:
                    return False
                argv = proc.cmdline()
                if argv:
                    return self._argv_uses_user_data(argv, user_data)
            except psutil.NoSuchProcess:
                return False
            except psutil.AccessDenied:
                return False
            except (psutil.Error, OSError, ValueError):
                pass
        try:
            stat_res = subprocess.run(
                ["ps", "-p", str(pid), "-o", "stat="],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=3,
                check=False,
            )
            if stat_res.returncode != 0:
                return False
            if stat_res.stdout.strip().startswith("Z"):
                return False
        except (OSError, subprocess.SubprocessError):
            pass
        try:
            command = self.process_command(pid)
        except OSError:
            return None
        if command is None:
            return False
        return self._command_uses_user_data(command, user_data)

    def _any_local_process_uses_user_data(self, user_data: Path) -> bool:
        try:
            rows = self.process_list()
        except OSError:
            return True
        return any(self._command_uses_user_data(cmd, user_data) for _, cmd in rows)

    def chromium_owns_directory(self, user_data: Path) -> bool:
        # Chromium creates a SingletonLock symlink (<hostname>-<pid>) alongside
        # SingletonSocket/SingletonCookie. Verify the PID is actually a live
        # process bound to this user-data-dir so stale locks, PID reuse, or
        # macOS hostname changes never permanently wedge profile launches.
        lock_path = user_data / "SingletonLock"
        if not lock_path.is_symlink():
            return lock_path.exists()
        try:
            owner = os.readlink(lock_path)
        except FileNotFoundError:
            return False
        except OSError:
            return True

        host, sep, pid_str = owner.rpartition("-")
        if sep == "-" and pid_str.isascii() and pid_str.isdigit() and 0 < int(pid_str) <= 2**31 - 1:
            pid = int(pid_str)
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                if self._singleton_socket_alive(user_data):
                    return True
                if self._host_matches_local(host):
                    return False
                return self._any_local_process_uses_user_data(user_data)
            except PermissionError:
                return self._singleton_socket_alive(user_data) or self._any_local_process_uses_user_data(user_data)
            else:
                verdict = self._pid_owns_user_data(pid, user_data)
                if verdict is True:
                    return True
                if verdict is None:
                    return True
                # PID is alive (or zombie) but belongs to an unrelated process (PID reuse).
                if self._singleton_socket_alive(user_data):
                    return True
                return False

        return self._singleton_socket_alive(user_data) or self._any_local_process_uses_user_data(user_data)

    def cleanup_stale_chromium_lock(self, user_data: Path) -> bool:
        """Remove stale Chromium Singleton* symlinks only after verifying no live process owns ``user_data``."""
        if self.chromium_owns_directory(user_data):
            return False
        removed = False
        for name in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
            entry = user_data / name
            try:
                if entry.is_symlink():
                    entry.unlink(missing_ok=True)
                    removed = True
            except OSError:
                continue
        return removed
