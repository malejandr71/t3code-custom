"""SQLite integrity checks, pre-migration rolling backups, migration lock, and profile repair."""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import functools
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import time
from typing import Any
import uuid

from .. import config
from .schema import (
    PRE_MIGRATE_BACKUP_KEEP,
    SCHEMA,
    DatabaseBackupError,
    DatabaseCorruptionError,
    _INIT_DB_THREAD_LOCK,
    _MIGRATION_REVISION,
    _SCHEMA_SIGNATURE_KEY,
    _log,
)


def _current_schema_signature() -> str:
    return hashlib.sha256(f"{SCHEMA}\n--rev:{_MIGRATION_REVISION}".encode("utf-8")).hexdigest()[:24]


@functools.lru_cache(maxsize=1)
def _expected_schema_columns() -> dict[str, frozenset[str]]:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    try:
        from .migrations import _migrate

        conn.executescript(SCHEMA)
        _migrate(conn)
        tables: dict[str, frozenset[str]] = {}
        for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"):
            name = str(row["name"])
            cols = frozenset(str(c["name"]) for c in conn.execute(f'PRAGMA table_info("{name}")'))
            tables[name] = cols
        return tables
    finally:
        conn.close()


# The predicate used to detect each repair must also be the one used to apply it.
_PROFILE_REPAIRS = (
    ("chromium_hardware_concurrency", 10, "chromium_webgl LIKE 'Apple M1 Pro|%' AND chromium_hardware_concurrency = 12"),
    ("chromium_hardware_concurrency", 8, "chromium_webgl LIKE 'Apple M3|%' AND chromium_hardware_concurrency = 12"),
    ("chromium_screen", "2560x1440x24@2", "chromium_platform LIKE 'macos:%' AND chromium_screen = '2560x1440x24@1.25'"),
)
_EXTERNAL_INDEX = "CREATE UNIQUE INDEX idx_profiles_external_id ON profiles(external_id) WHERE external_id != ''"


def _external_index_ok(conn: sqlite3.Connection) -> bool:
    row = conn.execute("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_profiles_external_id'").fetchone()
    return bool(row and "".join((row[0] or "").lower().split()) == "".join(_EXTERNAL_INDEX.lower().split()))


def _external_id_conflicts(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    return [dict(r) for r in conn.execute(
        "SELECT external_id, COUNT(*) AS count FROM profiles WHERE external_id != '' "
        "GROUP BY external_id HAVING COUNT(*) > 1 ORDER BY external_id"
    )]


def _needs_repair(conn: sqlite3.Connection) -> bool:
    if not _external_index_ok(conn):
        guarded = conn.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' "
            "AND name IN ('guard_profile_ext_insert','guard_profile_ext_update')"
        ).fetchone()[0] == 2
        if not guarded or not _external_id_conflicts(conn):
            return True
    where = " OR ".join(f"({predicate})" for _, _, predicate in _PROFILE_REPAIRS)
    return conn.execute(f"SELECT 1 FROM profiles WHERE {where} LIMIT 1").fetchone() is not None


def _repair_profiles(conn: sqlite3.Connection) -> None:
    """After a verified backup, repair reversible legacy data without merging profiles."""
    if not _external_index_ok(conn):
        conflicts = _external_id_conflicts(conn)
        if conflicts:
            # Keep existing duplicate rows editable. Prevent new collisions until the
            # operator has resolved the original ones and we can build the index.
            _log.warning("检测到 %d 组重复外部编号，已保留原窗口。请在数据库健康检查中核对冲突。", len(conflicts))
            for suffix, event, exclude in (("insert", "INSERT", ""), ("update", "UPDATE OF external_id", "AND id != OLD.id")):
                conn.execute(
                    f"CREATE TRIGGER IF NOT EXISTS guard_profile_ext_{suffix} BEFORE {event} ON profiles "
                    "WHEN NEW.external_id != '' "
                    + ("AND NEW.external_id != OLD.external_id " if suffix == "update" else "") +
                    f"AND EXISTS(SELECT 1 FROM profiles WHERE external_id=NEW.external_id {exclude}) "
                    "BEGIN SELECT RAISE(ABORT, 'duplicate profiles.external_id'); END"
                )
        else:
            conn.execute("DROP INDEX IF EXISTS idx_profiles_external_id")
            conn.execute(_EXTERNAL_INDEX)
            conn.execute("DROP TRIGGER IF EXISTS guard_profile_ext_insert")
            conn.execute("DROP TRIGGER IF EXISTS guard_profile_ext_update")
    for column, value, predicate in _PROFILE_REPAIRS:
        conn.execute(f"UPDATE profiles SET {column}=? WHERE {predicate}", (value,))


