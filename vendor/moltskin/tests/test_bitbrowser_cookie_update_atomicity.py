"""Regression tests: BitBrowser updates must not partially commit when a cookie write is refused.

``op_browser_update()`` runs every mutation inside a single ``db.session()`` block, which
commits on normal exit. The "window is running, cannot write cookies" check used to sit
*inside* the per-profile loop, after the proxy/group rows had been created and the profile
``UPDATE`` executed — so returning the error still persisted everything done before it
(earlier profiles updated, proxy row created, cookie files written).

The whole batch is now validated before any mutation is performed.
"""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from moltskin.services.core import (
    bitbrowser_compat,
    cookies as cookie_store,
    db,
    main,
    security,
)

COOKIES = [
    {"name": "sid", "value": "bb_cookie_1", "domain": ".example.com", "path": "/"},
    {"name": "token", "value": "bb_cookie_2", "domain": ".example.com", "path": "/"},
]


def _master_headers() -> dict[str, str]:
    return {"Authorization": f"Bearer {security.get_token()}"}


def _create_profile(name: str) -> str:
    created = bitbrowser_compat.op_browser_update({"name": name})
    assert created["success"] is True, created
    return created["data"]["id"]


def _profile_row(pid: str):
    with db.session() as conn:
        return conn.execute("SELECT * FROM profiles WHERE id=?", (pid,)).fetchone()


def _cookies_on_disk(pid: str) -> list[dict]:
    return cookie_store.read_cookies(Path(_profile_row(pid)["user_data_dir"]), engine="chromium")


def test_bitbrowser_partial_update_with_cookies_rejects_running_window_atomically(data_dir):
    db.init_db()
    pid_a = _create_profile("BB-Batch-A")
    pid_b = _create_profile("BB-Batch-B")
    with db.session() as conn:
        conn.execute("UPDATE profiles SET status='running' WHERE id=?", (pid_b,))

    result = bitbrowser_compat.op_browser_update(
        {
            "ids": [pid_a, pid_b],
            "remark": "mutated",
            "proxyType": "socks5",
            "host": "48.45.79.141",
            "port": 1080,
            "cookie": COOKIES,
        },
        partial=True,
    )
    assert result["success"] is False
    assert "正在运行" in result["msg"]

    # Nothing from the rejected batch may have been committed.
    for pid in (pid_a, pid_b):
        row = _profile_row(pid)
        assert row["remark"] == ""
        assert row["proxy_id"] is None
        assert _cookies_on_disk(pid) == []
    with db.session() as conn:
        assert conn.execute("SELECT COUNT(*) FROM proxies WHERE host='48.45.79.141'").fetchone()[0] == 0


def test_bitbrowser_partial_update_with_cookies_rejects_running_window_first(data_dir):
    """Order must not matter: a running target listed first is rejected just the same."""
    db.init_db()
    pid_a = _create_profile("BB-Order-A")
    pid_b = _create_profile("BB-Order-B")
    with db.session() as conn:
        conn.execute("UPDATE profiles SET status='running' WHERE id=?", (pid_a,))

    result = bitbrowser_compat.op_browser_update(
        {"ids": [pid_a, pid_b], "remark": "mutated", "cookie": COOKIES},
        partial=True,
    )
    assert result["success"] is False
    assert _profile_row(pid_b)["remark"] == ""
    assert _cookies_on_disk(pid_b) == []


def test_bitbrowser_partial_update_with_cookies_still_updates_closed_windows(data_dir):
    db.init_db()
    pid_a = _create_profile("BB-Ok-A")
    pid_b = _create_profile("BB-Ok-B")

    result = bitbrowser_compat.op_browser_update(
        {"ids": [pid_a, pid_b], "remark": "updated", "cookie": COOKIES},
        partial=True,
    )
    assert result["success"] is True, result
    assert result["data"]["updated"] == 2
    for pid in (pid_a, pid_b):
        assert _profile_row(pid)["remark"] == "updated"
        assert {(c["name"], c["value"]) for c in _cookies_on_disk(pid)} == {
            ("sid", "bb_cookie_1"),
            ("token", "bb_cookie_2"),
        }


def test_bitbrowser_update_without_cookies_may_still_touch_running_window(data_dir):
    """A running window only blocks cookie writes; plain metadata updates stay allowed."""
    db.init_db()
    pid = _create_profile("BB-Running-Plain")
    with db.session() as conn:
        conn.execute("UPDATE profiles SET status='running' WHERE id=?", (pid,))

    result = bitbrowser_compat.op_browser_update({"id": pid, "remark": "renamed-ok"})
    assert result["success"] is True, result
    assert _profile_row(pid)["remark"] == "renamed-ok"


def test_bitbrowser_http_partial_update_running_cookie_is_atomic(data_dir):
    db.init_db()
    pid_a = _create_profile("BB-HTTP-A")
    pid_b = _create_profile("BB-HTTP-B")
    with db.session() as conn:
        conn.execute("UPDATE profiles SET status='running' WHERE id=?", (pid_b,))

    api = TestClient(main.app, base_url="http://127.0.0.1:8765")
    resp = api.post(
        "/api/v1/compat/bitbrowser/browser/update/partial",
        headers=_master_headers(),
        json={"ids": [pid_a, pid_b], "remark": "mutated", "cookie": COOKIES},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["success"] is False
    assert _profile_row(pid_a)["remark"] == ""
    assert _cookies_on_disk(pid_a) == []
