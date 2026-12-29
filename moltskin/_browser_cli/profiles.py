"""Profile lookup, serial indexing, and social calendar formatting helpers."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
import re
import sys
from typing import Any
import unicodedata

from moltskin.client import MoltskinClient, MoltskinError

from .schema import (
    BrowserCLIError,
    _PERSONAL_BROWSER_ALIASES,
    _SERIAL_REF_RE,
    _TRANSIENT_CODES,
    _TRANSIENT_HTTP_STATUSES,
)

def _fetch_profiles_page(
    client: Any,
    *,
    identity_only: bool = False,
    include_personal: bool = False,
    page: int = 1,
    page_size: int = 200,
) -> list[dict[str, Any]]:
    """Call client.list_profiles while staying compatible with minimal test doubles."""
    if include_personal and not identity_only:
        try:
            return list(client.list_profiles(include_personal=True, page=page, page_size=page_size))
        except TypeError:
            pass
    try:
        return list(client.list_profiles(identity_only=identity_only, page=page, page_size=page_size))
    except TypeError:
        return list(client.list_profiles())


def _list_all_full_profiles(client: Any, *, include_personal: bool = True) -> list[dict[str, Any]]:
    page = 1
    page_size = 200
    out: list[dict[str, Any]] = []
    last_id = None
    while True:
        batch = _fetch_profiles_page(
            client,
            identity_only=False,
            include_personal=include_personal,
            page=page,
            page_size=page_size,
        )
        out.extend(batch)
        if len(batch) < page_size:
            return out
        tail_id = batch[-1].get("id")
        if tail_id == last_id:
            return out
        last_id = tail_id
        page += 1


def _compute_serial_map(profiles: list[dict[str, Any]]) -> dict[str, int]:
    """Compute stable 1-based #serial_number matching the UI table (excluding Personal Browser)."""
    eligible = [
        p
        for p in profiles
        if isinstance(p, dict)
        and not p.get("is_default_browser")
        and str(p.get("id") or "") != "pf_default_personal"
    ]
    ordered = sorted(
        eligible,
        key=lambda p: (
            0 if int(p.get("sort_order") or 0) > 0 else 1,
            int(p.get("sort_order") or 0),
            str(p.get("created_at") or ""),
            str(p.get("id") or ""),
        ),
    )
    return {str(p.get("id") or ""): idx for idx, p in enumerate(ordered, start=1)}


def _format_profile_summary(p: dict[str, Any], serial_map: dict[str, int]) -> dict[str, Any]:
    pid = str(p.get("id") or "")
    is_def = bool(p.get("is_default_browser", False)) or pid == "pf_default_personal"
    grp = p.get("group") if isinstance(p.get("group"), dict) else {}
    group_id = str(p.get("group_id") or grp.get("id") or "")
    group_name = str(p.get("group_name") or grp.get("name") or "")
    px = p.get("proxy") if isinstance(p.get("proxy"), dict) else {}
    proxy_id = str(p.get("proxy_id") or px.get("id") or "")
    if px:
        px_bits = [str(px.get("exit_ip") or px.get("host") or px.get("name") or "").strip()]
        if px.get("country"):
            px_bits.append(str(px["country"]).strip())
        proxy_summary = " ".join(b for b in px_bits if b) or proxy_id or "proxy"
    elif proxy_id:
        proxy_summary = proxy_id
    else:
        proxy_summary = "direct"
    tags_raw = p.get("tags")
    tags = [str(t).strip() for t in tags_raw if str(t).strip()] if isinstance(tags_raw, list) else []
    kernel_ver = (
        (p.get("fingerprint") or {}).get("chromium_kernel_version", "")
        if isinstance(p.get("fingerprint"), dict)
        else ""
    ) or str(p.get("chromium_kernel_version") or p.get("chromium_version") or "")
    serial = 0 if is_def else int(serial_map.get(pid, p.get("serial_number") or p.get("sequence") or 0))
    return {
        "id": pid,
        "serial_number": serial,
        "name": p.get("name", ""),
        "running": bool(p.get("running") or p.get("status") == "running"),
        "is_default_browser": is_def,
        "group_id": group_id,
        "group_name": group_name,
        "tags": tags,
        "proxy_id": proxy_id,
        "proxy_summary": proxy_summary,
        "kernel_version": kernel_ver,
    }


