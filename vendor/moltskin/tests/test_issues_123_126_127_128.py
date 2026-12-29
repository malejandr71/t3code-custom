"""Regression & E2E tests for GitHub Issues #123, #126, #127, and #128."""

from __future__ import annotations

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import threading
import urllib.error
import urllib.request

from fastapi.testclient import TestClient
import httpx
import pytest

from chromium.native import PORT_SCAN_PROTECTION_CAPABILITY, default_binary, probe_capabilities
from moltskin.services.core import (
    adspower_compat,
    ai_web_ops,
    backup,
    chromium,
    config,
    cookies as cookie_store,
    db,
    email_oauth,
    main,
    profile_defaults,
    proxy_checker,
    secret_store,
    security,
    translator,
)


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
    translator.stop_translate_gateway()
    adspower_compat.bridge.stop()


# ---------------------------------------------------------------------------
# Issue #126: rotate_master_key atomically re-encrypts profile .enc cookies
# ---------------------------------------------------------------------------


def test_issue_126_rotate_master_key_reencrypts_all_profile_cookie_files_and_guards_active_sessions(
    api: TestClient,
    monkeypatch,
):
    monkeypatch.setenv("MOLTSKIN_KEY_BACKEND", "file")

    # 1. Create active + trashed profiles with portable, pending, and quarantined .enc cookie stores
    p1 = api.post("/api/v1/profiles", json={"name": "CookieRot-126-A"}).raise_for_status().json()["data"]["id"]
    p2 = api.post("/api/v1/profiles", json={"name": "CookieRot-126-Trash"}).raise_for_status().json()["data"]["id"]

    # Also store an encrypted proxy password and an encrypted email_oauth_enc blob in SQLite
    px = api.post(
        "/api/v1/proxies",
        json={
            "name": "Px-126",
            "protocol": "socks5",
            "host": "198.51.100.126",
            "port": 1080,
            "username": "u126",
            "password": "super-secret-proxy-password-126",
        },
    ).raise_for_status().json()["data"]["id"]

    oauth_blob = email_oauth.encrypt_config(
        {
            "provider": email_oauth.PROVIDER_MICROSOFT_GRAPH,
            "tenant": "consumers",
            "email": "test126@outlook.com",
            "email_password": "mail-pw-126",
            "refresh_token": "M.R3_BAY.refresh_secret_126",
            "client_id": "9e5f94bc-e8a4-4e73-b8be-63364c29d753",
            "recovery_email": "rec126@example.com",
        }
    )
    with db.session() as conn:
        conn.execute("UPDATE profiles SET email_oauth_enc=? WHERE id=?", (oauth_blob, p1))

    p1_dir = config.PROFILES_DIR / p1
    p2_dir = config.PROFILES_DIR / p2

    sample_cookies_p1 = [
        {
            "name": "session_token",
            "value": "secret_p1_portable_and_pending_value",
            "domain": ".example.com",
            "path": "/",
            "expires": 1999999999,
            "secure": True,
            "httpOnly": True,
            "sameSite": "lax",
        },
        {
            "name": "bad_cookie_to_quarantine",
            "value": "secret_p1_quarantined_value",
            "domain": ".sub.example.com",
            "path": "/",
            "expires": 1999999999,
            "secure": True,
            "httpOnly": False,
            "sameSite": "none",
        },
    ]
    sample_cookies_p2 = [
        {
            "name": "trash_auth",
            "value": "secret_p2_trashed_cookie_value",
            "domain": ".github.com",
            "path": "/",
            "expires": 1999999999,
            "secure": True,
            "httpOnly": True,
            "sameSite": "strict",
        }
    ]
    cookie_store.write_chromium_cookies(p1_dir, [sample_cookies_p1[0]], mode="replace")
    cookie_store.save_pending_session_cookies(p1_dir, sample_cookies_p1)
    cookie_store.quarantine_pending_cookies(p1_dir, keys=[(".sub.example.com", "/", "bad_cookie_to_quarantine")])
    cookie_store.write_chromium_cookies(p2_dir, sample_cookies_p2, mode="replace")

    # Move p2 to trash so trashed profile cookie snapshots are also tested
    api.delete(f"/api/v1/profiles/{p2}").raise_for_status()

    portable_p1 = p1_dir / cookie_store.CHROMIUM_PORTABLE_FILENAME
    pending_p1 = p1_dir / cookie_store.PENDING_SESSION_FILENAME
    quarantined_p1 = p1_dir / cookie_store.QUARANTINED_COOKIES_FILENAME
    portable_p2 = p2_dir / cookie_store.CHROMIUM_PORTABLE_FILENAME
    pending_p2 = p2_dir / cookie_store.PENDING_SESSION_FILENAME

    for f in (portable_p1, pending_p1, quarantined_p1, portable_p2, pending_p2):
        assert f.is_file(), f"Expected encrypted cookie file {f}"

    old_key = secret_store.key_path().read_bytes().strip()
    old_ciphertexts = {f: f.read_text(encoding="utf-8").strip() for f in (portable_p1, pending_p1, quarantined_p1, portable_p2, pending_p2)}

    # 2. Active running session MUST block key rotation with HTTP 409
    now_iso = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO sessions(id, profile_id, state, pid, started_at) VALUES ('ss_126live01', ?, 'running', 99999, ?)",
            (p1, now_iso),
        )
    r_conflict = api.post("/api/v1/security/rotate-key")
    assert r_conflict.status_code == 409
    assert r_conflict.json()["error"]["code"] == "KEY_ROTATION_FAILED"
    assert secret_store.key_path().read_bytes().strip() == old_key

    with db.session() as conn:
        conn.execute("UPDATE sessions SET state='stopped', ended_at=? WHERE id='ss_126live01'", (now_iso,))

    # 3. Simulated mid-SQLite failure rolls back cleanly without corrupting .enc files or leaving temp files
    with monkeypatch.context() as mp:
        mp.setattr(backup, "_migrate_all_secrets", lambda *a, **kw: (_ for _ in ()).throw(RuntimeError("abort-mid-rotate")))
        with pytest.raises(RuntimeError, match="abort-mid-rotate"):
            secret_store.rotate_master_key()
    assert secret_store.key_path().read_bytes().strip() == old_key
    for f, old_ct in old_ciphertexts.items():
        assert f.read_text(encoding="utf-8").strip() == old_ct
        assert not f.with_name(f.name + ".rotate-tmp").exists()
        assert not f.with_name(f.name + ".pre-rotate.bak").exists()

    # 4. Execute real master key rotation via API
    rot_res = api.post("/api/v1/security/rotate-key").raise_for_status().json()["data"]
    assert rot_res["rotated"] is True
    assert rot_res["cookie_files_rotated"] == 5

    new_key = secret_store.key_path().read_bytes().strip()
    assert new_key != old_key

    # Every .enc file on disk was atomically re-encrypted under new_key (old ciphertext != new ciphertext)
    for f, old_ct in old_ciphertexts.items():
        new_ct = f.read_text(encoding="utf-8").strip()
        assert new_ct != old_ct
        assert secret_store.is_encrypted(new_ct)
        assert not f.with_name(f.name + ".rotate-tmp").exists()
        assert not f.with_name(f.name + ".pre-rotate.bak").exists()
        with pytest.raises(ValueError):
            secret_store.decrypt(old_ct, key=new_key)

    # Strict cookie readers & OAuth/proxy readers all succeed with zero CookieSnapshotError / CookieQueueError!
    strict_portable_p1 = cookie_store.read_chromium_cookies(p1_dir, strict=True)
    assert any(c["name"] == "session_token" and c["value"] == "secret_p1_portable_and_pending_value" for c in strict_portable_p1)

    strict_pending_p1 = cookie_store.read_pending_session_cookies(p1_dir, strict=True)
    assert len(strict_pending_p1) == 1
    assert strict_pending_p1[0]["value"] == "secret_p1_portable_and_pending_value"

    strict_quarantined_p1 = cookie_store.read_quarantined_cookies(p1_dir, strict=True)
    assert len(strict_quarantined_p1) == 1
    assert strict_quarantined_p1[0]["cookie"]["value"] == "secret_p1_quarantined_value"

    strict_portable_p2 = cookie_store.read_chromium_cookies(p2_dir, strict=True)
    assert len(strict_portable_p2) == 1
    assert strict_portable_p2[0]["value"] == "secret_p2_trashed_cookie_value"
    assert len(cookie_store.read_pending_session_cookies(p2_dir, strict=True)) == 1

    loaded_oauth = email_oauth.load_profile_oauth(p1)
    assert loaded_oauth is not None
    assert loaded_oauth["refresh_token"] == "M.R3_BAY.refresh_secret_126"

    with db.session() as conn:
        px_pw = conn.execute("SELECT password FROM proxies WHERE id=?", (px,)).fetchone()["password"]
    assert secret_store.decrypt(px_pw) == "super-secret-proxy-password-126"


