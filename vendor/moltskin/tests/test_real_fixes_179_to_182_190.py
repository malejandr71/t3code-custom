"""Targeted regression tests for verified real issues #179, #180, #181, #182, and #190."""

from __future__ import annotations

import json
import threading
import time

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from moltskin.services.core import (
    adspower_compat,
    config,
    db,
    launcher,
    main,
    proxy_checker,
    secret_store,
    translator,
)


@pytest.fixture(autouse=True)
def _isolated_db(data_dir):
    db.init_db()
    return data_dir


# ---------------------------------------------------------------------------
# Issue #179: Master key rotation lock + decrypt() pending promotion preserves .enc cookies
# ---------------------------------------------------------------------------


def test_issue_179_decrypt_pending_promotion_reencrypts_remaining_old_key_cookie_files(data_dir):
    old_key = secret_store._master_key()
    new_key = Fernet.generate_key()

    # Profile A cookie already rotated; Profile B cookie still encrypted with old_key (simulating mid-Phase-2 crash).
    pdir_a = config.PROFILES_DIR / "pf_179_a"
    pdir_b = config.PROFILES_DIR / "pf_179_b"
    pdir_a.mkdir(parents=True, exist_ok=True)
    pdir_b.mkdir(parents=True, exist_ok=True)
    cookies_a = [{"name": "sid", "value": "val_a", "domain": ".example.com", "path": "/"}]
    cookies_b = [{"name": "sid", "value": "val_b", "domain": ".example.com", "path": "/"}]
    (pdir_a / "moltskin-portable-cookies.enc").write_text(
        secret_store.encrypt(json.dumps(cookies_a), key=new_key), encoding="utf-8"
    )
    (pdir_b / "moltskin-portable-cookies.enc").write_text(
        secret_store.encrypt(json.dumps(cookies_b), key=old_key), encoding="utf-8"
    )
    # Also stage a pending key and a ciphertext encrypted with new_key (as if DB committed before Phase 3).
    secret_store._persist_pending_key(new_key)
    db_cipher = secret_store.encrypt("top-secret-password", key=new_key)

    assert secret_store.decrypt(db_cipher) == "top-secret-password"
    # Active key is now promoted to new_key, pending is cleared, AND Profile B cookie is still readable!
    assert secret_store._master_key() == new_key
    assert secret_store._read_pending_key() is None
    raw_b = (pdir_b / "moltskin-portable-cookies.enc").read_text(encoding="utf-8").strip()
    assert json.loads(secret_store.decrypt(raw_b)) == cookies_b


def test_issue_179_concurrent_decrypt_waits_for_rotate_master_key_lock(data_dir, monkeypatch):
    # Insert a secret + profile cookie encrypted with old_key
    pdir = config.PROFILES_DIR / "pf_179_race"
    pdir.mkdir(parents=True, exist_ok=True)
    cookies = [{"name": "auth", "value": "ok123", "domain": ".example.com", "path": "/"}]
    (pdir / "moltskin-portable-cookies.enc").write_text(
        secret_store.encrypt(json.dumps(cookies)), encoding="utf-8"
    )
    with db.session() as conn:
        conn.execute(
            "INSERT INTO proxies(id, name, protocol, host, port, username, password, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ("px_179", "P179", "http", "48.45.79.140", 8080, "u", secret_store.encrypt("pw179"), db.now(), db.now()),
        )

    phase2_reached = threading.Event()
    allow_phase3 = threading.Event()
    orig_persist_master = secret_store._persist_master_key

    def _slow_persist(key: bytes, *, prefer_existing_backend: bool = False) -> str:
        phase2_reached.set()
        allow_phase3.wait(timeout=5.0)
        return orig_persist_master(key, prefer_existing_backend=prefer_existing_backend)

    monkeypatch.setattr(secret_store, "_persist_master_key", _slow_persist)

    rot_err: list[BaseException] = []

    def _run_rotate():
        try:
            secret_store.rotate_master_key()
        except BaseException as exc:  # noqa: BLE001
            rot_err.append(exc)

    t_rot = threading.Thread(target=_run_rotate)
    t_rot.start()
    assert phase2_reached.wait(timeout=5.0)

    # Read newly committed DB ciphertext while Phase 3 has not yet persisted new_key.
    with db.session() as conn:
        new_cipher = conn.execute("SELECT password FROM proxies WHERE id='px_179'").fetchone()["password"]

    dec_res: list[str] = []
    dec_done = threading.Event()

    def _run_decrypt():
        dec_res.append(secret_store.decrypt(new_cipher) or "")
        dec_done.set()

    t_dec = threading.Thread(target=_run_decrypt)
    t_dec.start()
    # decrypt() must block on _ROTATION_LOCK instead of prematurely promoting pending key mid-rotation.
    time.sleep(0.15)
    assert not dec_done.is_set()

    allow_phase3.set()
    t_rot.join(timeout=5.0)
    t_dec.join(timeout=5.0)
    assert not rot_err
    assert dec_res == ["pw179"]
    raw_c = (pdir / "moltskin-portable-cookies.enc").read_text(encoding="utf-8").strip()
    assert json.loads(secret_store.decrypt(raw_c)) == cookies