def _filter_profile_summaries(
    items: list[dict[str, Any]],
    *,
    group: str = "",
    tag: str = "",
    running_only: bool = False,
) -> list[dict[str, Any]]:
    out = items
    if running_only:
        out = [item for item in out if item.get("running")]
    g_clean = (group or "").strip().lower()
    if g_clean:
        out = [
            item
            for item in out
            if str(item.get("group_id") or "").lower() == g_clean
            or g_clean in str(item.get("group_name") or "").lower()
        ]
    t_clean = (tag or "").strip().lower()
    if t_clean:
        out = [
            item
            for item in out
            if any(t_clean == str(t).lower() or t_clean in str(t).lower() for t in (item.get("tags") or []))
        ]
    return out


def _available_profiles_hint(client: Any, *, limit: int = 8) -> str:
    try:
        full = _list_all_full_profiles(client, include_personal=True)
        smap = _compute_serial_map(full)
        summaries = [_format_profile_summary(p, smap) for p in full]
        summaries.sort(
            key=lambda x: (
                0 if x.get("is_default_browser") else (1 if x["serial_number"] > 0 else 2),
                x["serial_number"],
                str(x["name"]),
            )
        )
    except Exception:  # noqa: BLE001
        return ""
    if not summaries:
        return ""
    chips: list[str] = []
    for item in summaries[:limit]:
        prefix = f"#{item['serial_number']} " if item["serial_number"] > 0 else ""
        grp = f" [{item['group_name']}]" if item.get("group_name") else ""
        chips.append(f"{prefix}{item['name']}{grp}")
    extra = f" (+{len(summaries) - limit} more)" if len(summaries) > limit else ""
    return f" Available profiles: {', '.join(chips)}{extra}."


def _find_profile_by_ref(
    client: MoltskinClient,
    needle: str,
    *,
    allow_substring: bool = False,
) -> dict[str, Any] | None:
    """Paginated lookup by exact ID, #serial_number, exact/case-insensitive name, or unique substring."""
    clean = (needle or "").strip()
    if not clean:
        return None
    m_serial = _SERIAL_REF_RE.match(clean)
    if m_serial:
        target_seq = int(m_serial.group(1))
        if target_seq <= 0:
            return None
        full_profiles = _list_all_full_profiles(client, include_personal=False)
        smap = _compute_serial_map(full_profiles)
        for prof in full_profiles:
            if smap.get(str(prof.get("id") or "")) == target_seq:
                return prof
        return None

    page = 1
    page_size = 200
    folded = clean.lower()
    fallback = None
    substring_matches: list[dict[str, Any]] = []
    last_id = None
    while True:
        profiles = _fetch_profiles_page(client, identity_only=True, page=page, page_size=page_size)
        for profile in profiles:
            pname = str(profile.get("name") or "")
            if profile.get("id") == clean or pname == clean:
                return profile
            pname_l = pname.lower()
            if fallback is None and pname_l == folded:
                fallback = profile
            elif allow_substring:
                if len(folded) >= 2 and (folded in pname_l):
                    substring_matches.append(profile)
                elif len(folded) == 1 and re.search(rf"(?:^|[\s\-_/]){re.escape(folded)}(?:$|[\s\-_/])", pname_l):
                    substring_matches.append(profile)
        if len(profiles) < page_size:
            if fallback is not None:
                return fallback
            if hasattr(client, "get_default_browser"):
                if clean == "pf_default_personal" or folded in _PERSONAL_BROWSER_ALIASES:
                    try:
                        db_state = client.get_default_browser()
                        db_prof = db_state.get("profile") if isinstance(db_state, dict) else None
                        if isinstance(db_prof, dict) and db_prof.get("id"):
                            return db_prof
                    except Exception:  # noqa: BLE001
                        pass
            if allow_substring and substring_matches:
                if len(substring_matches) == 1:
                    return substring_matches[0]
                names = ", ".join(f"'{p.get('name')}' ({p.get('id')})" for p in substring_matches[:6])
                raise BrowserCLIError(
                    "AMBIGUOUS_PROFILE",
                    f"Profile '{clean}' matched {len(substring_matches)} windows ({names}). "
                    "Pass the exact profile name, ID, or #serial_number.",
                    transient=False,
                )
            return None
        if profiles[-1]["id"] == last_id:
            raise BrowserCLIError("PROFILE_LIST_CHANGED", "Unable to finish paging profiles.", transient=True)
        last_id = profiles[-1]["id"]
        page += 1


