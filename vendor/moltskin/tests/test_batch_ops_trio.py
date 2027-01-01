"""Regression tests for the main-list Batch Operations Trio:
1. Batch proxy assignment (1-to-1 anti-reuse, shared, direct unbind, skip running, multi-line parser)
2. Batch group / module / tags (append, replace, clear) / startup URLs
3. Batch cache cleanup preserving Cookies & login state while skipping running profiles
"""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from moltskin.services.core import config, db, main
from moltskin.services.core.security import get_token


@pytest.fixture
def api(data_dir: Path):
    db.init_db()
    with TestClient(
        main.app,
        headers={"Authorization": f"Bearer {get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client


def test_batch_proxy_one_to_one_anti_reuse_running_guard_shared_and_direct(api: TestClient):
    p1 = api.post("/api/v1/profiles", json={"name": "Win-01"}).raise_for_status().json()["data"]["id"]
    p2 = api.post("/api/v1/profiles", json={"name": "Win-02"}).raise_for_status().json()["data"]["id"]
    p3 = api.post("/api/v1/profiles", json={"name": "Win-03"}).raise_for_status().json()["data"]["id"]
    p4 = api.post("/api/v1/profiles", json={"name": "Win-04"}).raise_for_status().json()["data"]["id"]

    # Mark Win-02 as running -> must be skipped untouched!
    with db.session() as conn:
        conn.execute("UPDATE profiles SET status='running' WHERE id=?", (p2,))

    # 1. Fail-fast 422 on malformed line without mutating any profile
    bad_resp = api.post(
        "/api/v1/profiles/batch-proxy",
        json={
            "profile_ids": [p1, p2, p3, p4],
            "mode": "one_to_one",
            "proxy_text": "198.11.36.187:1324:user1:pass1\nnot_a_valid_proxy_line:abc",
            "default_protocol": "socks5",
        },
    )
    assert bad_resp.status_code == 422
    assert api.get(f"/api/v1/profiles/{p1}").raise_for_status().json()["data"]["proxy"] is None

    # 2. Supply 2 proxies for 4 selected windows (1 running, 3 eligible):
    #    - Win-01 gets proxy #1
    #    - Win-02 is skipped (running)
    #    - Win-03 gets proxy #2
    #    - Win-04 is skipped (no proxy reused! remains None)
    paste_two = (
        "198.11.36.187:1324:user01:pass01\n"
        '美国\ncurl -U "user02:pass02" -x "isp.decodo.com:10001"\n'
    )
    r1 = api.post(
        "/api/v1/profiles/batch-proxy",
        json={
            "profile_ids": [p1, p2, p3, p4],
            "mode": "one_to_one",
            "proxy_text": paste_two,
            "default_protocol": "socks5",
        },
    ).raise_for_status().json()["data"]
    assert r1["updated"] == 2
    assert r1["skipped_running"] == 1
    assert r1["skipped_unassigned"] == 1

    d1 = api.get(f"/api/v1/profiles/{p1}").raise_for_status().json()["data"]
    d2 = api.get(f"/api/v1/profiles/{p2}").raise_for_status().json()["data"]
    d3 = api.get(f"/api/v1/profiles/{p3}").raise_for_status().json()["data"]
    d4 = api.get(f"/api/v1/profiles/{p4}").raise_for_status().json()["data"]
    proxies_by_id = {x["id"]: x for x in api.get("/api/v1/proxies").raise_for_status().json()["data"]}
    assert d1["proxy"] is not None
    assert proxies_by_id[d1["proxy"]["id"]]["host"] == "198.11.36.187"
    assert proxies_by_id[d1["proxy"]["id"]]["protocol"] == "socks5"
    assert d2["proxy"] is None  # running window untouched
    assert d3["proxy"] is not None
    assert proxies_by_id[d3["proxy"]["id"]]["host"] == "isp.decodo.com"
    assert proxies_by_id[d3["proxy"]["id"]]["port"] == 10001
    assert d4["proxy"] is None  # never reuses proxy #1 or #2!
    assert d1["proxy"]["id"] != d3["proxy"]["id"]

    # 3. Shared mode binds all non-running windows to one rotating channel
    r_shared = api.post(
        "/api/v1/profiles/batch-proxy",
        json={
            "profile_ids": [p1, p2, p3, p4],
            "mode": "shared",
            "proxy_id": d3["proxy"]["id"],
        },
    ).raise_for_status().json()["data"]
    assert r_shared["updated"] == 3
    assert r_shared["skipped_running"] == 1
    for pid in (p1, p3, p4):
        assert api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]["proxy"]["id"] == d3["proxy"]["id"]
    assert api.get(f"/api/v1/profiles/{p2}").raise_for_status().json()["data"]["proxy"] is None

    # 4. Direct mode unbinds all non-running windows
    r_direct = api.post(
        "/api/v1/profiles/batch-proxy",
        json={"profile_ids": [p1, p2, p3, p4], "mode": "direct"},
    ).raise_for_status().json()["data"]
    assert r_direct["updated"] == 3
    assert r_direct["skipped_running"] == 1
    for pid in (p1, p2, p3, p4):
        assert api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]["proxy"] is None


