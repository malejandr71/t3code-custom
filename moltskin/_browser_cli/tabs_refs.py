"""Tab matching and persistent cross-invocation @ref cache store."""

from __future__ import annotations

from collections.abc import Callable
import hashlib
import json
import os
from pathlib import Path
import tempfile
import time
from typing import Any
from urllib.parse import urlparse

def _same_tab_url(url_a: str, url_b: str) -> bool:
    if url_a == url_b:
        return True
    a, b = urlparse(url_a), urlparse(url_b)
    if a.scheme.lower() in ("http", "https") and a.scheme.lower() == b.scheme.lower():
        if a.netloc.lower() != b.netloc.lower():
            return False
        if not any(c in url_a or c in url_b for c in "?#"):
            return (a.path.rstrip("/") or "/") == (b.path.rstrip("/") or "/")
        # Chromium inserts "/" before a query or fragment on a bare origin.
        # Never strip a slash from the query or fragment itself.
        return (
            (a.path or "/") == (b.path or "/")
            and a.params == b.params
            and a.query == b.query
            and a.fragment == b.fragment
        )
    if not any(c in url_a or c in url_b for c in "?#"):
        return url_a.rstrip("/") == url_b.rstrip("/")
    return False


def _normalize_url_match(url_a: str, url_b: str) -> bool:
    if not url_a or not url_b:
        return False
    if _same_tab_url(url_a, url_b):
        return True
    pa, pb = urlparse(url_a), urlparse(url_b)
    if pa.scheme and pa.scheme.lower() == pb.scheme.lower() and pa.netloc and pa.netloc.lower() == pb.netloc.lower():
        if (pa.path or "/").rstrip("/") == (pb.path or "/").rstrip("/"):
            return True
    return False


def _choose_tab(tabs: list[dict[str, Any]], url: str) -> tuple[dict[str, Any] | None, bool]:
    """Prefer an exact URL, then a trailing-slash normalized match, then same route, then a blank tab."""
    same = related = blank = None
    for tab in tabs:
        current = str(tab.get("url") or "")
        if current == url:
            return tab, True
        if same is None and current and _same_tab_url(current, url):
            same = tab
        if related is None and _normalize_url_match(current, url):
            related = tab
        if blank is None and current in ("", "about:blank", "chrome://newtab/", "chrome://new-tab-page/"):
            blank = tab
    chosen = same or related or blank
    return chosen, (same is not None or related is not None)


_REF_CACHE_TTL_SEC = 1800.0


def _default_ref_store_path() -> Path:
    try:
        cache_dir = Path.home() / ".cache" / "moltskin"
        cache_dir.mkdir(parents=True, exist_ok=True)
        return cache_dir / "cli_refs.json"
    except OSError:
        return Path(tempfile.gettempdir()) / "moltskin-cli-refs.json"


