"""Shared CDP form-filling (with OOPIF focus sync) and pierced file-input upload operations."""

from __future__ import annotations

from pathlib import Path
from typing import Any
import uuid

from .. import frame_controls
from ..cdp_common import (
    CDPError,
    _find_element_iife,
    _read_input_state_js,
    _select_option_js,
    _set_value_fallback_js,
)
from .input_ops import (
    dispatch_click_op,
    dispatch_key_op,
    dispatch_typing_plan_op,
    locate_control_op,
    move_cursor_op,
    raise_if_locate_invalid,
    require_origin_op,
    resolve_target_input_mode,
    trusted_clear_focused_op,
)
from .runner import attach_page, call, eval_isolated, frame_op, sleep, watch_input_dialogs


def fill_op(
    selector: str,
    value: str,
    *,
    target_id: str = "",
    expected_origin: str = "",
    clear: bool = True,
    submit: bool = False,
    humanize_input: bool | str | None = True,
    speed: float = 1.0,
    dialog: str | None = None,
    prompt_text: str = "",
):
    sid, target = yield attach_page(target_id, activate=True)
    yield from require_origin_op(sid, expected_origin)
    decision = resolve_target_input_mode(target, humanize_input)
    use_human = decision.humanized
    pos = raise_if_locate_invalid(
        (
            yield from locate_control_op(
                sid,
                target["target_id"],
                selector,
                jitter=use_human,
                check_readonly=True,
            )
        ),
        selector,
        kind="输入框",
    )

    dialogs = yield watch_input_dialogs(sid, dialog, str(prompt_text or ""))
    frame_widget = "frame_session" in pos
    if expected_origin and (frame_widget or pos.get("tag") == "select"):
        raise CDPError("CREDENTIAL_TARGET_CHANGED", "无法确认输入框所属站点，已停止填入", 409)
    if frame_widget and (pos["role"] not in ("textbox", "searchbox") or pos["readonly"]):
        raise CDPError("NOT_EDITABLE", "嵌入页面控件不是可填写的文本框", 422)
    find_expr = "" if frame_widget else _find_element_iife(selector)
    keystrokes = 0
    verified = True
    recovered = False
    if pos.get("tag") == "select":
        yield from move_cursor_op(
            sid,
            target["target_id"],
            float(pos["x"]),
            float(pos["y"]),
            humanized=use_human,
            speed=speed,
            target_width=min(float(pos.get("width") or 36.0), float(pos.get("height") or 36.0)),
            viewport_w=float(pos.get("viewport_w") or 1280.0),
            viewport_h=float(pos.get("viewport_h") or 800.0),
        )
        sel_res = yield eval_isolated(sid, _select_option_js(selector, value))
        verified = bool(isinstance(sel_res, dict) and sel_res.get("matched"))
    else:
        yield from dispatch_click_op(
            sid,
            target["target_id"],
            float(pos["x"]),
            float(pos["y"]),
            humanized=use_human,
            speed=speed,
            target_width=min(float(pos.get("width") or 36.0), float(pos.get("height") or 36.0)),
            viewport_w=float(pos.get("viewport_w") or 1280.0),
            viewport_h=float(pos.get("viewport_h") or 800.0),
        )
        if frame_widget:
            try:
                yield frame_op(frame_controls.check_focus(pos, attempts=6, interval=0.03))
            except CDPError as exc:
                if exc.code != "FOCUS_LOST":
                    raise
                # Cross-process OOPIF hit-test geometry can lag one compositor frame after a
                # large scroll. Re-verify the widget is unobscured before one retry click.
                pos = yield frame_op(frame_controls.locate(sid, target["target_id"], selector))
                yield from dispatch_click_op(
                    sid,
                    target["target_id"],
                    float(pos["x"]),
                    float(pos["y"]),
                    humanized=use_human,
                    speed=speed,
                    target_width=min(float(pos.get("width") or 36.0), float(pos.get("height") or 36.0)),
                    viewport_w=float(pos.get("viewport_w") or 1280.0),
                    viewport_h=float(pos.get("viewport_h") or 800.0),
                )
                yield frame_op(frame_controls.check_focus(pos, attempts=8, interval=0.04))
        else:
            yield eval_isolated(
                sid,
                f"(() => {{ const el = {find_expr}; if (el && el.focus) {{ try {{ el.focus({{ preventScroll: true }}); }} catch (_) {{ el.focus(); }} }} }})()",
            )
        yield from require_origin_op(sid, expected_origin)
        if clear and pos.get("has_value", True):
            yield from trusted_clear_focused_op(sid, humanized=use_human)
            still_non_empty = not frame_widget and (
                yield eval_isolated(
                    sid,
                    f"""
                    (() => {{
                      const el = {find_expr};
                      if (!el) return false;
                      if ('value' in el) return String(el.value || '').length > 0;
                      if (el.isContentEditable) return String(el.innerText || el.textContent || '').trim().length > 0;
                      return false;
                    }})()
                    """,
                )
            )
            if still_non_empty:
                yield eval_isolated(
                    sid,
                    f"""
                    (() => {{
                      const el = {find_expr};
                      if (!el) return;
                      if ('value' in el) {{
                        const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
                        const proto = el.tagName === 'TEXTAREA'
                          ? win.HTMLTextAreaElement.prototype
                          : win.HTMLInputElement.prototype;
                        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                        if (desc && desc.set) desc.set.call(el, '');
                        else el.value = '';
                        el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                      }} else if (el.isContentEditable) {{
                        try {{
                          el.focus();
                          const doc = el.ownerDocument || document;
                          const sel = doc.getSelection && doc.getSelection();
                          if (sel) {{
                            const range = doc.createRange();
                            range.selectNodeContents(el);
                            sel.removeAllRanges();
                            sel.addRange(range);
                          }}
                          if (!(doc.execCommand && doc.execCommand('delete', false))) {{
                            el.textContent = '';
                            el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                          }}
                        }} catch (_) {{
                          el.textContent = '';
                          el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                        }}
                      }}
                    }})()
                    """,
                )
        text_str = str(value)
        if text_str:
            yield from require_origin_op(sid, expected_origin)
            if use_human:
                keystrokes = yield from dispatch_typing_plan_op(sid, text_str, speed=speed)
            else:
                yield call("Input.insertText", {"text": text_str}, session_id=sid)
                keystrokes = 1
            post_state = None if frame_widget else (yield eval_isolated(sid, _read_input_state_js(selector)))
            # Detect both empty writes and controlled inputs that retained an unrelated prior value.
            needs_recovery = False
            if isinstance(post_state, dict) and post_state.get("is_text_like"):
                cur_len = int(post_state.get("length") or 0)
                cur_val = str(post_state.get("value") or "")
                norm_expected = text_str.replace("\r\n", "\n").strip()
                if cur_len == 0:
                    needs_recovery = True
                elif clear and pos.get("type") not in ("password", "number", "date", "time", "month", "week") and norm_expected:
                    prefix_probe = norm_expected[:32]
                    if prefix_probe not in cur_val.replace("\r\n", "\n"):
                        needs_recovery = True
            if needs_recovery:
                yield eval_isolated(
                    sid,
                    f"(() => {{ const el = {find_expr}; if (el && el.focus) el.focus(); }})()",
                )
                yield from require_origin_op(sid, expected_origin)
                if clear:
                    yield from trusted_clear_focused_op(sid, humanized=False)
                yield call("Input.insertText", {"text": text_str}, session_id=sid)
                post_state = yield eval_isolated(sid, _read_input_state_js(selector))
                post_ok = False
                if isinstance(post_state, dict) and int(post_state.get("length") or 0) > 0:
                    cur_val = str(post_state.get("value") or "")
                    norm_expected = text_str.replace("\r\n", "\n").strip()[:32]
                    post_ok = (not norm_expected) or (norm_expected in cur_val.replace("\r\n", "\n"))
                if not post_ok:
                    yield from require_origin_op(sid, expected_origin)
                    fb = yield eval_isolated(sid, _set_value_fallback_js(selector, text_str))
                    verified = bool(isinstance(fb, dict) and fb.get("ok"))
                else:
                    verified = True
                recovered = True
        if frame_widget:
            verified = clear and (yield frame_op(frame_controls.verify_write(pos, text_str)))
        else:
            yield eval_isolated(
                sid,
                f"""
                (() => {{
                  const el = {find_expr};
                  if (el) el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                }})()
                """,
            )
    if submit:
        yield from require_origin_op(sid, expected_origin)
        if use_human:
            yield sleep(0.055 / max(0.25, min(float(speed or 1.0), 4.0)))
        yield from dispatch_key_op(sid, "Enter", humanized=use_human, speed=speed)
    out: dict[str, Any] = {
        "target_id": target["target_id"],
        "filled": True,
        "verified": verified,
        "selector": selector,
        "humanized": use_human,
        "input_mode": decision.mode,
        "input_mode_reason": decision.reason,
        "keystrokes": keystrokes,
    }
    if pos.get("is_combobox"):
        out["is_combobox"] = True
    if recovered:
        out["recovered"] = True
    if dialogs.handled:
        out["dialogs"] = dialogs.handled
    return out