def test_batch_tags_append_replace_clear_and_batch_startup_urls(api: TestClient):
    p1 = api.post("/api/v1/profiles", json={"name": "Tag-1", "tags": ["老号", "美区"]}).raise_for_status().json()["data"]["id"]
    p2 = api.post("/api/v1/profiles", json={"name": "Tag-2", "tags": ["日区"]}).raise_for_status().json()["data"]["id"]

    # Append mode preserves existing tags & deduplicates
    api.post(
        "/api/v1/profiles/batch",
        json={"action": "tag", "ids": [p1, p2], "tags": ["美区", "12月新批"], "tag_mode": "append"},
    ).raise_for_status()
    assert api.get(f"/api/v1/profiles/{p1}").raise_for_status().json()["data"]["tags"] == ["老号", "美区", "12月新批"]
    assert api.get(f"/api/v1/profiles/{p2}").raise_for_status().json()["data"]["tags"] == ["日区", "美区", "12月新批"]

    # Replace mode overwrites cleanly
    api.post(
        "/api/v1/profiles/batch",
        json={"action": "tag", "ids": [p1, p2], "tags": ["主力店"], "tag_mode": "replace"},
    ).raise_for_status()
    assert api.get(f"/api/v1/profiles/{p1}").raise_for_status().json()["data"]["tags"] == ["主力店"]
    assert api.get(f"/api/v1/profiles/{p2}").raise_for_status().json()["data"]["tags"] == ["主力店"]

    # Clear mode removes all tags
    api.post(
        "/api/v1/profiles/batch",
        json={"action": "tag", "ids": [p1, p2], "tags": [], "tag_mode": "clear"},
    ).raise_for_status()
    assert api.get(f"/api/v1/profiles/{p1}").raise_for_status().json()["data"]["tags"] == []

    # Batch startup URLs: rejects unsafe scheme, applies valid URLs, and supports switching to restore/blank
    bad_url = api.post(
        "/api/v1/profiles/batch",
        json={"action": "startup", "ids": [p1, p2], "startup_page": "custom", "startup_urls": ["javascript:alert(1)"]},
    )
    assert bad_url.status_code == 422

    empty_custom = api.post(
        "/api/v1/profiles/batch",
        json={"action": "startup", "ids": [p1, p2], "startup_page": "custom", "startup_urls": []},
    )
    assert empty_custom.status_code == 422

    api.post(
        "/api/v1/profiles/batch",
        json={
            "action": "startup",
            "ids": [p1, p2],
            "startup_page": "custom",
            "startup_urls": ["https://www.tiktok.com/", "https://sellercentral.amazon.com/"],
        },
    ).raise_for_status()
    for pid in (p1, p2):
        prof = api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]
        assert prof["startup_page"] == "custom"
        assert prof["startup_urls"] == ["https://www.tiktok.com/", "https://sellercentral.amazon.com/"]

    api.post(
        "/api/v1/profiles/batch",
        json={"action": "startup", "ids": [p1, p2], "startup_page": "restore"},
    ).raise_for_status()
    for pid in (p1, p2):
        prof = api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"]
        assert prof["startup_page"] == "restore"
        assert prof["startup_urls"] == []


def test_batch_clear_cache_preserves_cookies_and_skips_running_profiles(api: TestClient):
    p_clean = api.post("/api/v1/profiles", json={"name": "Cache-Closed"}).raise_for_status().json()["data"]["id"]
    p_run = api.post("/api/v1/profiles", json={"name": "Cache-Running"}).raise_for_status().json()["data"]["id"]

    with db.session() as conn:
        conn.execute("UPDATE profiles SET status='running' WHERE id=?", (p_run,))

    dir_clean = config.PROFILES_DIR / p_clean / "Default"
    dir_run = config.PROFILES_DIR / p_run / "Default"
    for d in (dir_clean, dir_run):
        (d / "Cache").mkdir(parents=True, exist_ok=True)
        (d / "Cache" / "blob.bin").write_bytes(b"x" * 65536)
        (d / "Code Cache").mkdir(parents=True, exist_ok=True)
        (d / "Code Cache" / "js.bin").write_bytes(b"y" * 32768)
        (d / "Network").mkdir(parents=True, exist_ok=True)
        (d / "Network" / "Cookies").write_bytes(b" precious-login-session-cookies ")
        (d / "Local Storage" / "leveldb").mkdir(parents=True, exist_ok=True)
        (d / "Local Storage" / "leveldb" / "0001.ldb").write_bytes(b"login-token")

    res = api.post("/api/v1/profiles/clear-cache", json={"profile_ids": [p_clean, p_run]}).raise_for_status().json()["data"]
    assert res["cleaned_profiles"] == 1
    assert res["skipped_running"] == 1
    assert res["freed_bytes"] >= 98304

    # Closed profile: cache wiped, Cookies & Local Storage 100% preserved!
    assert not (dir_clean / "Cache").exists()
    assert not (dir_clean / "Code Cache").exists()
    assert (dir_clean / "Network" / "Cookies").read_bytes() == b" precious-login-session-cookies "
    assert (dir_clean / "Local Storage" / "leveldb" / "0001.ldb").read_bytes() == b"login-token"

    # Running profile: untouched
    assert (dir_run / "Cache" / "blob.bin").is_file()


def test_batch_trio_ui_wiring_present_in_html_and_js():
    from moltskin.services.core import web_templates

    root = Path(__file__).resolve().parents[1]
    core_html = (root / "web" / "partials" / "pages" / "core.html").read_text(encoding="utf-8")
    modals_html = web_templates.render_index_html()
    actions_js = (root / "web" / "js" / "profiles-actions.js").read_text(encoding="utf-8")

    assert 'data-batch="batch-proxy"' in core_html
    assert 'id="batchMoreBtn"' in core_html
    for modal_id in ("batchProxyMask", "batchTagsMask", "batchStartupMask"):
        assert f'id="{modal_id}"' in modals_html
    for action_key in ("batch-proxy", "clear-cache", "startup", "/profiles/batch-proxy"):
        assert action_key in actions_js
