"""Core session lifecycle, profile management, tab controls, snapshots, and retry primitives."""

from __future__ import annotations

import os
from pathlib import Path
import random
import sys
import time
from typing import Any

from moltskin.client import MoltskinClient, MoltskinError, detect_caller_agent
from moltskin.input_mode import InputMode, normalize_input_mode, resolve_input_mode

from .profiles import (
    _available_profiles_hint,
    _compute_serial_map,
    _filter_profile_summaries,
    _find_profile_by_ref,
    _format_profile_summary,
    _is_transient_error,
    _list_all_full_profiles,
)
from .schema import BrowserCLIError, _REF_RE
from .tabs_refs import _RefCacheStore, _choose_tab, _same_tab_url

class _SessionCoreMixin:
    """Stateful helper exposed to heredoc scripts, backed by MoltskinClient."""

    def __init__(
        self,
        client: MoltskinClient,
        *,
        profile_id: str = "",
        target_id: str = "",
        pace: bool | None = None,
        input_mode: str | None = None,
        output_stream: Any = None,
        persist_refs: bool = False,
        refs_store_path: Path | None = None,
        session_key: str = "",
        draft_only: bool | None = None,
    ):
        self.client = client
        self.active_profile_id = profile_id
        self.active_target_id = target_id
        self.active_url: str = ""
        if draft_only is not None:
            self.draft_only: bool = bool(draft_only)
        else:
            self.draft_only = os.environ.get("MOLTSKIN_DRAFT_ONLY", "").strip().lower() in ("1", "true", "yes", "on")
        self._session_key: str = str(
            session_key or os.environ.get("MOLTSKIN_SESSION_ID", "") or detect_caller_agent() or ""
        ).strip()
        if input_mode is not None and str(input_mode).strip():
            self.input_mode: InputMode = normalize_input_mode(input_mode, default="auto")
            self._pace_override: bool | None = bool(pace) if pace is not None else None
        elif pace is not None:
            self.input_mode = "human" if pace else "fast"
            self._pace_override = bool(pace)
        else:
            self.input_mode = "auto"
            self._pace_override = None
        self._last_action_humanized: bool | None = None
        self._last_action_at: float = 0.0
        self._refs: dict[str, dict[str, Any]] = {}
        self._last_snapshot: dict[str, Any] | None = None
        self._out = output_stream if output_stream is not None else sys.stdout
        self._ref_store: _RefCacheStore | None = _RefCacheStore(refs_store_path) if (persist_refs or refs_store_path) else None
        if self._ref_store is not None and self.active_profile_id:
            self._restore_persisted_state()

    @property
    def pace(self) -> bool:
        if self._pace_override is not None:
            return self._pace_override
        return self._should_pace_for_mode(self.input_mode)

    @pace.setter
    def pace(self, enabled: bool) -> None:
        self._pace_override = bool(enabled)

    def _should_pace_for_mode(self, mode: InputMode) -> bool:
        if mode == "fast":
            return False
        if mode == "human":
            return True
        if self.active_url:
            return resolve_input_mode(self.active_url, mode="auto").humanized
        return bool(self._last_action_humanized)

    def _resolve_action_input(
        self,
        humanize: bool | str | None = None,
        *,
        input_mode: str | None = None,
    ) -> tuple[bool | str, bool]:
        """Return (client_humanize_arg, should_pace) respecting per-call override and session input_mode."""
        if input_mode is not None and str(input_mode).strip():
            req_mode: InputMode = normalize_input_mode(input_mode, default=self.input_mode)
        elif humanize is not None:
            req_mode = normalize_input_mode(humanize, default=self.input_mode)
        else:
            req_mode = self.input_mode

        if self._pace_override is not None:
            should_pace = self._pace_override
        else:
            should_pace = self._should_pace_for_mode(req_mode)

        if req_mode == "human":
            return True, should_pace
        if req_mode == "fast":
            return False, should_pace
        return "auto", should_pace

    def _record_action_outcome(self, res: Any) -> None:
        if isinstance(res, dict) and isinstance(res.get("humanized"), bool):
            self._last_action_humanized = res["humanized"]
        self._last_action_at = time.monotonic()

    def _restore_persisted_state(self) -> None:
        if self._ref_store is None or not self.active_profile_id:
            return
        if self.active_target_id:
            self._select_tab(self.active_target_id)
            return
        last_tid, refs, saved_document = self._ref_store.load_profile_state(
            self.active_profile_id, session_key=self._session_key
        )
        if not last_tid:
            return
        try:
            pages = self.client.list_pages(self.active_profile_id)
        except Exception:  # noqa: BLE001
            return
        for page in pages:
            if str(page.get("target_id") or page.get("id") or "") == last_tid:
                self.active_target_id = last_tid
                current_url = str(page.get("url") or "")
                if current_url:
                    self.active_url = current_url
                if saved_document and current_url and self._ref_store.document_key(current_url) != saved_document:
                    self._select_tab(last_tid, url=current_url)
                else:
                    self._refs = refs
                return

    def _select_tab(self, target_id: str, *, invalidate: bool = False, url: str = "") -> None:
        if invalidate or target_id != self.active_target_id:
            self._refs.clear()
        if url:
            self.active_url = url
        elif target_id != self.active_target_id:
            self.active_url = ""
        if self._ref_store is not None and target_id:
            saved = self._ref_store.select_target(
                self.active_profile_id,
                target_id,
                refs={} if invalidate else None,
                url=url,
                session_key=self._session_key,
            )
            if saved is not None:
                self._refs = saved
        self.active_target_id = target_id

    def _pace_before_action(self, *, enabled: bool | None = None) -> None:
        should_pace = self.pace if enabled is None else enabled
        if not should_pace:
            return
        now = time.monotonic()
        if self._last_action_at > 0:
            target_gap = random.uniform(0.25, 0.72)
            elapsed = now - self._last_action_at
            if elapsed < target_gap:
                time.sleep(target_gap - elapsed)
        self._last_action_at = time.monotonic()

    def set_pace(self, enabled: bool) -> bool:
        self._pace_override = bool(enabled)
        return self._pace_override

    def set_input_mode(self, mode: str) -> str:
        self.input_mode = normalize_input_mode(mode, default="auto")
        self._pace_override = None
        return self.input_mode

    def set_draft_only(self, enabled: bool = True) -> bool:
        self.draft_only = bool(enabled)
        return self.draft_only

    def _require_profile(self) -> str:
        if not self.active_profile_id and hasattr(self.client, "launch_default_browser"):
            self.use_default_browser(focus=False)
        if not self.active_profile_id:
            raise BrowserCLIError(
                "NO_ACTIVE_PROFILE",
                "No active profile selected. Call use_profile('name-or-id'), use_default_browser(), or pass --profile.",
                transient=False,
            )
        return self.active_profile_id

    def use_default_browser(self, *, focus: bool = False) -> dict[str, Any]:
        """Attach to (and launch if stopped) the personal Default Main Browser."""
        res = self.client.launch_default_browser(focus=focus, actor="cli")
        prof = res.get("profile") if isinstance(res, dict) else None
        pid = str((prof or {}).get("id") or res.get("profile_id") or "")
        if not pid:
            raise BrowserCLIError("DEFAULT_BROWSER_UNAVAILABLE", "Unable to resolve Default Main Browser.", transient=True)
        self.active_profile_id = pid
        self.active_target_id = ""
        self.active_url = ""
        self._refs.clear()
        if self._ref_store is not None:
            self._restore_persisted_state()
        return {
            "id": pid,
            "name": (prof or {}).get("name", "个人浏览器"),
            "running": True,
            "is_default_browser": True,
        }

    # ---- Profiles -----------------------------------------------------------

    def list_profiles(
        self,
        *,
        group: str = "",
        tag: str = "",
        running_only: bool = False,
    ) -> list[dict[str, Any]]:
        profiles = _list_all_full_profiles(self.client, include_personal=True)
        serial_map = _compute_serial_map(profiles)
        items = [_format_profile_summary(p, serial_map) for p in profiles]
        return _filter_profile_summaries(items, group=group, tag=tag, running_only=running_only)

    def create_profile(
        self,
        name: str,
        *,
        os_family: str = "auto",
        kernel: str = "",
        proxy: str = "",
        proxy_id: str | None = None,
        group_id: str | None = None,
        tags: list[str] | None = None,
        remark: str = "",
        startup_urls: list[str] | None = None,
        launch: bool = True,
        background: bool = True,
    ) -> dict[str, Any]:
        clean_name = (name or "").strip()
        if not clean_name:
            raise BrowserCLIError("INVALID_PROFILE", "Profile name must not be empty.", transient=False)
        create_kwargs: dict[str, Any] = {"name": clean_name}
        if os_family and os_family != "auto":
            create_kwargs["os_family"] = os_family
        if kernel:
            create_kwargs["chromium_version"] = kernel
        clean_proxy = (proxy or "").strip()
        if proxy_id:
            create_kwargs["proxy_id"] = proxy_id
        elif clean_proxy:
            if clean_proxy.startswith("px_"):
                create_kwargs["proxy_id"] = clean_proxy
            else:
                create_kwargs["proxy_text"] = clean_proxy
        if group_id:
            create_kwargs["group_id"] = group_id
        if tags:
            create_kwargs["tags"] = list(tags)
        if remark:
            create_kwargs["remark"] = remark
        if startup_urls:
            create_kwargs["startup_urls"] = list(startup_urls)
        created = self.client.create_profile(**create_kwargs)
        pid = str(created["id"])
        running = False
        if launch:
            self._launch_or_join(pid, background=background)
            running = True
            self.active_profile_id = pid
            self.active_target_id = ""
            self.active_url = ""
            self._refs.clear()
        return {
            "id": pid,
            "name": created.get("name", clean_name),
            "running": running,
            "proxy_id": created.get("proxy_id") or "",
        }

    def _profile_running(self, pid: str) -> bool:
        # A concurrent launch can own the lock before its CDP endpoints are usable.
        deadline = time.monotonic() + 5.0
        while True:
            status = self.client.status(pid)
            state = str(status.get("state") or status.get("status") or "").lower()
            if state != "starting":
                return state == "running" or (not state and bool(status.get("running")))
            if time.monotonic() >= deadline:
                raise BrowserCLIError("PROFILE_START_TIMEOUT", "The profile is still starting.", transient=True)
            time.sleep(0.05)

    def _launch_or_join(self, pid: str, *, background: bool) -> None:
        try:
            self.client.launch(pid, background=background)
        except (MoltskinError, BrowserCLIError) as exc:
            if exc.code != "PROFILE_LOCKED":
                raise
            # A second agent may have just launched it. A lock by itself is
            # not evidence that our service owns a usable browser.
            if not self._profile_running(pid):
                raise

    def _find_profile(self, needle: str, *, allow_substring: bool = False) -> dict[str, Any] | None:
        return _find_profile_by_ref(self.client, needle, allow_substring=allow_substring)

    def use_profile(
        self,
        name_or_id: str,
        *,
        create: bool = True,
        kernel: str = "",
        proxy: str = "",
        os_family: str = "auto",
        background: bool = True,
    ) -> dict[str, Any]:
        needle = (name_or_id or "").strip()
        if not needle:
            raise BrowserCLIError("INVALID_PROFILE", "Profile name or id must not be empty.", transient=False)

        matched = self._find_profile(needle, allow_substring=not create)

        if matched is None:
            if not create:
                hint = _available_profiles_hint(self.client)
                raise BrowserCLIError(
                    "PROFILE_NOT_FOUND",
                    f"Profile '{needle}' not found (pass --create or create=True to create a new profile).{hint}",
                    transient=False,
                )
            create_kwargs: dict[str, Any] = {"name": needle}
            if os_family and os_family != "auto":
                create_kwargs["os_family"] = os_family
            if kernel:
                create_kwargs["chromium_version"] = kernel
            clean_proxy = (proxy or "").strip()
            if clean_proxy:
                if clean_proxy.startswith("px_"):
                    create_kwargs["proxy_id"] = clean_proxy
                else:
                    create_kwargs["proxy_text"] = clean_proxy
            matched = self.client.create_profile(**create_kwargs)

        pid = str(matched["id"])
        if not self._profile_running(pid):
            self._launch_or_join(pid, background=background)
        self.active_profile_id = pid
        self.active_target_id = ""
        self.active_url = ""
        self._refs.clear()
        if self._ref_store is not None:
            self._restore_persisted_state()
        return {"id": pid, "name": matched.get("name", needle), "running": True}

    def stop_profile(self, profile_id: str | None = None) -> dict[str, Any]:
        pid = profile_id or self._require_profile()
        res = self.client.stop(pid)
        if self._ref_store is not None:
            self._ref_store.clear_target(pid, "")
        if pid == self.active_profile_id:
            self.active_target_id = ""
            self.active_url = ""
            self._refs.clear()
        return res

    # ---- Tabs ---------------------------------------------------------------

    def list_tabs(self) -> list[dict[str, Any]]:
        pid = self._require_profile()
        return self.client.list_pages(pid)

    def use_tab(self, target_id: str) -> str:
        self._select_tab(target_id)
        return target_id

    def activate_tab(self, target_id: str | None = None) -> dict[str, Any]:
        pid = self._require_profile()
        tid = target_id or self.active_target_id
        if hasattr(self.client, "activate_page"):
            res = self.client.activate_page(pid, tid)
            if isinstance(res, dict) and res.get("target_id"):
                self._select_tab(str(res["target_id"]))
            return res
        return {"target_id": tid, "activated": False}

    def new_tab(self, url: str = "about:blank") -> dict[str, Any]:
        pid = self._require_profile()
        tab = self.client.new_page(pid, url=url)
        self._select_tab(str(tab.get("target_id") or tab.get("id") or ""), invalidate=True, url=str(tab.get("url") or url))
        if self.active_target_id and hasattr(self.client, "activate_page"):
            try:
                self.client.activate_page(pid, self.active_target_id)
            except Exception:  # noqa: BLE001
                pass
        return tab

    def close_tab(self, target_id: str | None = None) -> dict[str, Any]:
        pid = self._require_profile()
        tid = target_id or self.active_target_id
        if not tid:
            raise BrowserCLIError("NO_ACTIVE_TAB", "No target_id specified or active.", transient=False)
        res = self.client.close_page(pid, tid)
        if self._ref_store is not None:
            self._ref_store.clear_target(pid, tid)
        if tid == self.active_target_id:
            self.active_target_id = ""
            self.active_url = ""
            self._refs.clear()
        return res

    def _navigate_history(self, direction: str, timeout: float) -> dict[str, Any]:
        pid = self._require_profile()
        self._select_tab(self.active_target_id, invalidate=True)
        result = self.client.navigate_history(pid, direction, target_id=self.active_target_id, timeout=timeout)
        tid = result.get("target_id")
        final_url = str(result.get("url") or "") if isinstance(result, dict) else ""
        if tid and tid != self.active_target_id:
            self._select_tab(str(tid), invalidate=True, url=final_url)
        elif final_url:
            self.active_url = final_url
        return result

    def go_back(self, *, timeout: float = 15.0) -> dict[str, Any]:
        return self._navigate_history("back", timeout)

    def go_forward(self, *, timeout: float = 15.0) -> dict[str, Any]:
        return self._navigate_history("forward", timeout)

    def reload(self, *, timeout: float = 15.0) -> dict[str, Any]:
        return self._navigate_history("reload", timeout)

    def open_or_reuse_tab(self, url: str, *, wait: bool = True, timeout: float = 20.0) -> dict[str, Any]:
        pid = self._require_profile()
        tab, reused = _choose_tab(self.client.list_pages(pid), url)
        tab = tab or self.client.new_page(pid, url="about:blank")
        tid = str(tab.get("target_id") or tab.get("id") or "")
        previous_url = str(tab.get("url") or "")
        if reused and _same_tab_url(previous_url, url):
            self._select_tab(tid, url=previous_url)
            if hasattr(self.client, "activate_page"):
                try:
                    self.client.activate_page(pid, tid)
                except Exception:  # noqa: BLE001
                    pass
            return {
                "target_id": tid,
                "url": previous_url or url,
                "title": tab.get("title", ""),
                "reused": True,
                "navigated": False,
                "previous_url": "",
            }

        self._select_tab(tid, invalidate=True, url=url)
        nav = self.client.navigate(pid, url, target_id=tid, wait_until="load" if wait else "none", timeout=timeout)
        final_url = str(nav.get("url") or url) if isinstance(nav, dict) else url
        if isinstance(nav, dict) and nav.get("target_id") and nav["target_id"] != tid:
            self._select_tab(str(nav["target_id"]), invalidate=True, url=final_url)
        else:
            self.active_url = final_url
        if reused:
            details = nav if isinstance(nav, dict) else {"target_id": tid, "url": url}
            return {**details, "reused": True, "navigated": True, "previous_url": previous_url}
        return nav

    def capture_network_json(
        self,
        url: str,
        url_patterns: list[str] | tuple[str, ...] | str,
        *,
        timeout: float = 8.0,
        min_captures: int = 1,
        max_captures: int = 6,
        settle_seconds: float = 0.35,
    ) -> dict[str, Any]:
        pats = [url_patterns] if isinstance(url_patterns, str) else list(url_patterns)
        pid = self._require_profile()
        tab, _ = _choose_tab(self.client.list_pages(pid), url)
        tab = tab or self.client.new_page(pid, url="about:blank")
        chosen_tid = str(tab.get("target_id") or tab.get("id") or "")
        self._select_tab(chosen_tid, invalidate=True, url=url)
        return self.client.capture_network_json(
            pid,
            url,
            pats,
            target_id=chosen_tid,
            timeout=timeout,
            min_captures=min_captures,
            max_captures=max_captures,
            settle_seconds=settle_seconds,
        )

    # ---- Snapshot & Element Resolver ---------------------------------------

    def snapshot_text(
        self,
        *,
        max_elements: int = 80,
        include_text: bool = True,
        text_limit: int = 2400,
        scope: str = "all",
    ) -> str:
        pid = self._require_profile()
        viewport_only = str(scope or "all").strip().lower() == "viewport"
        data = self.client.snapshot(
            pid,
            target_id=self.active_target_id,
            max_elements=max_elements,
            include_text=include_text,
            scope="viewport" if viewport_only else "all",
        )
        if data.get("target_id"):
            self.active_target_id = str(data["target_id"])
        self._last_snapshot = data
        self._refs.clear()

        url = str(data.get("url") or "")
        if url:
            self.active_url = url
        title = str(data.get("title") or "")
        vp = data.get("viewport") or {}
        vp_h = float(vp.get("height") or 800)
        elements = list(data.get("elements") or [])
        if viewport_only and data.get("scope") != "viewport":
            # Older managers ignore scope and always return the full document.
            filtered: list[dict[str, Any]] = []
            for el in elements:
                r = el.get("rect") or {}
                top = float(r.get("y") or 0)
                h = float(r.get("height") or 0)
                if (top + h) >= 0 and top <= vp_h:
                    filtered.append(el)
            elements = filtered

        lines = [f"URL: {url}", f"Title: {title}", f"Tab: {self.active_target_id}"]

        if elements:
            lines.append("\nInteractive elements:")
            for idx, el in enumerate(elements, start=1):
                ref = f"@{idx}"
                self._refs[ref] = el
                tag = str(el.get("tag") or "el")
                role = str(el.get("role") or "")
                kind = f"{tag}[{role}]" if role and role != tag else tag
                if el.get("type"):
                    kind += f"({el['type']})"
                label = str(el.get("label") or "").replace("\n", " ").strip()
                parts = [f"  {ref} {kind}"]
                if label:
                    parts.append(f'"{label[:90]}"')
                if el.get("value"):
                    parts.append(f'val="{str(el["value"])[:40]}"')
                if el.get("checked") is True:
                    parts.append("[checked]")
                if el.get("options"):
                    opts_preview = ", ".join(str(o) for o in el["options"][:6])
                    parts.append(f"opts=[{opts_preview[:100]}]")
                if el.get("href"):
                    parts.append(f'href="{str(el["href"])[:80]}"')
                if el.get("in_shadow"):
                    parts.append("[shadow]")
                if el.get("in_iframe"):
                    origin = el.get("frame_origin")
                    parts.append(f"[iframe {origin}]" if origin else "[iframe]")
                if el.get("hidden"):
                    parts.append("[hidden]")
                if el.get("disabled"):
                    parts.append("[disabled]")
                lines.append(" ".join(parts))

        if self._ref_store is not None and self.active_target_id:
            self._ref_store.select_target(
                pid,
                self.active_target_id,
                refs=self._refs,
                url=url,
                session_key=self._session_key,
            )

        if include_text and data.get("text"):
            body = str(data["text"]).strip()
            if len(body) > text_limit:
                body = body[:text_limit].rstrip() + "\n... [truncated]"
            lines.append("\nPage text:\n" + body)

        hints: list[str] = []
        if vp.get("more_above"):
            hints.append("more content above")
        if vp.get("more_below"):
            hints.append("more content below")
        if hints:
            sy = int(vp.get("scroll_y") or 0)
            sh = int(vp.get("scroll_height") or 0)
            lines.append(
                f"\n[Viewport: y={sy}..{sy + int(vp_h)} of {sh}px — {'; '.join(hints)}; call scroll() to inspect]"
            )

        return "\n".join(lines)

    def resolve_target(self, target: str) -> str:
        raw = (target or "").strip()
        if not raw:
            raise BrowserCLIError("INVALID_LOCATOR", "Target locator must not be empty.", transient=False)

        m = _REF_RE.match(raw)
        if m:
            norm_ref = f"@{m.group(1)}"
            el = self._refs.get(norm_ref)
            if not el:
                raise BrowserCLIError(
                    "INVALID_REF",
                    f"Unknown ref '{raw}'. Call snapshot_text() first to refresh @N refs.",
                    transient=False,
                )
            sel = str(el.get("ref") or el.get("selector") or "")
            if not sel:
                raise BrowserCLIError("INVALID_REF", f"Ref '{raw}' has no CSS selector.", transient=False)
            return sel

        if raw.startswith("loc=css:"):
            return raw[len("loc=css:") :].strip()

        if raw.startswith("loc=href:"):
            needle = raw[len("loc=href:") :].strip()
            for el in self._refs.values():
                if needle and needle in str(el.get("href") or ""):
                    sel_v = str(el.get("ref") or el.get("selector") or "")
                    if sel_v:
                        return sel_v
            escaped = needle.replace("\\", "\\\\").replace('"', '\\"')
            return f'a[href*="{escaped}"]'

        if raw.startswith("loc=text:"):
            needle = raw[len("loc=text:") :].strip().lower()
            for el in self._refs.values():
                if needle and needle in str(el.get("label") or "").lower():
                    sel_v = str(el.get("ref") or el.get("selector") or "")
                    if sel_v:
                        return sel_v
            raise BrowserCLIError(
                "ELEMENT_NOT_FOUND",
                f"No element matching '{raw}' in latest snapshot. Refresh with snapshot_text().",
                transient=True,
            )

        if raw.startswith("loc=role:"):
            rest = raw[len("loc=role:") :].strip()
            role_part, _, label_part = rest.partition(":")
            role_l = role_part.strip().lower()
            label_l = label_part.strip().lower()
            for el in self._refs.values():
                el_role = str(el.get("role") or el.get("tag") or "").lower()
                el_label = str(el.get("label") or "").lower()
                if el_role == role_l and (not label_l or label_l in el_label):
                    sel_v = str(el.get("ref") or el.get("selector") or "")
                    if sel_v:
                        return sel_v
            raise BrowserCLIError(
                "ELEMENT_NOT_FOUND",
                f"No element matching '{raw}' in latest snapshot.",
                transient=True,
            )

        return raw

    def _check_missing_ref(self, ref: str) -> None:
        expected = self._refs.get(ref)
        if not expected:
            return
        # Only re-inspect after a miss. A new snapshot must never silently
        # renumber a script's existing @N handles or redirect a retry.
        current = self.client.snapshot(
            self.active_profile_id, target_id=self.active_target_id, max_elements=500, include_text=False,
        )
        keys = ("selector", "tag", "type", "role", "label", "href")
        if current.get("target_id") == self.active_target_id and any(
            all(item.get(key) == expected.get(key) for key in keys) for item in current.get("elements", [])
        ):
            return
        del self._refs[ref]
        if self._ref_store:
            self._ref_store.discard_ref(self.active_profile_id, self.active_target_id, ref, expected)
        raise BrowserCLIError(
            "ELEMENT_NOT_FOUND", f"{ref} disappeared or changed. Call snapshot_text() to refresh refs.", transient=False
        )

    def _with_retry(
        self, fn: Any, *, retries: int = 3, retry_cdp_timeout: bool = True, target: str | None = None,
    ) -> Any:
        attempts = max(1, int(retries))
        last_err: Exception | None = None
        for attempt in range(attempts):
            try:
                return fn()
            except Exception as exc:  # noqa: BLE001
                last_err = exc
                if not retry_cdp_timeout and isinstance(exc, MoltskinError) and (
                    exc.code in ("CDP_TIMEOUT", "TIMEOUT") or exc.status in (408, 504)
                ):
                    raise
                match = _REF_RE.fullmatch(target.strip()) if target else None
                if match and isinstance(exc, MoltskinError) and exc.code in ("STALE_ELEMENT_REF", "STALE_FRAME_REF"):
                    norm_ref = f"@{match.group(1)}"
                    expected = self._refs.pop(norm_ref, None)
                    if expected and self._ref_store:
                        self._ref_store.discard_ref(self.active_profile_id, self.active_target_id, norm_ref, expected)
                    raise BrowserCLIError(
                        exc.code,
                        f"{norm_ref} is stale because the page or element changed. Call snapshot_text() to refresh refs.",
                        transient=False,
                    ) from exc
                if match and isinstance(exc, MoltskinError) and exc.code in ("ELEMENT_NOT_FOUND", "ELEMENT_DETACHED"):
                    self._check_missing_ref(f"@{match.group(1)}")
                    if attempt + 1 < attempts:
                        continue
                if attempt + 1 >= attempts or not _is_transient_error(exc):
                    raise
                time.sleep(0.35 * (attempt + 1))
        if last_err is not None:
            raise last_err
        return None

