"""Regression tests for PR 3 Live View, CDP, Launcher, and Platform runtime fixes."""

from __future__ import annotations

from pathlib import Path
import threading

import pytest

from moltskin._platforms.macos import MacOSPlatform
from moltskin.services.core import launcher, live_view
from moltskin.services.core.cdp_ops import network_downloads


def test_live_view_unawaited_replies_do_not_accumulate_in_pending_replies():
    """ScreencastFrameAck and async input replies must never leak into _pending_replies."""
    relay = live_view.LiveViewportRelay.__new__(live_view.LiveViewportRelay)
    relay._closed = False
    relay._cleanup_done = False
    relay._last_error = ""
    relay._next_id = 0
    relay._awaiting_ids = set()
    relay._pending_replies = {}
    relay._reply_cond = threading.Condition()
    relay._frame_cond = threading.Condition()
    relay._clients_lock = threading.Lock()
    relay._ws_clients = []
    relay._send_lock = threading.Lock()
    relay._wake_event = threading.Event()
    relay._cdp_session_id = ""
    relay._on_idle_close = None
    relay.profile_id = "pf_test"

    messages = [{"id": i, "result": {}} for i in range(1, 501)]

    class FakeWS:
        def __init__(self):
            self.idx = 0
            self.closed = False

        def recv_json(self):
            if self.idx < len(messages):
                m = messages[self.idx]
                self.idx += 1
                return m
            raise EOFError("eof")

        def close(self):
            self.closed = True

    relay._ws = FakeWS()
    relay._reader_loop()
    assert relay._pending_replies == {}
    assert relay._ws.closed is True
    assert relay._closed is True


def test_ws_recv_text_reassembles_fragmented_frames():
    def make_frame(opcode: int, payload: bytes, *, fin: bool) -> bytes:
        b0 = (0x80 if fin else 0x00) | opcode
        return bytes([b0, len(payload)]) + payload

    raw = make_frame(0x1, b"hello ", fin=False) + make_frame(0x0, b"world", fin=True)

    class FakeSock:
        def __init__(self, data: bytes):
            self._data = data

        def setsockopt(self, *args):
            pass

        def recv(self, n: int) -> bytes:
            out, self._data = self._data[:n], self._data[n:]
            return out

    conn = live_view._ServerWebSocketConn(FakeSock(raw))
    assert conn.recv_text() == "hello world"


def test_capture_network_json_op_honors_op_timeout_on_chatty_events(monkeypatch):
    """Continuous Network.* events faster than 50ms must not cause infinite timeout spin."""
    clock = [100.0]
    monkeypatch.setattr(network_downloads.time, "monotonic", lambda: clock[0])

    gen = network_downloads.capture_network_json_op("https://example.com", ["api"], wait_sec=0.5)
    next(gen)  # attach_page
    gen.send(("sid_1", {"target_id": "t1"}))  # send_async Network.enable
    gen.send(1)  # recv_event for Network.enable
    gen.send({"id": 1, "result": {}})  # send_async Page.navigate
    gen.send(2)  # recv_event for Page.navigate
    clock[0] = 101.0  # past wait_sec deadline -> skips wait loop straight into finally: Network.disable
    gen.send({"id": 2, "result": {}})  # send_async Network.disable
    gen.send(3)  # recv_event for Network.disable (op_timeout=2.0 -> call_deadline=103.0)
    # Advance clock past Network.disable op_timeout while feeding non-matching events:
    # must hit CDP_TIMEOUT cleanly (caught by finally block -> StopIteration) instead of spinning forever.
    clock[0] = 105.0
    with pytest.raises(StopIteration):
        gen.send({"method": "Network.loadingFinished", "params": {}})


def test_pending_launch_abort_closes_prespawn_bridge(monkeypatch):
    closed: list[str] = []
    aborted: list[tuple[str, str | None]] = []
    monkeypatch.setattr(launcher, "_close_bridge", lambda sid: closed.append(sid))
    from moltskin.services.core import team_sync

    monkeypatch.setattr(team_sync, "on_launch_aborted", lambda pid, tok: aborted.append((pid, tok)))

    p = launcher._PendingLaunch(token="tok_1", child=None, bridge_sid="sess_pre_1")
    p.abort("pf_1")
    assert closed == ["sess_pre_1"]
    assert aborted == [("pf_1", "tok_1")]


def test_posix_owns_lock_tolerates_macos_hostname_drift(tmp_path: Path, monkeypatch):
    plat = MacOSPlatform()
    lock = tmp_path / "SingletonLock"
    lock.symlink_to("MacBook-Old.local-43210")

    monkeypatch.setattr(plat, "_host_matches_local", lambda h: h == "MacBook-Old.local")
    monkeypatch.setattr(plat, "_pid_owns_user_data", lambda pid, d: pid == 43210 and d == tmp_path)
    assert plat.owns_lock(tmp_path, 43210) is True
    assert plat.owns_lock(tmp_path, 99999) is False

    # Regular file instead of symlink must return False, not raise OSError(EINVAL)
    reg_dir = tmp_path / "reg"
    reg_dir.mkdir()
    (reg_dir / "SingletonLock").write_text("not-a-symlink", encoding="utf-8")
    assert plat.owns_lock(reg_dir, 43210) is False
