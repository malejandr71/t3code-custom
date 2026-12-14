#!/usr/bin/env python3
"""Per-account AGX Gemini Web ACP bridge for T3 Code with built-in browser sign-in."""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import json
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any


ROOT_DIR = Path(__file__).resolve().parent.parent
_OPT_AGX_CLI = Path.home() / ".local" / "opt" / "agx" / "src" / "agx_cli.py"
AGX_CLI = _OPT_AGX_CLI if _OPT_AGX_CLI.is_file() else (ROOT_DIR / "src" / "agx_cli.py")
ACCOUNTS_FILE = Path(__file__).with_name("accounts.json")
SESSION_DIR = Path.home() / ".t3/userdata/providers/agx-acp/sessions"
OUTPUT_LOCK = threading.Lock()

AUTH_METHOD_BROWSER = "google-browser-signin"
AUTH_METHOD_FRESH = "google-browser-fresh"

LOGIN_URL_CHOOSER = "https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Fgemini.google.com%2Fapp"
LOGIN_URL_FRESH = "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp"
LOGIN_TIMEOUT_SECONDS = 285.0

GOOGLE_COOKIE_WHITELIST: tuple[str, ...] = (
    "__Secure-1PSID",
    "__Secure-3PSID",
    "__Secure-1PSIDTS",
    "__Secure-3PSIDTS",
    "__Secure-1PSIDRTS",
    "__Secure-3PSIDRTS",
    "__Secure-1PSIDCC",
    "__Secure-3PSIDCC",
    "__Secure-1PAPISID",
    "__Secure-3PAPISID",
    "SAPISID",
    "APISID",
    "SSID",
    "HSID",
    "SID",
    "SIDCC",
    "OSID",
    "__Secure-OSID",
    "NID",
    "AEC",
    "SEARCH_SAMESITE",
)
GOOGLE_COOKIE_WHITELIST_SET = frozenset(GOOGLE_COOKIE_WHITELIST)
ALLOWED_GOOGLE_HOSTS = frozenset({
    ".google.com",
    "google.com",
    "gemini.google.com",
    ".gemini.google.com",
})

FALLBACK_MODELS: tuple[tuple[str, str], ...] = (
    ("gemini-4-neon", "Gemini 4 Neon"),
    ("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
    ("gemini-auto", "Gemini Auto"),
)

# Per-model real Gemini Thinking Level options (aligned with Gemini 4 & BG3 THINKING_LEVEL enum).
MODEL_THOUGHT_LEVELS: dict[str, tuple[str, tuple[tuple[str, str], ...]]] = {
    "gemini-4-neon": (
        "high",
        (
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
            ("xhigh", "Extra"),
        ),
    ),
    "gemini-4-hydrogen": (
        "high",
        (
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
            ("xhigh", "Extra"),
        ),
    ),
    "gemini-4-carbon": (
        "high",
        (
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
            ("max", "Deep Think"),
        ),
    ),
    "gemini-auto": (
        "auto",
        (
            ("auto", "Auto"),
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
        ),
    ),
}

DEFAULT_THOUGHT_LEVELS: tuple[str, tuple[tuple[str, str], ...]] = (
    "high",
    (
        ("low", "Low"),
        ("medium", "Medium"),
        ("high", "High"),
        ("xhigh", "Extra"),
    ),
)


def thought_levels_for_model(model: str) -> tuple[str, tuple[tuple[str, str], ...]]:
    return MODEL_THOUGHT_LEVELS.get(model, DEFAULT_THOUGHT_LEVELS)

_ACTIVE_LOGIN_PROCS: set[subprocess.Popen[Any]] = set()
_ACTIVE_LOGIN_LOCK = threading.Lock()
_SILENT_REFRESH_COOLDOWN_SECONDS = 60.0


class RpcError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code


@dataclass
class Turn:
    connection: http.client.HTTPConnection
    cancelled: threading.Event = field(default_factory=threading.Event)
    stream_socket: socket.socket | None = None

    def cancel(self) -> None:
        self.cancelled.set()
        active_socket = self.stream_socket or self.connection.sock
        if active_socket is not None:
            try:
                active_socket.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def send(**message: Any) -> None:
    with OUTPUT_LOCK:
        print(json.dumps({"jsonrpc": "2.0", **message}, ensure_ascii=False), flush=True)


def update(session_id: str, kind: str, text: str) -> None:
    send(
        method="session/update",
        params={
            "sessionId": session_id,
            "update": {"sessionUpdate": kind, "content": {"type": "text", "text": text}},
        },
    )


def terminate_process(proc: subprocess.Popen[Any] | None) -> None:
    if proc is None:
        return
    try:
        pgid = os.getpgid(proc.pid)
        os.killpg(pgid, signal.SIGTERM)
    except OSError:
        try:
            proc.terminate()
        except OSError:
            pass
    try:
        proc.wait(timeout=3)
    except Exception:  # noqa: BLE001
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass


def cleanup_profile_browsers(profile_dir: Path) -> None:
    """Terminate any lingering browser process holding this slot's isolated user-data-dir and clear stale locks."""
    marker = f"--user-data-dir={profile_dir}".encode("utf-8")
    killed_any = False
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            argv = (entry / "cmdline").read_bytes().split(b"\x00")
        except OSError:
            continue
        if not argv or not argv[0]:
            continue
        exe = os.path.basename(argv[0].decode("utf-8", errors="ignore"))
        if exe not in ("brave", "chrome", "chromium", "msedge"):
            continue
        if any(arg == marker for arg in argv[1:]):
            try:
                os.kill(pid, signal.SIGTERM)
                killed_any = True
            except OSError:
                pass
    if killed_any:
        time.sleep(0.6)
    for lock_name in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
        (profile_dir / lock_name).unlink(missing_ok=True)


def cleanup_login_browsers() -> None:
    with _ACTIVE_LOGIN_LOCK:
        procs = list(_ACTIVE_LOGIN_PROCS)
        _ACTIVE_LOGIN_PROCS.clear()
    for proc in procs:
        terminate_process(proc)


def write_private_json(target: Path, data: dict[str, Any], expected: bytes | None = None) -> None:
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, delete=False) as handle:
        pending = Path(handle.name)
        try:
            os.chmod(pending, 0o600)
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.close()
            if expected is not None and target.read_bytes() != expected:
                raise RuntimeError(f"{target.name} changed during setup. Run the setup command again.")
            os.replace(pending, target)
        finally:
            pending.unlink(missing_ok=True)