def _inspect_db_state(db_path: Path) -> str:
    """Classify structure and recurring data repairs separately without mutating the DB."""
    if not db_path.is_file():
        return "new"
    if db_path.stat().st_size == 0:
        return "new" if not _has_prior_data_evidence(db_path) else "needs_migration"
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(f"{db_path.resolve().as_uri()}?mode=ro", uri=True, timeout=5)
        conn.row_factory = sqlite3.Row
        user_ver = int(conn.execute("PRAGMA user_version").fetchone()[0])
        if user_ver < 1:
            return "needs_migration"
        existing_tables = {
            str(r["name"])
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        }
        if "settings" not in existing_tables:
            return "needs_migration"
        sig_row = conn.execute("SELECT value FROM settings WHERE key = ?", (_SCHEMA_SIGNATURE_KEY,)).fetchone()
        if sig_row is None or json.loads(sig_row["value"]) != _current_schema_signature():
            return "needs_migration"
        for tbl, expected_cols in _expected_schema_columns().items():
            if tbl not in existing_tables:
                return "needs_migration"
            actual_cols = {str(c["name"]) for c in conn.execute(f'PRAGMA table_info("{tbl}")')}
            if not expected_cols.issubset(actual_cols):
                return "needs_migration"
        if conn.execute("SELECT 1 FROM profiles WHERE engine != 'chromium' LIMIT 1").fetchone():
            return "needs_migration"
        profile_ddl_row = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='profiles'"
        ).fetchone()
        profile_ddl = (profile_ddl_row["sql"] if profile_ddl_row else "") or ""
        if profile_ddl and ("'forward'" not in profile_ddl or "'local'" not in profile_ddl):
            return "needs_migration"
        if "trashed_profiles" in existing_tables and conn.execute(
            "SELECT 1 FROM trashed_profiles WHERE engine != 'chromium' LIMIT 1"
        ).fetchone():
            return "needs_migration"
        from ..secret_store import is_encrypted

        for row in conn.execute("SELECT password FROM proxies WHERE password IS NOT NULL AND password != ''"):
            if not is_encrypted(row["password"]):
                return "needs_migration"
        for col in ("account_password", "totp_secret", "email_oauth_enc"):
            for row in conn.execute(f"SELECT {col} AS val FROM profiles WHERE {col} IS NOT NULL AND {col} != ''"):
                if not is_encrypted(row["val"]):
                    return "needs_migration"
        return "needs_repair" if _needs_repair(conn) else "up_to_date"
    except (OSError, sqlite3.Error, ValueError, TypeError):
        return "needs_migration"
    finally:
        if conn is not None:
            conn.close()


def _file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _has_prior_data_evidence(db_path: Path) -> bool:
    """Return True when sibling pre-migrate backups or existing profile folders suggest prior data."""
    if list_pre_migrate_backups(db_path, verify=False):
        return True
    profiles_dir = db_path.parent / "profiles"
    try:
        if profiles_dir.is_dir() and not profiles_dir.is_symlink():
            return any(p.is_dir() and not p.name.startswith(".") for p in profiles_dir.iterdir())
    except OSError:
        return False
    return False


def check_db_integrity(
    db_path: str | Path,
    *,
    quick: bool = True,
    allow_empty: bool = True,
) -> tuple[bool, str]:
    """Run SQLite ``PRAGMA quick_check`` / ``integrity_check`` without mutating the file."""
    target = Path(db_path)
    if not target.is_file():
        return (True, "empty") if allow_empty else (False, "数据库文件不存在")
    if target.stat().st_size == 0:
        if allow_empty:
            return True, "empty"
        return False, "数据库文件为 0 字节（疑似异常截断）"
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(str(target), timeout=5)
        conn.execute("PRAGMA query_only=ON")
        pragma = "PRAGMA quick_check(1)" if quick else "PRAGMA integrity_check(1)"
        rows = conn.execute(pragma).fetchall()
        if len(rows) == 1 and str(rows[0][0]).strip().lower() == "ok":
            return True, "ok"
        detail = "; ".join(str(r[0]) for r in rows if r) or "integrity check failed"
        return False, detail
    except (sqlite3.DatabaseError, OSError) as exc:
        return False, str(exc)
    finally:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass


