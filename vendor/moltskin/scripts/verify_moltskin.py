#!/usr/bin/env python3
"""Public, zero-dependency independent verification script for Moltskin Browser.

Turns "we claim it" into "you can verify it yourself in ~60 seconds":
  1. Binary integrity & C++ patch capability probe (--version --moltskin-capabilities)
  2. Dual-profile offline fingerprint divergence, stability & Cookie/LocalStorage isolation
  3. Live third-party detection sites (Bot.SannySoft, CreepJS, BrowserScan) with raw screenshots
  4. Local API security boundary checks (unauthenticated 401, DNS-rebinding Host 403, Origin 403, font traversal 404)

Uses ONLY the Python 3.10+ standard library (no Playwright, no pip install required).

Examples:
    python3 scripts/verify_moltskin.py
    python3 scripts/verify_moltskin.py --offline
    python3 scripts/verify_moltskin.py --proxy socks5://127.0.0.1:1080 --sites sannysoft,creepjs
    python3 scripts/verify_moltskin.py --binary "/Applications/Moltskin.app/Contents/Resources/Moltskin Browser.app/Contents/MacOS/Chromium"
"""

from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any
from urllib.parse import urlparse
import urllib.request

EXPECTED_MIN_CAPABILITIES = 31

PROBE_HTML = """<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Moltskin Local Isolation Probe</title></head>
<body><h1>Moltskin Local Probe</h1></body>
</html>
"""

COLLECT_JS = """(() => {
  const c = document.createElement("canvas");
  c.width = 240; c.height = 60;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#f2f5f9";
  ctx.fillRect(0, 0, 240, 60);
  ctx.font = "16px sans-serif";
  ctx.fillStyle = "#1d4ed8";
  ctx.fillText("Moltskin-Verify-12345", 8, 34);
  ctx.strokeStyle = "#16a34a";
  ctx.beginPath(); ctx.arc(195, 30, 18, 0, Math.PI * 2); ctx.stroke();
  const canvasData = c.toDataURL();

  let webglVendor = "", webglRenderer = "";
  try {
    const glc = document.createElement("canvas");
    const gl = glc.getContext("webgl") || glc.getContext("experimental-webgl");
    if (gl) {
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      webglVendor = dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
      webglRenderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    }
  } catch (e) {}

  const cdcKeys = Object.keys(window).filter(k => k.startsWith("cdc_") || k.startsWith("$cdc_"));
  return {
    webdriver: navigator.webdriver,
    cdcKeys: cdcKeys,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory || null,
    language: navigator.language,
    languages: navigator.languages,
    screenWidth: screen.width,
    screenHeight: screen.height,
    webglVendor: String(webglVendor || ""),
    webglRenderer: String(webglRenderer || ""),
    canvasData: canvasData,
    cookie: document.cookie,
    lsToken: localStorage.getItem("moltskin_isolation_token")
  };
})()"""


# ---------------------------------------------------------------------------
# Minimal RFC 6455 WebSocket + CDP client (Python stdlib only)
# ---------------------------------------------------------------------------


class CDPError(RuntimeError):
    pass


