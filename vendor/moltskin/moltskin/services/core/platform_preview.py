"""Measure platform client hints in a temporary Chromium on one offline loopback document."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import subprocess
import tempfile
from threading import BoundedSemaphore, Thread
import time

from moltskin._chromium.native import resolve_build
from moltskin._platforms import current as host_platform

from . import cdp

_slots = BoundedSemaphore(2)
_READ_HINTS = (
    "navigator.userAgentData.getHighEntropyValues("
    "['architecture', 'bitness', 'platformVersion', 'model', 'fullVersionList'])"
)


class PreviewBusy(Exception):
    pass


class _PreviewHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        body = b"<!doctype html><title>Moltskin</title>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return


def _wait_ready(session: cdp.CDPBrowserSession, sid: str, expected_url: str, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            state = session.eval_isolated(
                sid,
                "({url: location.href, ready: document.readyState})",
                await_promise=False,
            )
            if isinstance(state, dict) and state.get("url") == expected_url and state.get("ready") == "complete":
                return
        except cdp.CDPError:
            pass
        time.sleep(0.05)
    raise RuntimeError("预览页面未在限定时间内加载完成")


def measure(*, platform: str, platform_version: str, architecture: str, chromium_version: str) -> dict[str, str]:
    if not _slots.acquire(blocking=False):
        raise PreviewBusy
    try:
        binary = resolve_build(chromium_version).binary
        server = HTTPServer(("127.0.0.1", 0), _PreviewHandler)
        port = server.server_address[1]
        url = f"http://127.0.0.1:{port}/moltskin-platform-preview"
        server_thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        server_thread.start()
        try:
            with tempfile.TemporaryDirectory(prefix="moltskin-preview-") as tmp:
                args = [
                    str(binary),
                    f"--user-data-dir={tmp}",
                    "--headless",
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--disable-background-networking",
                    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
                    "--remote-debugging-port=0",
                    *host_platform.disposable_keychain_args(),
                    url,
                ]
                proc = subprocess.Popen(
                    args,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    **host_platform.process_start_kwargs(),
                )
                try:
                    with cdp.CDPBrowserSession(tmp, timeout=12.0) as session:
                        sid, _ = session.attach_page()
                        _wait_ready(session, sid, url)
                        hints = session.eval_main(sid, _READ_HINTS, await_promise=True)
                        if platform or platform_version or architecture:
                            if platform and platform != hints["platform"]:
                                hints.update(platform=platform, platformVersion="")
                            if platform_version:
                                hints["platformVersion"] = platform_version
                            if architecture:
                                hints.update(
                                    architecture={"arm64": "arm", "x86_64": "x86"}[architecture],
                                    bitness="64",
                                )
                            ua = session.eval_main(sid, "navigator.userAgent", await_promise=False)
                            session.call(
                                "Emulation.setUserAgentOverride",
                                {"userAgent": ua, "userAgentMetadata": hints},
                                session_id=sid,
                            )
                            session.call("Page.reload", session_id=sid)
                            time.sleep(0.05)
                            _wait_ready(session, sid, url)
                            hints = session.eval_main(sid, _READ_HINTS, await_promise=True)
                        return {
                            "platform": hints["platform"],
                            "platform_version": hints["platformVersion"],
                            "architecture": hints["architecture"],
                            "bitness": hints["bitness"],
                        }
                finally:
                    proc.terminate()
                    try:
                        proc.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
        finally:
            server.shutdown()
            server.server_close()
    finally:
        _slots.release()
