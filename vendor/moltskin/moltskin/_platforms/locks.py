"""Cross-platform advisory file locks for singleton state files.

POSIX uses ``fcntl.flock``; Windows has no ``fcntl`` and uses mandatory
byte-range locking through ``msvcrt.locking``. Closing the file releases either
kind of lock.
"""

from __future__ import annotations

import contextlib
import time

try:  # POSIX
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None

try:  # Windows
    import msvcrt
except ImportError:  # pragma: no cover - POSIX
    msvcrt = None

_BUSY = "the file is locked by another process"


def acquire(handle, *, blocking: bool = True) -> None:
    """Take an exclusive lock on ``handle``.

    Raises ``BlockingIOError`` when ``blocking`` is false and the file is held
    by another process, matching ``fcntl.flock(LOCK_NB)`` behaviour.
    """
    if fcntl is not None:
        fcntl.flock(handle, fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB)
        return
    handle.seek(0)
    while True:
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK if blocking else msvcrt.LK_NBLCK, 1)
            return
        except OSError:
            if not blocking:
                raise BlockingIOError(_BUSY) from None
            # LK_LOCK already retries for ten seconds; keep waiting for a long
            # running build or panel start to finish.
            time.sleep(0.2)


def release(handle) -> None:
    if fcntl is not None:
        fcntl.flock(handle, fcntl.LOCK_UN)
        return
    handle.seek(0)
    try:
        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    except OSError:
        pass


@contextlib.contextmanager
def exclusive(handle, *, blocking: bool = True):
    acquire(handle, blocking=blocking)
    try:
        yield
    finally:
        release(handle)