class _MiniCDP:
    """Minimal synchronous CDP WebSocket client using only Python stdlib."""

    def __init__(self, ws_url: str, timeout: float = 20.0) -> None:
        parsed = urlparse(ws_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 80
        path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        self._sock = socket.create_connection((host, port), timeout=timeout)
        self._sock.settimeout(timeout)
        key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self._sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self._sock.recv(4096)
            if not chunk:
                raise CDPError("WebSocket handshake closed unexpectedly")
            buf += chunk
        header_block, self._leftover = buf.split(b"\r\n\r\n", 1)
        if b"101 " not in header_block.split(b"\r\n", 1)[0]:
            raise CDPError(f"WebSocket handshake failed: {header_block[:120]!r}")
        self._next_id = 1

    def close(self) -> None:
        try:
            self._sock.close()
        except OSError:
            pass

    def _recv_exact(self, n: int) -> bytes:
        out = bytearray()
        if self._leftover:
            take = min(n, len(self._leftover))
            out.extend(self._leftover[:take])
            self._leftover = self._leftover[take:]
        while len(out) < n:
            chunk = self._sock.recv(n - len(out))
            if not chunk:
                raise CDPError("WebSocket connection closed")
            out.extend(chunk)
        return bytes(out)

    def _send_frame(self, payload: bytes, opcode: int = 0x1) -> None:
        mask = secrets.token_bytes(4)
        length = len(payload)
        header = bytearray([0x80 | opcode])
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
            b1, b2 = self._recv_exact(2)
            fin = (b1 & 0x80) != 0
            opcode = b1 & 0x0F
            masked = (b2 & 0x80) != 0
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._recv_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._recv_exact(8))[0]
            mask = self._recv_exact(4) if masked else b""
            data = self._recv_exact(length)
            if masked:
                data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
            if opcode == 0x8:  # close
                raise CDPError("WebSocket closed by remote")
            if opcode == 0x9:  # ping -> pong
                self._send_frame(data, opcode=0xA)
                continue
            if opcode == 0xA:  # pong
                continue
            fragments.append(data)
            if fin:
                return b"".join(fragments).decode("utf-8", errors="replace")

    def call(self, method: str, params: dict[str, Any] | None = None, timeout: float = 25.0) -> dict[str, Any]:
        req_id = self._next_id
        self._next_id += 1
        msg = json.dumps({"id": req_id, "method": method, "params": params or {}}).encode("utf-8")
        self._sock.settimeout(timeout)
        self._send_frame(msg, opcode=0x1)
        deadline = time.monotonic() + timeout
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise CDPError(f"CDP timeout waiting for {method}")
            self._sock.settimeout(rem)
            raw = self._recv_message()
            data = json.loads(raw)
            if data.get("id") == req_id:
                if "error" in data:
                    raise CDPError(f"CDP {method} failed: {data['error']}")
                return data.get("result", {})

    def eval_isolated(self, expression: str, timeout: float = 20.0) -> Any:
        """Evaluate JS in an isolated world (zero Runtime.enable stealth leak)."""
        frame_tree = self.call("Page.getFrameTree", timeout=timeout)
        frame_id = frame_tree["frameTree"]["frame"]["id"]
        world = self.call(
            "Page.createIsolatedWorld",
            {"frameId": frame_id, "worldName": "moltskin-verify", "grantUniveralAccess": True},
            timeout=timeout,
        )
        ctx_id = world["executionContextId"]
        res = self.call(
            "Runtime.evaluate",
            {
                "expression": expression,
                "contextId": ctx_id,
                "returnByValue": True,
                "awaitPromise": True,
            },
            timeout=timeout,
        )
        if "exceptionDetails" in res:
            raise CDPError(f"JS exception: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")


# ---------------------------------------------------------------------------
# Binary discovery & metadata
# ---------------------------------------------------------------------------


