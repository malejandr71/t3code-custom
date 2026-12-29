"""Shared CDP tab management, navigation, history, wait_for, dialogs & raw_cdp operations."""

from __future__ import annotations

from contextlib import suppress
import json
from pathlib import Path
import time
from typing import Any

from .. import frame_controls
from ..cdp_common import CDPError, _navigation_attempt, _resolve_target_iife
from .runner import (
    attach_page,
    call,
    eval_isolated,
    frame_op,
    page_targets,
    resolve_page_target,
    send_async,
    set_deadline,
    sleep,
)


def list_pages_op():
    return (yield page_targets())


def new_page_op(url: str = "about:blank", *, background: bool = False):
    params: dict[str, Any] = {"url": url or "about:blank"}
    if background:
        params["background"] = True
    created = yield call("Target.createTarget", params)
    return {"target_id": created["targetId"], "url": url or "about:blank"}


def close_page_op(target_id: str):
    res = yield call("Target.closeTarget", {"targetId": target_id})
    return {"target_id": target_id, "closed": bool(res.get("success", True))}


def activate_page_op(target_id: str = ""):
    target = yield resolve_page_target(target_id)
    yield call("Target.activateTarget", {"targetId": target["target_id"]})
    return {"target_id": target["target_id"], "activated": True, "url": target.get("url", "")}


def navigate_op(
    profile_dir: str | Path,
    clean_url: str,
    *,
    target_id: str = "",
    wait_until: str = "load",
    timeout: float = 30.0,
):
    sid, target = yield attach_page(target_id, activate=True)
    prev_url = str(target.get("url") or "")
    deadline = time.monotonic() + timeout
    yield set_deadline(deadline)
    # A pending navigation can block frame reads until its response headers arrive,
    # so Page.navigate MUST be sent before any Page.getFrameTree call.
    with _navigation_attempt(profile_dir, target["target_id"]) as is_current:
        try:
            nav = yield call("Page.navigate", {"url": clean_url}, session_id=sid)
        except CDPError as exc:
            if exc.code == "CDP_TIMEOUT" and is_current():
                # Cancel before detaching. A later attachment could stop an unrelated load.
                with suppress(CDPError, OSError):
                    yield send_async("Page.stopLoading", session_id=sid)
            raise
    if nav.get("errorText"):
        raise CDPError("NAVIGATION_FAILED", f"页面加载失败：{nav['errorText']}", 502)
    expected_loader = str(nav.get("loaderId") or "")
    seen_expected_loader = False
    desired = ("interactive", "complete") if wait_until == "domcontentloaded" else ("complete",)
    while time.monotonic() < deadline:
        try:
            loader_mismatch = False
            if expected_loader and wait_until != "none":
                tree = yield call("Page.getFrameTree", session_id=sid)
                frame_info = (tree.get("frameTree") or {}).get("frame") or {}
                cur_loader = str(frame_info.get("loaderId") or "")
                cur_frame_url = str(frame_info.get("url") or "")
                if cur_loader == expected_loader:
                    seen_expected_loader = True
                elif not seen_expected_loader:
                    # Wait for the new loader unless a fast JS/meta redirect already committed
                    # a different destination URL than both the pre-navigation URL and about:blank.
                    redirected_already = bool(
                        cur_frame_url
                        and cur_frame_url != "about:blank"
                        and cur_frame_url != prev_url
                        and cur_frame_url != clean_url
                    )
                    if not redirected_already:
                        loader_mismatch = True
            if loader_mismatch:
                yield sleep(0.05)
                continue
            info = (
                yield eval_isolated(
                    sid,
                    "({url: location.href, title: document.title || '', state: document.readyState})",
                )
            ) or {}
            if wait_until == "none" or (
                info.get("state") in desired and (info.get("url") != "about:blank" or clean_url == "about:blank")
            ):
                return {
                    "target_id": target["target_id"],
                    "url": info.get("url", clean_url),
                    "title": info.get("title", ""),
                    "ready_state": info.get("state", ""),
                }
        except CDPError as exc:
            if exc.code != "CDP_COMMAND_ERROR" or wait_until == "none":
                raise
        yield sleep(0.06)
    # The new document has committed and can be read while its subresources load.
    raise CDPError("CDP_TIMEOUT", "等待浏览器调试响应超时", 504)


