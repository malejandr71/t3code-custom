"""Social media operations, multi-window sync, and composite ``MoltskinBrowserSession``."""

from __future__ import annotations

import json
import time
from typing import Any

from .profiles import _call_social_calendar, _resolve_profile_id, _resolve_profile_ids
from .schema import BrowserCLIError, format_api_help
from .session_base import _SessionCoreMixin
from .session_interact import _SessionInteractMixin


class _SessionSocialMixin:
    """Social ops, autofill, warmup, and multi-window sync methods."""

    # ---- Social media operations, autofill, warmup & multi-window sync ------

    def get_totp(self, *, platform: str = "") -> dict[str, Any]:
        pid = self._require_profile()
        return self.client.get_totp(pid, platform=platform)

    def autofill(self, *, submit: bool = False, platform: str = "", speed: float = 1.15) -> dict[str, Any]:
        pid = self._require_profile()
        return self.client.autofill(pid, submit=submit, target_id=self.active_target_id, platform=platform, speed=speed)

    def autofill_email_otp(self, *, submit: bool = False, timeout_sec: float = 12.0) -> dict[str, Any]:
        pid = self._require_profile()
        return self.client.autofill_email_otp(pid, target_id=self.active_target_id, submit=submit, timeout_sec=timeout_sec)

    def autofill_sms_otp(self, *, submit: bool = False, timeout_sec: float = 10.0) -> dict[str, Any]:
        pid = self._require_profile()
        return self.client.autofill_sms_otp(pid, target_id=self.active_target_id, submit=submit, timeout_sec=timeout_sec)

    def paste_human(
        self,
        text: str,
        *,
        target: str | None = None,
        clear: bool = False,
        submit: bool = False,
        speed: float = 1.2,
    ) -> dict[str, Any]:
        pid = self._require_profile()
        sel = self.resolve_target(target) if target else ""
        return self.client.paste_human(
            pid,
            text,
            selector=sel,
            clear=clear,
            submit=submit,
            target_id=self.active_target_id,
            speed=speed,
        )

    def warmup(
        self,
        *,
        preset: str = "social_global",
        urls: list[str] | None = None,
        dwell_seconds: float = 2.0,
        scroll_rounds: int = 2,
    ) -> dict[str, Any]:
        pid = self._require_profile()
        return self.client.warmup_profile(
            pid,
            preset=preset,
            urls=urls,
            dwell_seconds=dwell_seconds,
            scroll_rounds=scroll_rounds,
        )

    def broadcast(
        self,
        action: str = "navigate",
        *,
        profiles: list[str] | None = None,
        url: str = "",
        text: str = "",
        texts_per_window: list[str] | None = None,
        selector: str = "",
        delta_y: float = 500.0,
        clear: bool = False,
        submit: bool = False,
        speed: float = 1.3,
    ) -> dict[str, Any]:
        pids = _resolve_profile_ids(self.client, profiles) if profiles else None
        return self.client.broadcast_windows(
            action,
            profile_ids=pids,
            url=url,
            text=text,
            texts_per_window=texts_per_window,
            selector=selector,
            delta_y=delta_y,
            clear=clear,
            submit=submit,
            speed=speed,
        )

    def arrange_windows(
        self,
        *,
        layout: str = "grid",
        profiles: list[str] | None = None,
        screen_width: int = 1728,
        screen_height: int = 1040,
        columns: int = 0,
    ) -> dict[str, Any]:
        pids = _resolve_profile_ids(self.client, profiles) if profiles else None
        return self.client.arrange_windows(
            layout=layout,
            profile_ids=pids,
            screen_width=screen_width,
            screen_height=screen_height,
            columns=columns,
        )

    def stage_social_media(self, file_path: str) -> dict[str, Any]:
        return self.client.stage_social_media(file_path)

    def schedule_social_post(
        self,
        title: str,
        *,
        content_body: str = "",
        media_paths: list[str] | None = None,
        media_urls: list[str] | None = None,
        profile: str = "",
        platform: str = "TikTok",
        scheduled_at: str = "",
        target_url: str = "",
        jitter_minutes: int = 12,
        slice_duration_min: int = 10,
        swap_out_after: bool = True,
        publish_mode: str = "auto",
        run_now: bool = False,
    ) -> dict[str, Any]:
        pid = _resolve_profile_id(self.client, profile) if profile else (self.active_profile_id or None)
        return _call_social_calendar(
            lambda: self.client.schedule_social_post(
                title,
                content_body=content_body,
                media_paths=media_paths,
                media_urls=media_urls,
                profile_id=pid,
                platform=platform,
                scheduled_at=scheduled_at,
                target_url=target_url,
                jitter_minutes=jitter_minutes,
                slice_duration_min=slice_duration_min,
                swap_out_after=swap_out_after,
                publish_mode=publish_mode,
                run_now=run_now,
            )
        )

    def fanout_social_post(
        self,
        title: str,
        profiles: list[str],
        *,
        content_body: str = "",
        media_paths: list[str] | None = None,
        media_urls: list[str] | None = None,
        platform: str = "",
        scheduled_at: str = "",
        target_url: str = "",
        stagger_minutes: int = 15,
        jitter_minutes: int = 12,
        auto_match_platform: bool = True,
        slice_duration_min: int = 10,
        swap_out_after: bool = True,
        publish_mode: str = "auto",
    ) -> dict[str, Any]:
        pids = _resolve_profile_ids(self.client, profiles)
        if not pids:
            raise BrowserCLIError("INVALID_PROFILES", "fanout_social_post requires at least one profile.", transient=False)
        return _call_social_calendar(
            lambda: self.client.fanout_social_post(
                title,
                pids,
                content_body=content_body,
                media_paths=media_paths,
                media_urls=media_urls,
                platform=platform,
                scheduled_at=scheduled_at,
                target_url=target_url,
                stagger_minutes=stagger_minutes,
                jitter_minutes=jitter_minutes,
                auto_match_platform=auto_match_platform,
                slice_duration_min=slice_duration_min,
                swap_out_after=swap_out_after,
                publish_mode=publish_mode,
            )
        )

    def batch_schedule_social_posts(
        self,
        items: list[dict[str, Any]],
        *,
        profile: str = "",
        platform: str = "TikTok",
        start_at: str = "",
        interval_minutes: int = 720,
        jitter_minutes: int = 12,
        swap_out_after: bool = True,
        publish_mode: str = "auto",
    ) -> dict[str, Any]:
        default_pid = _resolve_profile_id(self.client, profile) if profile else (self.active_profile_id or None)
        resolved_items: list[dict[str, Any]] = []
        for raw in items:
            entry = dict(raw)
            prof_ref = str(entry.pop("profile", "") or "").strip()
            if prof_ref and not entry.get("profile_id"):
                entry["profile_id"] = _resolve_profile_id(self.client, prof_ref)
            resolved_items.append(entry)
        return _call_social_calendar(
            lambda: self.client.batch_schedule_social_posts(
                resolved_items,
                profile_id=default_pid,
                platform=platform,
                start_at=start_at,
                interval_minutes=interval_minutes,
                jitter_minutes=jitter_minutes,
                swap_out_after=swap_out_after,
                publish_mode=publish_mode,
            )
        )

    def list_social_calendar(self, *, month: str = "", profile: str = "", status: str = "all") -> list[dict[str, Any]]:
        pid = _resolve_profile_id(self.client, profile) if profile else ""
        return _call_social_calendar(lambda: self.client.list_social_calendar(month=month, profile_id=pid, status=status))

    def run_social_calendar_task(self, task_id: str) -> dict[str, Any]:
        return _call_social_calendar(lambda: self.client.run_social_calendar_task(task_id))

    def api_help(self, topic: str = "") -> str:
        text = format_api_help(topic)
        self.log(text)
        return text

    def build_namespace(self) -> dict[str, Any]:
        return {
            "session": self,
            "client": self.client,
            "list_profiles": self.list_profiles,
            "use_default_browser": self.use_default_browser,
            "create_profile": self.create_profile,
            "use_profile": self.use_profile,
            "stop_profile": self.stop_profile,
            "list_tabs": self.list_tabs,
            "use_tab": self.use_tab,
            "activate_tab": self.activate_tab,
            "new_tab": self.new_tab,
            "close_tab": self.close_tab,
            "open_or_reuse_tab": self.open_or_reuse_tab,
            "go_back": self.go_back,
            "go_forward": self.go_forward,
            "reload": self.reload,
            "snapshot_text": self.snapshot_text,
            "resolve_target": self.resolve_target,
            "capture_network_json": self.capture_network_json,
            "click": self.click,
            "fill": self.fill,
            "select_option": self.select_option,
            "upload": self.upload,
            "hover": self.hover,
            "move_mouse": self.move_mouse,
            "drag": self.drag,
            "press": self.press,
            "scroll": self.scroll,
            "handle_dialog": self.handle_dialog,
            "wait_for_download": self.wait_for_download,
            "wait_for": self.wait_for,
            "wait_for_human": self.wait_for_human,
            "js": self.js,
            "cdp": self.cdp,
            "screenshot": self.screenshot,
            "set_input_mode": self.set_input_mode,
            "set_pace": self.set_pace,
            "set_draft_only": self.set_draft_only,
            "site": self.site,
            "get_totp": self.get_totp,
            "autofill": self.autofill,
            "autofill_email_otp": self.autofill_email_otp,
            "autofill_sms_otp": self.autofill_sms_otp,
            "paste_human": self.paste_human,
            "warmup": self.warmup,
            "broadcast": self.broadcast,
            "arrange_windows": self.arrange_windows,
            "stage_social_media": self.stage_social_media,
            "schedule_social_post": self.schedule_social_post,
            "fanout_social_post": self.fanout_social_post,
            "batch_schedule_social_posts": self.batch_schedule_social_posts,
            "list_social_calendar": self.list_social_calendar,
            "run_social_calendar_task": self.run_social_calendar_task,
            "log": self.log,
            "help": self.api_help,
            "sleep": time.sleep,
            "json": json,
        }




class MoltskinBrowserSession(_SessionCoreMixin, _SessionInteractMixin, _SessionSocialMixin):
    """Stateful session exposed as globals inside `moltskin-browser run` heredoc scripts."""
