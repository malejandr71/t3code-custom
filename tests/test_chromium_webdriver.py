"""Verify the native switch that keeps navigator.webdriver false."""

import os

import pytest
from playwright.sync_api import sync_playwright

from chromium.native import (
    RUNTIME_ENABLE_STEALTH_CAPABILITY,
    WEBDRIVER_CAPABILITY,
    default_binary,
    probe_capabilities,
)


def test_launcher_adds_webdriver_switch(tmp_path, monkeypatch):
    from moltskin.services.core import chromium

    monkeypatch.setattr(
        chromium,
        "resolve_build",
        lambda version: (tmp_path / "Chromium", "158.0.0.0", frozenset()),
    )
    monkeypatch.setattr(chromium, "check_access_policies", lambda *args: None)
    monkeypatch.setattr(chromium, "chromium_owns_directory", lambda path: False)
    args, _ = chromium.prepare_launch(tmp_path, "standard", True)
    assert f"--{WEBDRIVER_CAPABILITY}" in args


@pytest.mark.skipif(
    os.getenv("MOLTSKIN_TEST_NATIVE_BROWSERS") != "1",
    reason="needs the installed Chromium build",
)
def test_native_build_reports_webdriver_capability():
    _, _, capabilities = probe_capabilities(default_binary())
    assert WEBDRIVER_CAPABILITY in capabilities


@pytest.mark.skipif(
    os.getenv("MOLTSKIN_TEST_NATIVE_BROWSERS") != "1",
    reason="needs the installed Chromium build",
)
def test_navigator_webdriver_stays_false_with_switch():
    binary, _, _ = probe_capabilities(default_binary())
    with sync_playwright() as driver:
        browser = driver.chromium.launch(
            executable_path=str(binary),
            headless=True,
            args=[f"--{WEBDRIVER_CAPABILITY}"],
        )
        try:
            page = browser.new_page()
            page.set_content("<html><body>webdriver probe</body></html>")
            assert page.evaluate("navigator.webdriver") is False
        finally:
            browser.close()


@pytest.mark.skipif(
    os.getenv("MOLTSKIN_TEST_NATIVE_BROWSERS") != "1",
    reason="needs the installed Chromium build",
)
def test_native_runtime_enable_stealth_with_playwright():
    binary, _, capabilities = probe_capabilities(default_binary())
    if RUNTIME_ENABLE_STEALTH_CAPABILITY not in capabilities:
        pytest.skip("installed Chromium binary predates 0010 Runtime.enable stealth patch")

    with sync_playwright() as driver:
        browser = driver.chromium.launch(
            executable_path=str(binary),
            headless=True,
            args=[f"--{WEBDRIVER_CAPABILITY}"],
        )
        try:
            page = browser.new_page()
            console_messages: list[str] = []
            page.on("console", lambda msg: console_messages.append(msg.type))
            page.expose_function("moltskinEcho", lambda text: f"echo:{text}")
            page.set_content("<html><body>runtime enable stealth probe</body></html>")

            result = page.evaluate(
                """async () => {
                  const echo = await window.moltskinEcho('ok');
                  const probes = {};
                  for (const method of ['debug', 'log', 'error']) {
                    let hit = false;
                    const prev = Error.prepareStackTrace;
                    Error.prepareStackTrace = () => {
                      hit = true;
                      return 'CUSTOM_STACK';
                    };
                    const err = new Error('probe-' + method);
                    console[method](err);
                    const hitDuringConsole = hit;
                    const stackVal = err.stack;
                    const hitOnDirectStackRead = hit;
                    Error.prepareStackTrace = prev;
                    probes[method] = { hitDuringConsole, hitOnDirectStackRead, stackVal };
                  }

                  // Rebrowser-style Error subclass prototype `name` getter & own `stack` getter probes:
                  // Normal non-automated Chrome reads `name` exactly once (V8ValueStringBuilder::toString)
                  // and never invokes an own `stack` getter during console.debug/log/error.
                  let stackGetterCount = 0;
                  const stackProbeErr = new Error('stack-getter');
                  Object.defineProperty(stackProbeErr, 'stack', {
                    configurable: false,
                    enumerable: false,
                    get() { stackGetterCount += 1; return ''; },
                  });
                  console.debug(stackProbeErr);

                  let nameGetterCount = 0;
                  class NameProbeError extends Error {
                    get name() {
                      nameGetterCount += 1;
                      return 'NameProbeError';
                    }
                  }
                  console.debug(new NameProbeError('a'));
                  console.log(new NameProbeError('b'));
                  console.error(new NameProbeError('c'));

                  return {
                    webdriver: navigator.webdriver,
                    echo,
                    probes,
                    stackGetterCount,
                    nameGetterCount,
                  };
                }"""
            )
            page.wait_for_timeout(100)
        finally:
            browser.close()

    assert result["webdriver"] is False
    assert result["echo"] == "echo:ok"
    assert len(console_messages) >= 7
    assert result["stackGetterCount"] == 0, result
    assert result["nameGetterCount"] == 3, result  # exactly 1 per console call, zero inspector extras
    for method in ("debug", "log", "error"):
        p = result["probes"][method]
        assert p["hitDuringConsole"] is False, (method, p)
        assert p["hitOnDirectStackRead"] is True, (method, p)
        assert p["stackVal"] == "CUSTOM_STACK", (method, p)