def wait_for_op(
    *,
    selector: str = "",
    text: str = "",
    url_contains: str = "",
    state: str = "visible",
    timeout: float = 15.0,
    target_id: str = "",
):
    sel = (selector or "").strip()
    txt = (text or "").strip()
    url_sub = (url_contains or "").strip()
    wait_sec = max(0.1, min(float(timeout), 120.0))
    if sel.startswith(frame_controls.PREFIX):
        started = time.monotonic()
        deadline = started + wait_sec
        yield set_deadline(deadline)
        sid, target = yield attach_page(target_id)
        last_url = str(target.get("url") or "")
        while time.monotonic() < deadline:
            info = (yield eval_isolated(sid, "({url: location.href, title: document.title || ''})")) or {}
            last_url = str(info.get("url") or last_url)
            url_ok = (not url_sub) or (url_sub in last_url)
            text_ok = True
            if txt and url_ok:
                body_txt = (
                    yield eval_isolated(
                        sid, "(document.body && (document.body.innerText || document.body.textContent)) || ''"
                    )
                ) or ""
                text_ok = txt in str(body_txt)
            if url_ok and text_ok:
                found = False
                try:
                    yield frame_op(frame_controls.locate(sid, target["target_id"], sel))
                    found = True
                except CDPError as exc:
                    if exc.code not in ("ELEMENT_NOT_FOUND", "ELEMENT_HIDDEN", "STALE_FRAME_REF", "ELEMENT_OBSCURED"):
                        raise
                    if exc.code == "ELEMENT_OBSCURED":
                        found = True
                sel_ok = (not found) if state == "hidden" else found
                if sel_ok:
                    return {
                        "target_id": target["target_id"],
                        "matched": True,
                        "url": last_url,
                        "title": str(info.get("title") or ""),
                        "elapsed_ms": int((time.monotonic() - started) * 1000),
                    }
            yield sleep(min(0.1, max(0.0, deadline - time.monotonic())))
        raise CDPError("WAIT_TIMEOUT", f"等待页面条件超时（{wait_sec:.1f}s）：当前 URL={last_url}", 408)

    resolve_expr = _resolve_target_iife(sel) if sel else "null"
    url_expr = f"location.href.includes({json.dumps(url_sub)})" if url_sub else "true"
    check_script = f"""
    () => {{
      const urlOk = {url_expr};
      if (!urlOk) return {{ matched: false, url: location.href, title: document.title || '' }};
      const textNeedle = {json.dumps(txt)};
      if (textNeedle) {{
        const bodyTxt = (document.body && (document.body.innerText || document.body.textContent)) || '';
        if (!bodyTxt.includes(textNeedle)) {{
          return {{ matched: false, url: location.href, title: document.title || '' }};
        }}
      }}
      const hasSel = {json.dumps(bool(sel))};
      if (hasSel) {{
        const resolved = {resolve_expr};
        if (resolved && resolved.stale && resolved.reason !== 'node_detached') {{
          return {{ matched: false, stale: true, reason: resolved.reason || 'stale', url: location.href, title: document.title || '' }};
        }}
        const el = resolved && !resolved.stale ? resolved.el : null;
        const isVis = (node) => {{
          if (!node) return false;
          const st = window.getComputedStyle(node);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
          if (typeof node.checkVisibility === 'function' && !node.checkVisibility({{ checkOpacity: true, checkVisibilityCSS: true }})) return false;
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }};
        const mode = {json.dumps(state)};
        const selOk = mode === 'attached' ? Boolean(el) : (mode === 'hidden' ? !isVis(el) : isVis(el));
        if (!selOk) return {{ matched: false, url: location.href, title: document.title || '' }};
      }}
      return {{ matched: true, url: location.href, title: document.title || '' }};
    }}
    """
    # Keep short waits inside the isolated world. DOM changes wake the check;
    # CSS transitions, nested roots and URL changes still get a periodic check.
    # Return to CDP regularly, and immediately if the tab becomes backgrounded
    # (Chromium throttles timers there). No listener survives a completed wait.
    observe = """
    (check, budget) => {
      const initial = check();
      if (initial.matched || document.hidden || budget <= 0) return initial;
      return new Promise(resolve => {
        let queued;
        const finish = result => {
          observer.disconnect();
          clearTimeout(queued);
          clearTimeout(end);
          clearInterval(poll);
          document.removeEventListener('visibilitychange', visibility);
          resolve({...result, observed: true});
        };
        const test = () => {
          const result = check();
          if (result.matched) finish(result);
        };
        const visibility = () => finish(check());
        const observer = new MutationObserver(() => {
          if (!queued) queued = setTimeout(() => { queued = 0; test(); }, 10);
        });
        observer.observe(document, {childList: true, attributes: true, characterData: true, subtree: true});
        document.addEventListener('visibilitychange', visibility);
        const poll = setInterval(test, 80);
        const end = setTimeout(() => finish(check()), budget);
      });
    }
    """
    started = time.monotonic()
    deadline = started + wait_sec
    last_info: dict[str, Any] = {}
    yield set_deadline(deadline)
    sid, target = yield attach_page(target_id)
    while time.monotonic() < deadline:
        budget_ms = max(0, min(500, int((deadline - time.monotonic()) * 1000) - 8))
        try:
            res = yield eval_isolated(sid, f"({observe})({check_script}, {budget_ms})")
            if isinstance(res, dict):
                last_info = res
                if res.get("stale"):
                    raise CDPError(
                        "STALE_ELEMENT_REF",
                        f"页面已变化或等待目标引用已失效（{sel}），请重新获取快照后再等待",
                        409,
                    )
                if res.get("matched"):
                    return {
                        "target_id": target["target_id"],
                        "matched": True,
                        "url": res.get("url", ""),
                        "title": res.get("title", ""),
                        "elapsed_ms": int((time.monotonic() - started) * 1000),
                    }
                if res.get("observed"):
                    continue
        except CDPError as exc:
            if exc.code == "CDP_TIMEOUT":
                break
            if exc.code != "CDP_COMMAND_ERROR":
                raise
            # Navigation can replace the execution context. Retry only while
            # that same tab exists, even when the caller didn't specify an ID.
            yield resolve_page_target(target["target_id"], create_if_empty=False)
        yield sleep(min(0.08, max(0, deadline - time.monotonic())))
    raise CDPError(
        "WAIT_TIMEOUT",
        f"等待页面条件超时（{wait_sec:.1f}s）：当前 URL={last_info.get('url', '')}",
        408,
    )


