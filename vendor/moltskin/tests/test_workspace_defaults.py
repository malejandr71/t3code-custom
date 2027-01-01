"""Starter account windows must not inherit example authenticator credentials."""

import base64
from hashlib import sha256
import secrets

from cryptography.fernet import Fernet
from fastapi import HTTPException
import pytest

from moltskin.services.core import db, main, recycle, workspace_defaults
from moltskin.services.core.secret_store import encrypt
from moltskin.services.routers import social_suite


@pytest.fixture
def seeded_workspace(data_dir, monkeypatch):
    for key in ("MOLTSKIN_DEFAULT_PROXY_US", "MOLTSKIN_DEFAULT_PROXY_SG"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("MOLTSKIN_CHROMIUM_BINARY", str(data_dir / "no-browser"))
    monkeypatch.setenv("MOLTSKIN_CHROMIUM_BUILDS_DIR", str(data_dir / "no-builds"))
    result = workspace_defaults.provision_workspace(probe_live=False)
    assert result["seeded"]
    return result["profile_ids"]


def test_seeded_workspace_starts_without_authenticator_credentials(seeded_workspace):
    assert len(seeded_workspace) == len(workspace_defaults.DEFAULT_PROFILES) == 8
    with db.session() as conn:
        populated = conn.execute(
            "SELECT COUNT(*) FROM profiles WHERE COALESCE(totp_secret, '') != ''"
        ).fetchone()[0]
    assert populated == 0
    with pytest.raises(HTTPException) as unconfigured:
        social_suite.get_profile_totp(seeded_workspace[0])
    assert unconfigured.value.status_code == 404
    assert unconfigured.value.detail["code"] == "NO_TOTP_SECRET"


def synthetic_secret():
    return base64.b32encode(secrets.token_bytes(20)).decode("ascii")


@pytest.fixture
def legacy_workspace(seeded_workspace, monkeypatch):
    legacy = {pid: synthetic_secret() for pid in seeded_workspace}
    monkeypatch.setattr(db, "_STARTER_TOTP_DIGESTS", {
        pid[3:5]: sha256(value.encode()).hexdigest() for pid, value in legacy.items()
    })
    with db.session() as conn:
        conn.executemany(
            "UPDATE profiles SET totp_secret = ? WHERE id = ?",
            [(encrypt(value), pid) for pid, value in legacy.items()],
        )
        conn.execute("PRAGMA user_version=0")
    return legacy


def test_cleanup_clears_only_untouched_starter_totp_in_active_and_trashed_windows(legacy_workspace):
    active, trashed, custom, manual, wrong_slot, unreadable, created, duplicated = legacy_workspace
    with db.session() as conn:
        conn.executemany("UPDATE profiles SET totp_secret=? WHERE id=?", [
            (encrypt(synthetic_secret()), custom),
            (encrypt(legacy_workspace[active]), wrong_slot),
            (encrypt(synthetic_secret(), Fernet.generate_key()), unreadable),
        ])
    main.update_profile(manual, main.ProfileUpdate(totp_secret=legacy_workspace[manual]))
    main.update_profile(active, main.ProfileUpdate(name="Renamed starter window"))
    db.log("profile.create", created, {"name": "User-created window"})
    db.log("profile.duplicate", duplicated, {"from": active})

    with db.session() as conn:
        originals = dict(conn.execute("SELECT id, totp_secret FROM profiles"))
        accounts = {r["id"]: (r["account_username"], r["account_password"]) for r in conn.execute(
            "SELECT id, account_username, account_password FROM profiles"
        )}
    recycle.archive(trashed)
    recycle.archive(manual)
    with db.session() as conn:
        assert db.clear_legacy_starter_totp(conn) == 2
        assert db.clear_legacy_starter_totp(conn) == 0
    recycle.restore(trashed)
    recycle.restore(manual)
    with db.session() as conn:
        rows = conn.execute(
            "SELECT id, account_username, account_password, totp_secret FROM profiles"
        ).fetchall()
    assert len(rows) == len(originals)
    for row in rows:
        pid = row["id"]
        credentials_unchanged = (row["account_username"], row["account_password"]) == accounts[pid]
        assert credentials_unchanged, f"account credentials changed for {pid}"
        if pid in {active, trashed}:
            cleared = not row["totp_secret"]
            assert cleared, f"starter TOTP was retained for {pid}"
        else:
            unchanged = row["totp_secret"] == originals[pid]
            assert unchanged, f"TOTP changed for {pid}"


def test_cleanup_requires_matching_seed_id_and_creation_timestamp(legacy_workspace, data_dir):
    template_id = next(iter(legacy_workspace))
    other_id = "pf_01outside-format"
    with db.session() as conn:
        row = conn.execute(
            "SELECT created_at, totp_secret FROM profiles WHERE id=?", (template_id,)
        ).fetchone()
        conn.execute("UPDATE profiles SET created_at=? WHERE id=?",
                     ("2026-05-01T00:00:00.123Z", template_id))
        conn.execute(
            "INSERT INTO profiles(id,name,user_data_dir,created_at,updated_at,totp_secret) "
            "VALUES (?,?,?,?,?,?)",
            (other_id, "Non-starter window", str(data_dir / other_id),
             row["created_at"], row["created_at"], row["totp_secret"]),
        )
        db.clear_legacy_starter_totp(conn)
        kept = conn.execute(
            "SELECT count(*) FROM profiles WHERE id IN (?,?) AND totp_secret=?",
            (template_id, other_id, row["totp_secret"]),
        ).fetchone()[0]
        assert kept == 2


def test_database_upgrade_runs_cleanup_once_and_preserves_later_credentials(legacy_workspace):
    pid = next(iter(legacy_workspace))
    db.init_db()
    with db.session() as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] >= 1
        assert conn.execute("SELECT COUNT(*) FROM profiles WHERE totp_secret != ''").fetchone()[0] == 0
        restored = encrypt(legacy_workspace[pid])
        conn.execute("UPDATE profiles SET totp_secret=? WHERE id=?", (restored, pid))
    db.init_db()
    with db.session() as conn:
        kept = conn.execute(
            "SELECT COUNT(*) FROM profiles WHERE id=? AND totp_secret=?", (pid, restored)
        ).fetchone()[0]
        assert kept == 1