def test_issue_126_cookie_only_installation_recovers_interrupted_phase3_rotation(
    data_dir: Path,
    monkeypatch,
):
    """Even when SQLite has zero encrypted rows, recover_interrupted_rotation() promotes pending key using .enc cookies."""
    monkeypatch.setenv("MOLTSKIN_KEY_BACKEND", "file")
    db.init_db()
    p_dir = config.PROFILES_DIR / "pf_cookie_only_126"
    cookie_store.save_portable_chromium_cookies(
        p_dir,
        [{"name": "sid", "value": "cookie_only_secret", "domain": ".example.org", "path": "/"}],
    )
    old_key = secret_store.key_path().read_bytes().strip()

    with monkeypatch.context() as mp:
        mp.setattr(
            secret_store,
            "_persist_master_key",
            lambda *_a, **_kw: (_ for _ in ()).throw(BaseException("crash-before-phase3")),
        )
        with pytest.raises(BaseException, match="crash-before-phase3"):
            secret_store.rotate_master_key()

    assert secret_store.key_path().read_bytes().strip() == old_key
    assert secret_store.pending_key_path().is_file()

    assert secret_store.recover_interrupted_rotation() is True
    assert secret_store.key_path().read_bytes().strip() != old_key
    assert not secret_store.pending_key_path().exists()
    recovered = cookie_store.read_chromium_cookies(p_dir, strict=True)
    assert len(recovered) == 1 and recovered[0]["value"] == "cookie_only_secret"


