"""Regression tests for PR 4 proxy SSRF/dedup, compat, importers, and DB fixes."""

from __future__ import annotations

import io
import zipfile

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
import pytest

from moltskin.services.core import (
    adspower_compat,
    bitbrowser_compat,
    db,
    local_profile_import,
    proxy_checker,
    proxy_settings,
    table_import,
)


def test_proxy_refresh_url_blocks_noncanonical_ipv4_and_dns_fail_closed():
    for bad in ("http://127.1/rotate", "http://2130706433/rotate", "http://0x7f000001/rotate"):
        with pytest.raises(ValueError):
            proxy_checker.validate_refresh_url(bad)

    # DNS failure must fail closed rather than falling through to httpx(trust_env=True)
    with pytest.raises(ValueError):
        proxy_checker.trigger_proxy_refresh("https://nonexistent.invalid.moltskin.test/rotate", timeout=1.0)


def test_proxy_settings_ipv6_relay_brackets_and_password_only_url():
    parsed = proxy_settings.parse_relay_url("http://[::1]:7890")
    assert parsed is not None
    assert parsed["url"] == "http://[::1]:7890"
    assert proxy_checker._proxy_url("http", "1.2.3.4", 8080, username="", password="secret") == "http://:secret@1.2.3.4:8080"


def test_bitbrowser_op_browser_pids_alive_does_not_crash_missing_user_data_dir(data_dir):
    db.init_db()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO profiles(id, name, user_data_dir, status, created_at, updated_at) "
            "VALUES ('pf_bb1', 'BB1', ?, 'running', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            (str(data_dir / "pf_bb1"),),
        )
        conn.execute(
            "INSERT INTO sessions(id, profile_id, pid, state, started_at) "
            "VALUES ('sess_bb1', 'pf_bb1', 999999, 'running', '2026-01-01T00:00:00Z')"
        )
    res = bitbrowser_compat.op_browser_pids({}, alive_only=True)
    assert res["success"] is True
    assert isinstance(res["data"], dict)


def test_password_aware_proxy_dedup_does_not_overwrite_shared_sticky_sessions(data_dir):
    db.init_db()
    with db.session() as conn:
        id1, ok1, err1 = bitbrowser_compat._resolve_or_create_proxy(
            conn,
            {"proxyType": "http", "host": "geo.example.com", "port": 9000, "proxyUserName": "u1", "proxyPassword": "session-a"},
            "2026-01-01T00:00:00Z",
        )
        id2, ok2, err2 = bitbrowser_compat._resolve_or_create_proxy(
            conn,
            {"proxyType": "http", "host": "geo.example.com", "port": 9000, "proxyUserName": "u1", "proxyPassword": "session-b"},
            "2026-01-01T00:00:00Z",
        )
        assert ok1 and ok2 and not err1 and not err2
        assert id1 != id2


def test_adspower_stop_idempotent_on_not_running(data_dir):
    db.init_db()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO profiles(id, name, user_data_dir, status, created_at, updated_at) "
            "VALUES ('pf_ap1', 'AP1', ?, 'ready', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            (str(data_dir / "pf_ap1"),),
        )
    res = adspower_compat.op_browser_stop({"user_id": "pf_ap1"})
    assert res["code"] == 0


def test_xlsx_skips_cjk_rph_phonetic_runs():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(
            "xl/sharedStrings.xml",
            '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            "<si><t>東京店</t><rPh sb='0' eb='2'><t>トウキョウ</t></rPh></si>"
            "</sst>",
        )
        zf.writestr(
            "xl/worksheets/sheet1.xml",
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData>'
            "</worksheet>",
        )
    rows = table_import.read_xlsx_bytes(buf.getvalue())
    assert rows == [["東京店"]]


def test_local_profile_import_decrypt_v10_handles_v24_sha256_prefix():
    key = b"0123456789abcdef"
    raw = (b"\xde\xad\xbe\xef" * 8) + b"cookie-value-123"
    pad_len = 16 - (len(raw) % 16)
    padded = raw + bytes([pad_len]) * pad_len
    enc = Cipher(algorithms.AES(key), modes.CBC(b" " * 16)).encryptor()
    blob = b"v10" + enc.update(padded) + enc.finalize()
    assert local_profile_import._decrypt_v10_with_key(blob, key) == "cookie-value-123"
