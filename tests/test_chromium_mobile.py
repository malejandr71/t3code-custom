"""Tests for Android & iOS mobile environment emulation (UA, Client Hints, Touch, Portrait screen)."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import inspect
import os
from pathlib import Path
import tempfile
from threading import Thread

import pytest
from playwright.sync_api import sync_playwright

from chromium.native import MOBILE_CAPABILITY, default_binary, probe_capabilities
from moltskin.services.core import chromium, chromium_presets


def test_mobile_preset_generation_android_and_ios():
    android = chromium_presets.generate_chromium_preset("android", seed=1, proxy_country="US", proxy_timezone="America/New_York")
    assert android["os_family"] == "android"
    assert android["chromium_platform"].startswith("android:")
    assert "Mobile Safari" in android["chromium_user_agent"]
    assert android["browser_language"] == "en-US"
    w, h = map(int, android["browser_window_size"].split("x"))
    assert h > w

    ios = chromium_presets.generate_chromium_preset("ios", seed=2, proxy_country="JP", proxy_timezone="Asia/Tokyo")
    assert ios["os_family"] == "ios"
    assert ios["chromium_platform"].startswith("ios:")
    assert "iPhone" in ios["chromium_user_agent"]
    assert ios["browser_language"] == "ja-JP"
    iw, ih = map(int, ios["browser_window_size"].split("x"))
    assert ih > iw


@pytest.mark.skipif(
    os.getenv("MOLTSKIN_TEST_NATIVE_BROWSERS") != "1",
    reason="needs the installed Moltskin Chromium build",
)
def test_native_mobile_android_and_ios_readouts():
    binary, version, capabilities = probe_capabilities(default_binary())
    assert MOBILE_CAPABILITY in capabilities

    class QuietHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            body = b"<!doctype html><html><body>mobile probe</body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
    port = server.server_address[1]
    Thread(target=server.serve_forever, daemon=True).start()
    sig = inspect.signature(chromium.prepare_launch)

    try:
        with sync_playwright() as driver:
            for family, expected_plat, expected_ua_plat in (
                ("android", "Linux armv81", "Android"),
                ("ios", "iPhone", "iOS"),
            ):
                preset = chromium_presets.generate_chromium_preset(family, chromium_version=version, seed=3)
                kwargs = {k: v for k, v in preset.items() if k in sig.parameters}
                kwargs["hardware_concurrency"] = preset["chromium_hardware_concurrency"]
                kwargs["device_memory"] = preset["chromium_device_memory"]
                with tempfile.TemporaryDirectory() as td:
                    args, _ = chromium.prepare_launch(Path(td), "standard", True, **kwargs)
                    assert "--touch-events=enabled" in args
                    launch_args = [a for a in args if a.startswith("--") and not a.startswith("--user-data-dir=")]
                    browser = driver.chromium.launch(executable_path=str(binary), headless=True, args=launch_args)
                    try:
                        page = browser.new_page(no_viewport=True)
                        page.goto(f"http://127.0.0.1:{port}/{family}")
                        res = page.evaluate(
                            """async () => {
                              const high = navigator.userAgentData
                                ? await navigator.userAgentData.getHighEntropyValues(['model', 'platformVersion'])
                                : null;
                              const ad = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
                              const voices = await new Promise(r => {
                                let done = false;
                                const finish = (v) => { if (!done) { done = true; r(v); } };
                                const cur = speechSynthesis.getVoices();
                                if (cur.length) return finish(cur);
                                if (speechSynthesis.addEventListener) {
                                  speechSynthesis.addEventListener('voiceschanged', () => {
                                    const v = speechSynthesis.getVoices();
                                    if (v.length) finish(v);
                                  });
                                }
                                let n = 0;
                                const f = () => (speechSynthesis.getVoices().length || ++n > 150)
                                  ? finish(speechSynthesis.getVoices())
                                  : setTimeout(f, 40);
                                f();
                              });
                              return {
                                platform: navigator.platform,
                                maxTouchPoints: navigator.maxTouchPoints,
                                hasTouchStart: 'ontouchstart' in window,
                                pluginsCount: navigator.plugins.length,
                                pdfViewerEnabled: navigator.pdfViewerEnabled,
                                pointerCoarse: matchMedia('(pointer: coarse)').matches,
                                hoverNone: matchMedia('(hover: none)').matches,
                                mobile: navigator.userAgentData ? navigator.userAgentData.mobile : null,
                                uaPlatform: navigator.userAgentData ? navigator.userAgentData.platform : null,
                                model: high ? high.model : null,
                                w: screen.width,
                                h: screen.height,
                                outerW: window.outerWidth,
                                innerW: window.innerWidth,
                                dpr: window.devicePixelRatio,
                                orientation: screen.orientation ? screen.orientation.type : null,
                                webgpuVendor: ad && ad.info ? ad.info.vendor : null,
                                speechDefault: (voices.find(v => v.default) || {}).name || '',
                              };
                            }"""
                        )
                    finally:
                        browser.close()
                assert res["platform"] == expected_plat, res
                assert res["maxTouchPoints"] == 5, res
                assert res["hasTouchStart"] is True, res
                assert res["pluginsCount"] == 0, res
                assert res["pdfViewerEnabled"] is False, res
                assert res["pointerCoarse"] is True, res
                assert res["hoverNone"] is True, res
                assert res["mobile"] is True, res
                assert res["uaPlatform"] == expected_ua_plat, res
                assert res["model"], res
                assert res["h"] > res["w"], res
                assert res["outerW"] <= res["w"], res
                assert res["innerW"] <= res["w"], res
                assert res["dpr"] >= 2.5, res
                assert res["orientation"] == "portrait-primary", res
                if family == "android":
                    assert res["webgpuVendor"] in ("arm", "qualcomm"), res
                    assert res["speechDefault"].startswith("Google "), res
    finally:
        server.shutdown()
        server.server_close()
