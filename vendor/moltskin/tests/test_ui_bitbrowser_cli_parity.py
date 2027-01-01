"""Regression tests for UI detail/batch parity, BitBrowser browserFingerPrint mapping,
and CLI/standalone/MCP operational switch forwarding.
"""

from __future__ import annotations

from pathlib import Path
import subprocess

from fastapi.testclient import TestClient
import pytest

from moltskin import cli as moltskin_cli
from moltskin import standalone
from moltskin._chromium import native as chromium_native
from moltskin.services.core import bitbrowser_compat, chromium, db, main, mcp_server, security

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def api(data_dir: Path):
    db.init_db()
    with TestClient(
        main.app,
        base_url="http://127.0.0.1:8765",
        headers={"Authorization": f"Bearer {security.get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client
    bitbrowser_compat.bridge.stop()


def test_bitbrowser_fingerprint_full_create_update_and_installed_kernel_only(api: TestClient, monkeypatch):
    fake_builds = {
        "159.0.8154.113": chromium_native.InstalledBuild(Path("/bin/c159"), "159.0.8154.113", chromium_native.DESKTOP_CAPABILITIES),
        "158.0.8127.88": chromium_native.InstalledBuild(Path("/bin/c158"), "158.0.8127.88", chromium_native.DESKTOP_CAPABILITIES),
    }
    monkeypatch.setattr(chromium_native, "build_catalog", lambda: (fake_builds, "159.0.8154.113", None))

    created = api.post(
        "/api/v1/compat/bitbrowser/browser/update",
        json={
            "name": "BB-Full-FP",
            "browserFingerPrint": {
                "ostype": "Win32",
                "coreVersion": "158",
                "webRTC": "0",
                "webrtcPublicIp": "198.51.100.88",
                "doNotTrack": "1",
                "gpu": "2",
                "hardwareConcurrency": 8,
                "deviceMemory": 8,
                "languages": "en-US,en",
                "timeZone": "America/New_York",
                "canvas": "1",
                "audio": "1",
                "webGL": "0",
                "fonts": "all",
                "position": "allow",
                "lat": 40.7128,
                "lng": -74.0060,
                "openWidth": 1280,
                "openHeight": 720,
            },
        },
    ).raise_for_status().json()
    assert created["success"] is True, created
    pid = created["data"]["id"]
    bfp_out = created["data"]["browserFingerPrint"]
    assert bfp_out["coreVersion"] == "158"
    assert bfp_out["webRTC"] == "0"
    assert bfp_out["webrtcPublicIp"] == "198.51.100.88"
    assert bfp_out["doNotTrack"] == "1"
    assert bfp_out["gpu"] == "2"
    assert bfp_out["languages"] == "en-US"
    assert bfp_out["timeZone"] == "America/New_York"
    assert bfp_out["canvas"] == "1"
    assert bfp_out["audio"] == "1"
    assert bfp_out["fonts"] == "all"
    assert bfp_out["position"] == "allow"

    prof = api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]
    assert prof["chromium_version"] == "158.0.8127.88"
    assert "Chrome/158.0.0.0" in prof["chromium_user_agent"]
    assert prof["webrtc_policy"] == "proxy"
    assert prof["webrtc_public_ip"] == "198.51.100.88"
    assert prof["chromium_do_not_track"] == "on"
    assert prof["chromium_gpu_mode"] == "disabled"
    assert prof["chromium_hardware_concurrency"] == 8
    assert prof["chromium_device_memory"] == 8
    assert prof["browser_language"] == "en-US"
    assert prof["browser_timezone"] == "America/New_York"
    assert prof["chromium_canvas_noise"] is True
    assert prof["chromium_audio_noise"] is True
    assert prof["webgl_debug_info"] == "blocked"
    assert prof["local_fonts"] == "standard"
    assert prof["geolocation"] == "custom"
    assert prof["geolocation_latitude"] == pytest.approx(40.7128)
    assert prof["geolocation_longitude"] == pytest.approx(-74.0060)

    # Uninstalled coreVersion must never fabricate a fake mismatched UA
    unmatched = api.post(
        "/api/v1/compat/bitbrowser/browser/update",
        json={"name": "BB-NoFakeUA", "browserFingerPrint": {"ostype": "Win32", "coreVersion": "134"}},
    ).raise_for_status().json()
    assert unmatched["success"] is True, unmatched
    prof_u = api.get(f"/api/v1/profiles/{unmatched['data']['id']}").raise_for_status().json()["data"]
    assert prof_u["chromium_version"] == ""
    assert "Chrome/134.0.0.0" not in prof_u["chromium_user_agent"]

    # Update switches to forward WebRTC, DNT off, GPU enabled, blocked geo
    updated = api.post(
        "/api/v1/compat/bitbrowser/browser/update",
        json={
            "id": pid,
            "browserFingerPrint": {
                "webRTC": "3",
                "webrtcPublicIp": "",
                "doNotTrack": "0",
                "gpu": "1",
                "position": "disable",
            },
        },
    ).raise_for_status().json()
    assert updated["success"] is True, updated
    prof2 = api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]
    assert prof2["webrtc_policy"] == "forward"
    assert prof2["webrtc_public_ip"] == ""
    assert prof2["chromium_do_not_track"] == "off"
    assert prof2["chromium_gpu_mode"] == "enabled"
    assert prof2["geolocation"] == "blocked"
    assert updated["data"]["browserFingerPrint"]["webRTC"] == "3"
    assert updated["data"]["browserFingerPrint"]["doNotTrack"] == "0"
    assert updated["data"]["browserFingerPrint"]["gpu"] == "1"
    assert updated["data"]["browserFingerPrint"]["position"] == "disable"


