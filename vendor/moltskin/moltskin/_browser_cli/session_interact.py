"""Page interaction, download, wait, human-takeover, JS, screenshot, and site methods."""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from typing import Any

from moltskin.client import MoltskinError

from . import _facade_attr
from .runner import _notify_desktop
from .schema import BrowserCLIError, _REF_RE, _is_cli_publish_hint


class _SessionInteractMixin:
    """Page interaction primitives mixed into ``MoltskinBrowserSession``."""

    # ---- Interactions -------------------------------------------------------

    def _check_click_guards(self, target: str | None, sel: str | None) -> None:
        raw = (target or "").strip()
        ref_el: dict[str, Any] | None = None
        m = _REF_RE.match(raw) if raw else None
        if m:
            norm_ref = f"@{m.group(1)}"
            ref_el = self._refs.get(norm_ref)
            if isinstance(ref_el, dict) and ref_el.get("hidden") and str(ref_el.get("type") or "").lower() == "file":
                raise BrowserCLIError(
                    "HIDDEN_FILE_INPUT",
                    f"{norm_ref} is a hidden <input type='file'> control. "
                    f"Call upload('{norm_ref}', '/path/to/file') directly instead of click().",
                    transient=False,
                )

        if not self.draft_only:
            return

        probe_texts: list[str] = []
        if raw:
            probe_texts.append(raw)
        if sel and not sel.startswith("snap-ref:"):
            probe_texts.append(sel)
        if isinstance(ref_el, dict):
            probe_texts.append(f"{ref_el.get('label') or ''} {ref_el.get('selector') or ''}")
        elif sel:
            for cached in self._refs.values():
                if isinstance(cached, dict) and (cached.get("ref") == sel or cached.get("selector") == sel):
                    probe_texts.append(f"{cached.get('label') or ''} {cached.get('selector') or ''}")
                    break

        combined = " ".join(t for t in probe_texts if t).strip()
        if combined and _is_cli_publish_hint(combined):
            label_disp = (ref_el or {}).get("label") or raw or sel or "publish"
            raise BrowserCLIError(
                "PUBLISH_BLOCKED_DRAFT_ONLY",
                f"Draft-only safety lock blocked clicking publish/high-impact target '{label_disp}'. "
                "Save as draft instead, or remove --draft-only after human review.",
                transient=False,
            )

        # If a raw CSS selector was passed without a cached @N label, inspect its DOM text/aria-label before clicking.
        if sel and not sel.startswith(("snap-ref:", "frame-ref:")) and " >>> " not in sel and not isinstance(ref_el, dict):
            try:
                dom_hint = self.client.evaluate(
                    self.active_profile_id,
                    f"""(() => {{
                      const el = document.querySelector({json.dumps(sel)});
                      if (!el) return '';
                      return [
                        el.innerText || el.textContent || '',
                        el.getAttribute('aria-label') || '',
                        el.getAttribute('value') || '',
                        el.getAttribute('title') || '',
                        el.getAttribute('data-testid') || ''
                      ].join(' ').replace(/\\s+/g, ' ').trim().slice(0, 160);
                    }})()""",
                    target_id=self.active_target_id,
                    isolated=True,
                )
                dom_hint_val = dom_hint.get("result") if isinstance(dom_hint, dict) else dom_hint
                if isinstance(dom_hint_val, str) and dom_hint_val and _is_cli_publish_hint(dom_hint_val):
                    raise BrowserCLIError(
                        "PUBLISH_BLOCKED_DRAFT_ONLY",
                        f"Draft-only safety lock blocked clicking publish/high-impact button ({dom_hint_val!r}). "
                        "Save as draft instead, or remove --draft-only after human review.",
                        transient=False,
                    )
            except BrowserCLIError:
                raise
            except Exception:  # noqa: BLE001
                pass

    def click(
        self,
        target: str | None = None,
        *,
        x: float | None = None,
        y: float | None = None,
        button: str = "left",
        click_count: int = 1,
        humanize: bool | str | None = None,
        speed: float = 1.0,
        dialog: str | None = None,
        prompt_text: str = "",
        retries: int = 3,
    ) -> dict[str, Any]:
        pid = self._require_profile()
        hum_arg, should_pace = self._resolve_action_input(humanize)
        sel = self.resolve_target(target) if target is not None else None
        self._check_click_guards(target, sel)
        self._pace_before_action(enabled=should_pace)

        def _do() -> dict[str, Any]:
            kw: dict[str, Any] = {
                "target_id": self.active_target_id,
                "button": button,
                "click_count": click_count,
                "humanize": hum_arg,
            }
            if x is not None and y is not None:
                kw["x"] = x
                kw["y"] = y
            if speed != 1.0:
                kw["speed"] = speed
            if dialog is not None:
                kw["dialog"] = dialog
                kw["prompt_text"] = prompt_text
            return self.client.click(pid, selector=sel, **kw)

        # A lost acknowledgement can follow the mouse release. Replaying the click could submit twice.
        res = self._with_retry(_do, retries=retries, retry_cdp_timeout=False, target=target)
        self._record_action_outcome(res)
        return res

    def fill(
        self,
        target: str,
        value: str,
        *,
        clear: bool = True,
        submit: bool = False,
        humanize: bool | str | None = None,
        speed: float = 1.0,
        retries: int = 3,
    ) -> dict[str, Any]:
        pid = self._require_profile()
        hum_arg, should_pace = self._resolve_action_input(humanize)
        self._pace_before_action(enabled=should_pace)
        sel = self.resolve_target(target)

        def _do() -> dict[str, Any]:
            kw: dict[str, Any] = {
                "target_id": self.active_target_id,
                "clear": clear,
                "submit": submit,
                "humanize": hum_arg,
            }
            if speed != 1.0:
                kw["speed"] = speed
            return self.client.fill(pid, selector=sel, value=value, **kw)

        # Short idempotent clear+fill can safely retry a dropped CDP ack when submit=False;
        # never replay long-form bodies (>240 chars), append mode (clear=False), or submit=True.
        can_retry_timeout = (not submit) and bool(clear) and len(str(value or "")) <= 240
        res = self._with_retry(_do, retries=retries, retry_cdp_timeout=can_retry_timeout, target=target)
        self._record_action_outcome(res)
        return res

    def select_option(
        self,
        target: str,
        value: str,
        *,
        humanize: bool | str | None = None,
        retries: int = 3,
    ) -> dict[str, Any]:
        return self.fill(target, str(value), clear=False, submit=False, humanize=humanize, retries=retries)

    def upload(self, target: str, files: str | Path | list[str | Path]) -> dict[str, Any]:
        pid = self._require_profile()
        self._pace_before_action()
        sel = self.resolve_target(target)
        file_list = [str(Path(files).expanduser())] if isinstance(files, (str, Path)) else [str(Path(f).expanduser()) for f in files]
        res = self.client.upload_files(pid, file_list, selector=sel, target_id=self.active_target_id)
        self._last_action_at = time.monotonic()
        return res

    def hover(
        self,
        target: str | None = None,
        *,
        x: float | None = None,
        y: float | None = None,
        humanize: bool | str | None = None,
        speed: float = 1.0,
        retries: int = 2,
    ) -> dict[str, Any]:
        pid = self._require_profile()
        hum_arg, should_pace = self._resolve_action_input(humanize)
        self._pace_before_action(enabled=should_pace)
        sel = self.resolve_target(target) if target is not None else None

        def _do() -> dict[str, Any]:
            kw: dict[str, Any] = {"target_id": self.active_target_id, "humanize": hum_arg}
            if x is not None and y is not None:
                kw["x"] = x
                kw["y"] = y
            if speed != 1.0:
                kw["speed"] = speed
            return self.client.hover(pid, selector=sel, **kw)

        res = self._with_retry(_do, retries=retries, target=target)
        self._record_action_outcome(res)
        return res

    def move_mouse(self, x: float, y: float, *, humanize: bool | str | None = None, speed: float = 1.0) -> dict[str, Any]:
        pid = self._require_profile()
        hum_arg, should_pace = self._resolve_action_input(humanize)
        self._pace_before_action(enabled=should_pace)
        res = self.client.move_mouse(pid, float(x), float(y), target_id=self.active_target_id, humanize=hum_arg, speed=speed)
        self._record_action_outcome(res)
        return res

    def drag(
        self,
        source: str | None = None,
        target: str | None = None,
        *,
        source_x: float | None = None,
        source_y: float | None = None,
        target_x: float | None = None,
        target_y: float | None = None,
        humanize: bool | str | None = None,
        speed: float = 1.0,
    ) -> dict[str, Any]:
        pid = self._require_profile()
        hum_arg, should_pace = self._resolve_action_input(humanize)
        self._pace_before_action(enabled=should_pace)
        src_sel = self.resolve_target(source) if source is not None else None
        tgt_sel = self.resolve_target(target) if target is not None else None
        res = self.client.drag(
            pid,
            source_selector=src_sel,
            target_selector=tgt_sel,
            source_x=source_x,
            source_y=source_y,
            target_x=target_x,
            target_y=target_y,
            target_id=self.active_target_id,
            humanize=hum_arg,
            speed=speed,
        )
        self._record_action_outcome(res)
        return res

    def press(self, key: str, *, humanize: bool | str | None = None, speed: float = 1.0) -> dict[str, Any]:
        pid = self._require_profile()
        hum_arg, should_pace = self._resolve_action_input(humanize)
        self._pace_before_action(enabled=should_pace)
        kw: dict[str, Any] = {"target_id": self.active_target_id, "humanize": hum_arg}
        if speed != 1.0:
            kw["speed"] = speed
        res = self.client.press_key(pid, key, **kw)
        self._record_action_outcome(res)
        return res

    def scroll(
        self,
        delta_y: float = 600,
        *,
        delta_x: float = 0,
        target: str | None = None,
        x: float | None = None,
        y: float | None = None,
        humanize: bool | str | None = None,
        speed: float = 1.0,
    ) -> dict[str, Any]:
        pid = self._require_profile()
        hum_arg, should_pace = self._resolve_action_input(humanize)
        self._pace_before_action(enabled=should_pace)
        sel = self.resolve_target(target) if target is not None else None
        kw: dict[str, Any] = {
            "delta_y": delta_y,
            "delta_x": delta_x,
            "target_id": self.active_target_id,
            "humanize": hum_arg,
        }
        if sel is not None:
            kw["selector"] = sel
        if x is not None and y is not None:
            kw["x"] = x
            kw["y"] = y
        if speed != 1.0:
            kw["speed"] = speed
        res = self.client.scroll(pid, **kw)
        self._record_action_outcome(res)
        return res

    def handle_dialog(self, *, accept: bool = True, prompt_text: str = "") -> dict[str, Any]:
        pid = self._require_profile()
        return self.client.handle_dialog(pid, accept=accept, prompt_text=prompt_text, target_id=self.active_target_id)

    def wait_for_download(
        self,
        action: Any,
        *,
        save_dir: str | Path | None = None,
        timeout: float = 30.0,
        humanize: bool | str | None = None,
    ) -> dict[str, Any]:
        pid = self._require_profile()
        hum_arg, should_pace = self._resolve_action_input(humanize)
        dl_dir = Path(save_dir).expanduser().resolve() if save_dir else Path(tempfile.mkdtemp(prefix="moltskin-dl-"))
        dl_dir.mkdir(parents=True, exist_ok=True)
        if isinstance(action, str) and action.strip() and hasattr(self.client, "download_click"):
            sel = self.resolve_target(action)
            self._pace_before_action(enabled=should_pace)
            res = self.client.download_click(
                pid,
                selector=sel,
                download_dir=str(dl_dir),
                target_id=self.active_target_id,
                humanize=hum_arg,
                timeout=timeout,
            )
            self._record_action_outcome(res)
            return res
        if not (callable(action) or isinstance(action, str) and action.strip()):
            raise BrowserCLIError("INVALID_ACTION", "wait_for_download expects a callable or click target.", transient=False)
        with self.client.download_scope(pid, str(dl_dir)) as held_scope:
            before = {p.name: (p.stat().st_mtime_ns, p.stat().st_size) for p in dl_dir.iterdir() if p.is_file()}
            if callable(action):
                action()
            else:
                self.click(action, humanize=hum_arg)

            deadline = time.monotonic() + max(1.0, float(timeout))
            stable_candidate: tuple[Path, int, float] | None = None
            while time.monotonic() < deadline:
                candidates = [
                    p
                    for p in dl_dir.iterdir()
                    if p.is_file()
                    and not p.name.endswith((".crdownload", ".tmp", ".part"))
                    and (p.name not in before or (p.stat().st_mtime_ns, p.stat().st_size) != before[p.name])
                ]
                in_progress = any(p.name.endswith((".crdownload", ".part")) for p in dl_dir.iterdir() if p.is_file())
                if candidates and not in_progress:
                    newest = max(candidates, key=lambda p: p.stat().st_mtime_ns)
                    sz = newest.stat().st_size
                    if stable_candidate and stable_candidate[0] == newest and stable_candidate[1] == sz:
                        if (time.monotonic() - stable_candidate[2]) >= 0.2:
                            return {"path": str(newest), "name": newest.name, "size": sz, "dir": str(dl_dir)}
                    else:
                        stable_candidate = (newest, sz, time.monotonic())
                time.sleep(0.1)
            message = f"Timed out after {timeout:.1f}s waiting for download in {dl_dir}"
            if held_scope is False:
                message += ". This service cannot hold a callback download directory. Pass a click target or update the service."
            raise BrowserCLIError("DOWNLOAD_TIMEOUT", message, transient=True)

    def cdp(self, method: str, params: dict[str, Any] | None = None, *, browser_level: bool = False) -> Any:
        pid = self._require_profile()
        return self.client.raw_cdp(
            pid,
            method,
            params=params,
            target_id=self.active_target_id,
            browser_level=browser_level,
        )

    def wait_for(
        self,
        selector: str | None = None,
        *,
        text: str | None = None,
        url_contains: str | None = None,
        state: str = "visible",
        timeout: float = 15.0,
    ) -> dict[str, Any]:
        pid = self._require_profile()
        resolved = self.resolve_target(selector) if selector else None
        return self.client.wait_for(
            pid,
            selector=resolved,
            text=text,
            url_contains=url_contains,
            state=state,
            target_id=self.active_target_id,
            timeout=timeout,
        )

    def wait_for_human(
        self,
        reason: str = "请完成人工验证后继续",
        *,
        url_contains: str | None = None,
        selector: str | None = None,
        text: str | None = None,
        timeout: float = 180.0,
        poll_interval: float = 1.5,
    ) -> dict[str, Any]:
        """Pause for human handoff (2FA / login / CAPTCHA) and auto-resume when condition is satisfied."""
        pid = self._require_profile()
        if hasattr(self.client, "focus_profile"):
            try:
                self.client.focus_profile(pid)
            except Exception:  # noqa: BLE001 - best-effort foreground focus
                pass
        _facade_attr("_notify_desktop", _notify_desktop)("Moltskin 需要人工接管", reason)
        self.log(f"[HANDOFF] profile={pid} reason={reason}")

        has_condition = bool(url_contains or selector or text)
        if has_condition:
            deadline = time.monotonic() + max(1.0, float(timeout))
            while time.monotonic() < deadline:
                try:
                    snap = self.client.snapshot(
                        pid,
                        target_id=self.active_target_id,
                        max_elements=80,
                        include_text=bool(text),
                    )
                    cur_url = str(snap.get("url") or "")
                    if snap.get("target_id") and snap["target_id"] != self.active_target_id:
                        self._select_tab(str(snap["target_id"]), invalidate=True, url=cur_url)
                    cur_text = str(snap.get("text") or "")
                    cur_els = snap.get("elements") or []
                    url_ok = (not url_contains) or (url_contains in cur_url)
                    text_ok = (not text) or (text in cur_text)
                    sel_ok = True
                    if selector:
                        sel_ok = any(
                            str(el.get("selector") or "") == selector
                            or selector.lower() in str(el.get("label") or "").lower()
                            for el in cur_els
                        )
                        if not sel_ok and hasattr(self.client, "wait_for"):
                            try:
                                self.client.wait_for(
                                    pid,
                                    selector=selector,
                                    state="visible",
                                    target_id=self.active_target_id,
                                    timeout=0.35,
                                )
                                sel_ok = True
                            except Exception:  # noqa: BLE001
                                sel_ok = False
                    if url_ok and text_ok and sel_ok:
                        if cur_url and cur_url != self.active_url:
                            self._select_tab(self.active_target_id, invalidate=True, url=cur_url)
                        else:
                            self._refs.clear()
                        self.log(f"[HANDOFF_RESUMED] url={cur_url}")
                        return {"resumed": True, "url": cur_url, "target_id": self.active_target_id}
                except MoltskinError as exc:
                    if exc.code in ("NOT_RUNNING", "PROFILE_NOT_FOUND", "TARGET_NOT_FOUND", "UNAUTHORIZED"):
                        raise BrowserCLIError(exc.code, f"Handoff aborted: {exc.message}", transient=False) from exc
                except Exception:  # noqa: BLE001
                    pass
                time.sleep(max(0.1, float(poll_interval)))
            raise BrowserCLIError(
                "HANDOFF_TIMEOUT",
                f"Timed out after {timeout:.0f}s waiting for human handoff: {reason}",
                transient=True,
            )

        if sys.stdin.isatty():
            print(f"[HANDOFF] {reason} — 完成后按 Enter 继续…", file=sys.stderr, flush=True)
            input()
            self._refs.clear()
            return {"resumed": True, "target_id": self.active_target_id}

        raise BrowserCLIError(
            "HANDOFF_REQUIRED",
            f"Human action required in Moltskin window: {reason}. "
            "Pass url_contains/text/selector to wait_for_human() for auto-resume.",
            transient=False,
        )

    def js(self, expression: str, *, isolated: bool = True, await_promise: bool = True) -> Any:
        pid = self._require_profile()
        return self.client.evaluate(
            pid, expression, target_id=self.active_target_id, isolated=isolated, await_promise=await_promise
        )

    def screenshot(self, path: str | None = None, *, full_page: bool = False, format: str = "png") -> str:
        pid = self._require_profile()
        fmt = "jpeg" if str(format or "").lower() in ("jpg", "jpeg") else "png"
        ext = "jpg" if fmt == "jpeg" else "png"
        res = self.client.screenshot(pid, target_id=self.active_target_id, full_page=full_page, format=fmt)
        b64 = res.get("data_base64") or res.get("data") or ""
        if not b64:
            raise BrowserCLIError("SCREENSHOT_EMPTY", "Screenshot response contained no image data.", transient=True)
        raw = base64.b64decode(b64)
        if path:
            out_path = Path(path).expanduser()
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_bytes(raw)
            return str(out_path)
        shot_dir = Path.home() / ".cache" / "moltskin" / "shots"
        try:
            shot_dir.mkdir(parents=True, exist_ok=True)
            if os.name != "nt":
                os.chmod(shot_dir, 0o700)
        except OSError:
            shot_dir = Path(tempfile.gettempdir())
        fd, tmp_name = tempfile.mkstemp(prefix=f"moltskin-shot-{int(time.time() * 1000)}-", suffix=f".{ext}", dir=shot_dir)
        try:
            if os.name != "nt":
                try:
                    os.fchmod(fd, 0o600)
                except OSError:
                    pass
            with os.fdopen(fd, "wb") as fh:
                fh.write(raw)
        except Exception:
            Path(tmp_name).unlink(missing_ok=True)
            raise
        return tmp_name

    def log(self, *args: Any) -> None:
        text = " ".join(
            json.dumps(a, ensure_ascii=False) if isinstance(a, (dict, list)) else str(a) for a in args
        )
        print(text, file=self._out, flush=True)

    def site(self, platform: str, action: str, query: str = "", *, profile: str = "", limit: int = 8) -> dict[str, Any]:
        from moltskin import site_cli
        return site_cli.run_site_action(self, platform, action, query=query, profile=profile, limit=limit)

