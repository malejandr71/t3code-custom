"""Regression tests for Chrome Native Translate local gateway, prefs, auth & UI."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess

from fastapi.testclient import TestClient
import pytest

from moltskin.services.core import chromium, db, main, security, translator


@pytest.fixture(autouse=True)
def _isolated_db(data_dir):
    db.init_db()
    return data_dir


@pytest.fixture
def api(builtin_plugins):
    with TestClient(
        main.app,
        headers={"Authorization": f"Bearer {security.get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client


def test_translate_token_is_least_privilege_and_isolated():
    master = security.get_token()
    tr_tok = translator.get_translate_token()
    assert tr_tok.startswith("mtr_")
    assert tr_tok != master
    assert translator.verify_translate_token(tr_tok) is True
    assert translator.verify_translate_token("mtr_wrong") is False

    raw = TestClient(main.app)
    # Missing token -> 401
    assert raw.get("/api/v1/native-translate/element.js").status_code == 401
    assert raw.post("/api/v1/native-translate/batch", json={"texts": ["Hello"]}).status_code == 401

    # Valid translate token grants access ONLY to /api/v1/native-translate/*
    r_js = raw.get(f"/api/v1/native-translate/element.js?tk={tr_tok}")
    assert r_js.status_code == 200
    assert "application/javascript" in r_js.headers.get("content-type", "")
    assert "google.translate.TranslateService" in r_js.text
    assert "cr.googleTranslate.onTranslateElementLoad" in r_js.text

    # Translate token MUST NOT access regular admin endpoints
    assert raw.get("/api/v1/profiles", headers={"Authorization": f"Bearer {tr_tok}"}).status_code == 401
    assert raw.get("/api/v1/profiles", headers={"X-Moltskin-Translate-Key": tr_tok}).status_code == 401

    # Chrome native language list endpoint `/translate_a/l`
    assert raw.get("/translate_a/l").status_code == 401
    r_langs = raw.get(f"/translate_a/l?client=chrome&hl=en&key={tr_tok}")
    assert r_langs.status_code == 200
    langs_data = r_langs.json()
    assert "zh-CN" in langs_data["tl"] and "en" in langs_data["sl"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node required for JS syntax check")
def test_rendered_element_js_has_valid_syntax(tmp_path: Path):
    for mode in ("replace", "bilingual"):
        js_src = translator.render_native_element_js(display_mode=mode, default_target_lang="zh-CN")
        js_file = tmp_path / f"element_{mode}.js"
        js_file.write_text(js_src, encoding="utf-8")
        proc = subprocess.run(["node", "--check", str(js_file)], capture_output=True, text=True)
        assert proc.returncode == 0, proc.stderr
        assert "tag === 'HTML' || tag === 'BODY'" in js_src


def test_translate_batch_caches_in_sqlite_and_falls_back(monkeypatch):
    translator.clear_cache()
    bing_calls = 0
    google_calls = 0

    def _fake_bing(texts: list[str], target_lang: str, source_lang: str = "auto"):
        nonlocal bing_calls
        bing_calls += 1
        return ([f"ZH:{t}" for t in texts], "en")

    monkeypatch.setattr(translator, "_translate_bing", _fake_bing)

    res1 = translator.translate_batch(
        ["Hello world", "Settings", "12345", "https://example.com", "Hello world"],
        target_lang="zh-CN",
        engine="auto",
    )
    assert res1["engine"] == "bing"
    assert res1["detected_lang"] == "en"
    assert res1["translations"][0] == "ZH:Hello world"
    assert res1["translations"][1] == "ZH:Settings"
    assert res1["translations"][2] == "12345"  # numbers skipped
    assert res1["translations"][3] == "https://example.com"  # URLs skipped
    assert res1["translations"][4] == "ZH:Hello world"  # deduplicated
    assert bing_calls == 1
    assert res1["cached"] == 0
    assert res1["translated"] == 2

    # Second call hits SQLite cache with ZERO upstream network calls!
    res2 = translator.translate_batch(["Hello world", "Settings"], target_lang="zh-CN", engine="auto")
    assert bing_calls == 1
    assert res2["engine"] == "cache"
    assert res2["cached"] == 2
    assert res2["translated"] == 0
    assert res2["translations"] == ["ZH:Hello world", "ZH:Settings"]

    # Fallback: Bing raises -> auto switches cleanly to Google
    def _broken_bing(*a, **kw):
        raise RuntimeError("Bing 503")

    def _fake_google(texts: list[str], target_lang: str, source_lang: str = "auto"):
        nonlocal google_calls
        google_calls += 1
        return ([f"G:{t}" for t in texts], "en")

    monkeypatch.setattr(translator, "_translate_bing", _broken_bing)
    monkeypatch.setattr(translator, "_translate_google", _fake_google)

    res3 = translator.translate_batch(["Checkout now"], target_lang="zh-CN", engine="auto")
    assert google_calls == 1
    assert res3["engine"] == "google"
    assert res3["translations"] == ["G:Checkout now"]


def test_translate_config_and_batch_http_endpoints(api, monkeypatch):
    monkeypatch.setattr(
        translator,
        "_translate_bing",
        lambda texts, target_lang, source_lang="auto": ([f"译:{t}" for t in texts], "en"),
    )
    translator.clear_cache()

    cfg0 = api.get("/api/v1/translate/config").raise_for_status().json()["data"]
    assert cfg0["enabled"] is True
    assert cfg0["engine"] == "auto"

    cfg1 = api.put(
        "/api/v1/translate/config",
        json={"enabled": True, "engine": "bing", "target_lang": "ja", "display_mode": "bilingual"},
    ).raise_for_status().json()["data"]
    assert cfg1["engine"] == "bing"
    assert cfg1["target_lang"] == "ja"
    assert cfg1["display_mode"] == "bilingual"

    # Translate batch via isolated-world header token (without master Bearer token)
    raw = TestClient(main.app)
    tr_tok = translator.get_translate_token()
    r_batch = raw.post(
        "/api/v1/native-translate/batch",
        headers={"X-Moltskin-Translate-Key": tr_tok, "Origin": "http://127.0.0.1:8765"},
        json={"texts": ["Good morning"], "source_lang": "auto", "target_lang": "ja"},
    )
    assert r_batch.status_code == 200
    assert r_batch.json()["data"]["translations"] == ["译:Good morning"]

    # Test endpoint + clear cache
    r_test = api.post("/api/v1/translate/test", json={"text": "Hello", "target_lang": "zh-CN", "engine": "bing"})
    assert r_test.status_code == 200
    assert r_test.json()["data"]["translated"] == "译:Hello"

    r_clr = api.post("/api/v1/translate/clear-cache")
    assert r_clr.status_code == 200
    assert r_clr.json()["data"]["cache_entries"] == 0

    # Reset back to defaults
    api.put(
        "/api/v1/translate/config",
        json={"enabled": True, "engine": "auto", "target_lang": "zh-CN", "display_mode": "replace"},
    ).raise_for_status()


def test_native_translate_preferences_never_touch_fingerprint_locale(tmp_path: Path):
    pdir = tmp_path / "pf_us"
    default_dir = pdir / "Default"
    default_dir.mkdir(parents=True)
    prefs_path = default_dir / "Preferences"
    prefs_path.write_text(json.dumps({"intl": {"accept_languages": "en-US,en"}}), encoding="utf-8")

    changed = chromium.ensure_native_translate_preferences(pdir, enabled=True, target_lang="zh-CN")
    assert changed is True
    saved = json.loads(prefs_path.read_text(encoding="utf-8"))
    assert saved["translate"]["enabled"] is True
    assert saved["translate_recent_target"] == "zh-CN"
    assert "zh-CN" in saved["translate_blocked_languages"]
    # Fingerprint locale MUST remain 100% untouched!
    assert saved["intl"]["accept_languages"] == "en-US,en"


def test_chromium_prepare_launch_and_env_wire_native_translate(tmp_path: Path, monkeypatch):
    fake_bin = tmp_path / "Chromium"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    fake_bin.chmod(0o755)
    monkeypatch.setattr(chromium, "resolve_build", lambda _v="": (fake_bin, "159.0.8154.113", frozenset()))
    monkeypatch.setattr(chromium, "chromium_owns_directory", lambda _p: False)
    monkeypatch.setattr(chromium, "_host_platform_family", lambda: "linux")

    pdir = tmp_path / "prof"
    args, _ver = chromium.prepare_launch(
        pdir,
        "standard",
        True,
        browser_language="en-US",
        native_translate_enabled=True,
        native_translate_target_lang="zh-CN",
        native_translate_script_url="http://127.0.0.1:8765/api/v1/native-translate/element.js?tk=mtr_demo",
        native_translate_security_origin="http://127.0.0.1:8765/",
    )
    assert "--translate-script-url=http://127.0.0.1:8765/api/v1/native-translate/element.js?tk=mtr_demo" in args
    assert "--translate-security-origin=http://127.0.0.1:8765/" in args
    assert all(not a.startswith("--load-extension") for a in args)

    env = chromium.launch_environment("America/New_York", google_api_key="mtr_demo")
    assert env is not None
    assert env["GOOGLE_API_KEY"] == "mtr_demo"
    assert env.get("TZ") == "America/New_York"