def discover_binary(explicit: str | None = None) -> Path:
    """Locate the installed Moltskin Chromium binary on macOS, Windows, or Linux."""
    if explicit:
        p = Path(explicit).expanduser().resolve()
        if p.is_file():
            return p
        raise FileNotFoundError(f"Specified binary not found: {p}")

    env_bin = os.environ.get("MOLTSKIN_CHROMIUM_BINARY", "").strip()
    if env_bin and Path(env_bin).is_file():
        return Path(env_bin).resolve()

    repo_root = Path(__file__).resolve().parent.parent
    candidates: list[Path] = []
    if sys.platform == "darwin":
        candidates.extend([
            Path("/Applications/Moltskin.app/Contents/Resources/Moltskin Browser.app/Contents/MacOS/Chromium"),
            repo_root / "dist/Moltskin.app/Contents/Resources/Moltskin Browser.app/Contents/MacOS/Chromium",
            Path.home() / "chromium-baseline/src/out/Moltskin/Chromium.app/Contents/MacOS/Chromium",
        ])
    elif sys.platform == "win32":
        local_app = Path(os.environ.get("LOCALAPPDATA", ""))
        candidates.extend([
            local_app / "Moltskin/Browser/chrome.exe",
            Path.cwd() / "Browser/chrome.exe",
            repo_root / "Browser/chrome.exe",
        ])
    else:
        candidates.extend([
            Path.cwd() / "Browser/chrome",
            Path("/opt/moltskin/Browser/chrome"),
            repo_root / "Browser/chrome",
        ])

    for cand in candidates:
        if cand.is_file():
            return cand.resolve()

    raise FileNotFoundError(
        "Could not auto-detect Moltskin Chromium binary. Pass --binary /path/to/Chromium (or chrome.exe)."
    )


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def probe_binary(binary: Path) -> dict[str, Any]:
    proc = subprocess.run(
        [str(binary), "--version", "--moltskin-capabilities"],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    out = (proc.stdout or "") + "\n" + (proc.stderr or "")
    ver_match = re.search(r"(\d+\.\d+\.\d+\.\d+)", out)
    version = ver_match.group(1) if ver_match else "unknown"
    caps = sorted(set(re.findall(r"moltskin-[a-z0-9-]+", out)))

    signature_status = "not-applicable"
    if sys.platform == "darwin":
        app_root = binary
        for parent in binary.parents:
            if parent.name == "Moltskin.app":
                app_root = parent
                break
        sig = subprocess.run(
            ["codesign", "--verify", "--deep", "--strict", str(app_root)],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        signature_status = "valid" if sig.returncode == 0 else f"invalid ({sig.stderr.strip()[:120]})"

    return {
        "binary": str(binary),
        "sha256": sha256_file(binary),
        "chromium_version": version,
        "capabilities_count": len(caps),
        "capabilities": caps,
        "min_capabilities_met": len(caps) >= EXPECTED_MIN_CAPABILITIES,
        "codesign_status": signature_status,
        "passed": proc.returncode == 0 and len(caps) >= EXPECTED_MIN_CAPABILITIES,
    }


# ---------------------------------------------------------------------------
# Ephemeral browser session helper
# ---------------------------------------------------------------------------


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class _EphemeralBrowser:
    def __init__(
        self,
        binary: Path,
        extra_args: list[str],
        *,
        headed: bool = False,
        proxy: str = "",
    ) -> None:
        self.binary = binary
        self.extra_args = extra_args
        self.headed = headed
        self.proxy = proxy
        self.user_data_dir = Path(tempfile.mkdtemp(prefix="moltskin-verify-"))
        self.port = _free_port()
        self.proc: subprocess.Popen[bytes] | None = None
        self.cdp: _MiniCDP | None = None

    def __enter__(self) -> "_EphemeralBrowser":
        args = [
            str(self.binary),
            f"--user-data-dir={self.user_data_dir}",
            f"--remote-debugging-port={self.port}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--moltskin-hide-webdriver",
            "--moltskin-cdp-stealth",
            "--moltskin-brand=chrome",
        ]
        if not self.headed:
            args.append("--headless=new")
        if self.proxy:
            args.append(f"--proxy-server={self.proxy}")
            args.append("--force-webrtc-ip-handling-policy=disable_non_proxied_udp")
        args.extend(self.extra_args)
        args.append("about:blank")

        self.proc = subprocess.Popen(
            args,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        ws_url = self._wait_for_page_ws(timeout=20.0)
        self.cdp = _MiniCDP(ws_url, timeout=25.0)
        self.cdp.call("Page.enable")
        return self

    def _wait_for_page_ws(self, timeout: float) -> str:
        deadline = time.monotonic() + timeout
        url = f"http://127.0.0.1:{self.port}/json/list"
        while time.monotonic() < deadline:
            if self.proc and self.proc.poll() is not None:
                raise RuntimeError(f"Browser exited early with code {self.proc.returncode}")
            try:
                with urllib.request.urlopen(url, timeout=1.5) as resp:
                    targets = json.loads(resp.read().decode("utf-8"))
                for t in targets:
                    if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                        return str(t["webSocketDebuggerUrl"])
            except Exception:  # noqa: BLE001
                time.sleep(0.2)
        raise RuntimeError(f"Timed out waiting for CDP endpoint on port {self.port}")

    def navigate(self, url: str, wait_sec: float = 2.0) -> None:
        assert self.cdp is not None
        self.cdp.call("Page.navigate", {"url": url})
        time.sleep(wait_sec)

    def screenshot(self, dest: Path) -> None:
        assert self.cdp is not None
        res = self.cdp.call("Page.captureScreenshot", {"format": "png"}, timeout=25.0)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(base64.b64decode(res["data"]))

    def __exit__(self, *_exc: Any) -> None:
        if self.cdp:
            self.cdp.close()
        if self.proc:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=5)
            except Exception:  # noqa: BLE001
                try:
                    self.proc.kill()
                    self.proc.wait(timeout=3)
                except Exception:  # noqa: BLE001
                    pass
        shutil.rmtree(self.user_data_dir, ignore_errors=True)


# ---------------------------------------------------------------------------
# Pillar 2: Offline Dual-Profile Isolation & Fingerprint Divergence
# ---------------------------------------------------------------------------


def _start_probe_server() -> tuple[ThreadingHTTPServer, int]:
    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            body = PROBE_HTML.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port


def run_offline_isolation_and_fingerprint(binary: Path, *, headed: bool = False) -> dict[str, Any]:
    server, port = _start_probe_server()
    probe_url = f"http://127.0.0.1:{port}/probe"
    try:
        args_a = [
            "--moltskin-hardware-concurrency=4",
            "--moltskin-device-memory=4",
            "--moltskin-canvas-noise=111111",
            "--moltskin-audio-noise=111111",
            "--moltskin-screen-metrics=1440x900x24@2|1440x820",
            "--moltskin-locale=en-US",
            "--accept-lang=en-US,en",
            "--moltskin-webgl-vendor=Google Inc. (Apple)",
            "--moltskin-webgl-renderer=ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)",
        ]
        args_b = [
            "--moltskin-hardware-concurrency=12",
            "--moltskin-device-memory=8",
            "--moltskin-canvas-noise=999999",
            "--moltskin-audio-noise=999999",
            "--moltskin-screen-metrics=1920x1080x24@1|1920x1040",
            "--moltskin-locale=ja-JP",
            "--accept-lang=ja-JP,ja",
            "--moltskin-webgl-vendor=Google Inc. (Apple)",
            "--moltskin-webgl-renderer=ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)",
        ]

        with _EphemeralBrowser(binary, args_a, headed=headed) as br_a:
            br_a.navigate(probe_url, wait_sec=1.5)
            assert br_a.cdp is not None
            br_a.cdp.eval_isolated(
                'document.cookie = "moltskin_iso=profile_a_secret; path=/"; '
                'localStorage.setItem("moltskin_isolation_token", "profile_a_ls"); true'
            )
            a1 = br_a.cdp.eval_isolated(COLLECT_JS)
            # Reload to verify per-profile canvas stability
            br_a.navigate(probe_url, wait_sec=1.2)
            a2 = br_a.cdp.eval_isolated(COLLECT_JS)

        with _EphemeralBrowser(binary, args_b, headed=headed) as br_b:
            br_b.navigate(probe_url, wait_sec=1.5)
            assert br_b.cdp is not None
            b1 = br_b.cdp.eval_isolated(COLLECT_JS)

        canvas_a1 = hashlib.sha256(str(a1.get("canvasData", "")).encode()).hexdigest()[:16]
        canvas_a2 = hashlib.sha256(str(a2.get("canvasData", "")).encode()).hexdigest()[:16]
        canvas_b1 = hashlib.sha256(str(b1.get("canvasData", "")).encode()).hexdigest()[:16]

        checks = {
            "webdriver_hidden": (a1.get("webdriver") is False and b1.get("webdriver") is False),
            "no_cdc_globals": (not a1.get("cdcKeys") and not b1.get("cdcKeys")),
            "hardware_concurrency_isolated": (a1.get("hardwareConcurrency") == 4 and b1.get("hardwareConcurrency") == 12),
            "screen_metrics_isolated": (
                a1.get("screenWidth") == 1440 and a1.get("screenHeight") == 900
                and b1.get("screenWidth") == 1920 and b1.get("screenHeight") == 1080
            ),
            "locale_isolated": (a1.get("language") == "en-US" and b1.get("language") == "ja-JP"),
            "webgl_renderer_isolated": (
                "Apple M1" in str(a1.get("webglRenderer", ""))
                and "Apple M3 Pro" in str(b1.get("webglRenderer", ""))
            ),
            "canvas_stable_within_profile": (canvas_a1 == canvas_a2),
            "canvas_distinct_across_profiles": (canvas_a1 != canvas_b1),
            "cookie_isolated": ("profile_a_secret" in str(a2.get("cookie", "")) and "profile_a_secret" not in str(b1.get("cookie", ""))),
            "localstorage_isolated": (a2.get("lsToken") == "profile_a_ls" and b1.get("lsToken") is None),
        }
        return {
            "passed": all(checks.values()),
            "checks": checks,
            "profile_a": {
                "hardwareConcurrency": a1.get("hardwareConcurrency"),
                "screen": f"{a1.get('screenWidth')}x{a1.get('screenHeight')}",
                "language": a1.get("language"),
                "webglRenderer": a1.get("webglRenderer"),
                "canvas_sha256_16": canvas_a1,
                "canvas_reload_sha256_16": canvas_a2,
            },
            "profile_b": {
                "hardwareConcurrency": b1.get("hardwareConcurrency"),
                "screen": f"{b1.get('screenWidth')}x{b1.get('screenHeight')}",
                "language": b1.get("language"),
                "webglRenderer": b1.get("webglRenderer"),
                "canvas_sha256_16": canvas_b1,
            },
        }
    finally:
        server.shutdown()


# ---------------------------------------------------------------------------
# Pillar 3: Live Third-Party Detection Sites
# ---------------------------------------------------------------------------


def _detect_anti_bot_gate(text: str) -> bool:
    low = (text or "").lower()
    markers = (
        "just a moment...",
        "verify you are human",
        "attention required! | cloudflare",
        "checking your browser before accessing",
        "enable javascript and cookies to continue",
    )
    return any(m in low for m in markers)


def run_live_sites(
    binary: Path,
    sites: list[str],
    out_dir: Path,
    *,
    proxy: str = "",
    headed: bool = False,
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    shot_dir = out_dir / "screenshots"
    shot_dir.mkdir(parents=True, exist_ok=True)

    profile_args = [
        "--moltskin-hardware-concurrency=8",
        "--moltskin-device-memory=8",
        "--moltskin-canvas-noise=424242",
        "--moltskin-audio-noise=424242",
        "--moltskin-locale=en-US",
        "--accept-lang=en-US,en",
        "--window-size=1440,900",
    ]

    with _EphemeralBrowser(binary, profile_args, headed=headed, proxy=proxy) as br:
        assert br.cdp is not None
        for site in sites:
            site_key = site.strip().lower()
            if not site_key:
                continue
            item: dict[str, Any] = {"site": site_key, "status": "ERROR", "summary": "", "screenshot": ""}
            try:
                if site_key == "sannysoft":
                    url = "https://bot.sannysoft.com/"
                    item["url"] = url
                    br.navigate(url, wait_sec=4.5)
                    raw = br.cdp.eval_isolated(
                        """(() => {
                            const rows = Array.from(document.querySelectorAll("table tr")).map(tr => {
                              const tds = Array.from(tr.querySelectorAll("td"));
                              if (tds.length < 2) return null;
                              const cls = (tds[1].className || "").toLowerCase();
                              return { name: tds[0].innerText.trim(), value: tds[1].innerText.trim().slice(0, 80), cls };
                            }).filter(Boolean);
                            return { text: document.body.innerText.slice(0, 600), rows };
                        })()"""
                    )
                    shot = shot_dir / "sannysoft.png"
                    br.screenshot(shot)
                    item["screenshot"] = str(shot)
                    if _detect_anti_bot_gate(raw.get("text", "")):
                        item["status"] = "BLOCKED"
                        item["summary"] = "Blocked by anti-bot challenge"
                    else:
                        rows = raw.get("rows") or []
                        failed = [r["name"] for r in rows if "failed" in r.get("cls", "")]
                        passed = [r["name"] for r in rows if "passed" in r.get("cls", "")]
                        item["passed_count"] = len(passed)
                        item["failed_rows"] = failed
                        item["status"] = "PASS" if (len(passed) >= 5 and len(failed) == 0) else "WARN"
                        item["summary"] = f"{len(passed)} passed, {len(failed)} failed" + (f" ({', '.join(failed[:5])})" if failed else "")

                elif site_key == "creepjs":
                    url = "https://abrahamjuliot.github.io/creepjs/"
                    item["url"] = url
                    br.navigate(url, wait_sec=8.0)
                    # Wait up to 12 more seconds for CreepJS to finish computing
                    text = ""
                    for _ in range(6):
                        text = str(br.cdp.eval_isolated("document.body ? document.body.innerText : ''") or "")
                        if "trust score" in text.lower() or "lies (" in text.lower() or "fp id" in text.lower():
                            break
                        time.sleep(2.0)
                    shot = shot_dir / "creepjs.png"
                    br.screenshot(shot)
                    item["screenshot"] = str(shot)
                    if _detect_anti_bot_gate(text):
                        item["status"] = "BLOCKED"
                        item["summary"] = "Blocked by anti-bot challenge"
                    else:
                        lies_m = re.search(r"lies\s*\((\d+)\)", text, re.I)
                        trust_m = re.search(r"trust score[:\s]+([0-9.%A-F+-]+)", text, re.I)
                        headless_m = re.search(r"(\d+)%\s+headless", text, re.I)
                        stealth_m = re.search(r"(\d+)%\s+stealth", text, re.I)
                        fp_m = re.search(r"FP ID:\s*([0-9a-f]{12,})", text, re.I)
                        lies = int(lies_m.group(1)) if lies_m else None
                        trust = trust_m.group(1) if trust_m else None
                        headless_pct = int(headless_m.group(1)) if headless_m else None
                        stealth_pct = int(stealth_m.group(1)) if stealth_m else None
                        fp_id = fp_m.group(1)[:16] if fp_m else None
                        item["lies"] = lies
                        item["trust_score"] = trust
                        item["headless_pct"] = headless_pct
                        item["stealth_pct"] = stealth_pct
                        item["fp_id"] = fp_id
                        if lies is None and trust is None and headless_pct is None and fp_id is None:
                            item["status"] = "TIMEOUT"
                            item["summary"] = "Page loaded but CreepJS metrics did not finish in time (see screenshot)"
                        else:
                            ok_lies = (lies is None or lies == 0)
                            ok_hd = (headless_pct is None or headless_pct == 0)
                            ok_st = (stealth_pct is None or stealth_pct == 0)
                            item["status"] = "PASS" if (ok_lies and ok_hd and ok_st) else "WARN"
                            parts = []
                            if headless_pct is not None:
                                parts.append(f"headless={headless_pct}%")
                            if stealth_pct is not None:
                                parts.append(f"stealth={stealth_pct}%")
                            if lies is not None:
                                parts.append(f"lies={lies}")
                            if trust is not None:
                                parts.append(f"trust={trust}")
                            if fp_id is not None:
                                parts.append(f"fp={fp_id}")
                            item["summary"] = ", ".join(parts)

                elif site_key == "browserscan":
                    url = "https://www.browserscan.net/"
                    item["url"] = url
                    br.navigate(url, wait_sec=8.0)
                    text = ""
                    for _ in range(5):
                        text = str(br.cdp.eval_isolated("document.body ? document.body.innerText : ''") or "")
                        if "%" in text and ("authenticity" in text.lower() or "fingerprint" in text.lower()):
                            break
                        time.sleep(2.0)
                    shot = shot_dir / "browserscan.png"
                    br.screenshot(shot)
                    item["screenshot"] = str(shot)
                    if _detect_anti_bot_gate(text):
                        item["status"] = "BLOCKED"
                        item["summary"] = "Blocked by Cloudflare / anti-bot challenge (see screenshot)"
                    else:
                        score_m = re.search(r"(\d{1,3})%", text)
                        score = int(score_m.group(1)) if score_m else None
                        item["authenticity_pct"] = score
                        if score is None:
                            item["status"] = "TIMEOUT"
                            item["summary"] = "Could not extract percentage score (see screenshot)"
                        else:
                            item["status"] = "PASS" if score >= 90 else "WARN"
                            item["summary"] = f"BrowserScan score: {score}%"
                else:
                    item["status"] = "SKIPPED"
                    item["summary"] = f"Unknown site key: {site_key}"
            except Exception as exc:  # noqa: BLE001
                item["status"] = "ERROR"
                item["summary"] = str(exc)[:200]
            results.append(item)
    return results


# ---------------------------------------------------------------------------
# Pillar 4: Local API Security Boundary Self-Check
# ---------------------------------------------------------------------------


def run_local_api_security_check(api_url: str) -> dict[str, Any]:
    parsed = urlparse(api_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 8765

    def _raw_get(path: str, headers: dict[str, str] | None = None) -> int:
        conn = http.client.HTTPConnection(host, port, timeout=3.0)
        try:
            conn.request("GET", path, headers=headers or {})
            return conn.getresponse().status
        finally:
            conn.close()

    try:
        health_status = _raw_get("/api/v1/health")
    except OSError:
        return {"reachable": False, "passed": None, "summary": f"Local API not running at {api_url} (skipped)"}

    unauth = _raw_get("/api/v1/profiles")
    bad_host = _raw_get("/api/v1/health", headers={"Host": "evil.example:8765"})
    bad_origin = _raw_get("/api/v1/health", headers={"Origin": "https://evil.example"})
    font_trav = _raw_get("/fonts/..%5Cindex.html")

    checks = {
        "health_200": health_status == 200,
        "unauth_api_401": unauth == 401,
        "dns_rebinding_host_403": bad_host == 403,
        "cross_origin_403": bad_origin == 403,
        "font_traversal_blocked": font_trav in (400, 404),
    }
    return {
        "reachable": True,
        "passed": all(checks.values()),
        "checks": checks,
        "statuses": {
            "health": health_status,
            "unauth_profiles": unauth,
            "bad_host": bad_host,
            "bad_origin": bad_origin,
            "font_traversal": font_trav,
        },
    }


# ---------------------------------------------------------------------------
# Report Rendering
# ---------------------------------------------------------------------------


def render_markdown(report: dict[str, Any]) -> str:
    b = report["binary_probe"]
    iso = report["offline_isolation"]
    api = report["api_security"]
    sites = report["live_sites"]

    lines = [
        "# Moltskin Independent Verification Report",
        "",
        f"- **Timestamp (UTC)**: `{report['timestamp_utc']}`",
        f"- **Host**: `{report['host']['system']} {report['host']['release']} ({report['host']['machine']})`",
        f"- **Chromium Binary**: `{b['binary']}`",
        f"- **Binary SHA-256**: `{b['sha256']}`",
        f"- **Chromium Version**: `{b['chromium_version']}`",
        f"- **C++ Capabilities**: `{b['capabilities_count']}` (gate >= `{EXPECTED_MIN_CAPABILITIES}`) — **{'PASS' if b['passed'] else 'FAIL'}**",
        f"- **Code Signature**: `{b['codesign_status']}`",
        "",
        "## 1. Offline Dual-Profile Isolation & Fingerprint Divergence",
        "",
        f"Overall: **{'PASS' if iso['passed'] else 'FAIL'}**",
        "",
        "| Check | Result |",
        "| :--- | :--- |",
    ]
    for k, v in iso["checks"].items():
        lines.append(f"| `{k}` | {'PASS' if v else 'FAIL'} |")

    lines.extend([
        "",
        f"- Profile A: `hw={iso['profile_a']['hardwareConcurrency']}`, `screen={iso['profile_a']['screen']}`, `lang={iso['profile_a']['language']}`, `canvas={iso['profile_a']['canvas_sha256_16']}` (reload: `{iso['profile_a']['canvas_reload_sha256_16']}`)",
        f"- Profile B: `hw={iso['profile_b']['hardwareConcurrency']}`, `screen={iso['profile_b']['screen']}`, `lang={iso['profile_b']['language']}`, `canvas={iso['profile_b']['canvas_sha256_16']}`",
        "",
        "## 2. Live Third-Party Detection Sites",
        "",
    ])
    if not sites:
        lines.append("_Skipped (`--offline` mode)._")
    else:
        lines.extend([
            "| Site | Status | Summary | Screenshot |",
            "| :--- | :--- | :--- | :--- |",
        ])
        for s in sites:
            shot_name = Path(s["screenshot"]).name if s.get("screenshot") else "-"
            lines.append(f"| `{s['site']}` | **{s['status']}** | {s.get('summary', '')} | `{shot_name}` |")

    lines.extend([
        "",
        "## 3. Local API Security Boundary",
        "",
    ])
    if not api.get("reachable"):
        lines.append(f"_{api.get('summary', 'Not running')}_")
    else:
        lines.append(f"Overall: **{'PASS' if api['passed'] else 'FAIL'}**")
        lines.append("")
        lines.append("| Check | Result |")
        lines.append("| :--- | :--- |")
        for k, v in api["checks"].items():
            lines.append(f"| `{k}` | {'PASS' if v else 'FAIL'} |")

    lines.extend([
        "",
        "## Verification Boundaries (Honest Scope)",
        "",
        "- This script verifies the installed Chromium binary, C++ capability flags, dual-profile fingerprint/storage isolation, optional live third-party detector results, and local API boundary headers on **this host**.",
        "- Third-party detector results depend on your network/proxy IP reputation and are reported verbatim without suppression (`BLOCKED`/`TIMEOUT` included).",
        "- This is a reproducible self-verification tool, not a formal third-party cryptographic/security audit.",
        "",
    ])
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Independent public verifier for Moltskin Browser.")
    parser.add_argument("--binary", help="Path to Moltskin Chromium binary (auto-detected if omitted)")
    parser.add_argument("--offline", action="store_true", help="Skip live external detection sites")
    parser.add_argument("--sites", default="sannysoft,creepjs,browserscan", help="Comma-separated live sites")
    parser.add_argument("--proxy", default="", help="Optional proxy URL for live site checks (e.g. socks5://127.0.0.1:1080)")
    parser.add_argument("--headed", action="store_true", help="Run visible browser windows instead of headless=new")
    parser.add_argument("--api-url", default="http://127.0.0.1:8765", help="Local Moltskin API URL for boundary check")
    parser.add_argument("--out-dir", default="", help="Output directory for report & screenshots")
    args = parser.parse_args(argv)

    binary = discover_binary(args.binary)
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    out_dir = Path(args.out_dir).expanduser().resolve() if args.out_dir else (Path.cwd() / f"moltskin-verify-{ts}")
    out_dir.mkdir(parents=True, exist_ok=True)

    print(f"[1/4] Probing binary & C++ capabilities: {binary}")
    binary_probe = probe_binary(binary)
    print(f"      Chromium {binary_probe['chromium_version']} · {binary_probe['capabilities_count']} capabilities · codesign={binary_probe['codesign_status']}")

    print("[2/4] Running offline dual-profile isolation & fingerprint divergence...")
    offline_iso = run_offline_isolation_and_fingerprint(binary, headed=args.headed)
    passed_cnt = sum(1 for v in offline_iso["checks"].values() if v)
    print(f"      Isolation & divergence: {passed_cnt}/{len(offline_iso['checks'])} passed")

    live_sites: list[dict[str, Any]] = []
    if args.offline:
        print("[3/4] Skipping live third-party sites (--offline)")
    else:
        site_list = [s.strip() for s in args.sites.split(",") if s.strip()]
        print(f"[3/4] Running live third-party sites ({', '.join(site_list)})...")
        live_sites = run_live_sites(binary, site_list, out_dir, proxy=args.proxy, headed=args.headed)
        for item in live_sites:
            print(f"      {item['site']}: {item['status']} — {item['summary']}")

    print(f"[4/4] Checking local API security boundary ({args.api_url})...")
    api_sec = run_local_api_security_check(args.api_url)
    print(f"      API security: {'PASS' if api_sec.get('passed') else ('SKIPPED' if not api_sec.get('reachable') else 'FAIL')}")

    report = {
        "timestamp_utc": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "host": {
            "system": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
            "python": platform.python_version(),
        },
        "binary_probe": binary_probe,
        "offline_isolation": offline_iso,
        "live_sites": live_sites,
        "api_security": api_sec,
    }
    json_path = out_dir / "verify-report.json"
    md_path = out_dir / "verify-report.md"
    json_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    md_path.write_text(render_markdown(report), encoding="utf-8")

    print(f"\nReport written to:\n  - {md_path}\n  - {json_path}")

    core_ok = binary_probe["passed"] and offline_iso["passed"] and (api_sec.get("passed") is not False)
    return 0 if core_ok else 1


if __name__ == "__main__":
    sys.exit(main())
