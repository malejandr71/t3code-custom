"""SQLite connection/session management, settings KV helpers, audit logging, and utilities."""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import json
import sqlite3
from typing import Any, Iterable

from .. import config
from .schema import _db_attr


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def today_start_utc() -> str:
    """本地“今天 0 点”对应的 UTC 时间。"""
    local_midnight = datetime.now().astimezone().replace(hour=0, minute=0, second=0, microsecond=0)
    return local_midnight.astimezone(timezone.utc).isoformat()


def count_launches_since(conn: sqlite3.Connection, since: str) -> int:
    """Trashing an environment must not reset today's launch usage."""
    return conn.execute(
        "SELECT (SELECT COUNT(*) FROM sessions WHERE started_at >= ?) + "
        "(SELECT COUNT(*) FROM trashed_profiles t, json_each(t.sessions_json) h "
        "WHERE t.trashed_at >= ? AND json_extract(h.value, '$.started_at') >= ?)",
        (since, since, since),
    ).fetchone()[0]


def valid_archived_sessions(sessions: Any, profile_id: str) -> bool:
    return isinstance(sessions, list) and all(
        isinstance(session, dict) and session.get("profile_id") == profile_id
        and session.get("state") in ("stopped", "crashed", "failed", "killed")
        for session in sessions
    )


def local_date(iso: str | None):
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso).astimezone().date()
    except ValueError:
        return None


def connect() -> sqlite3.Connection:
    config.ensure_dirs()
    conn = sqlite3.connect(config.DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


@contextmanager
def session():
    """自动提交/回滚并关闭连接。"""
    conn = _db_attr("connect", connect)()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()



def get_settings(defaults: dict[str, Any], *, conn: sqlite3.Connection | None = None) -> dict[str, Any]:
    """Read a group of settings in one statement, without caching across requests."""
    if not defaults:
        return {}
    if conn is None:
        with _db_attr("session", session)() as owned:
            return get_settings(defaults, conn=owned)
    result = {key: config.DEFAULTS.get(key, default) for key, default in defaults.items()}
    placeholders = ",".join("?" for _ in defaults)
    for row in conn.execute(f"SELECT key, value FROM settings WHERE key IN ({placeholders})", tuple(defaults)):
        key = row["key"]
        try:
            result[key] = json.loads(row["value"])
        except json.JSONDecodeError:
            result[key] = defaults[key]
    return result


def get_setting(key: str, default: Any = None) -> Any:
    return get_settings({key: default})[key]


def set_setting(key: str, value: Any) -> None:
    with _db_attr("session", session)() as conn:
        conn.execute(
            "INSERT INTO settings(key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, json.dumps(value)),
        )


def log(action: str, target_id: str | None = None, detail: Any = None, actor: str = "local") -> None:
    with _db_attr("session", session)() as conn:
        conn.execute(
            "INSERT INTO logs(actor, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?)",
            (actor, action, target_id, json.dumps(detail or {}, ensure_ascii=False), now()),
        )


def rows_to_dicts(rows: Iterable[sqlite3.Row]) -> list[dict[str, Any]]:
    return [dict(row) for row in rows]


def available_profile_name(conn: sqlite3.Connection, base: str, suffix: str = "") -> str:
    """Allocate a display name while the caller holds the database write lock."""
    index = 1
    while True:
        ending = suffix if index == 1 else f"{suffix} ({index})"
        name = base[:120 - len(ending)] + ending
        if not conn.execute("SELECT 1 FROM profiles WHERE name=?", (name,)).fetchone():
            return name
        index += 1


def mount_default_extensions(conn: sqlite3.Connection, profile_id: str) -> int:
    """Auto-bind enabled ``auto_mount=1`` extensions onto a newly created profile."""
    from .. import default_browser

    pid = str(profile_id or "").strip()
    if not pid or pid == default_browser.DEFAULT_BROWSER_ID:
        return 0
    cur = conn.execute(
        "INSERT OR IGNORE INTO profile_extensions(profile_id, ext_id) "
        "SELECT ?, id FROM extensions WHERE enabled = 1 AND COALESCE(auto_mount, 0) = 1",
        (pid,),
    )
    return int(cur.rowcount or 0)