def navigate_history_op(
    act: str,
    *,
    target_id: str = "",
    timeout: float = 15.0,
):
    sid, target = yield attach_page(target_id)
    before_loader = ""
    before_url = str(target.get("url") or "")
    with suppress(CDPError, OSError):
        tree0 = yield call("Page.getFrameTree", session_id=sid)
        frame0 = (tree0.get("frameTree") or {}).get("frame") or {}
        before_loader = str(frame0.get("loaderId") or "")
        before_url = str(frame0.get("url") or before_url)
    navigated = True
    expected_url = ""
    if act == "reload":
        yield call("Page.reload", {"ignoreCache": False}, session_id=sid)
    else:
        hist = yield call("Page.getNavigationHistory", session_id=sid)
        idx = int(hist.get("currentIndex", 0))
        entries = hist.get("entries") or []
        next_idx = idx - 1 if act == "back" else idx + 1
        if 0 <= next_idx < len(entries):
            expected_url = str(entries[next_idx].get("url") or "")
            yield call(
                "Page.navigateToHistoryEntry",
                {"entryId": entries[next_idx]["id"]},
                session_id=sid,
            )
        else:
            navigated = False

    if navigated:
        deadline = time.monotonic() + min(timeout, 8.0)
        commit_grace_until = time.monotonic() + 1.5
        while time.monotonic() < deadline:
            yield sleep(0.06)
            try:
                cur_loader = ""
                if before_loader:
                    tree = yield call("Page.getFrameTree", session_id=sid)
                    cur_loader = str(((tree.get("frameTree") or {}).get("frame") or {}).get("loaderId") or "")
                info = yield eval_isolated(
                    sid,
                    "({url: location.href, title: document.title || '', state: document.readyState})",
                )
                if isinstance(info, dict) and info.get("state") in ("interactive", "complete"):
                    cur_url = str(info.get("url") or "")
                    loader_changed = bool(before_loader and cur_loader and cur_loader != before_loader)
                    url_changed = bool(cur_url and cur_url != before_url)
                    # Wait briefly for Chromium to commit reload/history navigation rather than
                    # immediately returning the stale pre-navigation document.
                    if act == "reload":
                        if not loader_changed and time.monotonic() < commit_grace_until:
                            continue
                    elif expected_url and expected_url != before_url:
                        if not loader_changed and not url_changed and time.monotonic() < commit_grace_until:
                            continue
                    return {
                        "target_id": target["target_id"],
                        "action": act,
                        "navigated": True,
                        "url": cur_url,
                        "title": info.get("title", ""),
                        "ready_state": info.get("state", ""),
                    }
            except CDPError:
                pass
    info = (
        yield eval_isolated(
            sid,
            "({url: location.href, title: document.title || '', state: document.readyState})",
        )
    ) or {}
    return {
        "target_id": target["target_id"],
        "action": act,
        "navigated": navigated,
        "url": info.get("url", ""),
        "title": info.get("title", ""),
        "ready_state": info.get("state", ""),
    }


def handle_dialog_op(*, accept: bool = True, prompt_text: str = "", target_id: str = ""):
    sid, target = yield attach_page(target_id, activate=True)
    yield call(
        "Page.handleJavaScriptDialog",
        {"accept": bool(accept), "promptText": str(prompt_text or "")},
        session_id=sid,
    )
    return {"target_id": target["target_id"], "handled": True, "accept": bool(accept)}


def raw_cdp_op(
    meth: str,
    params: dict[str, Any] | None = None,
    *,
    target_id: str = "",
    browser_level: bool = False,
):
    if browser_level:
        res = yield call(meth, params or {})
        return {"method": meth, "browser_level": True, "result": res}
    sid, target = yield attach_page(target_id)
    res = yield call(meth, params or {}, session_id=sid)
    return {"target_id": target["target_id"], "method": meth, "result": res}
