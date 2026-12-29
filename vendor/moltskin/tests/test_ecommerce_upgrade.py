"""Tests for Cross-Border E-Commerce upgrade: platforms, proxy IP conflict detection, and safe cache cleanup."""

from __future__ import annotations

from pathlib import Path
import pytest
from fastapi.testclient import TestClient

from moltskin.services.core import db, main
from moltskin.services.core.security import get_token


@pytest.fixture
def api(data_dir):
    db.init_db()
    with TestClient(
        main.app,
        headers={"Authorization": f"Bearer {get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client


def test_ecommerce_platforms_proxy_conflicts_and_safe_cache_cleanup(api):
    # 1. Create proxy with exit IP
    px = api.post(
        "/api/v1/proxies",
        json={"name": "us-isp-1", "protocol": "http", "host": "127.0.0.1", "port": 18081},
    )
    assert px.status_code == 201
    proxy_id = px.json()["data"]["id"]
    with db.session() as conn:
        conn.execute("UPDATE proxies SET exit_ip = ? WHERE id = ?", ("48.45.79.140", proxy_id))

    # 2. Verify all 7 new e-commerce platforms are accepted
    for plat in ("tiktok_shop", "shopify", "shopee", "temu", "ebay", "etsy", "walmart"):
        r = api.post(
            "/api/v1/profiles",
            json={"name": f"store-{plat}", "engine": "chromium", "social_platform": plat},
        )
        assert r.status_code == 201, f"Failed for {plat}: {r.text}"

    # 3. Two TikTok Shop stores on the same proxy must trigger conflict; different platform must not
    s1 = api.post(
        "/api/v1/profiles",
        json={"name": "TTS Store A", "engine": "chromium", "social_platform": "tiktok_shop", "proxy_id": proxy_id},
    ).json()["data"]
    s2 = api.post(
        "/api/v1/profiles",
        json={"name": "TTS Store B", "engine": "chromium", "social_platform": "tiktok_shop", "proxy_id": proxy_id},
    ).json()["data"]
    api.post(
        "/api/v1/profiles",
        json={"name": "Shopify Store C", "engine": "chromium", "social_platform": "shopify", "proxy_id": proxy_id},
    )

    conf = api.get("/api/v1/proxies/conflicts").json()["data"]
    assert len(conf["conflicts"]) == 1
    assert conf["conflicts"][0]["platform"] == "tiktok_shop"
    assert len(conf["conflicts"][0]["profiles"]) == 2
    assert {p["id"] for p in conf["conflicts"][0]["profiles"]} == {s1["id"], s2["id"]}
    assert proxy_id in conf["by_proxy"]

    # 4. Safe cache cleanup deletes Cache / Code Cache but preserves Cookies & Local Storage
    udir = Path(s1["user_data_dir"])
    cache_file = udir / "Default" / "Cache" / "blob.bin"
    code_cache_file = udir / "Default" / "Code Cache" / "js.bin"
    cookie_file = udir / "Default" / "Cookies"
    ls_file = udir / "Default" / "Local Storage" / "leveldb" / "000001.ldb"
    for f in (cache_file, code_cache_file, cookie_file, ls_file):
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(b"X" * 4096)

    cleared = api.post("/api/v1/profiles/clear-cache", json={"profile_ids": [s1["id"]]}).json()["data"]
    assert cleared["cleaned_profiles"] == 1
    assert cleared["freed_bytes"] >= 8192
    assert not cache_file.exists()
    assert not code_cache_file.exists()
    assert cookie_file.exists(), "Cookies must NEVER be deleted!"
    assert ls_file.exists(), "Local Storage must NEVER be deleted!"