def test_bitbrowser_rejected_fingerprint_update_creates_no_orphan_proxy(api: TestClient):
    created = api.post("/api/v1/compat/bitbrowser/browser/update", json={"name": "BB-Atomic"}).raise_for_status().json()
    pid = created["data"]["id"]

    # 1. Invalid webRTC enum rejects before proxy write
    bad_enum = api.post(
        "/api/v1/compat/bitbrowser/browser/update",
        json={
            "id": pid,
            "remark": "should-not-commit",
            "proxyType": "socks5",
            "host": "198.51.100.55",
            "port": 1080,
            "browserFingerPrint": {"webRTC": "99"},
        },
    ).raise_for_status().json()
    assert bad_enum["success"] is False

    # 2. Cross-OS incompatible UA on update rejects before proxy write
    prof = api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]
    wrong_ua = (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36"
        if prof["chromium_platform"].startswith("macos")
        else "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36"
    )
    bad_compat = api.post(
        "/api/v1/compat/bitbrowser/browser/update",
        json={
            "id": pid,
            "remark": "should-not-commit",
            "proxyType": "socks5",
            "host": "198.51.100.55",
            "port": 1080,
            "browserFingerPrint": {"userAgent": wrong_ua},
        },
    ).raise_for_status().json()
    assert bad_compat["success"] is False

    with db.session() as conn:
        row = conn.execute("SELECT remark, proxy_id FROM profiles WHERE id=?", (pid,)).fetchone()
        assert row["remark"] == ""
        assert row["proxy_id"] is None
        assert conn.execute("SELECT COUNT(*) FROM proxies WHERE host='198.51.100.55'").fetchone()[0] == 0


def test_panel_batch_modal_and_detail_webrtc_dnt_gpu_labels():
    from moltskin.services.core import web_templates

    html = web_templates.render_index_html()
    for elem_id in ("bWebrtcPublicIpWrap", "bWebrtcPublicIp", "bDoNotTrack", "bGpuMode"):
        assert f'id="{elem_id}"' in html

    batch_js = (ROOT / "web" / "js" / "profiles-batch.js").read_text(encoding="utf-8")
    assert "Do Not Track (DNT)" in batch_js
    assert "GPU 硬件加速" in batch_js

    # Execute actual JS webrtcProtectionLabel / doNotTrackLabel / gpuModeLabel in Node
    script = """
const fs = require("fs");
const src = fs.readFileSync(process.argv[1], "utf8");
const start = src.indexOf("function webrtcProtectionLabel(p)");
const end = src.indexOf("let detailId = null;");
eval(src.slice(start, end));
const assert = require("assert");
assert.ok(webrtcProtectionLabel({ webrtc_policy: "forward", proxy: { exit_ip: "1.2.3.4" } }).includes("转发模式"));
assert.ok(webrtcProtectionLabel({ webrtc_policy: "local", proxy: { exit_ip: "1.2.3.4" } }).includes("本地真实接口"));
assert.ok(webrtcProtectionLabel({ webrtc_policy: "disabled" }).includes("禁用非代理 UDP"));
assert.ok(webrtcProtectionLabel({ webrtc_policy: "proxy", webrtc_public_ip: "198.51.100.7" }).includes("198.51.100.7"));
assert.strictEqual(doNotTrackLabel({ chromium_do_not_track: "on" }), "开启（发送 DNT: 1）");
assert.strictEqual(gpuModeLabel({ chromium_gpu_mode: "disabled" }), "关闭硬件加速");
console.log("JS_LABEL_PARITY_OK");
"""
    proc = subprocess.run(
        ["node", "-e", script, str(ROOT / "web" / "js" / "profiles-batch.js")],
        check=True,
        capture_output=True,
        text=True,
    )
    assert "JS_LABEL_PARITY_OK" in proc.stdout