# ---------------------------------------------------------------------------
# Issues #127 & #123: Isolated translate gateway, 8765 CORP/Sec-Fetch-Site & proxy token
# ---------------------------------------------------------------------------


def test_issue_127_and_123_isolated_gateway_port_scan_shield_and_baked_profile_proxy_token(
    api: TestClient,
    tmp_path: Path,
    monkeypatch,
):
    # 1. Dedicated translate gateway runs on an ephemeral port != config.PORT (8765)
    gw_port = translator.ensure_translate_gateway()
    assert 1024 <= gw_port <= 65535
    assert gw_port != config.PORT

    # 2. chromium.prepare_launch ONLY allowlists gw_port (NEVER 8765 / config.PORT)
    fake_bin = tmp_path / "Chromium"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_bin.chmod(0o755)
    monkeypatch.setattr(
        chromium,
        "resolve_build",
        lambda _v="": (fake_bin, "159.0.8154.113", frozenset({PORT_SCAN_PROTECTION_CAPABILITY})),
    )
    monkeypatch.setattr(chromium, "chromium_owns_directory", lambda _p: False)
    monkeypatch.setattr(chromium, "_host_platform_family", lambda: "linux")

    args_gw, _ = chromium.prepare_launch(
        tmp_path / "pf_gw",
        "standard",
        True,
        port_scan_protection=True,
        native_translate_enabled=True,
        native_translate_script_url=translator.native_translate_script_url(port=gw_port, profile_id="pf_gw"),
        native_translate_security_origin=translator.native_translate_security_origin(port=gw_port),
    )
    assert f"--moltskin-port-scan-protection={gw_port}" in args_gw
    assert str(config.PORT) not in next(a for a in args_gw if a.startswith("--moltskin-port-scan-protection="))

    # Even if someone accidentally passed config.PORT as native_translate_security_origin, 8765 is NEVER allowlisted
    args_panel_guard, _ = chromium.prepare_launch(
        tmp_path / "pf_guard",
        "standard",
        True,
        port_scan_protection=True,
        native_translate_enabled=True,
        native_translate_script_url=f"http://127.0.0.1:{config.PORT}/api/v1/native-translate/element.js?tk=mtr_x",
        native_translate_security_origin=f"http://127.0.0.1:{config.PORT}/",
    )
    assert "--moltskin-port-scan-protection=1" in args_panel_guard

    # 3. Port 8765 blocks cross-site no-Origin probes (<img src>, <script src>, <iframe>) & sets CORP: same-origin
    raw = TestClient(main.app)
    for probe_path in ("/logo.png", "/favicon.ico", "/i18n.js", "/", "/api/v1/health"):
        r_cross = raw.get(probe_path, headers={"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors"})
        assert r_cross.status_code == 403, f"Expected 403 for cross-site {probe_path}"
        assert r_cross.headers.get("cross-origin-resource-policy") == "same-origin"

        r_same = raw.get(probe_path, headers={"Sec-Fetch-Site": "same-origin"})
        assert r_same.status_code == 200, f"Expected 200 for same-origin {probe_path}"
        assert r_same.headers.get("cross-origin-resource-policy") == "same-origin"

    # 4. Issue #123: Gateway bakes profile-scoped `tk` & `origin` into element.js and routes strictly via profile proxy
    px_id = api.post(
        "/api/v1/proxies",
        json={
            "name": "Res-123",
            "protocol": "socks5",
            "host": "198.51.100.123",
            "port": 1080,
            "username": "u123",
            "password": "p123",
        },
    ).raise_for_status().json()["data"]["id"]
    prof_id = api.post(
        "/api/v1/profiles",
        json={"name": "Win-123", "proxy_id": px_id},
    ).raise_for_status().json()["data"]["id"]

    prof_tk = translator.get_translate_token(prof_id)

    # Unauthenticated probes on the ephemeral translate gateway get 401/404 with CORP: same-origin and zero Moltskin headers
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with pytest.raises(urllib.error.HTTPError) as exc_404:
        opener.open(f"http://127.0.0.1:{gw_port}/logo.png", timeout=3)
    assert exc_404.value.code == 404
    assert exc_404.value.headers.get("Cross-Origin-Resource-Policy") == "same-origin"
    assert exc_404.value.headers.get("X-Moltskin-Version") is None

    with pytest.raises(urllib.error.HTTPError) as exc_401:
        opener.open(f"http://127.0.0.1:{gw_port}/api/v1/native-translate/element.js", timeout=3)
    assert exc_401.value.code == 401

    # Valid profile-scoped token fetches element.js with prof_tk & gateway origin baked right into MOLTSKIN_TR_CFG
    with opener.open(
        f"http://127.0.0.1:{gw_port}/api/v1/native-translate/element.js?tk={prof_tk}",
        timeout=3,
    ) as resp_js:
        assert resp_js.status == 200
        js_text = resp_js.read().decode("utf-8")
    assert f'"token": "{prof_tk}"' in js_text
    assert f'"origin": "http://127.0.0.1:{gw_port}"' in js_text
    assert "const apiKey = MOLTSKIN_TR_CFG.token ||" in js_text

    # Batch translation on ephemeral gateway routes strictly through prof_id's bound proxy
    translator.clear_cache()
    seen_proxies: list[str | None] = []

    @contextmanager
    def _passthrough_px(url: str | None):
        yield url

    monkeypatch.setattr(proxy_checker, "routed_proxy_url", _passthrough_px)
    monkeypatch.setattr(
        translator,
        "_translate_bing",
        lambda texts, target_lang, source_lang="auto", *, proxy_url=None: (
            seen_proxies.append(proxy_url) or ([f"译:{t}" for t in texts], "en")
        ),
    )

    # Query-string ?tk= MUST be rejected on POST /batch (header auth only, Issue #150)
    req_qs_only = urllib.request.Request(
        f"http://127.0.0.1:{gw_port}/api/v1/native-translate/batch?tk={prof_tk}",
        data=json.dumps({"texts": ["Blocked query token"], "target_lang": "zh-CN"}).encode("utf-8"),
        headers={"Content-Type": "application/json", "Origin": "https://evil.example"},
        method="POST",
    )
    with pytest.raises(urllib.error.HTTPError) as exc_qs:
        opener.open(req_qs_only, timeout=5)
    assert exc_qs.value.code == 401

    # OPTIONS preflight succeeds cleanly with non-reflected wildcard CORS
    req_opt = urllib.request.Request(
        f"http://127.0.0.1:{gw_port}/api/v1/native-translate/batch",
        headers={
            "Origin": "https://example.com",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "X-Moltskin-Translate-Key, Content-Type",
        },
        method="OPTIONS",
    )
    with opener.open(req_opt, timeout=5) as resp_opt:
        assert resp_opt.status == 204
        assert resp_opt.headers.get("Access-Control-Allow-Origin") == "*"
        assert "X-Moltskin-Translate-Key" in (resp_opt.headers.get("Access-Control-Allow-Headers") or "")

    req_batch = urllib.request.Request(
        f"http://127.0.0.1:{gw_port}/api/v1/native-translate/batch",
        data=json.dumps({"texts": ["Hello through proxy"], "target_lang": "zh-CN"}).encode("utf-8"),
        headers={
            "Content-Type": "application/json;charset=UTF-8",
            "X-Moltskin-Translate-Key": prof_tk,
            "Origin": "https://example.com",
        },
        method="POST",
    )
    with opener.open(req_batch, timeout=5) as resp_b:
        assert resp_b.status == 200
        assert resp_b.headers.get("Access-Control-Allow-Origin") == "*"
        body_b = json.loads(resp_b.read().decode("utf-8"))
    assert body_b["data"]["translations"] == ["译:Hello through proxy"]
    assert seen_proxies == ["socks5://u123:p123@198.51.100.123:1080"]