# ---------------------------------------------------------------------------
# Issue #180: Proxy auto_refresh re-probes exit IP, WebRTC IP, timezone & geolocation
# ---------------------------------------------------------------------------


def test_issue_180_auto_refresh_reprobes_geo_and_updates_webrtc_timezone(data_dir, monkeypatch):
    ts = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO proxies(id, name, protocol, host, port, refresh_url, auto_refresh, "
            "country, timezone, exit_ip, latitude, longitude, status, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "px_180",
                "RotProxy",
                "http",
                "48.45.79.140",
                8080,
                "https://api.vendor-example.com/rotate",
                1,
                "US",
                "America/New_York",
                "48.45.79.10",
                40.7128,
                -74.0060,
                "ok",
                ts,
                ts,
            ),
        )
        conn.execute(
            "INSERT INTO profiles(id, name, status, proxy_id, locale_auto, browser_language, browser_timezone, "
            "webrtc_policy, geolocation, user_data_dir, created_at, updated_at) "
            "VALUES (?, ?, 'ready', ?, 1, 'en-US', 'America/New_York', 'proxy', 'auto', ?, ?, ?)",
            ("pf_180", "RotProf", "px_180", str(config.PROFILES_DIR / "pf_180"), ts, ts),
        )

    refresh_called: list[str] = []
    check_called: list[str] = []
    captured_launch: dict[str, object] = {}

    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.setattr(
        proxy_checker,
        "trigger_proxy_refresh",
        lambda url, timeout=6.0: (refresh_called.append(url), {"ok": True})[1],
    )
    monkeypatch.setattr(
        proxy_checker,
        "check_and_save",
        lambda px, **kw: (
            check_called.append(px["id"]),
            {
                "status": "ok",
                "exit_ip": "103.5.140.22",
                "country": "JP",
                "timezone": "Asia/Tokyo",
                "latitude": 35.6762,
                "longitude": 139.6503,
            },
        )[1],
    )

    from moltskin.services.core import chromium

    def _capture_prepare(*args, **kw):
        captured_launch.update(kw)
        raise RuntimeError("STOP_AFTER_CAPTURE")

    monkeypatch.setattr(chromium, "prepare_launch", _capture_prepare)
    monkeypatch.setattr(
        chromium,
        "launch_environment",
        lambda tz, **kw: (captured_launch.__setitem__("env_tz", tz), {"TZ": tz})[1],
    )

    with pytest.raises(RuntimeError, match="STOP_AFTER_CAPTURE"):
        launcher.launch("pf_180", temporary_headless=True)

    assert refresh_called == ["https://api.vendor-example.com/rotate"]
    assert check_called == ["px_180"]
    assert captured_launch["webrtc_public_ip"] == "103.5.140.22"
    assert captured_launch["browser_language"] == "ja-JP"
    assert captured_launch["env_tz"] == "Asia/Tokyo"
    geo = captured_launch["geolocation_coords"]
    assert geo is not None and abs(geo[0] - 35.6762) < 0.1 and abs(geo[1] - 139.6503) < 0.1