class _RefCacheStore:
    """Lightweight JSON store persisting @N element refs and active tab across CLI invocations."""

    def __init__(self, path: Path | None = None):
        self.path = path or _default_ref_store_path()

    def _read(self) -> dict[str, Any]:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            return raw if isinstance(raw, dict) else {}
        except (FileNotFoundError, ValueError):
            return {}

    def _update(self, change: Callable[[dict[str, Any]], bool]) -> bool:
        # Lock the whole read/modify/replace, including updates for unrelated profiles.
        from moltskin._platforms import locks as file_locks

        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with self.path.with_name(self.path.name + ".lock").open("a+b") as handle, file_locks.exclusive(handle):
                data = self._read()
                if change(data):
                    fd, path = tempfile.mkstemp(dir=self.path.parent)
                    try:
                        if os.name != "nt":
                            try:
                                os.fchmod(fd, 0o600)
                            except OSError:
                                pass
                        with os.fdopen(fd, "w", encoding="utf-8") as stream:
                            stream.write(json.dumps(data, ensure_ascii=False))
                        os.replace(path, self.path)
                    finally:
                        Path(path).unlink(missing_ok=True)
        except OSError:
            return False
        return True

    @staticmethod
    def document_key(url: str) -> str:
        # URLs can contain private query parameters; only equality matters for refs.
        return hashlib.sha256(url.encode()).hexdigest() if url else ""

    @staticmethod
    def _fresh(target: Any, now: float) -> bool:
        if not isinstance(target, dict):
            return False
        try:
            return now - float(target.get("ts") or 0) <= _REF_CACHE_TTL_SEC
        except (OverflowError, TypeError, ValueError):
            return False

    @classmethod
    def _fresh_refs(cls, target: dict[str, Any]) -> dict[str, dict[str, Any]]:
        if not cls._fresh(target, time.time()):
            return {}
        refs = target.get("refs")
        return refs if isinstance(refs, dict) else {}

    def load_profile_state(
        self, profile_id: str, *, session_key: str = ""
    ) -> tuple[str, dict[str, dict[str, Any]], str]:
        try:
            entry = self._read().get(profile_id)
        except OSError:
            return "", {}, ""
        if not isinstance(entry, dict):
            return "", {}, ""
        tid = ""
        if session_key:
            sess_map = entry.get("sessions")
            if isinstance(sess_map, dict):
                tid = str(sess_map.get(session_key) or "")
        if not tid:
            tid = str(entry.get("last_target_id") or "")
        targets = entry.get("targets")
        target = targets.get(tid) if isinstance(targets, dict) else None
        if not isinstance(target, dict):
            return tid, {}, ""
        return tid, self._fresh_refs(target), str(target.get("document_key") or "")

    def select_target(
        self,
        profile_id: str,
        target_id: str,
        *,
        url: str = "",
        refs: dict[str, dict[str, Any]] | None = None,
        session_key: str = "",
    ) -> dict[str, dict[str, Any]] | None:
        """Keep the selected tab separately from its optional document snapshot.

        Omitted refs restore a fresh snapshot. An empty dict invalidates it while
        retaining the tab, including when a requested navigation times out.
        """
        selected: dict[str, dict[str, Any]] = {}
        if not profile_id or not target_id:
            return selected

        def select(data: dict[str, Any]) -> bool:
            nonlocal selected
            entry = data.get(profile_id)
            if not isinstance(entry, dict):
                data[profile_id] = entry = {}
            targets = entry.get("targets")
            if not isinstance(targets, dict):
                entry["targets"] = targets = {}
            previous = targets.get(target_id)
            if not isinstance(previous, dict):
                previous = {}
            changed = entry.get("last_target_id") != target_id
            entry["last_target_id"] = target_id
            if session_key:
                sess_map = entry.get("sessions")
                if not isinstance(sess_map, dict):
                    entry["sessions"] = sess_map = {}
                if sess_map.get(session_key) != target_id:
                    sess_map[session_key] = target_id
                    changed = True
                while len(sess_map) > 16:
                    sess_map.pop(next(iter(sess_map)))
            if refs:
                now = time.time()
                for key in list(targets):
                    if not self._fresh(targets[key], now):
                        del targets[key]
                targets[target_id] = {"ts": now, "refs": refs, "document_key": self.document_key(url)}
                # Prune completely stale unrelated profile entries to keep cli_refs.json bounded.
                for pid_k in list(data):
                    if pid_k == profile_id:
                        continue
                    ent = data.get(pid_k)
                    if isinstance(ent, dict):
                        tmap = ent.get("targets")
                        if isinstance(tmap, dict) and tmap and not any(self._fresh(v, now) for v in tmap.values()):
                            del data[pid_k]
                return True
            if refs is None and (not previous.get("document_key") or not url or self.document_key(url) == previous["document_key"]):
                selected = self._fresh_refs(previous)
                return changed
            removed = targets.pop(target_id, None)
            return changed or removed is not None

        if self._update(select):
            return selected
        return None

    def discard_ref(self, profile_id: str, target_id: str, ref: str, expected: dict[str, Any]) -> None:
        def discard(data: dict[str, Any]) -> bool:
            entry = data.get(profile_id)
            targets = entry.get("targets") if isinstance(entry, dict) else None
            target = targets.get(target_id) if isinstance(targets, dict) else None
            refs = target.get("refs") if isinstance(target, dict) else None
            if not isinstance(refs, dict) or refs.get(ref) != expected:
                return False
            del refs[ref]
            return True

        self._update(discard)

    def clear_target(self, profile_id: str, target_id: str = "") -> None:
        def clear(data: dict[str, Any]) -> bool:
            if not target_id:
                return data.pop(profile_id, None) is not None
            entry = data.get(profile_id)
            if not isinstance(entry, dict):
                return False
            targets = entry.get("targets")
            removed = targets.pop(target_id, None) if isinstance(targets, dict) else None
            if entry.get("last_target_id") == target_id:
                entry["last_target_id"] = ""
                return True
            return removed is not None

        self._update(clear)


