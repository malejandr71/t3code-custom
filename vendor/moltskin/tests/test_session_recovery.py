"""Reconcile persisted Moltskin Chromium sessions after the original supervisor has exited."""

import os
import signal
import subprocess
import sys
from unittest.mock import Mock

import pytest

from moltskin.services.core import chromium, config, db, launcher


@pytest.fixture
def session_row(data_dir):
    db.init_db()

    def make(state="running", pid=None):
        sid = "ss_123456789abc"
        with db.session() as conn:
            conn.execute(
                "INSERT INTO profiles(id,name,user_data_dir,engine,status,last_session_id,created_at,updated_at) "
                "VALUES ('pf_test','test',?,'chromium','running',?,?,?)",
                (str(data_dir / "profiles/pf_test"), sid, db.now(), db.now()),
            )
            conn.execute(
                "INSERT INTO sessions(id,profile_id,state,pid,started_at) VALUES (?,'pf_test',?,?,?)",
                (sid, state, pid, db.now()),
            )
        return sid

    return make


def saved_state(sid):
    with db.session() as conn:
        return dict(conn.execute("SELECT state,error_code,ended_at FROM sessions WHERE id=?", (sid,)).fetchone())


def test_chromium_disappearance_without_exit_code_is_inconclusive(session_row):
    sid = session_row()
    assert launcher.status("pf_test")["status"] == "ready"
    result = saved_state(sid)
    assert (result["state"], result["error_code"]) == ("stopped", "EXIT_UNCONFIRMED")
    # A poll can briefly win the race with the original child watcher.
    launcher._monitor(sid, "pf_test", Mock(wait=Mock(return_value=9)), None)
    assert saved_state(sid)["state"] == "crashed"
    assert saved_state(sid)["ended_at"] == result["ended_at"]


def test_stop_returns_saved_terminal_state_for_exited_browser(session_row):
    sid = session_row(state="stopping")
    result = launcher.stop(sid)
    assert result["state"] == saved_state(sid)["state"] == "stopped"
    assert launcher.stop(sid) == result


def test_reused_pid_cannot_receive_stop_signal(session_row, monkeypatch):
    sid = session_row(pid=os.getpid())
    signals = []
    monkeypatch.setattr(launcher.host_platform, "send_stop", lambda pid, engine: signals.append(("stop", pid)))
    monkeypatch.setattr(launcher.host_platform, "send_kill", lambda pid: signals.append(("kill", pid)))
    assert launcher.stop(sid)["state"] == "stopped"
    assert not signals


def test_recover_only_the_owned_chromium_main_with_a_spaced_data_path(session_row, monkeypatch, data_dir):
    session_row()
    assert launcher.cleanup_orphans() == 1
    root = data_dir / "data files" / "profiles"
    root.mkdir(parents=True)
    monkeypatch.setattr(config, "PROFILES_DIR", root)
    directory = (root / "pf_test").resolve()
    directory.mkdir(parents=True)
    with db.session() as conn:
        conn.execute("UPDATE profiles SET user_data_dir=? WHERE id='pf_test'", (str(directory),))

    flags = "--no-first-run --no-default-browser-check"
    args = {
        "91": f"/opt/Moltskin/Chromium --user-data-dir={directory} {flags} about:blank",
        "92": f"/opt/Moltskin/Chromium --type=renderer --user-data-dir={directory} {flags}",
        "93": f"/opt/Moltskin/Chromium --user-data-dir={directory}-other {flags}",
    }

    monkeypatch.setattr(
        launcher.host_platform,
        "process_list",
        lambda: [(int(pid), command) for pid, command in args.items()],
    )
    monkeypatch.setattr(
        launcher.chromium,
        "owns_lock",
        lambda path, pid: path == directory and pid == 91,
    )
    monkeypatch.setattr(
        launcher.host_platform,
        "process_command",
        lambda pid: args[str(pid)],
    )
    signals = []
    monkeypatch.setattr(
        launcher.host_platform,
        "send_stop",
        lambda pid, engine: signals.append((pid, engine)),
    )
    assert launcher.cleanup_browser_orphans() == 1
    assert signals == [(91, "chromium")]


@pytest.mark.parametrize(
    ("exit_code", "state"),
    [(-signal.SIGINT, "stopped"), (-getattr(signal, "SIGKILL", 9), "killed")],
)
def test_requested_shutdown_signals_are_terminal_not_crashes(session_row, exit_code, state):
    sid = session_row(state="stopping")
    launcher._monitor(sid, "pf_test", Mock(wait=Mock(return_value=exit_code)), None)
    assert saved_state(sid)["state"] == state
    assert launcher.status("pf_test")["status"] == "ready"


@pytest.mark.skipif(sys.platform not in ("darwin", "linux"), reason="native profile matcher uses ps")
def test_chromium_process_owner_ignores_directory_text_inside_user_agent(tmp_path):
    owner = (tmp_path / "window A").resolve()
    other = (tmp_path / "window B").resolve()
    flags = ["--no-first-run", "--no-default-browser-check"]
    fake_path_text = f"--user-agent=QA/1.0 ( --user-data-dir={other} {' '.join(flags)} )"
    argv = [sys.executable, "-c", "import sys; sys.stdin.read()", f"--user-data-dir={owner}", *flags, fake_path_text]
    with subprocess.Popen(argv, stdin=subprocess.PIPE) as proc:
        assert chromium.matches_process(owner, proc.pid)
        assert not chromium.matches_process(other, proc.pid)