@pytest.mark.skipif(
    os.getenv("MOLTSKIN_TEST_NATIVE_BROWSERS") != "1",
    reason="needs the installed Moltskin Chromium build",
)
def test_native_chromium_e2e_issues_127_and_123_blocks_panel_probes_and_translates_via_profile_proxy(
    api: TestClient,
    monkeypatch,
):
    """Live Chromium 159 E2E: external webpage cannot detect local panel via <img>/<script>/fetch, while element.js translates via profile proxy."""
    from playwright.sync_api import sync_playwright

    binary, _, capabilities = probe_capabilities(default_binary())
    assert PORT_SCAN_PROTECTION_CAPABILITY in capabilities

    # 1. Spin up a simulated panel asset server on 127.0.0.1:<panel_port>
    panel_hits: list[str] = []
    png_1x1 = (
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
        b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
        b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
    )

    class SimPanelHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            panel_hits.append(self.path)
            if self.path.startswith("/logo.png"):
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(png_1x1)))
                self.end_headers()
                self.wfile.write(png_1x1)
                return
            body = b"window.__moltskin_leaked = true;"
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            return

    panel_srv = ThreadingHTTPServer(("127.0.0.1", 0), SimPanelHandler)
    panel_port = int(panel_srv.server_address[1])
    threading.Thread(target=panel_srv.serve_forever, daemon=True).start()

    # 2. Spin up an HTTP proxy that serves a simulated remote website `http://external-probe.test/`
    class ExternalViaProxyHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            html = (
                "<!doctype html><html><head><title>Welcome Page</title></head>"
                "<body><p id='msg'>Exclusive residential proxy check</p></body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)

        def log_message(self, *_args):
            return

    ext_proxy_srv = ThreadingHTTPServer(("127.0.0.1", 0), ExternalViaProxyHandler)
    ext_proxy_port = int(ext_proxy_srv.server_address[1])
    threading.Thread(target=ext_proxy_srv.serve_forever, daemon=True).start()

    # 3. Create profile bound to this proxy + start dedicated translate gateway
    px_id = api.post(
        "/api/v1/proxies",
        json={"name": "E2E-Proxy-123", "protocol": "http", "host": "127.0.0.1", "port": ext_proxy_port},
    ).raise_for_status().json()["data"]["id"]
    prof_id = api.post(
        "/api/v1/profiles",
        json={"name": "E2E-Win-123-127", "proxy_id": px_id},
    ).raise_for_status().json()["data"]["id"]

    gw_port = translator.ensure_translate_gateway()
    prof_tk = translator.get_translate_token(prof_id)
    script_url = translator.native_translate_script_url(port=gw_port, profile_id=prof_id)
    sec_origin = translator.native_translate_security_origin(port=gw_port)

    translator.clear_cache()
    observed_proxy_urls: list[str | None] = []

    @contextmanager
    def _passthrough_px(url: str | None):
        yield url

    monkeypatch.setattr(proxy_checker, "routed_proxy_url", _passthrough_px)
    monkeypatch.setattr(
        translator,
        "_translate_bing",
        lambda texts, target_lang, source_lang="auto", *, proxy_url=None: (
            observed_proxy_urls.append(proxy_url) or ([f"中文:{t}" for t in texts], "en")
        ),
    )

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(script_url, timeout=3) as r_js:
        element_js_code = r_js.read().decode("utf-8")
    assert f'"token": "{prof_tk}"' in element_js_code

    try:
        with sync_playwright() as driver:
            browser = driver.chromium.launch(
                executable_path=str(binary),
                headless=True,
                args=[
                    "--disable-audio-output",
                    f"--proxy-server=http://127.0.0.1:{ext_proxy_port};<-loopback>",
                    f"--moltskin-panel-port={panel_port}",
                    f"--moltskin-port-scan-protection={gw_port}",
                    f"--translate-script-url={script_url}",
                    f"--translate-security-origin={sec_origin}",
                ],
            )
            try:
                page = browser.new_page()
                page.goto("http://external-probe.test/", wait_until="domcontentloaded")

                # A. External page tries <img src>, <script src>, and fetch() against panel_port -> ALL BLOCKED!
                probe_outcome = page.evaluate(
                    """async (pPort) => {
                      const imgOk = await new Promise((resolve) => {
                        const img = new Image();
                        img.onload = () => resolve(true);
                        img.onerror = () => resolve(false);
                        img.src = `http://127.0.0.1:${pPort}/logo.png?t=` + Date.now();
                      });
                      const scriptOk = await new Promise((resolve) => {
                        const s = document.createElement('script');
                        s.onload = () => resolve(true);
                        s.onerror = () => resolve(false);
                        s.src = `http://127.0.0.1:${pPort}/i18n.js?t=` + Date.now();
                        document.head.appendChild(s);
                      });
                      let fetchOk = false;
                      try {
                        const r = await fetch(`http://127.0.0.1:${pPort}/logo.png`);
                        fetchOk = r.ok;
                      } catch (_) {
                        fetchOk = false;
                      }
                      return { imgOk, scriptOk, fetchOk, leakedGlobal: Boolean(window.__moltskin_leaked) };
                    }""",
                    panel_port,
                )
                assert probe_outcome == {
                    "imgOk": False,
                    "scriptOk": False,
                    "fetchOk": False,
                    "leakedGlobal": False,
                }
                assert panel_hits == [], f"Kernel port-scan protection allowed panel hits: {panel_hits}"

                # B. Execute element.js WITHOUT opts.key (exact M159 TranslateScript contract) -> translates DOM via profile proxy!
                translated_dom = page.evaluate(
                    """async (jsSrc) => {
                      (0, eval)(jsSrc);
                      const svc = window.google.translate.TranslateService({});
                      await new Promise((resolve) => {
                        svc.translatePage('en', 'zh-CN', (_pct, done) => {
                          if (done) resolve();
                        });
                      });
                      return {
                        title: document.title,
                        msg: document.getElementById('msg').textContent,
                      };
                    }""",
                    element_js_code,
                )
                assert translated_dom["msg"] == "中文:Exclusive residential proxy check"
                assert observed_proxy_urls, "Expected translation batch to route through profile's bound proxy"
                assert all(u == f"http://127.0.0.1:{ext_proxy_port}" for u in observed_proxy_urls)
            finally:
                browser.close()
    finally:
        panel_srv.shutdown()
        panel_srv.server_close()
        ext_proxy_srv.shutdown()
        ext_proxy_srv.server_close()


# ---------------------------------------------------------------------------
# Issue #128: Zero plaintext/unproxied IP-intel leak & direct_ip_probe_enabled
# ---------------------------------------------------------------------------


def test_issue_128_proxy_checker_eliminates_plaintext_unproxied_ip_intel_and_honors_direct_probe_off(
    api: TestClient,
    monkeypatch,
):
    # 1. Every built-in PROBE_CHANNELS URL uses HTTPS (zero plaintext http://ip-api.com)
    for chan, urls in proxy_checker.PROBE_CHANNELS.items():
        for u in urls:
            assert u.startswith("https://"), f"Channel {chan} contains non-HTTPS URL: {u}"
            assert "ip-api.com" not in u

    # 2. Clear PYTEST_CURRENT_TEST to exercise real _lookup_ip_intel runtime path and intercept httpx.Client
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    proxy_checker._INTEL_CACHE.clear()

    outbound_requests: list[tuple[str, str | None]] = []

    class FakeResponse:
        def __init__(self, status_code: int, body: dict | str):
            self.status_code = status_code
            self._body = body
            self.text = body if isinstance(body, str) else json.dumps(body)

        def raise_for_status(self):
            if self.status_code >= 400:
                raise httpx.HTTPStatusError("err", request=None, response=None)

        def json(self):
            if isinstance(self._body, dict):
                return self._body
            return json.loads(self._body)

    class SpyHttpxClient:
        def __init__(self, **kwargs):
            self.proxy = kwargs.get("proxy")
            assert kwargs.get("trust_env") is False

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def get(self, url: str, **_kwargs):
            outbound_requests.append((url, self.proxy))
            if "api64.ipify.org" in url:
                return FakeResponse(200, {"ip": "203.0.113.88"})
            if "ipinfo.io/203.0.113.88/json" in url:
                return FakeResponse(200, {"ip": "203.0.113.88", "org": "AS16509 Amazon.com, Inc."})
            return FakeResponse(200, {"ip": "203.0.113.88", "country": "US", "org": "AS7922 Comcast Cable"})

    @contextmanager
    def _passthrough_routed(url: str | None):
        yield url

    monkeypatch.setattr(httpx, "Client", SpyHttpxClient)
    monkeypatch.setattr(proxy_checker, "routed_proxy_url", _passthrough_routed)
    monkeypatch.setattr(proxy_checker, "_probe_urls_for_channel", lambda _c=None: ["https://api64.ipify.org?format=json"])

    # Case A: Default settings (`proxy_external_intel_enabled` = False) -> ONLY the proxied probe runs (0 extra intel calls!)
    res_default = proxy_checker.check_proxy("http", "198.51.100.88", 8080, relay_mode="off")
    assert res_default["status"] == "ok"
    assert res_default["exit_ip"] == "203.0.113.88"
    assert outbound_requests == [("https://api64.ipify.org?format=json", "http://198.51.100.88:8080")]

    # Case B: Even when user explicitly enables `proxy_external_intel_enabled = True`,
    # enrichment uses HTTPS strictly THROUGH the tested proxy (zero plaintext http://, zero direct host-IP leak!)
    api.put("/api/v1/settings", json={"proxy_external_intel_enabled": True}).raise_for_status()
    outbound_requests.clear()
    proxy_checker._INTEL_CACHE.clear()

    res_opt_in = proxy_checker.check_proxy("http", "198.51.100.88", 8080, relay_mode="off")
    assert res_opt_in["status"] == "ok"
    assert res_opt_in["ip_type"] == "datacenter"
    assert len(outbound_requests) == 2
    for req_url, req_proxy in outbound_requests:
        assert req_url.startswith("https://"), f"Plaintext HTTP URL leaked: {req_url}"
        assert req_proxy == "http://198.51.100.88:8080", f"Request bypassed target proxy: {req_url} -> {req_proxy}"

    # Fail-closed: calling _lookup_ip_intel with require_proxy=True and proxy_url=None makes ZERO network calls
    outbound_requests.clear()
    proxy_checker._INTEL_CACHE.clear()
    assert proxy_checker._lookup_ip_intel("203.0.113.99", proxy_url=None, require_proxy=True) == {}
    assert outbound_requests == []

    # 3. Disabling `direct_ip_probe_enabled` suppresses warm_direct_ip_async, resolve_ip_locale & ai_web_ops direct probes
    api.put(
        "/api/v1/settings",
        json={"direct_ip_probe_enabled": False, "proxy_external_intel_enabled": False},
    ).raise_for_status()
    proxy_checker._direct_cache.clear()
    direct_calls: list[str] = []
    monkeypatch.setattr(
        proxy_checker,
        "check_direct_ip",
        lambda **_kw: (direct_calls.append("called") or {"status": "ok", "exit_ip": "198.51.100.1", "country": "US"}),
    )

    proxy_checker.warm_direct_ip_async()
    lang, tz = profile_defaults.resolve_ip_locale(allow_cached_direct_ip=True, allow_live_direct_ip=True)
    assert (lang, tz) == ("", "")

    p_direct = api.post("/api/v1/profiles", json={"name": "Direct-NoProbe-128"}).raise_for_status().json()["data"]["id"]
    ai_web_ops.check_ai_window(p_direct, probe_direct=True)
    assert direct_calls == []