def test_cli_and_standalone_forward_webrtc_dnt_gpu_switches(tmp_path: Path, monkeypatch):
    captured_cli: dict = {}

    class _FakeBrowser:
        pid = 12345
        cdp_url = "http://127.0.0.1:9222"
        ws_url = "ws://127.0.0.1:9222/devtools/browser/fake"
        profile_dir = tmp_path
        chromium_version = "159.0.8154.113"
        capabilities = frozenset()

        def is_running(self):
            return False

        def close(self):
            pass

    def _fake_launch(**kwargs):
        captured_cli.update(kwargs)
        return _FakeBrowser()

    monkeypatch.setattr(moltskin_cli, "launch_browser", _fake_launch)
    rc = moltskin_cli.main([
        "launch",
        "--webrtc-policy", "proxy",
        "--webrtc-public-ip", "198.51.100.9",
        "--do-not-track", "on",
        "--gpu-mode", "disabled",
        "--no-install",
        "--json",
    ])
    assert rc == 0
    assert captured_cli["webrtc_policy"] == "proxy"
    assert captured_cli["webrtc_public_ip"] == "198.51.100.9"
    assert captured_cli["do_not_track"] == "on"
    assert captured_cli["gpu_mode"] == "disabled"

    # Also verify standalone.launch_browser passes them cleanly into chromium.prepare_launch
    captured_prep: dict = {}
    monkeypatch.setattr(
        standalone,
        "ensure_kernel",
        lambda **_: chromium_native.InstalledBuild(Path("/bin/echo"), "159.0.8154.113", chromium_native.DESKTOP_CAPABILITIES),
    )

    def _fake_prepare(profile_dir, **kwargs):
        captured_prep.update(kwargs)
        raise RuntimeError("stop-after-prepare")

    monkeypatch.setattr(chromium, "prepare_launch", _fake_prepare)
    with pytest.raises(RuntimeError, match="stop-after-prepare"):
        standalone.launch_browser(
            profile=tmp_path / "pf_cli",
            webrtc_policy="forward",
            webrtc_public_ip="",
            do_not_track="off",
            gpu_mode="disabled",
            auto_install=False,
        )
    assert captured_prep["webrtc_policy"] == "forward"
    assert captured_prep["do_not_track"] == "off"
    assert captured_prep["gpu_mode"] == "disabled"


def test_mcp_profile_tools_forward_new_operational_switches(monkeypatch):
    calls: list[tuple[str, str, dict | None]] = []

    def _fake_request(method: str, path: str, *, json: dict | None = None, **kwargs):
        calls.append((method, path, json))
        if path == "/chromium/fingerprint-preset":
            return {
                "chromium_platform": "windows:15.0.0:x86_64",
                "chromium_webgl": "NVIDIA RTX 4060|ANGLE (NVIDIA)",
                "chromium_screen": "1920x1080x24@1",
                "browser_window_size": "1440x900",
                "chromium_hardware_concurrency": 8,
                "chromium_device_memory": 8,
                "geolocation": "auto",
                "ua_version_matched_kernel": True,
                "matched_chromium_version": "158.0.8127.88",
                "chromium_user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0 Safari/537.36",
            }
        return {"id": "pf_mcp_test", **(json or {})}

    monkeypatch.setattr(mcp_server, "_request", _fake_request)

    created = mcp_server.create_profile(
        name="MCP-Ops",
        ua_versions=["158"],
        webrtc_policy="proxy",
        webrtc_public_ip="198.51.100.77",
        chromium_do_not_track="on",
        chromium_gpu_mode="disabled",
    )
    assert created["chromium_version"] == "158.0.8127.88"
    assert created["webrtc_policy"] == "proxy"
    assert created["webrtc_public_ip"] == "198.51.100.77"
    assert created["chromium_do_not_track"] == "on"
    assert created["chromium_gpu_mode"] == "disabled"

    updated = mcp_server.update_profile(
        "pf_mcp_test",
        webrtc_policy="forward",
        chromium_do_not_track="off",
        chromium_gpu_mode="enabled",
    )
    assert updated["webrtc_policy"] == "forward"
    assert updated["chromium_do_not_track"] == "off"
    assert updated["chromium_gpu_mode"] == "enabled"

    mcp_server.reset_fingerprint("pf_mcp_test", os_family="windows", ua_versions=["158", "159"])
    assert calls[-1] == ("POST", "/profiles/pf_mcp_test/randomize-chromium", {"os_family": "windows", "ua_versions": ["158", "159"]})
