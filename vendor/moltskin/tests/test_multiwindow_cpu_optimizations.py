"""Regression tests for multi-window CPU & background polling optimizations (Plan B)."""

from __future__ import annotations

from pathlib import Path
import threading
import time

from moltskin._chromium import native as chromium_native
from moltskin.services.core import cdp, chromium, db, launcher, live_view, social_accounts


def test_prepare_launch_restores_native_occlusion_throttling_by_default(tmp_path: Path, monkeypatch):
    caps = chromium_native.DESKTOP_CAPABILITIES | {chromium_native.QUIT_ON_LAST_WINDOW_CLOSE_CAPABILITY}
    monkeypatch.setattr(
        chromium,
        "resolve_build",
        lambda _ver: chromium_native.InstalledBuild(Path("/bin/echo"), "159.0.8154.113", caps),
    )
    monkeypatch.setattr(chromium, "chromium_owns_directory", lambda _d: False)
    monkeypatch.setattr(chromium, "_host_platform_family", lambda: "macos")
    monkeypatch.setattr(chromium.macos_bundle, "ensure_browser_app_branded", lambda _b: None)

    monkeypatch.delenv("MOLTSKIN_KEEP_BACKGROUND_ACTIVE", raising=False)
    args_default, _ = chromium.prepare_launch(tmp_path / "p_default", "standard", False)
    assert "--disable-backgrounding-occluded-windows" not in args_default
    assert "--disable-renderer-backgrounding" not in args_default

    monkeypatch.setenv("MOLTSKIN_KEEP_BACKGROUND_ACTIVE", "1")
    args_optin, _ = chromium.prepare_launch(tmp_path / "p_optin", "standard", False)
    assert "--disable-backgrounding-occluded-windows" in args_optin
    assert "--disable-renderer-backgrounding" in args_optin


def test_autofill_prefilters_unrelated_tabs_and_caches_unchanged_urls(tmp_path: Path, monkeypatch):
    attached: list[str] = []
    filled_calls: list[tuple[str, str]] = []

    class _FakeSession:
        def __init__(self, *_a, **_kw):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def page_targets(self):
            return [
                {"target_id": "t_news", "url": "https://news.ycombinator.com/"},
                {"target_id": "t_docs", "url": "https://docs.python.org/3/"},
                {"target_id": "t_x_home", "url": "https://x.com/home"},
                {"target_id": "t_x_login", "url": "https://x.com/i/flow/login"},
            ]

        def attach_page(self, tid):
            attached.append(tid)
            return f"sid_{tid}", {}

        def eval_isolated(self, sid, _js):
            if sid == "sid_t_x_home":
                return {"url": "https://x.com/home", "user_typing": False}
            if sid == "sid_t_x_login":
                return {
                    "url": "https://x.com/i/flow/login",
                    "user_typing": False,
                    "username_selector": "input[name='text']",
                    "username_empty": True,
                }
            return {}

    monkeypatch.setattr(cdp, "CDPBrowserSession", _FakeSession)
    monkeypatch.setattr(
        cdp,
        "fill",
        lambda _dir, sel, val, **kw: filled_calls.append((sel, val)) or {"ok": True},
    )

    scanned: dict[str, tuple[str, float]] = {}
    seen: set[str] = set()
    plat_creds = {"x": ("alice_x", "pw_x", "")}

    # First pass: ONLY x.com tabs are attached (news & docs skipped with ZERO CDP attach!)
    res1 = social_accounts.auto_autofill_open_tabs(
        str(tmp_path),
        platform_credentials=plat_creds,
        seen_keys=seen,
        scanned_urls=scanned,
        rescan_interval_sec=30.0,
    )
    assert res1 == ["username"]
    assert attached == ["t_x_home", "t_x_login"]
    assert filled_calls == [("input[name='text']", "alice_x")]

    # Second pass within rescan_interval: t_x_home is cached & skipped (ZERO attach for home!)
    attached.clear()
    res2 = social_accounts.auto_autofill_open_tabs(
        str(tmp_path),
        platform_credentials=plat_creds,
        seen_keys=seen,
        scanned_urls=scanned,
        rescan_interval_sec=30.0,
    )
    assert res2 == []
    assert "t_x_home" not in attached
    assert "t_news" not in attached
    assert "t_docs" not in attached