def test_issue_180_auto_refresh_clears_stale_exit_ip_if_reprobe_fails(data_dir, monkeypatch):
    ts = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO proxies(id, name, protocol, host, port, refresh_url, auto_refresh, "
            "country, timezone, exit_ip, latitude, longitude, status, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "px_180_fail",
                "RotFail",
                "http",
                "48.45.79.140",
                8080,
                "https://api.vendor-example.com/rotate",
                1,
                "US",
                "America/New_York",
                "48.45.79.10",
                40.7128,
                -74.0060,
                "ok",
                ts,
                ts,
            ),
        )
        conn.execute(
            "INSERT INTO profiles(id, name, status, proxy_id, locale_auto, browser_language, browser_timezone, "
            "webrtc_policy, geolocation, user_data_dir, created_at, updated_at) "
            "VALUES (?, ?, 'ready', ?, 1, 'en-US', 'America/New_York', 'proxy', 'auto', ?, ?, ?)",
            ("pf_180_fail", "RotFailProf", "px_180_fail", str(config.PROFILES_DIR / "pf_180_fail"), ts, ts),
        )

    captured_launch: dict[str, object] = {}
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.setattr(proxy_checker, "trigger_proxy_refresh", lambda url, timeout=6.0: {"ok": True})
    monkeypatch.setattr(proxy_checker, "check_and_save", lambda px, **kw: {"status": "failed", "error": "timeout"})

    from moltskin.services.core import chromium

    def _capture_prepare(*args, **kw):
        captured_launch.update(kw)
        raise RuntimeError("STOP_AFTER_CAPTURE")

    monkeypatch.setattr(chromium, "prepare_launch", _capture_prepare)
    monkeypatch.setattr(
        chromium,
        "launch_environment",
        lambda tz, **kw: (captured_launch.__setitem__("env_tz", tz), {"TZ": tz})[1],
    )

    with pytest.raises(RuntimeError, match="STOP_AFTER_CAPTURE"):
        launcher.launch("pf_180_fail", temporary_headless=True)

    # Stale old exit_ip must NOT be advertised to WebRTC after rotation!
    assert captured_launch["webrtc_public_ip"] == ""
    # Timezone/country still preserved as reasonable fallback rather than leaking host OS timezone.
    assert captured_launch["env_tz"] == "America/New_York"


# ---------------------------------------------------------------------------
# Issue #181: Bilingual native translate injects zero 'moltskin' DOM identifiers
# ---------------------------------------------------------------------------


def test_issue_181_bilingual_translate_js_has_no_branded_dom_markers():
    js_src = translator.render_native_element_js(display_mode="bilingual", default_target_lang="zh-CN")
    assert "moltskin-tr-style" not in js_src
    assert "moltskin-tr-bi" not in js_src
    assert "new WeakSet()" in js_src
    # Must not inject any <style> element into page DOM at all.
    assert "createElement('style')" not in js_src


# ---------------------------------------------------------------------------
# Issue #182: AdsPower op_user_update validates cookie before mutating SQLite
# ---------------------------------------------------------------------------


