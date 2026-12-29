"""Tests for the Fernet-encrypted Password Vault API and storage."""

from __future__ import annotations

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


def test_vault_crud_encryption_totp_and_profile_import(api):
    # 1. Generate strong password
    gen = api.get("/api/v1/vault/generate-password")
    assert gen.status_code == 200
    pw = gen.json()["data"]["password"]
    assert len(pw) >= 18

    # 2. Create encrypted vault item with TOTP
    secret_pw = "SuperSecret#Vault2026!"
    totp_b32 = "JBSWY3DPEHPK3PXP"
    created = api.post(
        "/api/v1/vault",
        json={
            "title": "TikTok US Store",
            "platform": "TikTok",
            "site_url": "https://www.tiktok.com/login",
            "username": "shop@example.com",
            "password": secret_pw,
            "totp_secret": totp_b32,
            "notes": "primary store",
        },
    )
    assert created.status_code == 201, created.text
    item = created.json()["data"]
    vid = item["id"]
    assert item["has_password"] is True
    assert item["has_totp"] is True
    assert len(item["totp_code"]) == 6
    assert item["totp_code"].isdigit()
    assert "password" not in item
    assert "totp_secret" not in item

    # 3. Verify SQLite stores Fernet ciphertext (never plaintext)
    with db.session() as conn:
        raw = conn.execute("SELECT password_enc, totp_secret_enc FROM vault_items WHERE id = ?", (vid,)).fetchone()
    assert raw["password_enc"] and secret_pw not in raw["password_enc"]
    assert raw["totp_secret_enc"] and totp_b32 not in raw["totp_secret_enc"]

    # 4. List & search never expose plaintext password
    listed = api.get("/api/v1/vault?q=TikTok")
    assert listed.status_code == 200
    items = listed.json()["data"]
    assert len(items) == 1
    assert "password" not in items[0]

    # 5. Reveal decrypts password accurately
    rev = api.post(f"/api/v1/vault/{vid}/reveal")
    assert rev.status_code == 200
    assert rev.json()["data"]["password"] == secret_pw
    assert len(rev.json()["data"]["totp_code"]) == 6

    # 6. Update title without overwriting password
    upd = api.patch(f"/api/v1/vault/{vid}", json={"title": "TikTok US Main"})
    assert upd.status_code == 200
    assert upd.json()["data"]["title"] == "TikTok US Main"
    assert api.post(f"/api/v1/vault/{vid}/reveal").json()["data"]["password"] == secret_pw

    # 7. Import from profiles & deduplicate
    p_resp = api.post(
        "/api/v1/profiles",
        json={
            "name": "Import Source",
            "engine": "chromium",
            "social_platform": "x",
            "account_username": "@builder_x",
            "account_password": "ProfilePassword!99",
        },
    )
    assert p_resp.status_code == 201
    imp1 = api.post("/api/v1/vault/import-from-profiles").json()["data"]
    assert imp1["imported"] == 1
    imp2 = api.post("/api/v1/vault/import-from-profiles").json()["data"]
    assert imp2["imported"] == 0
    assert imp2["skipped"] >= 1

    # 8. Delete works
    assert api.delete(f"/api/v1/vault/{vid}").status_code == 200
    assert api.post(f"/api/v1/vault/{vid}/reveal").status_code == 404


def test_profile_listing_batches_only_visible_vault_rows(api, monkeypatch):
    ids = [
        api.post("/api/v1/profiles", json={"name": name}).raise_for_status().json()["data"]["id"]
        for name in ("A alpha", "B beta", "C gamma", "D delta")
    ]
    with db.session() as conn:
        conn.execute(
            "UPDATE profiles SET social_platform='x,tiktok', account_username='legacy', "
            "account_password='opaque' WHERE id=?", (ids[0],),
        )
        conn.executemany(
            "INSERT INTO vault_items(id,title,platform,username,profile_id,password_enc,totp_secret_enc,"
            "created_at,updated_at) VALUES (?,'test',?,?,?,?,?,'2026',?)",
            [
                ("old", "x", "obsolete", ids[0], "opaque", "", "2026-01"),
                ("new", "x", "", ids[0], "", "opaque", "2026-03"),
                ("other", "tiktok", "other", ids[0], "opaque", "", "2026-02"),
                ("off-page", "x", "hidden", ids[-1], "opaque", "", "2026-01"),
            ],
        )
    expected = [api.get(f"/api/v1/profiles/{pid}").raise_for_status().json()["data"] for pid in ids[:3]]
    reads = []
    connect = db.connect

    def traced():
        conn = connect()
        conn.set_trace_callback(lambda q: reads.append(q) if "FROM vault_items" in q else None)
        return conn

    monkeypatch.setattr(db, "connect", traced)
    url = "/api/v1/profiles?sort=name&order=asc&page_size=3"
    response = api.get(url).raise_for_status()
    items = response.json()["data"]["items"]
    assert len(reads) == 1 and ids[-1] not in reads[0]
    assert items == expected
    assert "opaque" not in response.text and "obsolete" not in response.text
    first = items[0]
    assert first["has_account_password"] and first["has_totp"]
    assert first["platform_accounts"]["x"]["username"] == "legacy"
    assert first["platform_accounts"]["tiktok"]["username"] == "other"
    assert items[1]["platform_accounts"] == {}
    for option in ("status_only=true", "identity_only=true", "page=99"):
        api.get(f"{url}&{option}").raise_for_status()
    assert len(reads) == 1