def test_live_viewport_passive_throttling_and_idle_pause_resume():
    calls: list[tuple[str, dict | None]] = []

    relay = live_view.LiveViewportRelay.__new__(live_view.LiveViewportRelay)
    relay.profile_id = "pf_cpu"
    relay.profile_dir = Path("/tmp/pf_cpu")
    relay._passive = True
    relay.max_width = 960
    relay.max_height = 640
    relay.quality = 64
    relay._every_nth_frame = 3
    relay._closed = False
    relay._cdp_session_id = "sid_1"
    relay._target_id = "tab_1"
    relay._current_url = "https://example.com"
    relay._current_title = "Example"
    relay._viewport_w = 960
    relay._viewport_h = 640
    relay._screencast_running = True
    relay._no_client_since = time.monotonic() - 10.0
    relay._last_activity = time.monotonic() - 10.0
    relay._pending_switch_target = ""
    relay._needs_screencast_refresh_at = 0.0
    relay._host_minimized = False
    relay._op_lock = threading.RLock()
    relay._clients_lock = threading.Lock()
    relay._ws_clients = set()
    relay._frame_cond = threading.Condition()
    relay._wake_event = threading.Event()
    relay._latest_frame = None
    relay._latest_jpeg = b""
    relay._last_cursor = None
    relay._last_activity_event = None
    relay._on_idle_close = None
    relay._call = lambda method, params=None, **kw: calls.append((method, params)) or {}
    relay.snapshot_state = lambda: {"target_id": "tab_1"}

    # Verify screencast params reflect throttled passive settings
    sc_params = relay._screencast_params()
    assert sc_params["everyNthFrame"] == 3
    assert sc_params["maxWidth"] == 960
    assert sc_params["quality"] == 64

    # Pausing stops screencast and disables focus emulation so Chromium can throttle background window
    relay._pause_screencast_locked()
    assert relay._screencast_running is False
    assert [m for m, _ in calls] == ["Page.stopScreencast", "Emulation.setFocusEmulationEnabled"]
    assert calls[1][1] == {"enabled": False}

    # Attaching a WS client schedules immediate screencast resume
    calls.clear()

    class _FakeWs:
        def send_json(self, _p):
            pass

        def close(self):
            pass

    fake_client = _FakeWs()
    relay.add_ws_client(fake_client)
    assert relay._no_client_since is None
    assert relay._needs_screencast_refresh_at > 0
    assert relay._wake_event.is_set()

    # Disconnecting the last WS client starts idle countdown
    relay.remove_ws_client(fake_client)
    assert relay._no_client_since is not None


def test_macos_window_watch_interval_adapts_to_session_state(data_dir: Path, monkeypatch):
    db.init_db()
    monkeypatch.setattr(launcher.sys, "platform", "darwin")
    monkeypatch.setattr(launcher.config, "FORCE_HEADLESS", False)

    # 0 running windows -> slow 4.0s interval
    assert launcher.macos_window_watch_interval() == 4.0

    # Seed one windowed Chromium session
    now = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO profiles (id, name, engine, user_data_dir, status, headless, created_at, updated_at) "
            "VALUES ('pf_w1', 'W1', 'chromium', ?, 'running', 0, ?, ?)",
            (str(data_dir / "pf_w1"), now, now),
        )
        conn.execute(
            "INSERT INTO sessions (id, profile_id, browser_version, pid, state, started_at) "
            "VALUES ('sess_w1', 'pf_w1', '159.0.8154.113', 99999, 'running', ?)",
            (now,),
        )

    # Legacy session (not in _native_quit_sessions) -> fast 1.2s interval
    with launcher._window_watch_lock:
        launcher._native_quit_sessions.discard("sess_w1")
    assert launcher.macos_window_watch_interval() == 1.2

    # Native Patch 0002 session -> relaxed 3.0s interval
    with launcher._window_watch_lock:
        launcher._native_quit_sessions.add("sess_w1")
    try:
        assert launcher.macos_window_watch_interval() == 3.0
    finally:
        with launcher._window_watch_lock:
            launcher._native_quit_sessions.discard("sess_w1")