def set_file_input_op(
    clean_paths: list[str],
    *,
    has_video: bool,
    selector: str = "input[type='file']",
    target_id: str = "",
):
    """Attach local video/image files to a file input via DOM.setFileInputFiles (zero Runtime.enable)."""
    sel = (selector or "input[type='file']").strip() or "input[type='file']"
    explicit_selector = sel != "input[type='file']"
    sid, target = yield attach_page(target_id, activate=True)

    chosen_node_id: int | None = None
    chosen_backend_id: int | None = None
    marker_token: str | None = None

    # Fast path for plain CSS explicit selector (avoids full depth=-1 DOM dump on large SPAs).
    if explicit_selector and not (sel.startswith(("snap-ref:", "text=", "frame-ref:")) or " >>> " in sel):
        shallow = yield call("DOM.getDocument", {"depth": 0}, session_id=sid)
        shallow_root_id = int((shallow.get("root") or {}).get("nodeId") or 0)
        if shallow_root_id:
            try:
                q = yield call("DOM.querySelector", {"nodeId": shallow_root_id, "selector": sel}, session_id=sid)
                nid = int(q.get("nodeId") or 0)
                if nid > 0:
                    chosen_node_id = nid
            except Exception:
                chosen_node_id = None

    # Resolve snap-ref:, >>> (shadow/iframe), text=, or non-root explicit selectors in isolated world
    # and tag the exact target node so we never silently upload into the wrong <input type="file">.
    if chosen_node_id is None and explicit_selector:
        marker_token = f"mup_{uuid.uuid4().hex[:12]}"
        find_expr = _find_element_iife(sel)
        tagged = yield eval_isolated(
            sid,
            f"""
            (() => {{
              const el = {find_expr};
              if (!el) return {{ found: false }};
              const isFile = el.tagName && el.tagName.toLowerCase() === 'input'
                && (el.getAttribute('type') || '').toLowerCase() === 'file';
              let targetEl = isFile ? el : (el.querySelector ? el.querySelector('input[type="file"]') : null);
              if (!targetEl) return {{ found: true, is_file: false }};
              targetEl.setAttribute('data-moltskin-upload-target', '{marker_token}');
              return {{ found: true, is_file: true }};
            }})()
            """,
        )
        if not isinstance(tagged, dict) or not tagged.get("found"):
            raise CDPError("FILE_INPUT_NOT_FOUND", f"未找到指定的文件上传控件：{sel}", 404)
        if not tagged.get("is_file"):
            raise CDPError("FILE_INPUT_NOT_FOUND", f"目标元素不是文件上传控件 (<input type='file'>)：{sel}", 422)

    try:
        if chosen_node_id is None:
            doc = yield call("DOM.getDocument", {"depth": -1, "pierce": True}, session_id=sid)
            root = doc.get("root") or {}
            root_id = int(root.get("nodeId") or 0)

            candidates: list[tuple[int, int]] = []
            marked_backend_id: int | None = None

            def _walk(node: dict[str, Any]) -> None:
                nonlocal marked_backend_id
                if marked_backend_id is not None:
                    return
                if str(node.get("nodeName") or "").upper() == "INPUT":
                    attrs_raw = node.get("attributes") or []
                    attrs = {
                        str(attrs_raw[i]).lower(): str(attrs_raw[i + 1])
                        for i in range(0, len(attrs_raw) - 1, 2)
                    }
                    if marker_token and attrs.get("data-moltskin-upload-target") == marker_token:
                        bid = int(node.get("backendNodeId") or 0)
                        if bid > 0:
                            marked_backend_id = bid
                            return
                    if not explicit_selector and attrs.get("type", "").lower() == "file":
                        accept = attrs.get("accept", "").lower()
                        score = 1
                        if has_video and ("video" in accept or ".mp4" in accept or not accept):
                            score = 3 if "video" in accept or ".mp4" in accept else 2
                        elif not has_video and ("image" in accept or not accept):
                            score = 3 if "image" in accept else 2
                        bid = int(node.get("backendNodeId") or 0)
                        if bid > 0:
                            candidates.append((score, bid))
                for child in node.get("children") or []:
                    _walk(child)
                for sr in node.get("shadowRoots") or []:
                    _walk(sr)
                if isinstance(node.get("contentDocument"), dict):
                    _walk(node["contentDocument"])

            _walk(root)
            if marked_backend_id is not None:
                chosen_backend_id = marked_backend_id
            elif not explicit_selector and candidates:
                candidates.sort(key=lambda x: x[0], reverse=True)
                chosen_backend_id = candidates[0][1]

            if not explicit_selector and chosen_node_id is None and chosen_backend_id is None and root_id:
                try:
                    q = yield call(
                        "DOM.querySelector",
                        {"nodeId": root_id, "selector": "input[type='file']"},
                        session_id=sid,
                    )
                    nid = int(q.get("nodeId") or 0)
                    if nid > 0:
                        chosen_node_id = nid
                except Exception:
                    pass
    finally:
        if marker_token:
            try:
                yield eval_isolated(
                    sid,
                    f"""
                    (() => {{
                      const clean = (root) => {{
                        if (!root || !root.querySelectorAll) return;
                        for (const n of root.querySelectorAll('[data-moltskin-upload-target="{marker_token}"]')) {{
                          n.removeAttribute('data-moltskin-upload-target');
                        }}
                        for (const h of root.querySelectorAll('*')) {{
                          if (h.shadowRoot) clean(h.shadowRoot);
                          if ((h.tagName === 'IFRAME' || h.tagName === 'FRAME') && h.contentDocument) clean(h.contentDocument);
                        }}
                      }};
                      clean(document);
                    }})()
                    """,
                )
            except Exception:
                pass

    if chosen_node_id is None and chosen_backend_id is None:
        raise CDPError("FILE_INPUT_NOT_FOUND", "当前页面未找到文件上传控件 (<input type='file'>)", 422)

    params: dict[str, Any] = {"files": clean_paths}
    if chosen_backend_id is not None:
        params["backendNodeId"] = chosen_backend_id
    else:
        params["nodeId"] = chosen_node_id
    yield call("DOM.setFileInputFiles", params, session_id=sid)
    return {
        "target_id": target["target_id"],
        "uploaded_count": len(clean_paths),
        "files": [Path(p).name for p in clean_paths],
    }
