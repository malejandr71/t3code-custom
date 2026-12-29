"""Tests for kernel-level local port scan protection (HTTP subresources + WebSocket)."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from threading import Thread

import pytest
from playwright.sync_api import sync_playwright

from chromium.native import PORT_SCAN_PROTECTION_CAPABILITY, default_binary, probe_capabilities
from moltskin.services.core import chromium


def test_prepare_launch_enables_port_scan_protection_by_default(tmp_path, monkeypatch):
    monkeypatch.setattr(
        chromium,
        "resolve_build",
        lambda version: (
            tmp_path / "Chromium",
            "158.0.0.0",
            frozenset({PORT_SCAN_PROTECTION_CAPABILITY}),
        ),
    )
    monkeypatch.setattr(chromium, "check_access_policies", lambda *args: None)
    monkeypatch.setattr(chromium, "chromium_owns_directory", lambda path: False)

    args_default, _ = chromium.prepare_launch(tmp_path, "standard", True)
    assert "--moltskin-port-scan-protection=1" in args_default

    args_allow, _ = chromium.prepare_launch(
        tmp_path, "standard", True, port_scan_protection=True, port_scan_allowlist="3000, 8080, bad, 99999"
    )
    assert "--moltskin-port-scan-protection=3000,8080" in args_allow

    args_off, _ = chromium.prepare_launch(tmp_path, "standard", True, port_scan_protection=False)
    assert not any(a.startswith("--moltskin-port-scan-protection") for a in args_off)


@pytest.mark.skipif(
    os.getenv("MOLTSKIN_TEST_NATIVE_BROWSERS") != "1",
    reason="needs the installed Moltskin Chromium build",
)
def test_native_port_scan_protection_blocks_remote_and_allows_loopback():
    binary, _, capabilities = probe_capabilities(default_binary())
    assert PORT_SCAN_PROTECTION_CAPABILITY in capabilities

    hits: list[str] = []

    class ProbeHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            hits.append(self.path)
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), ProbeHandler)
    port = server.server_address[1]
    Thread(target=server.serve_forever, daemon=True).start()

    try:
        with sync_playwright() as driver:
            browser = driver.chromium.launch(
                executable_path=str(binary),
                headless=True,
                args=["--moltskin-port-scan-protection=1"],
            )
            try:
                # 1. Remote/opaque page trying to scan 127.0.0.1 via fetch & WebSocket must be blocked with 0 server hits
                page = browser.new_page()
                page.set_content("<html><body>remote tracker</body></html>")
                remote_res = page.evaluate(
                    """async (port) => {
                      let fetchBlocked = false;
                      try {
                        await fetch(`http://127.0.0.1:${port}/scan-fetch`);
                      } catch (e) {
                        fetchBlocked = true;
                      }
                      const wsBlocked = await new Promise(resolve => {
                        try {
                          const ws = new WebSocket(`ws://127.0.0.1:${port}/scan-ws`);
                          ws.onopen = () => { ws.close(); resolve(false); };
                          ws.onerror = () => resolve(true);
                          setTimeout(() => resolve(true), 2000);
                        } catch (e) {
                          resolve(true);
                        }
                      });
                      return { fetchBlocked, wsBlocked };
                    }""",
                    port,
                )
                assert remote_res["fetchBlocked"] is True
                assert remote_res["wsBlocked"] is True
                assert hits == [], f"Local server should receive 0 hits from remote page, got: {hits}"

                # 2. Loopback page (127.0.0.1) calling 127.0.0.1 still works normally
                page.goto(f"http://127.0.0.1:{port}/local-home")
                local_ok = page.evaluate(
                    """async (port) => {
                      const r = await fetch(`http://127.0.0.1:${port}/local-api`);
                      return r.ok;
                    }""",
                    port,
                )
                assert local_ok is True
                assert "/local-api" in hits
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