def _resolve_profile_id(client: MoltskinClient, name_or_id: str) -> str:
    clean = (name_or_id or "").strip()
    if not clean:
        raise BrowserCLIError("INVALID_PROFILE", "Profile name or ID must not be empty.", transient=False)
    matched = _find_profile_by_ref(client, clean, allow_substring=True)
    if matched is None:
        hint = _available_profiles_hint(client)
        raise BrowserCLIError("PROFILE_NOT_FOUND", f"Profile '{clean}' not found.{hint}", transient=False)
    return str(matched["id"])


def _split_csv_args(raw_values: list[str] | None) -> list[str]:
    items: list[str] = []
    seen: set[str] = set()
    for raw in raw_values or []:
        for part in str(raw or "").split(","):
            val = part.strip()
            if val and val not in seen:
                seen.add(val)
                items.append(val)
    return items


def _resolve_profile_ids(client: MoltskinClient, refs: list[str] | None) -> list[str]:
    resolved: list[str] = []
    seen: set[str] = set()
    for ref in _split_csv_args(refs):
        pid = _resolve_profile_id(client, ref)
        if pid not in seen:
            seen.add(pid)
            resolved.append(pid)
    return resolved


def _call_social_calendar(fn: Callable[[], Any]) -> Any:
    try:
        return fn()
    except MoltskinError as exc:
        if exc.status == 404 and (exc.code in ("HTTP_404", "PLUGIN_DISABLED") or exc.message == "Not Found"):
            raise BrowserCLIError(
                "SOCIAL_PLUGIN_DISABLED",
                "Social Operations workbench plugin ('social') is not enabled. "
                "Enable '社媒运营工作台' in Extensions Center (or POST /api/v1/plugins/social/enable).",
                transient=False,
            ) from exc
        raise


def _read_text_arg(inline: str | None, file_path: str | None, *, allow_stdin: bool = False) -> str:
    if inline is not None:
        return inline
    if file_path:
        return Path(file_path).expanduser().read_text(encoding="utf-8")
    if allow_stdin and not sys.stdin.isatty():
        return sys.stdin.read()
    return ""


def _display_width(text: str) -> int:
    return sum(2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1 for ch in text)


def _pad_cell(text: str, width: int) -> str:
    return text + " " * max(0, width - _display_width(text))


def _format_social_calendar_table(tasks: list[dict[str, Any]]) -> str:
    if not tasks:
        return "(no scheduled social tasks)"
    headers = ("ID", "STATUS", "PLATFORM", "SCHEDULED", "PROFILE", "TITLE")
    rows = [
        (
            str(t.get("id") or ""),
            str(t.get("status") or ""),
            str(t.get("platform") or ""),
            str(t.get("scheduled_at") or "")[:16],
            str(t.get("profile_name") or t.get("profile_id") or "")[:20],
            str(t.get("title") or "")[:40],
        )
        for t in tasks
    ]
    widths = [max(_display_width(h), *(_display_width(r[i]) for r in rows)) for i, h in enumerate(headers)]
    sep = "  ".join("-" * w for w in widths)
    out = ["  ".join(_pad_cell(h, widths[i]) for i, h in enumerate(headers)), sep]
    for r in rows:
        out.append("  ".join(_pad_cell(r[i], widths[i]) for i in range(len(headers))))
    return "\n".join(out)


_PERMANENT_CODES = {
    "UNEXPECTED_DIALOG",
    "PROFILE_NOT_FOUND",
    "TARGET_NOT_FOUND",
    "NOT_RUNNING",
    "STALE_ELEMENT_REF",
    "STALE_FRAME_REF",
    "ELEMENT_DISABLED",
    "NOT_EDITABLE",
    "SCOPE_DENIED",
    "PROFILE_ACL_DENIED",
    "INVALID_URL",
    "URL_SCHEME_BLOCKED",
}


def _is_transient_error(exc: Exception) -> bool:
    if isinstance(exc, BrowserCLIError):
        return exc.transient
    if isinstance(exc, MoltskinError):
        code = (exc.code or "").upper()
        if code in _PERMANENT_CODES:
            return False
        if exc.status in _TRANSIENT_HTTP_STATUSES:
            return True
        if code in _TRANSIENT_CODES:
            return True
        msg = (exc.message or "").lower()
        return any(
            kw in msg
            for kw in (
                "detached",
                "not visible",
                "timed out",
                "timeout",
                "context was destroyed",
                "temporarily unavailable",
            )
        )
    return False


