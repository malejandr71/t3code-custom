"""Systemic regression tests for Issues #122, #129, #131, #135, #137, #138, #139, #140 & structural invariants."""

from __future__ import annotations

import gc
import http.server
import re
import socketserver
import threading
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from moltskin import cli, standalone
from moltskin._chromium import native as chromium_native
from moltskin.services.core import chromium, chromium_presets, config, social_accounts, sync_storage

REPO_ROOT = Path(__file__).resolve().parents[1]


# ---------------------------------------------------------------------------
# Issue #131: Cloudflare R2 / WebDAV weak-ETag gzip downgrade prevention
# ---------------------------------------------------------------------------


def test_s3_and_webdav_clients_request_identity_encoding():
    with sync_storage.S3SigV4Storage(
        endpoint="https://example.r2.cloudflarestorage.com",
        bucket="team-sync",
        access_key="ak",
        secret_key="sk",
    ) as s3:
        assert s3._client.headers.get("accept-encoding") == "identity"

    with sync_storage.WebDAVStorage("https://dav.example.test") as dav:
        assert dav._client.headers.get("accept-encoding") == "identity"


def test_s3_r2_json_lock_roundtrip_receives_strong_etag_with_identity():
    """Simulate Cloudflare R2: gzip responses downgrade JSON ETag to W/\"...\", identity keeps strong ETag."""
    objects: dict[str, tuple[bytes, str]] = {}
    seen_accept_encodings: list[str] = []
    etag_counter = [0]

    class _MockR2Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def _key(self) -> str:
            return self.path.split("?", 1)[0].lstrip("/")

        def do_PUT(self):
            length = int(self.headers.get("Content-Length") or "0")
            body = self.rfile.read(length) if length else b""
            key = self._key()
            inm = self.headers.get("If-None-Match")
            im = self.headers.get("If-Match")
            if inm == "*" and key in objects:
                self.send_response(412)
                self.end_headers()
                return
            if im is not None:
                if key not in objects or objects[key][1] != im:
                    self.send_response(412)
                    self.end_headers()
                    return
            etag_counter[0] += 1
            etag = f'"r2-strong-{etag_counter[0]}"'
            objects[key] = (body, etag)
            self.send_response(200)
            self.send_header("ETag", etag)
            self.end_headers()

        def do_GET(self):
            ae = (self.headers.get("Accept-Encoding") or "").lower()
            seen_accept_encodings.append(ae)
            key = self._key()
            if key not in objects:
                self.send_response(404)
                self.end_headers()
                return
            body, etag = objects[key]
            # Emulate Cloudflare R2 edge compression downgrading ETag when gzip is accepted.
            if "gzip" in ae:
                etag = f"W/{etag}"
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("ETag", etag)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_DELETE(self):
            key = self._key()
            im = self.headers.get("If-Match")
            if im is not None and (key not in objects or objects[key][1] != im):
                self.send_response(412)
                self.end_headers()
                return
            objects.pop(key, None)
            self.send_response(204)
            self.end_headers()

    class _Server(socketserver.ThreadingTCPServer):
        allow_reuse_address = True

    srv = _Server(("127.0.0.1", 0), _MockR2Handler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    try:
        with sync_storage.S3SigV4Storage(
            endpoint=f"http://127.0.0.1:{port}",
            bucket="my-bucket",
            access_key="ak",
            secret_key="sk",
            region="auto",
            path_style=True,
        ) as s3:
            s3.check_conditions(refresh=True)
            lock_key = "locks/pf_demo.lock"
            assert s3.compare_and_swap(lock_key, sync_storage.Snapshot(None), b'{"holder":"a"}', content_type="application/json")
            snap = s3.read_versioned(lock_key)
            assert snap.strong_etag().startswith('"r2-strong-')
            assert s3.compare_and_swap(lock_key, snap, None, content_type="application/json")
            assert s3.read_versioned(lock_key).data is None
        assert seen_accept_encodings and all(ae == "identity" for ae in seen_accept_encodings)
    finally:
        srv.shutdown()
        srv.server_close()


# ---------------------------------------------------------------------------
# Issue #139: _profile_autofill_lock preserves exclusion past 512 profiles & bounds memory
# ---------------------------------------------------------------------------


def test_autofill_lock_preserves_exclusion_past_512_profiles_and_reclaims(tmp_path):
    held_dir = str(tmp_path / "pf_held")
    held_lock = social_accounts._profile_autofill_lock(held_dir)
    assert held_lock.acquire(blocking=False)
    try:
        # Exercise 600 distinct other profiles (previously triggered dict.clear() at >512).
        for idx in range(600):
            other = social_accounts._profile_autofill_lock(str(tmp_path / f"pf_other_{idx}"))
            with other:
                pass
            del other

        same_lock = social_accounts._profile_autofill_lock(held_dir)
        assert same_lock is held_lock

        # A contending thread must be blocked by the same lock instance.
        acquired_by_peer: list[bool] = []

        def _try_acquire():
            peer_lock = social_accounts._profile_autofill_lock(held_dir)
            got = peer_lock.acquire(blocking=False)
            acquired_by_peer.append(got)
            if got:
                peer_lock.release()

        t = threading.Thread(target=_try_acquire)
        t.start()
        t.join(timeout=5.0)
        assert acquired_by_peer == [False]
    finally:
        held_lock.release()

    del held_lock, same_lock
    gc.collect()
    assert len(social_accounts._AUTOFILL_LOCKS) == 0


# ---------------------------------------------------------------------------
# Issue #137: validate_startup_urls allows exact about:blank while keeping unsafe schemes blocked
# ---------------------------------------------------------------------------


def test_validate_startup_urls_allows_about_blank_and_blocks_unsafe_schemes():
    assert config.validate_startup_urls(["about:blank", "ABOUT:BLANK", "https://example.com"]) == [
        "about:blank",
        "about:blank",
        "https://example.com",
    ]
    for bad in (
        "javascript:alert(1)",
        "file:///etc/passwd",
        "data:text/html,<h1>x</h1>",
        "chrome://settings",
        "about:srcdoc",
        "about:crash",
        "--headless",
    ):
        with pytest.raises(ValueError):
            config.validate_startup_urls([bad])


# ---------------------------------------------------------------------------
# Issue #138: Low-spec host auto-caps sampled hardwareConcurrency / deviceMemory
# ---------------------------------------------------------------------------


def test_low_spec_host_caps_auto_sampled_presets_and_cross_os_fallback(tmp_path, monkeypatch):
    monkeypatch.setattr(chromium_presets, "_host_hardware_capacity", lambda: (2, 4.0))

    for i in range(40):
        win = chromium_presets.generate_chromium_preset("windows", seed=91000 + i)
        assert win["chromium_hardware_concurrency"] <= 4
        assert win["chromium_device_memory"] <= 4
        assert win["host_hardware_capped"] is True

    for i in range(15):
        mac = chromium_presets.generate_chromium_preset("macos", seed=92000 + i)
        assert mac["chromium_hardware_concurrency"] == 8
        assert mac["host_hardware_capped"] is True

    # Cross-OS fallback in chromium.prepare_launch respects low-spec cap when unspecified,
    # while still honoring explicit user overrides.
    fake_bin = tmp_path / "chromium"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_build = chromium_native.InstalledBuild(
        binary=fake_bin,
        version="159.0.8154.113",
        capabilities=chromium_native.DESKTOP_CAPABILITIES,
    )
    monkeypatch.setattr(chromium, "resolve_build", lambda _v="": fake_build)
    monkeypatch.setattr(chromium, "_host_platform_family", lambda: "linux")
    monkeypatch.setattr(chromium, "_linux_has_gpu_render_node", lambda: True)

    pdir = tmp_path / "pf_low_spec"
    pdir.mkdir()
    auto_args, _ = chromium.prepare_launch(
        pdir,
        "restricted",
        True,
        chromium_platform="windows:15.0.0:x86_64",
    )
    assert "--moltskin-hardware-concurrency=4" in auto_args
    assert "--moltskin-device-memory=4" in auto_args

    explicit_args, _ = chromium.prepare_launch(
        pdir,
        "restricted",
        True,
        chromium_platform="windows:15.0.0:x86_64",
        hardware_concurrency=12,
        device_memory=8,
    )
    assert "--moltskin-hardware-concurrency=12" in explicit_args
    assert "--moltskin-device-memory=8" in explicit_args


def test_normal_host_is_not_hardware_capped(monkeypatch):
    monkeypatch.setattr(chromium_presets, "_host_hardware_capacity", lambda: (16, 32.0))
    cores_seen = {
        chromium_presets.generate_chromium_preset("windows", seed=93000 + i)["chromium_hardware_concurrency"]
        for i in range(50)
    }
    assert max(cores_seen) >= 12


# ---------------------------------------------------------------------------
# Issue #135: Headless/no-GPU Linux host auto-enables SwiftShader to prevent WebGL=null
# ---------------------------------------------------------------------------


def test_linux_no_gpu_enables_swiftshader_with_opt_out(tmp_path, monkeypatch):
    fake_bin = tmp_path / "chromium"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_build = chromium_native.InstalledBuild(
        binary=fake_bin,
        version="159.0.8154.113",
        capabilities=chromium_native.DESKTOP_CAPABILITIES,
    )
    monkeypatch.setattr(chromium, "resolve_build", lambda _v="": fake_build)
    monkeypatch.setattr(chromium, "_host_platform_family", lambda: "linux")
    monkeypatch.delenv("MOLTSKIN_DISABLE_SWIFTSHADER", raising=False)

    pdir = tmp_path / "pf_linux_nogpu"
    pdir.mkdir()

    monkeypatch.setattr(chromium, "_linux_has_gpu_render_node", lambda: False)
    args_nogpu, _ = chromium.prepare_launch(pdir, "restricted", True, chromium_platform="windows:15.0.0:x86_64")
    assert "--enable-unsafe-swiftshader" in args_nogpu

    monkeypatch.setattr(chromium, "_linux_has_gpu_render_node", lambda: True)
    args_gpu, _ = chromium.prepare_launch(pdir, "restricted", True, chromium_platform="windows:15.0.0:x86_64")
    assert "--enable-unsafe-swiftshader" not in args_gpu

    monkeypatch.setattr(chromium, "_linux_has_gpu_render_node", lambda: False)
    monkeypatch.setenv("MOLTSKIN_DISABLE_SWIFTSHADER", "1")
    args_optout, _ = chromium.prepare_launch(pdir, "restricted", True, chromium_platform="windows:15.0.0:x86_64")
    assert "--enable-unsafe-swiftshader" not in args_optout


# ---------------------------------------------------------------------------
# Systemic bypass parity: standalone default local_fonts & CLI mcp --toolset safe
# ---------------------------------------------------------------------------


def test_standalone_defaults_to_restricted_fonts_and_cli_mcp_defaults_to_safe(data_dir, tmp_path, monkeypatch):
    fake_bin = tmp_path / "chromium-bin"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_build = chromium_native.InstalledBuild(
        binary=fake_bin,
        version="159.0.8154.113",
        capabilities=chromium_native.DESKTOP_CAPABILITIES,
    )
    monkeypatch.setattr(standalone, "ensure_kernel", lambda **_kw: fake_build)
    monkeypatch.setattr(standalone.chromium, "resolve_build", lambda _v="": fake_build)
    monkeypatch.setattr(standalone.chromium.macos_bundle, "ensure_browser_app_branded", lambda _b: None)

    captured_cmd: list[str] = []
    fake_proc = MagicMock()
    fake_proc.pid = 51515
    fake_proc.poll.return_value = None

    def _fake_popen(args, **_kw):
        captured_cmd.extend(args)
        udd = next(a.split("=", 1)[1] for a in args if a.startswith("--user-data-dir="))
        (Path(udd) / "DevToolsActivePort").write_text("54322\n/devtools/browser/test\n", encoding="utf-8")
        return fake_proc

    with monkeypatch.context() as mp:
        mp.setattr(standalone.subprocess, "Popen", _fake_popen)
        with standalone.launch_browser(
            profile="parity-check",
            headless=True,
            startup_urls=("about:blank",),
            auto_install=False,
        ):
            assert "--moltskin-disable-local-font-access" in captured_cmd
            assert "about:blank" in captured_cmd

    captured_mcp_argv: list[str] = []
    import moltskin.services.core.mcp_server as mcp_mod

    monkeypatch.setattr(mcp_mod, "main", lambda argv: captured_mcp_argv.extend(argv))
    assert cli.main(["mcp"]) == 0
    assert captured_mcp_argv[captured_mcp_argv.index("--toolset") + 1] == "safe"


# ---------------------------------------------------------------------------
# Structural C++ patch invariants (prevent whack-a-mole regressions across v119+)
# ---------------------------------------------------------------------------


def _extract_patch_array(patch_text: str, array_name: str) -> set[str]:
    m = re.search(
        rf"{re.escape(array_name)}\s*=\s*\{{\{{(.*?)\}}\}};",
        patch_text,
        re.DOTALL,
    )
    assert m is not None, f"Could not locate {array_name} in 0006 patch"
    return {s.lower() for s in re.findall(r'"([^"]+)"', m.group(1))}


def test_cpp_patch_0006_generic_font_mappings_are_100_percent_in_allowlists():
    patch_0006 = (REPO_ROOT / "chromium/patches/0006-fonts-filter.patch").read_text(encoding="utf-8")
    allowlists = {
        "kWindows": _extract_patch_array(patch_0006, "kWindowsCoreAllowed"),
        "kMacos": _extract_patch_array(patch_0006, "kMacosCoreAllowed"),
        "kLinux": _extract_patch_array(patch_0006, "kLinuxCoreAllowed"),
        "kAndroid": _extract_patch_array(patch_0006, "kAndroidCoreAllowed"),
        "kIos": _extract_patch_array(patch_0006, "kIosCoreAllowed"),
    }

    # Verify localized JP/KR support and cross-OS system-ui guard exist in 0006.
    for token in ("ヒラギノ角ゴシック", "游ゴシック", "メイリオ", "맑은 고딕", "애플 sd 산돌고딕 neo", "IsMoltskinCrossOsFontProfile"):
        assert token in patch_0006, f"Missing {token!r} in 0006-fonts-filter.patch"

    # Extract css_font_selector.cc section and verify every profile's mapped fonts exist in its allowlist.
    sel_start = patch_0006.index("diff --git a/third_party/blink/renderer/core/css/css_font_selector.cc")
    sel_end = patch_0006.index("diff --git ", sel_start + 10)
    sel_block = patch_0006[sel_start:sel_end]

    # Parse every `if/else if (profile == MoltskinFontProfile::kXxx)` branch and its quoted font literals.
    branch_re = re.compile(
        r"profile == MoltskinFontProfile::(k(?:Windows|Macos|Linux|Android|Ios))"
        r"(?:\s*\|\|\s*profile == MoltskinFontProfile::(k(?:Windows|Macos|Linux|Android|Ios)))?\)\s*\{([^}]*)\}",
        re.DOTALL,
    )
    branches_checked = 0
    for m in branch_re.finditer(sel_block):
        profiles = [p for p in (m.group(1), m.group(2)) if p]
        fonts = [f.lower() for f in re.findall(r'(?:primary|secondary|tertiary)\s*=\s*"([^"]+)"', m.group(3))]
        assert fonts, f"Empty font mapping in branch for {profiles}"
        for prof in profiles:
            for font in fonts:
                assert font in allowlists[prof], (
                    f"CSSFontSelector maps {font!r} for {prof}, which is MISSING from {prof}CoreAllowed!"
                )
        branches_checked += 1
    assert branches_checked >= 15


def test_cpp_v119_systemic_patch_guards_present():
    v8_patch = (REPO_ROOT / "chromium/patches/v8/0001-v8-inspector-suppress-console-preview.patch").read_text(encoding="utf-8")
    assert "SetCaptureStackTraceForUncaughtExceptions(false)" in v8_patch
    assert "captureStackTrace" in v8_patch

    p0005 = (REPO_ROOT / "chromium/patches/0005-webgl-and-webgpu-fingerprint.patch").read_text(encoding="utf-8")
    assert "BuildDynamicMetalMsl" in p0005
    assert "BuildDynamicAngleGlsl" in p0005
    assert "options.flip_y = !framebuffer;" in p0005
    assert "halo_storage" in p0005

    p0007 = (REPO_ROOT / "chromium/patches/0007-webrtc-geolocation-and-network.patch").read_text(encoding="utf-8")
    assert "local->related_address = std::nullopt;" in p0007
    assert "local->related_port = std::nullopt;" in p0007
    assert '"raddr"' in p0007

    p0008 = (REPO_ROOT / "chromium/patches/0008-navigator-screen-platform-and-mobile.patch").read_text(encoding="utf-8")
    assert "ApplyMoltskinScreenInfos" in p0008
    assert "screen_details.cc" in p0008
    assert "screen_info->is_extended = false;" in p0008
    assert "ScreenOrientation::angle" in p0008