def list_pre_migrate_backups(
    db_path: str | Path | None = None,
    *,
    verify: bool = False,
) -> list[dict[str, Any]]:
    """List rotating timestamped pre-migration backups (plus legacy single .bak), newest first."""
    target = Path(db_path) if db_path is not None else config.DB_PATH
    parent = target.parent
    if not parent.is_dir():
        return []
    candidates: list[Path] = []
    for p in parent.glob(f"{target.name}.pre-migrate.*.bak"):
        if p.is_file() and not p.is_symlink():
            candidates.append(p)
    legacy = parent / f"{target.name}.pre-migrate.bak"
    if legacy.is_file() and not legacy.is_symlink():
        candidates.append(legacy)

    def _sort_key(p: Path) -> tuple[int, str]:
        try:
            st = p.stat()
            return (st.st_mtime_ns, p.name)
        except OSError:
            return (0, p.name)

    candidates.sort(key=_sort_key, reverse=True)
    out: list[dict[str, Any]] = []
    for p in candidates:
        try:
            st = p.stat()
        except OSError:
            continue
        item: dict[str, Any] = {
            "path": str(p),
            "name": p.name,
            "size": st.st_size,
            "mtime": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(timespec="seconds"),
        }
        if verify:
            ok, detail = check_db_integrity(p, quick=True, allow_empty=False)
            item["healthy"] = ok
            item["detail"] = detail
        out.append(item)
    return out


def db_health_status(db_path: str | Path | None = None) -> dict[str, Any]:
    """Non-destructive diagnostic snapshot of main SQLite DB health and available healthy backups."""
    target = Path(db_path) if db_path is not None else config.DB_PATH
    exists = target.is_file()
    size = target.stat().st_size if exists else 0
    truncated_empty = exists and size == 0 and _has_prior_data_evidence(target)
    ok, detail = check_db_integrity(target, quick=True, allow_empty=not truncated_empty)
    backups = list_pre_migrate_backups(target, verify=True)
    healthy = [b for b in backups if b.get("healthy")]
    conflicts = []
    if ok and exists and size:
        probe = sqlite3.connect(f"{target.resolve().as_uri()}?mode=ro", uri=True, timeout=5)
        try:
            probe.row_factory = sqlite3.Row
            if any(c["name"] == "external_id" for c in probe.execute("PRAGMA table_info(profiles)")):
                conflicts = _external_id_conflicts(probe)
        finally:
            probe.close()
    return {
        "ok": ok,
        "external_id_conflicts": conflicts,
        "detail": detail,
        "db_path": str(target),
        "exists": exists,
        "size": size,
        "backups": backups,
        "healthy_backup_count": len(healthy),
        "recommended_backup": healthy[0]["path"] if healthy else None,
    }


