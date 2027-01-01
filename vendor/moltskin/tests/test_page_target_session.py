"""A page action validates ownership only for the requested active window."""

from fastapi import HTTPException
import pytest

from moltskin.services.core import config, db, launcher, main


def test_page_lookup_checks_requested_process_and_recovers_its_stale_session_only(data_dir, monkeypatch):
    db.init_db()
    stamp = db.now()
    with db.session() as conn:
        for pid in ("one", "two"):
            conn.execute(
                "INSERT INTO profiles(id, name, engine, user_data_dir, created_at, updated_at) "
                "VALUES (?, ?, 'chromium', ?, ?, ?)",
                (pid, pid, str(config.profile_directory(pid)), stamp, stamp),
            )
            conn.execute(
                "INSERT INTO sessions(id, profile_id, state, started_at) VALUES (?, ?, 'running', ?)",
                (f"s-{pid}", pid, stamp),
            )

    checked = []

    def check(session):
        checked.append(session["profile_id"])
        return session["profile_id"] == "one"

    monkeypatch.setattr(launcher, "_session_alive", check)
    assert main._running_chromium_dir("one") == config.profile_directory("one")
    assert checked == ["one"]

    for pid, code, status in (
        ("two", "NOT_RUNNING", 409),
        ("two", "NOT_RUNNING", 409),
        ("unknown", "PROFILE_NOT_FOUND", 404),
    ):
        with pytest.raises(HTTPException) as exc:
            main._running_chromium_dir(pid)
        assert exc.value.detail["code"] == code
        assert exc.value.status_code == status
    assert checked == ["one", "two"]
    with db.session() as conn:
        assert launcher._active_session(conn, "two") is None
        assert launcher._active_session(conn, "one")["state"] == "running"