def test_issue_182_adspower_user_update_invalid_cookie_does_not_partially_mutate_db(data_dir):
    ts = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO profiles(id, name, remark, status, user_data_dir, created_at, updated_at) "
            "VALUES (?, ?, ?, 'ready', ?, ?, ?)",
            ("pf_182", "OrigName", "OrigRemark", str(config.PROFILES_DIR / "pf_182"), ts, ts),
        )

    res = adspower_compat.op_user_update(
        {
            "user_id": "pf_182",
            "name": "MutatedName",
            "remark": "MutatedRemark",
            "user_proxy_config": {
                "proxy_soft": "other",
                "proxy_type": "socks5",
                "proxy_host": "48.45.79.141",
                "proxy_port": "1080",
            },
            "cookie": "{not-valid-json-cookie",
        }
    )
    assert res["code"] != 0
    assert "Invalid cookie format" in res["msg"]

    with db.session() as conn:
        row = conn.execute("SELECT name, remark, proxy_id FROM profiles WHERE id='pf_182'").fetchone()
        proxy_cnt = conn.execute("SELECT COUNT(*) AS n FROM proxies WHERE host='48.45.79.141'").fetchone()["n"]
    assert row["name"] == "OrigName"
    assert row["remark"] == "OrigRemark"
    assert row["proxy_id"] is None
    assert proxy_cnt == 0

    # Valid cookie succeeds cleanly via parse_payload (regression for missing parse_cookies typo).
    ok = adspower_compat.op_user_update(
        {
            "user_id": "pf_182",
            "name": "UpdatedName",
            "cookie": [{"name": "sid", "value": "abc", "domain": ".example.com", "path": "/"}],
        }
    )
    assert ok["code"] == 0
    with db.session() as conn:
        assert conn.execute("SELECT name FROM profiles WHERE id='pf_182'").fetchone()["name"] == "UpdatedName"


# ---------------------------------------------------------------------------
# Issue #190 (targeted): Missing profile_id in resolve_profile_proxy_url fails closed
# ---------------------------------------------------------------------------


def test_issue_190_translate_missing_profile_fails_closed():
    # Empty profile_id (legacy/global token) still returns (False, None)
    assert translator.resolve_profile_proxy_url("") == (False, None)
    # Deleted or nonexistent profile_id MUST fail closed instead of falling back to direct IP
    with pytest.raises(RuntimeError, match="窗口记录不存在"):
        translator.resolve_profile_proxy_url("pf_deleted_190")

    raw = TestClient(main.app)
    ghost_tok = translator.get_translate_token("pf_deleted_190")
    resp = raw.post(
        "/api/v1/native-translate/batch",
        headers={"X-Moltskin-Translate-Key": ghost_tok},
        json={"texts": ["Hello"], "target_lang": "zh-CN"},
    )
    assert resp.status_code == 502


# ---------------------------------------------------------------------------
# C++ patch regression guards (#178, #184, #185, #188, #189)
# ---------------------------------------------------------------------------


def test_cpp_patches_cover_issues_178_184_185_188_189():
    from pathlib import Path

    patches = Path(__file__).resolve().parents[1] / "chromium" / "patches"
    p0005 = (patches / "0005-webgl-and-webgpu-fingerprint.patch").read_text(encoding="utf-8")
    p0006 = (patches / "0006-fonts-filter.patch").read_text(encoding="utf-8")
    p0007 = (patches / "0007-webrtc-geolocation-and-network.patch").read_text(encoding="utf-8")

    # #178: Synthetic virtual deviceId/groupId remapped in getUserMedia + setSinkId + selectAudioOutput
    assert "media_constraints_impl.cc" in p0007
    assert "html_media_element_audio_output_device.cc" in p0007
    assert "ResetToUnconstrained()" in p0007

    # #184: linux-mesa WebGPU feature filter blocks Apple ASTC
    assert 'profile.starts_with("linux") || profile == "mesa"' in p0005

    # #185: vk_driver_version cleared whenever WebGPU spoof is active (no host leak on linux/android)
    assert "else if (supportsPropertiesVk)" not in p0005

    # #188: TranslateGlslStatementToHlsl preserves 1-arg atan(x) vs 2-arg atan2(y, x)
    assert '{"atan", "atan2"}' not in p0005
    assert 'out.append(has_two_args ? "atan2" : "atan")' in p0005

    # #189: Pure Windows-only fonts removed from kMacosOptionalPool
    macos_pool_section = p0006.split("kMacosOptionalPool = {{", 1)[1].split("kWindowsCoreAllowed", 1)[0]
    for win_only in ("microsoft yahei", "simsun", "simhei", "dengxian", "ms gothic", "meiryo"):
        assert f'"{win_only}"' not in macos_pool_section