def session_file(session_id: str) -> Path:
    if not isinstance(session_id, str) or len(session_id) != 32 or any(ch not in "0123456789abcdef" for ch in session_id):
        raise RpcError(-32602, "Invalid AGX session ID.")
    return SESSION_DIR / f"{session_id}.json"


def load_session(session_id: str) -> dict[str, Any]:
    try:
        return json.loads(session_file(session_id).read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise RpcError(-32602, "AGX session was not found.") from error


def save_session(session_id: str, session: dict[str, Any]) -> None:
    write_private_json(session_file(session_id), session)


def load_accounts() -> list[dict[str, Any]]:
    data = json.loads(ACCOUNTS_FILE.read_text(encoding="utf-8"))
    accounts = data.get("accounts")
    if not isinstance(accounts, list) or not accounts:
        raise RuntimeError(f"No accounts defined in {ACCOUNTS_FILE}.")
    return accounts


def _safe_profile_slug(raw: str) -> str:
    cleaned = "".join(ch if (ch.isalnum() or ch in "-_") else "-" for ch in raw.strip())
    return cleaned.strip("-_") or "default"


def resolve_slot_account(slot_hint: str | None = None) -> dict[str, Any]:
    # Support dynamic per-instance env configuration from T3 Code's built-in Google Gemini Web driver.
    env_home = os.environ.get("AGX_HOME", "").strip()
    env_port = os.environ.get("AGX_GATEWAY_PORT", "").strip()
    if env_home and env_port.isdigit():
        instance_id = os.environ.get("AGX_INSTANCE_ID", "").strip() or Path(env_home).name
        label = os.environ.get("AGX_LABEL", "").strip() or f"Google {instance_id}"
        slot_num_raw = os.environ.get("AGX_GOOGLE_SLOT", "").strip()
        slot_num: int | str = int(slot_num_raw) if slot_num_raw.isdigit() else instance_id
        profile_name = (
            f"agx-google-slot-{slot_num}"
            if isinstance(slot_num, int)
            else f"agx-google-{_safe_profile_slug(instance_id)}"
        )
        return {
            "slot": slot_num,
            "t3_instance_id": instance_id,
            "t3_label": label,
            "agx_home": env_home,
            "gateway_port": int(env_port),
            "profile_name": profile_name,
        }

    accounts = load_accounts()
    raw = (slot_hint or os.environ.get("AGX_GOOGLE_SLOT") or "").strip()
    if not raw:
        return accounts[0]
    for account in accounts:
        if (
            str(account.get("slot")) == raw
            or str(account.get("t3_instance_id") or "") == raw
            or str(account.get("opencode_provider") or "") == raw
        ):
            return account
    raise RuntimeError(f"Unknown AGX Google slot: {raw}")


def find_chromium_browser() -> tuple[str, bool]:
    """Return (executable_path, is_snap_brave)."""
    override = os.environ.get("AGX_LOGIN_BROWSER", "").strip()
    if override and Path(override).exists():
        return override, "/snap/brave" in override or override == "/snap/bin/brave"

    candidates = (
        ("google-chrome-stable", False),
        ("google-chrome", False),
        ("chromium", False),
        ("chromium-browser", False),
        ("brave-browser", False),
        ("/snap/bin/brave", True),
        ("brave", False),
        ("microsoft-edge-stable", False),
        ("microsoft-edge", False),
    )
    for name, is_snap in candidates:
        resolved = name if name.startswith("/") else shutil.which(name)
        if resolved and Path(resolved).exists():
            snap_flag = is_snap or resolved.startswith("/snap/")
            return resolved, snap_flag
    raise RpcError(
        -32603,
        "No supported Chromium browser (Chrome, Chromium, Brave, or Edge) was found for Google sign-in.",
    )


def browser_profile_dir(account: dict[str, Any], is_snap_brave: bool) -> Path:
    profile_name = str(account.get("profile_name") or "").strip()
    if not profile_name:
        slot = account.get("slot")
        profile_name = (
            f"agx-google-slot-{slot}"
            if isinstance(slot, int) or (isinstance(slot, str) and slot.isdigit())
            else f"agx-google-{_safe_profile_slug(str(account.get('t3_instance_id') or slot or 'default'))}"
        )
    if is_snap_brave:
        # Snap-confined Brave blocks dot-directories under $HOME, so store per-account profiles under ~/snap/brave/common.
        return Path.home() / "snap" / "brave" / "common" / profile_name
    return Path(account["agx_home"]).expanduser() / "browser-profile"


def allocate_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class MinimalCdpClient:
    """Tiny loopback-only RFC6455 JSON-RPC client for Chrome DevTools Protocol."""

    def __init__(self, ws_url: str, timeout: float = 10.0) -> None:
        parsed = urllib.parse.urlparse(ws_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 80
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        self._sock = socket.create_connection((host, port), timeout=timeout)
        self._sock.settimeout(timeout)
        self._next_id = 0

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        handshake = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self._sock.sendall(handshake.encode("ascii"))

        response = b""
        while b"\r\n\r\n" not in response:
            chunk = self._sock.recv(4096)
            if not chunk:
                raise OSError("CDP WebSocket closed during handshake.")
            response += chunk
        header_bytes, self._buf = response.split(b"\r\n\r\n", 1)
        status_line = header_bytes.split(b"\r\n", 1)[0]
        if b"101" not in status_line:
            raise OSError(f"CDP WebSocket handshake rejected: {status_line!r}")

        expected_accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        if expected_accept.encode("ascii") not in header_bytes:
            raise OSError("Invalid CDP WebSocket accept header.")

    def _read_exact(self, size: int) -> bytes:
        while len(self._buf) < size:
            chunk = self._sock.recv(max(4096, size - len(self._buf)))
            if not chunk:
                raise OSError("CDP WebSocket connection closed.")
            self._buf += chunk
        out = self._buf[:size]
        self._buf = self._buf[size:]
        return out

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        mask = os.urandom(4)
        header = bytearray([0x80 | opcode])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self._sock.sendall(bytes(header) + masked)

    def _recv_message(self) -> str:
        fragments: list[bytes] = []
        while True:
            b1, b2 = self._read_exact(2)
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else b""
            payload = self._read_exact(length)
            if masked:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
            if opcode == 0x8:
                raise OSError("CDP WebSocket closed by browser.")
            if opcode == 0x9:
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:
                continue
            fragments.append(payload)
            if fin:
                return b"".join(fragments).decode("utf-8")

    def call(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        self._next_id += 1
        req_id = self._next_id
        payload = json.dumps({"id": req_id, "method": method, "params": params or {}}).encode("utf-8")
        self._send_frame(0x1, payload)
        while True:
            msg = json.loads(self._recv_message())
            if msg.get("id") == req_id:
                if "error" in msg:
                    raise OSError(str(msg["error"]))
                return msg.get("result") or {}

    def close(self) -> None:
        try:
            self._send_frame(0x8, b"")
        except OSError:
            pass
        try:
            self._sock.close()
        except OSError:
            pass


def build_google_cookie_header(cdp_cookies: list[dict[str, Any]]) -> tuple[str, set[str]]:
    """Filter CDP cookies to the Google/Gemini whitelist and build a Cookie header."""
    selected: dict[str, tuple[int, str]] = {}
    for cookie in cdp_cookies:
        name = str(cookie.get("name") or "")
        if name not in GOOGLE_COOKIE_WHITELIST_SET:
            continue
        domain = str(cookie.get("domain") or "").lower()
        if domain not in ALLOWED_GOOGLE_HOSTS:
            continue
        value = str(cookie.get("value") or "")
        if not value:
            continue
        # Prefer gemini.google.com over .google.com if a cookie exists on both.
        priority = 2 if "gemini.google.com" in domain else 1
        previous = selected.get(name)
        if previous is None or priority >= previous[0]:
            selected[name] = (priority, value)

    ordered = [f"{name}={selected[name][1]}" for name in GOOGLE_COOKIE_WHITELIST if name in selected]
    return "; ".join(ordered), set(selected.keys())


def is_gemini_app_url(url: str) -> bool:
    if not url:
        return False
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        return False
    host = (parsed.hostname or "").lower()
    return host == "gemini.google.com"


def run_agx_cli(account: dict[str, Any], args: list[str], stdin_text: str | None = None, timeout: float = 45.0) -> subprocess.CompletedProcess[str]:
    agx_home = Path(account["agx_home"]).expanduser()
    agx_home.mkdir(mode=0o700, parents=True, exist_ok=True)
    env = dict(os.environ)
    env["AGX_HOME"] = str(agx_home)
    return subprocess.run(
        [sys.executable, str(AGX_CLI), *args],
        input=stdin_text,
        capture_output=True,
        text=True,
        env=env,
        timeout=timeout,
        check=False,
    )


def ensure_gateway_running(account: dict[str, Any]) -> dict[str, Any]:
    port = int(account["gateway_port"])
    try:
        return fetch_gateway_health(port, timeout=3.0)
    except OSError:
        pass

    agx_home = Path(account["agx_home"]).expanduser()
    if not (agx_home / "gateway_config.json").is_file():
        run_agx_cli(
            account,
            ["gateway", "init", "--host", "127.0.0.1", "--port", str(port), "--feature-mode", "chat"],
            timeout=20.0,
        )
    run_agx_cli(
        account,
        ["gateway", "start", "--daemon", "--host", "127.0.0.1", "--port", str(port), "--feature-mode", "chat"],
        timeout=20.0,
    )

    deadline = time.monotonic() + 8.0
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            return fetch_gateway_health(port, timeout=2.0)
        except OSError as error:
            last_error = error
            time.sleep(0.25)
    raise RpcError(-32603, f"Could not reach the local AGX gateway for {account['t3_label']} on port {port}.") from last_error


def fetch_gateway_health(port: int, timeout: float = 3.0) -> dict[str, Any]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", "/health")
        with conn.getresponse() as response:
            if response.status != 200:
                raise OSError(f"Gateway /health returned HTTP {response.status}")
            return json.loads(response.read())
    finally:
        conn.close()


def read_gateway_api_key(account: dict[str, Any]) -> str:
    config_path = Path(account["agx_home"]).expanduser() / "gateway_config.json"
    if not config_path.is_file():
        run_agx_cli(account, ["gateway", "init", "--host", "127.0.0.1", "--port", str(account["gateway_port"])], timeout=20.0)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    key = next((entry["key"] for entry in config.get("keys", []) if entry.get("enabled", True) and entry.get("key")), None)
    if not key:
        raise RpcError(-32603, f"The local gateway key for {account['t3_label']} is missing.")
    return str(key)


def fetch_account_models(account: dict[str, Any]) -> list[tuple[str, str]]:
    """Read only the real live Gemini Web models available on this account (no legacy 2.5 compat aliases)."""
    state_path = Path(account["agx_home"]).expanduser() / "session_state.json"
    if state_path.is_file():
        try:
            state = json.loads(state_path.read_text(encoding="utf-8"))
            avail = state.get("available_models")
            if isinstance(avail, list) and avail:
                category_map: dict[str, tuple[int, str, str]] = {
                    "MODE_CATEGORY_ULTRA": (0, "gemini-4-carbon", "Gemini 4 Carbon"),
                    "MODE_CATEGORY_PRO": (1, "gemini-4-neon", "Gemini 4 Neon"),
                    "MODE_CATEGORY_THINKING": (2, "gemini-thinking", "Gemini Thinking"),
                    "MODE_CATEGORY_FAST_DYNAMIC_THINKING": (3, "gemini-4-hydrogen", "Gemini 4 Hydrogen"),
                    "MODE_CATEGORY_FAST": (4, "gemini-4-hydrogen", "Gemini 4 Hydrogen"),
                    "MODE_CATEGORY_AUTO": (5, "gemini-auto", "Gemini Auto"),
                    "MODE_CATEGORY_FLASH_LITE": (5, "gemini-auto", "Gemini Auto"),
                }
                ranked: list[tuple[int, str, str]] = []
                seen_ids: set[str] = set()
                for rec in avail:
                    if not isinstance(rec, dict):
                        continue
                    cat = str(rec.get("mode_category") or "").strip()
                    title = str(rec.get("title") or "").strip()
                    desc = str(rec.get("description") or "").strip()
                    raw_id = str(rec.get("id") or "").strip()
                    if cat in category_map:
                        rank, slug, default_label = category_map[cat]
                        label = desc if (desc and len(desc) <= 28 and "." not in desc and title and title.lower() in desc.lower()) else (title or default_label)
                        if not label.lower().startswith("gemini"):
                            label = f"Gemini {label}"
                    elif raw_id:
                        rank, slug = 10, raw_id
                        label = title or desc or raw_id
                    else:
                        continue
                    if slug in seen_ids:
                        continue
                    seen_ids.add(slug)
                    ranked.append((rank, slug, label))
                if ranked:
                    ranked.sort(key=lambda item: item[0])
                    return [(slug, label) for _, slug, label in ranked]
        except (OSError, ValueError, TypeError):
            pass

    # If available_models was empty (e.g. otAQ7b was temporarily unavailable during sync),
    # return the clean base Gemini Web models without Ultra/suffix duplicates or 2.5 compat aliases.
    return list(FALLBACK_MODELS)


_LAST_SILENT_REFRESH: dict[str, float] = {}


def try_silent_cookie_refresh(account: dict[str, Any]) -> bool:
    """Silently refresh expired Gemini Web cookies using this slot's saved isolated browser profile."""
    slot_key = str(account.get("t3_instance_id") or account.get("slot") or account.get("agx_home"))
    agx_home = Path(account["agx_home"]).expanduser()
    # Only attempt silent refresh for slots that already completed full sign-in previously.
    if not (agx_home / "cookie.txt").is_file() or not (agx_home / "session_state.json").is_file():
        return False
    now = time.monotonic()
    if now - _LAST_SILENT_REFRESH.get(slot_key, 0.0) < _SILENT_REFRESH_COOLDOWN_SECONDS:
        return False
    _LAST_SILENT_REFRESH[slot_key] = now

    try:
        browser_bin, is_snap_brave = find_chromium_browser()
    except RpcError:
        return False
    profile_dir = browser_profile_dir(account, is_snap_brave)
    if not profile_dir.exists():
        return False
    cleanup_profile_browsers(profile_dir)

    cdp_port = allocate_loopback_port()
    proc = subprocess.Popen(
        [
            browser_bin,
            f"--user-data-dir={profile_dir}",
            f"--remote-debugging-port={cdp_port}",
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "https://gemini.google.com/app",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    with _ACTIVE_LOGIN_LOCK:
        _ACTIVE_LOGIN_PROCS.add(proc)

    cdp: MinimalCdpClient | None = None
    try:
        ws_url: str | None = None
        ready_deadline = time.monotonic() + 10.0
        while time.monotonic() < ready_deadline:
            if proc.poll() is not None:
                return False
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/version", timeout=1.0) as res:
                    ws_url = json.load(res).get("webSocketDebuggerUrl")
                    if ws_url:
                        break
            except Exception:  # noqa: BLE001
                time.sleep(0.25)
        if not ws_url:
            return False

        cdp = MinimalCdpClient(ws_url, timeout=8.0)
        deadline = time.monotonic() + 18.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                return False
            try:
                targets_res = cdp.call("Target.getTargets")
                page_urls = [
                    str(t.get("url") or "")
                    for t in targets_res.get("targetInfos", [])
                    if t.get("type") == "page"
                ]
            except OSError:
                time.sleep(0.5)
                continue

            # If Google redirected to sign-in, interactive login is needed.
            if any("accounts.google.com" in u for u in page_urls):
                return False

            if any(is_gemini_app_url(u) for u in page_urls):
                time.sleep(1.5)
                try:
                    cookies_res = cdp.call("Storage.getCookies")
                except OSError:
                    return False
                cookie_header, cookie_names = build_google_cookie_header(cookies_res.get("cookies", []))
                has_core = "__Secure-1PSID" in cookie_names and "__Secure-1PSIDTS" in cookie_names
                if has_core and cookie_header:
                    result = run_agx_cli(account, ["login", "--from-stdin"], stdin_text=cookie_header, timeout=30.0)
                    if result.returncode == 0:
                        health = ensure_gateway_running(account)
                        if health.get("loggedIn"):
                            return True
                        time.sleep(0.5)
                        health = fetch_gateway_health(int(account["gateway_port"]), timeout=3.0)
                        return bool(health.get("loggedIn"))
                return False
            time.sleep(0.5)
        return False
    except Exception:  # noqa: BLE001
        return False
    finally:
        if cdp is not None:
            try:
                cdp.call("Browser.close")
            except OSError:
                pass
            cdp.close()
        with _ACTIVE_LOGIN_LOCK:
            _ACTIVE_LOGIN_PROCS.discard(proc)
        terminate_process(proc)
        cleanup_profile_browsers(profile_dir)


def browser_sign_in(account: dict[str, Any], *, fresh: bool = False) -> None:
    """Open a dedicated browser window for Google sign-in and auto-import the Gemini Web session."""
    label = account["t3_label"]
    browser_bin, is_snap_brave = find_chromium_browser()
    profile_dir = browser_profile_dir(account, is_snap_brave)

    if fresh and profile_dir.exists():
        cleanup_profile_browsers(profile_dir)
        shutil.rmtree(profile_dir, ignore_errors=True)
    profile_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    cleanup_profile_browsers(profile_dir)
    try:
        os.chmod(profile_dir, 0o700)
    except OSError:
        pass

    cdp_port = allocate_loopback_port()
    start_url = LOGIN_URL_FRESH if fresh else LOGIN_URL_CHOOSER
    cmd = [
        browser_bin,
        f"--user-data-dir={profile_dir}",
        f"--remote-debugging-port={cdp_port}",
        "--no-first-run",
        "--no-default-browser-check",
        "--new-window",
        "--window-size=1120,840",
        start_url,
    ]
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    with _ACTIVE_LOGIN_LOCK:
        _ACTIVE_LOGIN_PROCS.add(proc)

    cdp: MinimalCdpClient | None = None
    try:
        # Wait for browser CDP endpoint to come online.
        ws_url: str | None = None
        ready_deadline = time.monotonic() + 20.0
        while time.monotonic() < ready_deadline:
            if proc.poll() is not None:
                raise RpcError(-32000, f"Sign-in browser for {label} exited before opening.")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/version", timeout=1.0) as res:
                    info = json.load(res)
                    ws_url = info.get("webSocketDebuggerUrl")
                    if ws_url:
                        break
            except Exception:  # noqa: BLE001
                time.sleep(0.25)
        if not ws_url:
            raise RpcError(-32603, f"Could not connect to the sign-in browser for {label}.")

        cdp = MinimalCdpClient(ws_url, timeout=10.0)
        deadline = time.monotonic() + LOGIN_TIMEOUT_SECONDS
        last_sync_attempt = 0.0
        last_cookie_hash = ""
        gemini_first_seen_at: float | None = None

        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RpcError(-32000, f"Browser window was closed before {label} finished signing in.")

            try:
                targets_res = cdp.call("Target.getTargets")
                page_urls = [
                    str(t.get("url") or "")
                    for t in targets_res.get("targetInfos", [])
                    if t.get("type") == "page"
                ]
            except OSError:
                if proc.poll() is not None:
                    raise RpcError(-32000, f"Browser window was closed before {label} finished signing in.")
                time.sleep(0.5)
                continue

            on_gemini = any(is_gemini_app_url(url) for url in page_urls)
            if not on_gemini:
                gemini_first_seen_at = None
                time.sleep(1.0)
                continue

            if gemini_first_seen_at is None:
                gemini_first_seen_at = time.monotonic()
                time.sleep(1.5)

            now = time.monotonic()
            if now - last_sync_attempt < 3.0:
                time.sleep(0.5)
                continue

            try:
                cookies_res = cdp.call("Storage.getCookies")
            except OSError:
                time.sleep(0.5)
                continue

            cookie_header, cookie_names = build_google_cookie_header(cookies_res.get("cookies", []))
            waited_on_gemini = now - (gemini_first_seen_at or now)
            has_full_core = "__Secure-1PSID" in cookie_names and "__Secure-1PSIDTS" in cookie_names
            has_fallback_core = (
                waited_on_gemini >= 15.0
                and "__Secure-1PSID" in cookie_names
                and bool(cookie_names & {"__Secure-1PSIDCC", "SAPISID", "SID"})
            )
            if not (has_full_core or has_fallback_core) or not cookie_header:
                time.sleep(1.0)
                continue

            cookie_hash = hashlib.sha256(cookie_header.encode("utf-8")).hexdigest()
            if cookie_hash == last_cookie_hash and now - last_sync_attempt < 8.0:
                time.sleep(1.0)
                continue

            last_sync_attempt = now
            last_cookie_hash = cookie_hash
            result = run_agx_cli(account, ["login", "--from-stdin"], stdin_text=cookie_header, timeout=45.0)
            if result.returncode == 0:
                state_path = Path(account["agx_home"]).expanduser() / "session_state.json"
                if state_path.is_file():
                    state = json.loads(state_path.read_text(encoding="utf-8"))
                    if state.get("logged_in"):
                        health = ensure_gateway_running(account)
                        if health.get("loggedIn"):
                            return
                        # Give the running gateway a moment to pick up the updated files.
                        time.sleep(0.5)
                        health = fetch_gateway_health(int(account["gateway_port"]), timeout=3.0)
                        if health.get("loggedIn"):
                            return
            time.sleep(1.5)

        raise RpcError(-32000, f"Sign-in for {label} timed out before Gemini Web finished loading.")
    finally:
        if cdp is not None:
            try:
                cdp.call("Browser.close")
            except OSError:
                pass
            cdp.close()
        with _ACTIVE_LOGIN_LOCK:
            _ACTIVE_LOGIN_PROCS.discard(proc)
        terminate_process(proc)
        cleanup_profile_browsers(profile_dir)


def clear_account_session(account: dict[str, Any]) -> None:
    agx_home = Path(account["agx_home"]).expanduser()
    for filename in ("cookie.txt", "session_state.json"):
        (agx_home / filename).unlink(missing_ok=True)
    # Also clear isolated browser profiles so the next sign-in prompts for account selection.
    for is_snap in (True, False):
        profile_dir = browser_profile_dir(account, is_snap)
        if profile_dir.exists():
            shutil.rmtree(profile_dir, ignore_errors=True)


def install_t3_providers() -> None:
    """Configure all 8 Google Gemini Web (AGX) accounts as separate T3 Code providers."""
    accounts = load_accounts()
    settings_path = SESSION_DIR.parents[2] / "settings.json"
    original = settings_path.read_bytes()
    data = json.loads(original)
    providers = data.setdefault("providerInstances", {})

    script = str(Path(__file__).resolve())
    try:
        os.chmod(script, 0o755)
    except OSError:
        pass

    for account in accounts:
        slot = int(account["slot"])
        instance_id = str(account.get("t3_instance_id") or f"google_agx_{slot}")
        label = str(account["t3_label"])
        providers[instance_id] = {
            "driver": "googleGemini",
            "displayName": label,
            "accentColor": "#4285F4",
            "enabled": True,
            "config": {
                "binaryPath": script,
                "agxHome": str(account["agx_home"]),
                "gatewayPort": str(account["gateway_port"]),
                "authMethodId": AUTH_METHOD_BROWSER,
            },
        }

    # Disable legacy OpenCode bridge and legacy merged single-provider instance so there is no clutter.
    for legacy_id in ("google_agx", "google_agx_direct"):
        legacy = providers.get(legacy_id)
        if isinstance(legacy, dict):
            legacy["enabled"] = False

    if data != json.loads(original):
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        backup = settings_path.with_name(f"settings.json.bak-agx-per-account-{stamp}")
        with os.fdopen(os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as handle:
            handle.write(original)
        write_private_json(settings_path, data, expected=original)
        print(f"Backup: {backup}")
    print(f"Configured {len(accounts)} individual Google Gemini Web (AGX) providers in T3 Code.")


class Agent:
    def __init__(self, slot_hint: str | None = None) -> None:
        self.account = resolve_slot_account(slot_hint)
        self.turns: dict[str, Turn] = {}
        self.lock = threading.Lock()
        self.models: list[tuple[str, str]] = list(FALLBACK_MODELS)

    def refresh_models(self) -> list[tuple[str, str]]:
        self.models = fetch_account_models(self.account)
        return self.models

    def default_model(self) -> str:
        if self.models:
            return self.models[0][0]
        return FALLBACK_MODELS[0][0]

    def config_options(self, model: str, thought_level: str | None = None) -> list[dict[str, Any]]:
        model_ids = [mid for mid, _ in self.models]
        if model not in model_ids and self.models:
            model = self.models[0][0]
        default_level, level_options = thought_levels_for_model(model)
        valid_levels = [lvl for lvl, _ in level_options]
        if not thought_level or thought_level not in valid_levels:
            thought_level = default_level
        return [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": model,
                "options": [{"value": mid, "name": name} for mid, name in self.models],
            },
            {
                "id": "thought_level",
                "name": "Thinking Level",
                "category": "thought_level",
                "type": "select",
                "currentValue": thought_level,
                "options": [{"value": lvl, "name": name} for lvl, name in level_options],
            },
        ]

    def require_authenticated(self, *, allow_silent_refresh: bool = True) -> dict[str, Any]:
        health = ensure_gateway_running(self.account)
        if health.get("service") != "agx-vertex-gateway":
            raise RpcError(-32603, f"The local endpoint for {self.account['t3_label']} is not an AGX gateway.")
        if not health.get("loggedIn"):
            if allow_silent_refresh and try_silent_cookie_refresh(self.account):
                health = ensure_gateway_running(self.account)
            if not health.get("loggedIn"):
                raise RpcError(
                    -32000,
                    f"Authentication required for {self.account['t3_label']}. Click Sign in to connect Google Gemini Web.",
                )
        return health

    def dispatch(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "initialize":
            return {
                "protocolVersion": 1,
                "agentInfo": {
                    "name": "agx-gemini-web",
                    "title": self.account["t3_label"],
                    "version": "2.3.0",
                },
                "agentCapabilities": {
                    "loadSession": True,
                    "auth": {"logout": {}},
                    "sessionCapabilities": {"delete": {}},
                },
                "authMethods": [
                    {
                        "id": AUTH_METHOD_BROWSER,
                        "name": "Sign in with Google (Gemini Web)",
                        "description": f"Opens a browser window to choose your Google account for {self.account['t3_label']} and automatically imports the Gemini Web session.",
                        "type": "agent",
                    },
                    {
                        "id": AUTH_METHOD_FRESH,
                        "name": "Switch Google account (fresh sign-in)",
                        "description": f"Clears the saved browser profile for {self.account['t3_label']} first, then opens a fresh Google sign-in window.",
                        "type": "agent",
                    },
                ],
            }

        if method in ("authenticate", "auth/login"):
            method_id = str(params.get("methodId") or AUTH_METHOD_BROWSER)
            if method_id == AUTH_METHOD_FRESH:
                browser_sign_in(self.account, fresh=True)
            elif method_id == AUTH_METHOD_BROWSER:
                browser_sign_in(self.account, fresh=False)
            else:
                raise RpcError(-32602, f"Unsupported authentication method: {method_id}")
            self.refresh_models()
            return {}

        if method in ("logout", "auth/logout"):
            clear_account_session(self.account)
            return {}

        if method == "session/new":
            self.require_authenticated(allow_silent_refresh=False)
            self.refresh_models()
            model = self.default_model()
            default_level, _ = thought_levels_for_model(model)
            session_id = uuid.uuid4().hex
            save_session(
                session_id,
                {
                    "slot": self.account.get("slot"),
                    "model": model,
                    "thought_level": default_level,
                    "messages": [],
                },
            )
            return {
                "sessionId": session_id,
                "configOptions": self.config_options(model, default_level),
            }

        session_id = params.get("sessionId")
        if method == "session/cancel":
            with self.lock:
                turn = self.turns.get(session_id)
            if turn is not None:
                turn.cancel()
            return {}

        if method == "session/delete":
            if isinstance(session_id, str):
                try:
                    session_file(session_id).unlink(missing_ok=True)
                except RpcError:
                    pass
            return {}

        if method == "session/load":
            self.require_authenticated()
            self.refresh_models()
            session = load_session(session_id)
            for message in session.get("messages", []):
                kind = "user_message_chunk" if message["role"] == "user" else "agent_message_chunk"
                update(session_id, kind, message["content"])
            return {
                "configOptions": self.config_options(
                    str(session.get("model") or self.default_model()),
                    str(session.get("thought_level") or "auto"),
                )
            }

        if method == "session/set_model":
            model = str(params.get("modelId") or params.get("model") or "").strip()
            valid_models = {mid for mid, _ in self.models}
            if model not in valid_models:
                self.refresh_models()
                valid_models = {mid for mid, _ in self.models}
            if model not in valid_models:
                raise RpcError(-32602, "Select an available Gemini Web model.")
            with self.lock:
                if session_id in self.turns:
                    raise RpcError(-32603, "Wait for the current Gemini Web response before changing models.")
                session = load_session(session_id)
                session["model"] = model
                default_level, level_options = thought_levels_for_model(model)
                current_level = str(session.get("thought_level") or "")
                if current_level not in {lvl for lvl, _ in level_options}:
                    session["thought_level"] = default_level
                save_session(session_id, session)
            return {"configOptions": self.config_options(model, str(session.get("thought_level") or default_level))}

        if method == "session/set_config_option":
            config_id = params.get("configId")
            value = str(params.get("value") or "").strip()
            with self.lock:
                if session_id in self.turns:
                    raise RpcError(-32603, "Wait for the current Gemini Web response before changing options.")
                session = load_session(session_id)
                if config_id == "model":
                    valid_models = {mid for mid, _ in self.models}
                    if value not in valid_models:
                        self.refresh_models()
                        valid_models = {mid for mid, _ in self.models}
                    if value not in valid_models:
                        raise RpcError(-32602, "Select an available Gemini Web model.")
                    session["model"] = value
                    default_level, level_options = thought_levels_for_model(value)
                    if str(session.get("thought_level") or "") not in {lvl for lvl, _ in level_options}:
                        session["thought_level"] = default_level
                elif config_id == "thought_level":
                    current_model = str(session.get("model") or self.default_model())
                    _, level_options = thought_levels_for_model(current_model)
                    if value not in {lvl for lvl, _ in level_options}:
                        raise RpcError(-32602, "Select a valid thinking level.")
                    session["thought_level"] = value
                else:
                    raise RpcError(-32602, f"Unsupported config option: {config_id}")
                save_session(session_id, session)
            return {
                "configOptions": self.config_options(
                    str(session.get("model") or self.default_model()),
                    str(session.get("thought_level") or ""),
                )
            }

        raise RpcError(-32601, "Method not supported by the AGX provider.")

    def start_prompt(self, request_id: Any, params: dict[str, Any]) -> None:
        session_id = params.get("sessionId")
        blocks = params.get("prompt", [])
        text_parts: list[str] = []
        for block in blocks:
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "text":
                text_parts.append(str(block.get("text") or ""))
            elif btype == "resource" and isinstance(block.get("resource"), dict):
                res = block["resource"]
                if res.get("text"):
                    uri = res.get("uri") or "resource"
                    text_parts.append(f"[{uri}]\n{res['text']}")
            else:
                raise RpcError(-32602, "The AGX Gemini Web provider currently accepts text prompts.")
        prompt = "\n".join(text_parts)
        if not prompt.strip():
            raise RpcError(-32602, "Enter a text prompt for Gemini Web.")

        with self.lock:
            if session_id in self.turns:
                raise RpcError(-32603, "This AGX session already has a running prompt.")
            session = load_session(session_id)
            turn = Turn(http.client.HTTPConnection("127.0.0.1", int(self.account["gateway_port"]), timeout=300))
            self.turns[session_id] = turn

        threading.Thread(
            target=self.run_prompt,
            args=(request_id, session_id, session, prompt, turn),
            daemon=True,
        ).start()

    def run_prompt(self, request_id: Any, session_id: str, session: dict[str, Any], prompt: str, turn: Turn) -> None:
        try:
            stop_reason = self.stream_prompt(session_id, session, prompt, turn)
            reply: dict[str, Any] = {"result": {"stopReason": stop_reason}}
        except (OSError, ValueError, KeyError, http.client.HTTPException, RpcError) as error:
            if turn.cancelled.is_set():
                reply = {"result": {"stopReason": "cancelled"}}
            else:
                code = error.code if isinstance(error, RpcError) else -32603
                detail = str(error) if isinstance(error, RpcError) else "Could not complete the request through the local AGX gateway."
                reply = {"error": {"code": code, "message": detail}}
        finally:
            turn.connection.close()
            with self.lock:
                self.turns.pop(session_id, None)
        send(id=request_id, **reply)

    def stream_prompt(self, session_id: str, session: dict[str, Any], prompt: str, turn: Turn) -> str:
        self.require_authenticated()
        if turn.cancelled.is_set():
            return "cancelled"

        label = self.account["t3_label"]
        key = read_gateway_api_key(self.account)
        messages = [*session.get("messages", []), {"role": "user", "content": prompt}]
        model = str(session.get("model") or self.default_model())
        thought_level = str(session.get("thought_level") or "auto")

        payload: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "stream": True,
        }
        if thought_level and thought_level != "auto":
            payload["reasoning_effort"] = thought_level

        connection = turn.connection
        headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
        body_json = json.dumps(payload)

        def send_request(conn: http.client.HTTPConnection) -> http.client.HTTPResponse:
            conn.request("POST", "/v1/chat/completions", body=body_json, headers=headers)
            turn.stream_socket = conn.sock
            return conn.getresponse()

        response = send_request(connection)
        if response.status in (401, 403):
            err_preview = response.read(2048).decode("utf-8", errors="replace")
            response.close()
            # Try one silent headless cookie refresh from the slot's saved browser profile before failing.
            if not turn.cancelled.is_set() and try_silent_cookie_refresh(self.account):
                connection.close()
                connection = http.client.HTTPConnection("127.0.0.1", int(self.account["gateway_port"]), timeout=300)
                turn.connection = connection
                response = send_request(connection)
            else:
                raise RpcError(-32000, f"{label} session expired. Click Sign in in T3 Code to reconnect.")

        text_chunks: list[str] = []
        stop_reason = "end_turn"
        completed = False
        with response:
            if response.status in (401, 403):
                raise RpcError(-32000, f"{label} session expired. Click Sign in in T3 Code to reconnect.")
            if response.status >= 400:
                raise RpcError(-32603, f"{label} rejected the Gemini Web request (HTTP {response.status}).")
            for line in response:
                if turn.cancelled.is_set():
                    return "cancelled"
                if not line.startswith(b"data:"):
                    continue
                data = line[5:].strip()
                if data == b"[DONE]":
                    completed = True
                    break
                event = json.loads(data)
                if event.get("error"):
                    err_obj = event["error"]
                    err_msg = err_obj.get("message") if isinstance(err_obj, dict) else str(err_obj)
                    raise RpcError(-32603, err_msg or f"{label} could not complete the Gemini Web response.")
                for choice in event.get("choices", []):
                    delta = choice.get("delta", {})
                    if thought := delta.get("reasoning_content"):
                        update(session_id, "agent_thought_chunk", thought)
                    if text := delta.get("content"):
                        text_chunks.append(text)
                        update(session_id, "agent_message_chunk", text)
                    if choice.get("finish_reason") == "length":
                        stop_reason = "max_tokens"

        if turn.cancelled.is_set():
            return "cancelled"
        if not completed:
            raise RpcError(-32603, f"The Gemini Web response from {label} was interrupted.")
        if not text_chunks:
            raise RpcError(-32603, f"{label} did not return a Gemini Web message.")
        session["messages"] = [*messages, {"role": "assistant", "content": "".join(text_chunks)}]
        save_session(session_id, session)
        return stop_reason


def _handle_termination(_signum: int, _frame: Any) -> None:
    cleanup_login_browsers()
    raise SystemExit(0)


def main(slot_hint: str | None = None) -> None:
    signal.signal(signal.SIGTERM, _handle_termination)
    signal.signal(signal.SIGINT, _handle_termination)
    agent = Agent(slot_hint=slot_hint)
    try:
        for line in sys.stdin:
            request_id = None
            try:
                message = json.loads(line)
                request_id = message.get("id")
                method = message["method"]
                params = message.get("params") or {}
                if method == "session/prompt" and "id" in message:
                    agent.start_prompt(request_id, params)
                    continue
                result = agent.dispatch(method, params)
                if "id" in message:
                    send(id=request_id, result=result)
            except RpcError as error:
                if request_id is not None:
                    send(id=request_id, error={"code": error.code, "message": str(error)})
            except (ValueError, KeyError, TypeError, AttributeError, OSError):
                if request_id is not None:
                    send(id=request_id, error={"code": -32602, "message": "Invalid AGX provider request."})
    finally:
        cleanup_login_browsers()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="AGX Gemini Web ACP bridge for T3 Code")
    parser.add_argument("--install", action="store_true", help="Install all 8 Google AGX providers into T3 Code settings")
    parser.add_argument("--slot", default=None, help="Slot number or T3 instance ID (defaults to AGX_GOOGLE_SLOT)")
    parser.add_argument("--acp", action="store_true", help="Accepted for ACP registry command override compatibility")
    parsed_args, _unknown = parser.parse_known_args()
    if parsed_args.install:
        install_t3_providers()
    else:
        main(slot_hint=parsed_args.slot)