def _backup_db_before_migration(*, keep: int = PRE_MIGRATE_BACKUP_KEEP, required: bool = False) -> Path | None:
    """Verify DB integrity first, then create a rotating timestamped pre-migration SQLite snapshot.

    Never overwrites existing backups when the live DB is corrupted.
    """
    db_path = config.DB_PATH
    if not db_path.is_file():
        return None
    if db_path.stat().st_size == 0:
        if _has_prior_data_evidence(db_path):
            healthy = [b["path"] for b in list_pre_migrate_backups(db_path, verify=True) if b.get("healthy")]
            raise DatabaseCorruptionError(str(db_path), "数据库文件为 0 字节（疑似异常截断）", healthy)
        return None

    ok, detail = check_db_integrity(db_path, quick=True)
    if not ok:
        healthy = [b["path"] for b in list_pre_migrate_backups(db_path, verify=True) if b.get("healthy")]
        raise DatabaseCorruptionError(str(db_path), detail, healthy)

    tmp_path = db_path.with_name(f"{db_path.name}.pre-migrate.{uuid.uuid4().hex[:8]}.tmp")
    try:
        src = sqlite3.connect(str(db_path), timeout=5)
        try:
            dst = sqlite3.connect(str(tmp_path))
            try:
                src.backup(dst)
            finally:
                dst.close()
        finally:
            src.close()

        snap_ok, snap_detail = check_db_integrity(tmp_path, quick=True, allow_empty=False)
        if not snap_ok:
            raise sqlite3.DatabaseError(f"snapshot integrity failed: {snap_detail}")

        # Avoid rotating out older distinct restore points when the DB content hasn't changed.
        existing_rotated = sorted(
            (p for p in db_path.parent.glob(f"{db_path.name}.pre-migrate.*.bak") if p.is_file() and not p.is_symlink()),
            key=lambda p: (p.stat().st_mtime_ns, p.name),
            reverse=True,
        )
        if existing_rotated:
            newest = existing_rotated[0]
            try:
                if newest.stat().st_size == tmp_path.stat().st_size and _file_sha256(newest) == _file_sha256(tmp_path):
                    if not required or check_db_integrity(newest, quick=True, allow_empty=False)[0]:
                        tmp_path.unlink(missing_ok=True)
                        return newest
            except OSError:
                pass

        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
        bak_path = db_path.with_name(f"{db_path.name}.pre-migrate.{stamp}.bak")
        seq = 1
        while bak_path.exists():
            bak_path = db_path.with_name(f"{db_path.name}.pre-migrate.{stamp}-{seq:02d}.bak")
            seq += 1

        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        tmp_path.replace(bak_path)

        # Keep legacy single-file pointer synced atomically from the verified healthy backup.
        legacy_bak = db_path.with_name(db_path.name + ".pre-migrate.bak")
        legacy_tmp = db_path.with_name(f"{db_path.name}.pre-migrate.legacy-{uuid.uuid4().hex[:8]}.tmp")
        try:
            with bak_path.open("rb") as src_fh, legacy_tmp.open("wb") as dst_fh:
                shutil.copyfileobj(src_fh, dst_fh, 1024 * 1024)
            try:
                os.chmod(legacy_tmp, 0o600)
            except OSError:
                pass
            legacy_tmp.replace(legacy_bak)
        except OSError:
            try:
                legacy_tmp.unlink(missing_ok=True)
            except OSError:
                pass

        # Prune oldest rotated backups beyond retention limit.
        all_rotated = sorted(
            (p for p in db_path.parent.glob(f"{db_path.name}.pre-migrate.*.bak") if p.is_file() and not p.is_symlink()),
            key=lambda p: (p.stat().st_mtime_ns, p.name),
            reverse=True,
        )
        for stale in all_rotated[max(1, keep):]:
            try:
                stale.unlink(missing_ok=True)
            except OSError:
                pass
        return bak_path
    except (OSError, sqlite3.Error) as exc:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        if required:
            healthy = [b["path"] for b in list_pre_migrate_backups(db_path, verify=True) if b.get("healthy")]
            raise DatabaseBackupError(str(db_path), str(exc), healthy) from exc
        _log.warning("Pre-migration backup skipped for up-to-date DB %s: %s", db_path, exc)
        return None


@contextmanager
def _db_migration_lock(db_path: Path, *, timeout_seconds: float = 60.0):
    """Acquire an in-process and cross-process exclusive file lock around ``init_db``."""
    lock_path = db_path.with_name(f"{db_path.name}.init.lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with _INIT_DB_THREAD_LOCK:
        with open(lock_path, "a+b") as fh:
            if sys.platform == "win32":
                import msvcrt

                fh.seek(0, os.SEEK_END)
                if fh.tell() == 0:
                    fh.write(b"0")
                    fh.flush()
                deadline = time.monotonic() + max(1.0, float(timeout_seconds))
                locked = False
                while True:
                    try:
                        fh.seek(0)
                        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                        locked = True
                        break
                    except OSError:
                        if time.monotonic() >= deadline:
                            raise TimeoutError(f"等待数据库迁移锁超时：{lock_path}")
                        time.sleep(0.05)
                try:
                    yield
                finally:
                    if locked:
                        try:
                            fh.seek(0)
                            msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                        except OSError:
                            pass
            else:
                import fcntl

                deadline = time.monotonic() + max(1.0, float(timeout_seconds))
                locked = False
                while True:
                    try:
                        fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                        locked = True
                        break
                    except BlockingIOError:
                        if time.monotonic() >= deadline:
                            raise TimeoutError(f"等待数据库迁移锁超时：{lock_path}")
                        time.sleep(0.05)
                try:
                    yield
                finally:
                    if locked:
                        try:
                            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
                        except OSError:
                            pass

