"""Regression tests for GitHub Issues #112, #113, #114, #115, #116, and #117."""

from __future__ import annotations

from contextlib import contextmanager
import json
from pathlib import Path

from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
import pytest

from moltskin.services.core import (
    adspower_compat,
    backup,
    chromium,
    chromium_presets,
    config,
    db,
    launcher,
    main,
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
        headers={"Authorization": f"Bearer {security.get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client
    adspower_compat.bridge.stop()


# ---------------------------------------------------------------------------
# Issue #116: Read-only token RBAC on compat endpoints & encrypted refresh_url
# ---------------------------------------------------------------------------


def test_issue_116_readonly_token_blocked_from_adspower_stop_and_proxy_refresh_url_secret(
    api: TestClient,
    monkeypatch,
):
    p1 = api.post("/api/v1/profiles", json={"name": "Win-116-A"}).raise_for_status().json()["data"]["id"]
    p2 = api.post("/api/v1/profiles", json={"name": "Win-116-B"}).raise_for_status().json()["data"]["id"]

    secret_rot_url = "https://api.vendor-example.com/v1/rotate?api_key=super_secret_rot_token_116"
    px = api.post(
        "/api/v1/proxies",
        json={
            "name": "Mobile-4G-116",
            "protocol": "socks5",
            "host": "198.51.100.16",
            "port": 1080,
            "refresh_url": secret_rot_url,
            "auto_refresh": True,
        },
    ).raise_for_status().json()["data"]
    px_id = px["id"]

    # 1. At-rest SQLite column MUST be Fernet-encrypted (no plaintext API key on disk)
    with db.session() as conn:
        raw_row = conn.execute("SELECT refresh_url FROM proxies WHERE id=?", (px_id,)).fetchone()
    assert raw_row is not None
    stored_val = str(raw_row["refresh_url"])
    assert secret_store.is_encrypted(stored_val)
    assert "super_secret_rot_token_116" not in stored_val
    assert proxy_checker.decrypt_refresh_url(stored_val) == secret_rot_url

    # 2. Mint a read-only token and a browser-control token
    ro_tok = security.create_scoped_token("RO-Monitor", ["read-only"])["token"]
    bc_tok = security.create_scoped_token("Runner-BC", ["browser-control"])["token"]
    acl_tok = security.create_scoped_token("Scoped-P1", ["browser-control"], profile_ids=[p1])["token"]

    ro_client = TestClient(main.app, headers={"Authorization": f"Bearer {ro_tok}"})
    bc_client = TestClient(main.app, headers={"Authorization": f"Bearer {bc_tok}"})
    acl_client = TestClient(main.app, headers={"Authorization": f"Bearer {acl_tok}"})

    # Read-only token can list proxies metadata, MUST NOT receive plaintext refresh_url
    ro_proxies = ro_client.get("/api/v1/proxies").raise_for_status().json()["data"]
    ro_px = next(item for item in ro_proxies if item["id"] == px_id)
    assert ro_px["has_refresh_url"] is True
    assert ro_px["refresh_url"] == ""

    # Master and vault tokens still receive decrypted refresh_url; safe/browser-control tokens do not
    vault_tok = security.create_scoped_token("Vault-Reader", ["read-only", "vault"])["token"]
    vault_client = TestClient(main.app, headers={"Authorization": f"Bearer {vault_tok}"})
    master_px = next(item for item in api.get("/api/v1/proxies").raise_for_status().json()["data"] if item["id"] == px_id)
    assert master_px["refresh_url"] == secret_rot_url
    vault_px = next(item for item in vault_client.get("/api/v1/proxies").raise_for_status().json()["data"] if item["id"] == px_id)
    assert vault_px["refresh_url"] == secret_rot_url
    bc_px = next(item for item in bc_client.get("/api/v1/proxies").raise_for_status().json()["data"] if item["id"] == px_id)
    assert bc_px["has_refresh_url"] is True
    assert bc_px["refresh_url"] == ""

    # 3. Read-only token MUST NOT call AdsPower GET mutating/control routes (/browser/stop, /browser/start, /user/list)
    stopped_ids: list[str] = []
    monkeypatch.setattr(launcher, "stop_profile", lambda pid, **kw: (stopped_ids.append(pid) or {"state": "stopped"}))

    r_ro_stop = ro_client.get(f"/api/v1/compat/adspower/api/v1/browser/stop?user_id={p1}")
    assert r_ro_stop.status_code == 403
    assert stopped_ids == []

    r_ro_start = ro_client.get(f"/api/v1/compat/adspower/api/v1/browser/start?user_id={p1}")
    assert r_ro_start.status_code == 403

    r_ro_ulist = ro_client.get("/api/v1/compat/adspower/api/v1/user/list")
    assert r_ro_ulist.status_code == 403

    # Read-only config-status / status remains accessible to read-only UI checks
    assert ro_client.get("/api/v1/compat/adspower/config-status").status_code == 200
    assert ro_client.get("/api/v1/compat/bitbrowser/status").status_code == 200

    # Browser-control token succeeds on AdsPower stop
    r_bc_stop = bc_client.get(f"/api/v1/compat/adspower/api/v1/browser/stop?user_id={p1}")
    assert r_bc_stop.status_code == 200
    assert r_bc_stop.json()["code"] == 0
    assert stopped_ids == [p1]

    # 4. Profile-ACL token bound only to p1 MUST NOT mutate p2 via /api/v1/profiles/batch-proxy
    r_acl_deny = acl_client.post(
        "/api/v1/profiles/batch-proxy",
        json={"profile_ids": [p1, p2], "mode": "direct"},
    )
    assert r_acl_deny.status_code == 403
    assert r_acl_deny.json()["error"]["code"] == "PROFILE_ACL_DENIED"
    r_acl_ok = acl_client.post(
        "/api/v1/profiles/batch-proxy",
        json={"profile_ids": [p1], "mode": "direct"},
    )
    assert r_acl_ok.status_code == 200

    # 5. Cross-machine passphrase backup/restore migrates encrypted proxies.refresh_url cleanly
    zip_path = backup.create(include_profiles=False, passphrase="portable-passphrase-116")
    try:
        new_host_key = Fernet.generate_key()
        monkeypatch.setattr(secret_store, "_master_key", lambda: new_host_key)
        monkeypatch.setattr(backup, "_master_key", lambda: new_host_key)
        backup.restore(zip_path.read_bytes(), passphrase="portable-passphrase-116")
        restored_px = next(
            item for item in api.get("/api/v1/proxies").raise_for_status().json()["data"] if item["id"] == px_id
        )
        assert restored_px["refresh_url"] == secret_rot_url
    finally:
        zip_path.unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# Issue #117: POST /api/v1/profiles/clear-cache requires explicit target scope
# ---------------------------------------------------------------------------


def test_issue_117_clear_cache_requires_explicit_targets_or_all_profiles(api: TestClient):
    p1 = api.post("/api/v1/profiles", json={"name": "Cache-117-A"}).raise_for_status().json()["data"]["id"]
    p2 = api.post("/api/v1/profiles", json={"name": "Cache-117-B"}).raise_for_status().json()["data"]["id"]

    c1 = config.PROFILES_DIR / p1 / "Default" / "Cache" / "data_0"
    c2 = config.PROFILES_DIR / p2 / "Default" / "Cache" / "data_0"
    c1.parent.mkdir(parents=True, exist_ok=True)
    c2.parent.mkdir(parents=True, exist_ok=True)
    c1.write_bytes(b"a" * 8192)
    c2.write_bytes(b"b" * 8192)

    # Empty JSON body or empty list MUST fail fast with 422 without touching any profile cache
    for bad_payload in ({}, {"profile_ids": []}, {"profile_ids": ["", "   "]}):
        resp = api.post("/api/v1/profiles/clear-cache", json=bad_payload)
        assert resp.status_code == 422, f"Expected 422 for {bad_payload}, got {resp.status_code}"
        assert resp.json()["error"]["code"] == "EMPTY_PROFILES"
    assert c1.is_file() and c2.is_file()

    # Targeted cleanup cleans ONLY p1
    r_one = api.post("/api/v1/profiles/clear-cache", json={"profile_ids": [p1]}).raise_for_status().json()["data"]
    assert r_one["cleaned_profiles"] == 1
    assert not c1.exists()
    assert c2.is_file()

    # Explicit global opt-in cleans remaining stopped profiles
    r_all = api.post("/api/v1/profiles/clear-cache", json={"all_profiles": True}).raise_for_status().json()["data"]
    assert r_all["cleaned_profiles"] >= 1
    assert not c2.exists()


# ---------------------------------------------------------------------------
# Issue #115: One-to-one batch proxy rejects duplicate lines / proxy IDs
# ---------------------------------------------------------------------------


def test_issue_115_batch_proxy_one_to_one_rejects_duplicate_pasted_lines_and_proxy_ids(api: TestClient):
    p1 = api.post("/api/v1/profiles", json={"name": "BatchPx-115-1"}).raise_for_status().json()["data"]["id"]
    p2 = api.post("/api/v1/profiles", json={"name": "BatchPx-115-2"}).raise_for_status().json()["data"]["id"]

    # 1. Exact duplicate pasted lines rejected in one_to_one mode
    r_dup_lines = api.post(
        "/api/v1/profiles/batch-proxy",
        json={
            "profile_ids": [p1, p2],
            "mode": "one_to_one",
            "proxy_text": "198.51.100.55:1080:userA:passA\n198.51.100.55:1080:userA:passA",
            "default_protocol": "socks5",
        },
    )
    assert r_dup_lines.status_code == 422
    assert r_dup_lines.json()["error"]["code"] == "DUPLICATE_PROXY_IN_ONE_TO_ONE"
    assert api.get(f"/api/v1/profiles/{p1}").raise_for_status().json()["data"]["proxy"] is None
    assert api.get(f"/api/v1/profiles/{p2}").raise_for_status().json()["data"]["proxy"] is None

    # 2. Equivalent endpoint written in two syntax forms also rejected in one_to_one mode
    r_dup_equiv = api.post(
        "/api/v1/profiles/batch-proxy",
        json={
            "profile_ids": [p1, p2],
            "mode": "one_to_one",
            "proxy_text": "socks5://userA:passA@198.51.100.55:1080\n198.51.100.55:1080:userA:passA",
            "default_protocol": "socks5",
        },
    )
    assert r_dup_equiv.status_code == 422
    assert r_dup_equiv.json()["error"]["code"] == "DUPLICATE_PROXY_IN_ONE_TO_ONE"

    # 3. Duplicate proxy_ids rejected in one_to_one mode
    px = api.post(
        "/api/v1/proxies",
        json={"name": "Existing-115", "protocol": "socks5", "host": "198.51.100.99", "port": 1080},
    ).raise_for_status().json()["data"]["id"]
    r_dup_ids = api.post(
        "/api/v1/profiles/batch-proxy",
        json={
            "profile_ids": [p1, p2],
            "mode": "one_to_one",
            "proxy_ids": [px, px],
        },
    )
    assert r_dup_ids.status_code == 422
    assert r_dup_ids.json()["error"]["code"] == "DUPLICATE_PROXY_IN_ONE_TO_ONE"


# ---------------------------------------------------------------------------
# Issue #114: Cross-OS imported profiles get a matching User-Agent
# ---------------------------------------------------------------------------


def test_issue_114_cross_os_table_import_and_launch_never_contradict_platform(
    api: TestClient,
    tmp_path: Path,
    monkeypatch,
):
    # Force host OS to macOS so importing Windows profiles exercises cross-OS simulation on every runner OS
    monkeypatch.setattr(chromium_presets.host_platform, "family", "macos")
    monkeypatch.setattr(chromium, "_host_platform_family", lambda: "macos")

    # Case A: Global defaults with hardware_mode="manual" (not random) AND randomize_fingerprint=False
    api.put("/api/v1/settings", json={"profile_defaults": {"hardware_mode": "manual"}}).raise_for_status()
    csv_a = (
        "name,os,ua\n"
        "Win-Cross-Standard,windows,Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36\n"
        "Mac-SameOS-Blank,macos,\n"
    ).encode("utf-8")
    res_a = api.post(
        "/api/v1/import/table/commit",
        data={"randomize_fingerprint": "false", "keep_imported_ua": "false"},
        files={"file": ("cross_os_a.csv", csv_a, "text/csv")},
    ).raise_for_status().json()["data"]
    assert res_a["created"] == 2

    # Case B: randomize_fingerprint=True with stale Windows UA dropped (keep_imported_ua=False)
    csv_b = (
        "name,os,ua\n"
        "Win-Cross-Random,windows,Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/118.0.0.0\n"
    ).encode("utf-8")
    res_b = api.post(
        "/api/v1/import/table/commit",
        data={"randomize_fingerprint": "true", "keep_imported_ua": "false"},
        files={"file": ("cross_os_b.csv", csv_b, "text/csv")},
    ).raise_for_status().json()["data"]
    assert res_b["created"] == 1

    items = {p["name"]: p for p in api.get("/api/v1/profiles").raise_for_status().json()["data"]["items"]}
    for win_name in ("Win-Cross-Standard", "Win-Cross-Random"):
        prof = api.get(f"/api/v1/profiles/{items[win_name]['id']}").raise_for_status().json()["data"]
        assert prof["chromium_platform"].startswith("windows")
        assert "Windows NT 10.0" in prof["chromium_user_agent"]
        assert "Macintosh" not in prof["chromium_user_agent"]

    # Same-OS macOS row with blank UA keeps empty chromium_user_agent so it tracks kernel upgrades natively
    mac_prof = api.get(f"/api/v1/profiles/{items['Mac-SameOS-Blank']['id']}").raise_for_status().json()["data"]
    assert mac_prof["chromium_user_agent"] == ""

    # Case C: Defense-in-depth at chromium.prepare_launch for any legacy cross-OS row with empty UA
    fake_bin = tmp_path / "Chromium"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_bin.chmod(0o755)
    monkeypatch.setattr(
        chromium,
        "resolve_build",
        lambda _v="": (
            fake_bin,
            "159.0.8154.113",
            frozenset({chromium.BRAND_CAPABILITY, chromium.PLATFORM_CAPABILITY}),
        ),
    )
    monkeypatch.setattr(chromium, "chromium_owns_directory", lambda _p: False)
    win_plat_preset = next(p for p in config.CHROMIUM_PLATFORM_PRESETS if p.startswith("windows:"))
    args, _ver = chromium.prepare_launch(
        tmp_path / "pf_legacy_cross",
        "standard",
        True,
        chromium_platform=win_plat_preset,
        chromium_user_agent="",
    )
    ua_flags = [a for a in args if a.startswith("--user-agent=")]
    assert len(ua_flags) == 1
    assert "Windows NT 10.0; Win64; x64" in ua_flags[0]
    assert "Chrome/159.0.0.0" in ua_flags[0]


# ---------------------------------------------------------------------------
# Issue #113: Native translate clean disable & per-profile proxy isolation
# ---------------------------------------------------------------------------


def test_issue_113_native_translate_disable_scrubs_prefs_blocks_endpoints_and_routes_via_profile_proxy(
    api: TestClient,
    tmp_path: Path,
    monkeypatch,
):
    # 1. Previously-enabled profile Default/Preferences MUST be scrubbed to translate.enabled=False when disabled
    fake_bin = tmp_path / "Chromium"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_bin.chmod(0o755)
    monkeypatch.setattr(chromium, "resolve_build", lambda _v="": (fake_bin, "159.0.8154.113", frozenset()))
    monkeypatch.setattr(chromium, "chromium_owns_directory", lambda _p: False)
    monkeypatch.setattr(chromium, "_host_platform_family", lambda: "linux")

    pdir = tmp_path / "pf_tr_toggle"
    chromium.ensure_native_translate_preferences(pdir, enabled=True, target_lang="zh-CN")
    prefs_file = pdir / "Default" / "Preferences"
    assert json.loads(prefs_file.read_text(encoding="utf-8"))["translate"]["enabled"] is True

    args_off, _ = chromium.prepare_launch(
        pdir,
        "standard",
        True,
        native_translate_enabled=False,
    )
    assert json.loads(prefs_file.read_text(encoding="utf-8"))["translate"]["enabled"] is False
    assert any(
        a.startswith("--disable-features=") and "Translate" in a and "TranslateUI" in a
        for a in args_off
    )
    assert all(not a.startswith("--translate-script-url=") for a in args_off)

    # 2. Disabling translate in settings blocks /translate_a/l, /element.js, and /batch immediately (403)
    raw = TestClient(main.app)
    tk_plain = translator.get_translate_token()
    api.put("/api/v1/translate/config", json={"enabled": False}).raise_for_status()
    try:
        r_l = raw.get(f"/translate_a/l?client=chrome&hl=en&key={tk_plain}")
        assert r_l.status_code == 403
        assert r_l.json()["error"]["code"] == "TRANSLATE_DISABLED"

        r_js = raw.get(f"/api/v1/native-translate/element.js?tk={tk_plain}")
        assert r_js.status_code == 403
        assert r_js.json()["error"]["code"] == "TRANSLATE_DISABLED"

        r_b = raw.post(
            "/api/v1/native-translate/batch",
            headers={"X-Moltskin-Translate-Key": tk_plain},
            json={"texts": ["Hello world"]},
        )
        assert r_b.status_code == 403
        assert r_b.json()["error"]["code"] == "TRANSLATE_DISABLED"
    finally:
        api.put("/api/v1/translate/config", json={"enabled": True}).raise_for_status()

    # 3. Profile-scoped translate token routes outbound translation through the profile's bound proxy
    px = api.post(
        "/api/v1/proxies",
        json={
            "name": "Residential-US-113",
            "protocol": "http",
            "host": "198.51.100.213",
            "port": 8888,
            "username": "res_u",
            "password": "res_p",
        },
    ).raise_for_status().json()["data"]["id"]
    prof_px = api.post(
        "/api/v1/profiles",
        json={"name": "Proxied-Translate-113", "proxy_id": px},
    ).raise_for_status().json()["data"]["id"]

    tk_prof = translator.get_translate_token(prof_px)
    assert translator.verify_translate_token(tk_prof) is True
    assert translator.parse_translate_token(tk_prof) == (True, prof_px)
    # Tampering with profile_id invalidates HMAC signature
    assert translator.verify_translate_token(f"mtr_pf_other.{tk_prof.split('.', 1)[1]}") is False

    translator.clear_cache()
    observed_proxies: list[str | None] = []

    @contextmanager
    def _passthrough_proxy(url: str | None):
        yield url

    def _fake_bing_proxied(texts: list[str], target_lang: str, source_lang: str = "auto", *, proxy_url: str | None = None):
        observed_proxies.append(proxy_url)
        return ([f"PX_ZH:{t}" for t in texts], "en")

    monkeypatch.setattr(proxy_checker, "routed_proxy_url", _passthrough_proxy)
    monkeypatch.setattr(translator, "_translate_bing", _fake_bing_proxied)

    r_ok = raw.post(
        "/api/v1/native-translate/batch",
        headers={"X-Moltskin-Translate-Key": tk_prof},
        json={"texts": ["Isolated proxy request"], "target_lang": "zh-CN"},
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["data"]["translations"] == ["PX_ZH:Isolated proxy request"]
    assert observed_proxies == ["http://res_u:res_p@198.51.100.213:8888"]

    # 4. Fail-closed: if the profile's bound proxy fails (or bridge cannot open), NEVER fall back to direct IP
    translator.clear_cache()

    @contextmanager
    def _failed_bridge(_url: str | None):
        yield None

    monkeypatch.setattr(proxy_checker, "routed_proxy_url", _failed_bridge)
    r_fail_closed = raw.post(
        "/api/v1/native-translate/batch",
        headers={"X-Moltskin-Translate-Key": tk_prof},
        json={"texts": ["Must never leak direct IP"], "target_lang": "zh-CN"},
    )
    assert r_fail_closed.status_code == 502
    # _fake_bing_proxied was NOT called without proxy
    assert len(observed_proxies) == 1


# ---------------------------------------------------------------------------
# Issue #112: Regenerating fingerprint preserves existing Canvas/Audio noise
# ---------------------------------------------------------------------------


def test_issue_112_randomize_chromium_preserves_canvas_and_audio_noise_toggles(api: TestClient):
    # 1. Default isolation profile (both Canvas & Audio noise True) keeps both True on regenerate
    prof = api.post(
        "/api/v1/profiles",
        json={"name": "Noise-112", "chromium_canvas_noise": True, "chromium_audio_noise": True},
    ).raise_for_status().json()["data"]
    pid = prof["id"]
    assert prof["chromium_canvas_noise"] is True
    assert prof["chromium_audio_noise"] is True

    regen1 = api.post(f"/api/v1/profiles/{pid}/randomize-chromium", json={"os_family": "auto"}).raise_for_status().json()["data"]
    assert regen1["chromium_canvas_noise"] is True
    assert regen1["chromium_audio_noise"] is True

    # 2. Custom split setting (Canvas=True, Audio=False) is preserved individually across regenerate & reset-fingerprint
    api.patch(
        f"/api/v1/profiles/{pid}",
        json={"chromium_canvas_noise": True, "chromium_audio_noise": False},
    ).raise_for_status()

    regen2 = api.post(f"/api/v1/profiles/{pid}/randomize-chromium", json={}).raise_for_status().json()["data"]
    assert regen2["chromium_canvas_noise"] is True
    assert regen2["chromium_audio_noise"] is False

    reset_res = api.post(f"/api/v1/profiles/{pid}/reset-fingerprint", json={}).raise_for_status().json()["data"]
    assert reset_res["chromium_canvas_noise"] is True
    assert reset_res["chromium_audio_noise"] is False

    # 3. Explicit noise_mode override ("stealth" / "isolation") still works when caller explicitly asks for it
    stealth = api.post(
        f"/api/v1/profiles/{pid}/randomize-chromium",
        json={"noise_mode": "stealth"},
    ).raise_for_status().json()["data"]
    assert stealth["chromium_canvas_noise"] is False
    assert stealth["chromium_audio_noise"] is False

    iso = api.post(
        f"/api/v1/profiles/{pid}/randomize-chromium",
        json={"noise_mode": "isolation"},
    ).raise_for_status().json()["data"]
    assert iso["chromium_canvas_noise"] is True
    assert iso["chromium_audio_noise"] is True
