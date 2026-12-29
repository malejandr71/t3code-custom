"""Unit tests for Chrome Web Store URL / ID one-click CRX extension installation."""

from __future__ import annotations

import hashlib
import io
import json
import struct
import zipfile

import httpx
import pytest
from fastapi.testclient import TestClient

from moltskin.services.core import extensions, main, security


def _chrome_id_from_pubkey(pubkey: bytes) -> str:
    digest = hashlib.sha256(pubkey).digest()[:16]
    return "".join(chr(ord("a") + (b >> 4)) + chr(ord("a") + (b & 0x0F)) for b in digest)


def _encode_varint(n: int) -> bytes:
    out = bytearray()
    while True:
        chunk = n & 0x7F
        n >>= 7
        if n:
            out.append(chunk | 0x80)
        else:
            out.append(chunk)
            break
    return bytes(out)


def _build_minimal_crx3(name: str = "Demo Store Ext", version: str = "1.2.3") -> tuple[bytes, str]:
    """Build a syntactically valid CRX3 archive containing manifest.json and a fake SPKI pubkey."""
    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "manifest.json",
            json.dumps(
                {
                    "manifest_version": 3,
                    "name": name,
                    "version": version,
                    "description": "Installed from store test",
                }
            ),
        )
    zip_bytes = zbuf.getvalue()

    pubkey = b"moltskin-test-spki-pubkey-material-0001"
    store_id = _chrome_id_from_pubkey(pubkey)

    # CRX3 protobuf: CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2 { bytes public_key = 1; } }
    proof_msg = b"\x0a" + _encode_varint(len(pubkey)) + pubkey
    header_msg = b"\x12" + _encode_varint(len(proof_msg)) + proof_msg
    crx3 = b"Cr24" + struct.pack("<II", 3, len(header_msg)) + header_msg + zip_bytes
    return crx3, store_id


@pytest.fixture
def api(data_dir):
    with TestClient(main.app, headers={"Authorization": f"Bearer {security.get_token()}"}) as client:
        yield client


def test_parse_store_extension_id_variants_and_ssrf_rejection():
    valid_id = "nkbihfbeogaeaoehlefnkodbefgpgknn"
    assert extensions.parse_store_extension_id(valid_id) == valid_id
    assert extensions.parse_store_extension_id(valid_id.upper()) == valid_id
    assert (
        extensions.parse_store_extension_id(
            f"https://chromewebstore.google.com/detail/metamask/{valid_id}?hl=en"
        )
        == valid_id
    )
    assert (
        extensions.parse_store_extension_id(
            f"https://chrome.google.com/webstore/detail/metamask/{valid_id}"
        )
        == valid_id
    )
    assert (
        extensions.parse_store_extension_id(
            f"https://clients2.google.com/service/update2/crx?id={valid_id}&uc"
        )
        == valid_id
    )

    for bad in (
        "",
        "not-an-id",
        "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",  # z outside a-p
        f"https://evil.example.com/detail/foo/{valid_id}",
        f"http://127.0.0.1:8765/detail/{valid_id}",
        f"file:///etc/passwd#{valid_id}",
    ):
        with pytest.raises(ValueError):
            extensions.parse_store_extension_id(bad)


def test_download_store_crx_follows_google_cdn_and_blocks_evil_redirects():
    crx_bytes, store_id = _build_minimal_crx3("MetaTest", "2.0.0")

    def ok_handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "clients2.google.com":
            return httpx.Response(
                302,
                headers={"location": "https://clients2.googleusercontent.com/crx/blobs/test.crx"},
            )
        if request.url.host == "clients2.googleusercontent.com":
            return httpx.Response(200, content=crx_bytes)
        return httpx.Response(404)

    with httpx.Client(transport=httpx.MockTransport(ok_handler), follow_redirects=False) as client:
        downloaded = extensions.download_store_crx(store_id, prod_version="159.0.8154.59", client=client)
    assert downloaded == crx_bytes

    # Redirect to non-Google host must be blocked before fetching
    def evil_redirect(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"location": "https://evil.attacker.invalid/pwn.crx"})

    with httpx.Client(transport=httpx.MockTransport(evil_redirect), follow_redirects=False) as client:
        with pytest.raises(ValueError, match="白名单"):
            extensions.download_store_crx(store_id, client=client)

    # HTTP downgrade redirect must also be blocked
    def http_redirect(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"location": "http://clients2.googleusercontent.com/crx/test.crx"})

    with httpx.Client(transport=httpx.MockTransport(http_redirect), follow_redirects=False) as client:
        with pytest.raises(ValueError, match="白名单"):
            extensions.download_store_crx(store_id, client=client)

    # 204 No Content gives helpful message
    def no_content(request: httpx.Request) -> httpx.Response:
        return httpx.Response(204)

    with httpx.Client(transport=httpx.MockTransport(no_content), follow_redirects=False) as client:
        with pytest.raises(ValueError, match="未提供"):
            extensions.download_store_crx(store_id, client=client)


def test_from_store_api_install_bind_and_dedup(api, monkeypatch):
    crx_bytes, store_id = _build_minimal_crx3("Store Wallet", "3.4.5")
    calls: list[str] = []

    def fake_download(sid: str) -> bytes:
        calls.append(sid)
        return crx_bytes

    monkeypatch.setattr(extensions, "download_store_crx", fake_download)

    prof = api.post("/api/v1/profiles", json={"name": "Ext-Target-Win"}).raise_for_status().json()["data"]

    # First install via full Chrome Web Store URL + immediate profile binding
    url = f"https://chromewebstore.google.com/detail/store-wallet/{store_id}"
    r1 = api.post("/api/v1/extensions/from-store", json={"source": url, "profile_ids": [prof["id"]]})
    assert r1.status_code == 201
    d1 = r1.json()["data"]
    assert d1["name"] == "Store Wallet"
    assert d1["version"] == "3.4.5"
    assert d1["chrome_id"] == store_id
    assert d1["store_id"] == store_id
    assert d1["already_installed"] is False
    assert d1["profile_ids"] == [prof["id"]]
    assert calls == [store_id]

    # Second install with same ID is idempotent (no duplicate download or duplicate row)
    r2 = api.post("/api/v1/extensions/from-store", json={"source": store_id})
    assert r2.status_code == 201
    d2 = r2.json()["data"]
    assert d2["id"] == d1["id"]
    assert d2["already_installed"] is True
    assert calls == [store_id]

    # Invalid store URL -> 422
    r_bad = api.post("/api/v1/extensions/from-store", json={"source": "https://example.com/bad"})
    assert r_bad.status_code == 422

    # Unauthenticated & read-only scoped tokens denied
    assert api.post("/api/v1/extensions/from-store", json={"source": store_id}, headers={"Authorization": "Bearer bad"}).status_code == 401
    ro = security.create_scoped_token(name="ro-ext", scopes=["read-only"])
    assert api.post(
        "/api/v1/extensions/from-store",
        json={"source": store_id},
        headers={"Authorization": f"Bearer {ro['token']}"},
    ).status_code == 403
