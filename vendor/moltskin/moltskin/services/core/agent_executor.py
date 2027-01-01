"""Tool execution waves, confirmation gates, publish cursor pre-positioning, and orchestration loop."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
import queue
import threading
from typing import Any, Callable, Iterator
import uuid

from . import agent_vision, cdp, db, live_view
from .agent_context import _sanitize_tool_call_history, build_scoped_llm_messages
from .agent_memory import _ordered_profiles_with_seq, _profile_brief, _strip_dir
from .agent_providers import AgentError, resolve_model_target
from .agent_session import AgentSession, PendingConfirmation, _sse
from .agent_sop import maybe_schedule_post_turn_sop_distill
from .agent_stream import stream_deepseek_completion
from .agent_tools import (
    _capture_preview_jpeg,
    _extract_editable_drafts,
    _extract_target_profile_ids,
    _needs_confirmation,
    _running_profile_dir,
    _scrape_allowed_window,
    _scrape_gate_cards,
    _scrape_needs_window_choice,
    _summarize_gate_chip,
    describe_tool_call,
    execute_agent_tool,
)
from .agent_tools.common import _hook


class _AgentExecutorMixin:
    """Orchestration loop and concurrent tool-batch execution mixin."""

    def _drive_loop(
        self,
        sess: AgentSession,
        *,
        mode: str,
        model: str,
        api_key: str,
        completion_fn: Callable[..., Iterator[dict[str, Any]]],
        cancel_ev: threading.Event | None = None,
    ) -> Iterator[str]:
        ev_flag = cancel_ev or sess.cancel_event
        max_rounds = 20
        target_info = resolve_model_target(model, fallback_api_key=api_key)
        vision_support = agent_vision.model_vision_support(target_info["provider"], target_info["model"])
        vision_model_label = f"{target_info['provider_name']} / {target_info['model']}"
        vision_fallback_disabled = False
        vision_notice_sent = False
        # Cache system_msg for the duration of this turn (rebuilding only if touched_profile_ids grows)
        # so OpenAI/DeepSeek/Qwen/Gemini KV prefix caches hit across tool rounds and sync CDP tab probing runs once.
        cached_sys_msg: dict[str, Any] | None = None
        cached_touched_snapshot: frozenset[str] = frozenset(sess.touched_profile_ids)
        last_fail_sig: str = ""
        repeat_fail_count = 0
        exhausted_rounds = True
        try:
            for round_idx in range(max_rounds):
                if sess.pause_event.is_set():
                    sess.pause_event.clear()
                    tk_ev = self._build_takeover_confirm_event(sess, mode=mode, model=model)
                    self._persist_session(sess)
                    yield _sse(tk_ev)
                    yield _sse({"type": "done", "awaiting_confirm": True})
                    return
                if ev_flag.is_set():
                    raise AgentError("已停止当前任务")

                cur_touched = frozenset(sess.touched_profile_ids)
                if cur_touched != cached_touched_snapshot:
                    cached_sys_msg = None
                    cached_touched_snapshot = cur_touched

                scoped_msgs = _hook("build_scoped_llm_messages", build_scoped_llm_messages)(
                    sess.messages,
                    pinned_profile_ids=sess.pinned_profile_ids,
                    touched_profile_ids=sess.touched_profile_ids,
                    workspace=sess.workspace,
                    attached_endpoints=sess.attached_endpoints,
                    cached_system_msg=cached_sys_msg,
                )
                if cached_sys_msg is None and scoped_msgs and scoped_msgs[0].get("role") == "system":
                    cached_sys_msg = scoped_msgs[0]

                vision_enabled = (vision_support != "no") and (not vision_fallback_disabled)
                wire_msgs, vision_meta = agent_vision.hydrate_messages_for_wire(
                    scoped_msgs,
                    vision_enabled=vision_enabled,
                    model_label=vision_model_label,
                    tool_images=sess.tool_vision_images,
                )

                if (
                    (vision_meta["latest_has_images"] or vision_meta["latest_has_tool_images"])
                    and not vision_enabled
                    and not vision_notice_sent
                ):
                    notice_source = "attachment" if vision_meta["latest_has_images"] else "screenshot"
                    notice_ev = {
                        "type": "notice",
                        "code": "VISION_UNSUPPORTED",
                        "level": "warn",
                        "message": agent_vision.build_vision_unsupported_notice(
                            target_info["model"], target_info["provider_name"], source=notice_source
                        ),
                    }
                    sess.ui_events.append(notice_ev)
                    yield _sse(notice_ev)
                    vision_notice_sent = True
                elif (
                    vision_enabled
                    and vision_meta["latest_has_images"]
                    and vision_meta["failed_images"] > 0
                    and vision_meta["hydrated_images"] == 0
                    and not vision_notice_sent
                ):
                    notice_ev = {
                        "type": "notice",
                        "code": "VISION_IMAGE_UNREADABLE",
                        "level": "warn",
                        "message": "附带的图片文件无法读取或格式已损坏，本次将以纯文本方式继续对话。",
                    }
                    sess.ui_events.append(notice_ev)
                    yield _sse(notice_ev)
                    vision_notice_sent = True

                assistant_msg: dict[str, Any] | None = None
                emitted_committed = False
                round_reasoning: list[str] = []
                try:
                    for ev in completion_fn(
                        wire_msgs, model=model, api_key=api_key, cancel_event=ev_flag
                    ):
                        if ev["type"] == "_assistant_done":
                            assistant_msg = ev["message"]
                            emitted_committed = True
                        else:
                            if ev["type"] == "reasoning":
                                if ev.get("delta"):
                                    round_reasoning.append(str(ev["delta"]))
                            else:
                                emitted_committed = True
                            yield _sse(ev)
                except AgentError as exc:
                    if (
                        not emitted_committed
                        and vision_enabled
                        and vision_meta["hydrated_images"] > 0
                        and agent_vision.is_vision_unsupported_error(str(exc))
                    ):
                        vision_fallback_disabled = True
                        round_reasoning.clear()
                        if not vision_notice_sent:
                            notice_source = (
                                "screenshot"
                                if (not vision_meta["latest_has_images"] and vision_meta["hydrated_tool_images"] > 0)
                                else "attachment"
                            )
                            notice_ev = {
                                "type": "notice",
                                "code": "VISION_UNSUPPORTED",
                                "level": "warn",
                                "message": agent_vision.build_vision_unsupported_notice(
                                    target_info["model"], target_info["provider_name"], source=notice_source
                                ),
                            }
                            sess.ui_events.append(notice_ev)
                            yield _sse(notice_ev)
                            vision_notice_sent = True
                        fallback_msgs, _ = agent_vision.hydrate_messages_for_wire(
                            scoped_msgs,
                            vision_enabled=False,
                            model_label=vision_model_label,
                            tool_images=sess.tool_vision_images,
                        )
                        for ev in completion_fn(
                            fallback_msgs, model=model, api_key=api_key, cancel_event=ev_flag
                        ):
                            if ev["type"] == "_assistant_done":
                                assistant_msg = ev["message"]
                            else:
                                if ev["type"] == "reasoning" and ev.get("delta"):
                                    round_reasoning.append(str(ev["delta"]))
                                yield _sse(ev)
                    else:
                        if sess.pause_event.is_set():
                            sess.pause_event.clear()
                            tk_ev = self._build_takeover_confirm_event(sess, mode=mode, model=model)
                            self._persist_session(sess)
                            yield _sse(tk_ev)
                            yield _sse({"type": "done", "awaiting_confirm": True})
                            return
                        raise

                if sess.pause_event.is_set():
                    sess.pause_event.clear()
                    tk_ev = self._build_takeover_confirm_event(sess, mode=mode, model=model)
                    self._persist_session(sess)
                    yield _sse(tk_ev)
                    yield _sse({"type": "done", "awaiting_confirm": True})
                    return

                if assistant_msg is None:
                    exhausted_rounds = False
                    break
                sess.messages.append(assistant_msg)
                if round_reasoning:
                    r_txt = "".join(round_reasoning).strip()
                    if r_txt:
                        sess.ui_events.append({"type": "reasoning", "text": r_txt[:6000]})
                if assistant_msg.get("content"):
                    sess.ui_events.append({
                        "type": "bot_text",
                        "text": assistant_msg["content"],
                        "ts": db.now(),
                        "model": model,
                    })

                tool_calls = assistant_msg.get("tool_calls") or []
                if not tool_calls:
                    exhausted_rounds = False
                    break

                prev_msg_count = len(sess.messages)
                paused = yield from self._execute_tool_batch(
                    sess,
                    tool_calls,
                    mode=mode,
                    model=model,
                    approved_call_ids=set(),
                    cancel_ev=ev_flag,
                    round_num=round_idx + 1,
                    max_rounds=max_rounds,
                )
                if paused:
                    self._persist_session(sess)
                    yield _sse({"type": "done", "awaiting_confirm": True})
                    return

                # Stuck / repeated identical failure detector
                new_tool_msgs = sess.messages[prev_msg_count:]
                batch_sig_parts: list[str] = []
                all_failed = bool(new_tool_msgs)
                for tc, tm in zip(tool_calls, new_tool_msgs):
                    fn = tc.get("function") or {}
                    try:
                        parsed_res = json.loads(str(tm.get("content") or "{}"))
                    except Exception:  # noqa: BLE001
                        parsed_res = {}
                    is_err = isinstance(parsed_res, dict) and (
                        bool(parsed_res.get("error")) or parsed_res.get("ok") is False
                    )
                    if not is_err:
                        all_failed = False
                        break
                    batch_sig_parts.append(f"{fn.get('name', '')}:{str(fn.get('arguments') or '')[:160]}")
                if all_failed and batch_sig_parts:
                    cur_sig = "|".join(batch_sig_parts)
                    if cur_sig == last_fail_sig:
                        repeat_fail_count += 1
                    else:
                        last_fail_sig = cur_sig
                        repeat_fail_count = 1
                    if repeat_fail_count == 2 and new_tool_msgs:
                        # Inject recovery hint into the latest tool message so the model tries a new approach.
                        try:
                            last_obj = json.loads(str(sess.messages[-1]["content"]))
                            if isinstance(last_obj, dict):
                                last_obj["_loop_hint"] = (
                                    "检测到连续重复执行相同失败操作，请勿原样重试；请先调用 snapshot_page 检查当前页面状态，或换一种操作方式并向用户说明原因。"
                                )
                                sess.messages[-1]["content"] = json.dumps(last_obj, ensure_ascii=False)
                        except Exception:  # noqa: BLE001
                            pass
                    elif repeat_fail_count >= 3:
                        exhausted_rounds = False
                        stop_txt = "检测到连续多次重复执行相同失败操作，已自动中止循环。请查看上方失败步骤，或补充说明后继续。"
                        sess.messages.append({"role": "assistant", "content": stop_txt})
                        sess.ui_events.append({"type": "bot_text", "text": stop_txt})
                        yield _sse({"type": "text", "delta": stop_txt})
                        break
                else:
                    last_fail_sig = ""
                    repeat_fail_count = 0

            if exhausted_rounds:
                cap_txt = f"本轮已达到最大工具执行轮次（{max_rounds} 轮），已暂停继续自动执行。如需接着完成剩余步骤，请回复「继续」。"
                sess.messages.append({"role": "assistant", "content": cap_txt})
                sess.ui_events.append({"type": "bot_text", "text": cap_txt})
                yield _sse({"type": "text", "delta": cap_txt})

            self._persist_session(sess)
            yield _sse({"type": "done", "awaiting_confirm": False})
            if completion_fn is stream_deepseek_completion and api_key:
                _hook("maybe_schedule_post_turn_sop_distill", maybe_schedule_post_turn_sop_distill)(
                    list(sess.messages),
                    api_key=api_key,
                    run_async=True,
                )
        except GeneratorExit:
            if sess.pending is None:
                sess.messages = _sanitize_tool_call_history(sess.messages)
            self._persist_session(sess)
            raise
        except AgentError as exc:
            if sess.pending is None:
                sess.messages = _sanitize_tool_call_history(sess.messages)
            self._persist_session(sess)
            yield _sse({"type": "error", "code": "AGENT_ERROR", "message": str(exc)})
            yield _sse({"type": "done", "awaiting_confirm": False})
        except Exception as exc:  # noqa: BLE001
            if sess.pending is None:
                sess.messages = _sanitize_tool_call_history(sess.messages)
            self._persist_session(sess)
            yield _sse({"type": "error", "code": "INTERNAL_ERROR", "message": f"执行异常：{exc}"})
            yield _sse({"type": "done", "awaiting_confirm": False})

    def _preposition_publish_cursors(
        self, remaining_calls: list[dict[str, Any]], *, input_mode: str = "auto"
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """Concurrently glide real CDP cursors onto target buttons before pausing at a publish gate."""
        hover_targets: list[tuple[str, str]] = []
        seen: set[str] = set()
        for tc in remaining_calls:
            fn = tc.get("function") or {}
            t_name = str(fn.get("name") or "")
            try:
                args = json.loads(fn.get("arguments") or "{}")
            except Exception:  # noqa: BLE001
                continue
            if t_name == "click_element":
                pid = str(args.get("profile_id") or "").strip()
                sel = str(args.get("selector") or "").strip()
                if pid and sel and pid not in seen:
                    seen.add(pid)
                    hover_targets.append((pid, sel))
            elif t_name == "batch_dispatch_windows" and isinstance(args.get("tasks"), list):
                for task in args["tasks"]:
                    if isinstance(task, dict):
                        pid = str(task.get("profile_id") or "").strip()
                        sel = str(task.get("click_selector") or "").strip()
                        if pid and sel and pid not in seen:
                            seen.add(pid)
                            hover_targets.append((pid, sel))
        if not hover_targets:
            return ([], {})

        def _hover_one(item: tuple[str, str]) -> tuple[dict[str, Any] | None, tuple[str, dict[str, Any]] | None]:
            pid, sel = item
            try:
                pdir = _hook("_running_profile_dir", _running_profile_dir)(pid)
                live_view.live_manager.ensure_passive_ready(pid, pdir, wait_client_ms=80)
                cdp.hover(pdir, selector=sel, humanize_input=input_mode, speed=1.25)
                snap = _hook("_capture_preview_jpeg", _capture_preview_jpeg)(pid)
                prof_pub = _strip_dir(_hook("_profile_brief", _profile_brief)(pid))
                cur = live_view.live_manager.get_last_cursor(pid)
                fr = {"profile": prof_pub, "preview_image": snap} if (snap and prof_pub) else None
                return (fr, (pid, cur) if cur else None)
            except Exception:  # noqa: BLE001
                return (None, None)

        with ThreadPoolExecutor(max_workers=min(4, len(hover_targets))) as pool:
            out = list(pool.map(_hover_one, hover_targets))

        frames = [f for f, _ in out if f is not None]
        cursors = {c[0]: c[1] for _, c in out if c is not None}
        return (frames, cursors)

    @staticmethod
    def _safe_args_preview(args: dict[str, Any]) -> dict[str, Any]:
        """Sanitize tool call arguments for collapsible UI inspection (redacts secrets & truncates bulk text)."""
        secret_keys = {"password", "pass", "api_key", "token", "secret", "totp_secret", "_cancel_event"}
        out: dict[str, Any] = {}
        for k, v in (args or {}).items():
            kl = str(k).lower()
            if kl in secret_keys or kl.startswith("_"):
                continue
            if any(s in kl for s in ("password", "secret", "token", "api_key")):
                out[str(k)] = "***"
            elif isinstance(v, str):
                out[str(k)] = v if len(v) <= 220 else (v[:217] + "…")
            elif isinstance(v, list):
                out[str(k)] = f"[{len(v)} items]" if len(v) > 8 else v
            elif isinstance(v, dict):
                out[str(k)] = {dk: ("***" if "pass" in str(dk).lower() else dv) for dk, dv in list(v.items())[:10]}
            else:
                out[str(k)] = v
        return out

    def _execute_tool_batch(
        self,
        sess: AgentSession,
        tool_calls: list[dict[str, Any]],
        *,
        mode: str,
        model: str,
        approved_call_ids: set[str] | None = None,
        cancel_ev: threading.Event | None = None,
        round_num: int = 0,
        max_rounds: int = 20,
    ) -> Iterator[str]:
        ev_flag = cancel_ev or sess.cancel_event
        approved_set = approved_call_ids or set()
        answered_ids: set[str] = set()
        paused_for_confirm = False

        # Pre-parse tool call specs once
        _forced_input_tools = {
            "type_text_human", "click_element", "scroll_page",
            "press_key", "run_browser_steps", "batch_dispatch_windows",
        }
        forced_input = sess.input_mode if sess.input_mode in ("fast", "human") else ""
        parsed_specs: list[dict[str, Any]] = []
        for idx, tc in enumerate(tool_calls):
            fn = tc.get("function") or {}
            t_name = str(fn.get("name") or "")
            raw_args = fn.get("arguments") or "{}"
            parse_error = ""
            try:
                p_args = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
                if not isinstance(p_args, dict):
                    parse_error = f"工具参数必须为 JSON 对象，实际收到 {type(p_args).__name__}"
                    p_args = {}
            except Exception as exc:  # noqa: BLE001
                parse_error = f"工具参数 JSON 解析失败：{exc}（请重新输出合法完整的 JSON 参数）"
                p_args = {}
            if forced_input and t_name in _forced_input_tools:
                p_args.pop("humanize", None)
                p_args["input_mode"] = forced_input
                if t_name == "run_browser_steps" and isinstance(p_args.get("steps"), list):
                    p_args["steps"] = [
                        {**{k: v for k, v in st.items() if k != "humanize"}, "input_mode": forced_input}
                        if isinstance(st, dict) else st
                        for st in p_args["steps"]
                    ]
                elif t_name == "batch_dispatch_windows" and isinstance(p_args.get("tasks"), list):
                    p_args["tasks"] = [
                        {**{k: v for k, v in tk.items() if k != "humanize"}, "input_mode": forced_input}
                        if isinstance(tk, dict) else tk
                        for tk in p_args["tasks"]
                    ]
            call_id = str(tc.get("id") or f"call_{idx}")
            if t_name == "run_scrape" and not p_args.get("profile") and not p_args.get("new_window"):
                if sess.scrape_window:
                    p_args["profile"] = sess.scrape_window  # reuse this conversation's chosen collection window
                    if sess.scrape_allow_ops:
                        p_args["allow_account_window"] = True
                else:
                    allowed = _scrape_allowed_window()
                    if allowed:
                        p_args["profile"] = allowed["name"]  # 允许完全使用: no card, no question
                        p_args["allow_account_window"] = True
            target_pids = _extract_target_profile_ids(t_name, p_args)
            parsed_specs.append(
                {
                    "idx": idx,
                    "tc": tc,
                    "call_id": call_id,
                    "parse_error": parse_error,
                    "tool": t_name,
                    "args": p_args,
                    "pids": target_pids,
                }
            )

        try:
            pos = 0
            n_total = len(parsed_specs)
            while pos < n_total:
                if sess.pause_event.is_set():
                    sess.pause_event.clear()
                    for rem_spec in parsed_specs[pos:]:
                        cid = rem_spec["call_id"]
                        if cid not in answered_ids:
                            sess.messages.append(
                                {
                                    "role": "tool",
                                    "tool_call_id": cid,
                                    "content": json.dumps(
                                        {
                                            "paused_for_human_takeover": True,
                                            "message": "用户主动接管了浏览器窗口，AI 已暂停。待用户交还控制权后请先调用 snapshot_page 确认最新页面状态。",
                                        },
                                        ensure_ascii=False,
                                    ),
                                }
                            )
                            answered_ids.add(cid)
                    paused_for_confirm = True
                    yield _sse(self._build_takeover_confirm_event(sess, mode=mode, model=model))
                    return True
                if ev_flag.is_set():
                    raise AgentError("已手动停止当前任务")

                spec = parsed_specs[pos]
                t_name = spec["tool"]
                parsed_args = spec["args"]
                call_id = spec["call_id"]
                target_pids = spec["pids"]
                sess.touched_profile_ids.update(target_pids)

                if t_name == "run_scrape" and call_id not in approved_set and _scrape_needs_window_choice(parsed_args, sess):
                    cards, default_id = _scrape_gate_cards()
                    remaining = [s_["tc"] for s_ in parsed_specs[pos:]]
                    confirm_id = f"cfm_{uuid.uuid4().hex[:10]}"
                    question = "采集前请选择要使用的窗口（选定后本次对话内不再询问）："
                    sess.pending = PendingConfirmation(
                        confirm_id=confirm_id,
                        confirm_kind="scrape_window",
                        mode=mode,
                        model=model,
                        remaining_calls=remaining,
                        profile=cards[0] if cards else None,
                        profiles=cards,
                        actions=[],
                        question=question,
                        allow_multiple=False,
                        default_id=default_id,
                    )
                    paused_for_confirm = True
                    yield _sse(
                        {
                            "type": "confirm_required",
                            "confirm_id": confirm_id,
                            "confirm_kind": "scrape_window",
                            "question": question,
                            "allow_multiple": False,
                            "default_id": default_id,
                            "profile": cards[0] if cards else None,
                            "profiles": cards,
                            "actions": [],
                            "editable_drafts": [],
                        }
                    )
                    return True

                trusted_pids = sess.approved_profiles_in_turn | sess.approved_profiles_in_session
                gate_kind = (
                    None
                    if (call_id in approved_set or spec.get("parse_error"))
                    else _needs_confirmation(mode, t_name, parsed_args, trusted_pids)
                )
                if gate_kind is not None:
                    remaining = [s["tc"] for s in parsed_specs[pos:]]
                    confirm_id = f"cfm_{uuid.uuid4().hex[:10]}"

                    if gate_kind == "takeover":
                        tk_pid = str(parsed_args.get("profile_id") or (target_pids[0] if target_pids else "")).strip()
                        tk_reason = str(parsed_args.get("reason") or "页面需要人工操作（如验证码、扫码登录或二次验证）").strip()
                        tk_instr = str(parsed_args.get("instructions") or "").strip()
                        paused_for_confirm = True
                        yield _sse(
                            self._build_takeover_confirm_event(
                                sess,
                                mode=mode,
                                model=model,
                                profile_id=tk_pid,
                                reason=tk_reason,
                                instructions=tk_instr,
                                remaining_calls=remaining,
                            )
                        )
                        return True

                    if gate_kind == "picker":
                        cand_ids = target_pids
                        cand_profs = [p for pid in cand_ids if (p := _strip_dir(_hook("_profile_brief", _profile_brief)(pid))) is not None]
                        if not cand_profs:
                            cand_profs = [_strip_dir(x) for x in _ordered_profiles_with_seq()[:12]]
                        question = str(parsed_args.get("question") or "请勾选本次要操作的浏览器账号窗口：")
                        allow_multi = bool(parsed_args.get("allow_multiple", True))
                        sess.pending = PendingConfirmation(
                            confirm_id=confirm_id,
                            confirm_kind="picker",
                            mode=mode,
                            model=model,
                            remaining_calls=remaining,
                            profile=cand_profs[0] if cand_profs else None,
                            profiles=cand_profs,
                            actions=[],
                            question=question,
                            allow_multiple=allow_multi,
                        )
                        paused_for_confirm = True
                        yield _sse(
                            {
                                "type": "confirm_required",
                                "confirm_id": confirm_id,
                                "confirm_kind": "picker",
                                "question": question,
                                "allow_multiple": allow_multi,
                                "profile": cand_profs[0] if cand_profs else None,
                                "profiles": cand_profs,
                                "actions": [],
                                "editable_drafts": [],
                            }
                        )
                        return True

                    actions_preview: list[dict[str, Any]] = []
                    collected_profs: list[dict[str, Any]] = []
                    seen_pids: set[str] = set()
                    for rem_spec in parsed_specs[pos:]:
                        r_name = rem_spec["tool"]
                        r_args = rem_spec["args"]
                        r_pids = rem_spec["pids"]
                        for pid in r_pids:
                            if pid not in seen_pids:
                                seen_pids.add(pid)
                                pb = _strip_dir(_hook("_profile_brief", _profile_brief)(pid))
                                if pb:
                                    collected_profs.append(pb)
                        title, detail, r_prof = describe_tool_call(r_name, r_args)
                        act_entry: dict[str, Any] = {
                            "call_id": rem_spec["call_id"],
                            "tool": r_name,
                            "title": title,
                            "detail": detail,
                            "chip": _summarize_gate_chip(r_name, r_args),
                            "profile": _strip_dir(r_prof),
                        }
                        if r_name == "autofill_login":
                            act_entry["submit"] = bool(r_args.get("submit", False))
                        elif r_name == "navigate_page" and r_args.get("url"):
                            act_entry["url"] = str(r_args.get("url"))[:140]
                        elif r_name == "click_element" and r_args.get("selector"):
                            act_entry["selector"] = str(r_args.get("selector"))[:96]
                        actions_preview.append(act_entry)

                    editable_drafts = _extract_editable_drafts(remaining)
                    primary_prof = collected_profs[0] if collected_profs else None
                    gate_frames: list[dict[str, Any]] = []
                    gate_cursors: dict[str, Any] = {}
                    if gate_kind == "publish":
                        gate_frames, gate_cursors = self._preposition_publish_cursors(remaining, input_mode=sess.input_mode)

                    sess.pending = PendingConfirmation(
                        confirm_id=confirm_id,
                        confirm_kind=gate_kind,
                        mode=mode,
                        model=model,
                        remaining_calls=remaining,
                        profile=primary_prof,
                        profiles=collected_profs,
                        actions=actions_preview,
                        editable_drafts=editable_drafts,
                    )
                    paused_for_confirm = True
                    yield _sse(
                        {
                            "type": "confirm_required",
                            "confirm_id": confirm_id,
                            "confirm_kind": gate_kind,
                            "profile": primary_prof,
                            "profiles": collected_profs,
                            "actions": actions_preview,
                            "editable_drafts": editable_drafts,
                            "window_frames": gate_frames,
                            "cursors": gate_cursors,
                        }
                    )
                    return True

                # Group consecutive ready-to-run tool calls targeting DISTINCT profiles into one concurrent wave!
                wave = [spec]
                wave_pids: set[str] = set(target_pids)
                j = pos + 1
                if target_pids:
                    while j < n_total:
                        nxt = parsed_specs[j]
                        nxt_pids = nxt["pids"]
                        if not nxt_pids or not wave_pids.isdisjoint(nxt_pids):
                            break
                        nxt_gate = (
                            None
                            if nxt["call_id"] in approved_set
                            else _needs_confirmation(mode, nxt["tool"], nxt["args"], trusted_pids)
                        )
                        if nxt_gate is not None:
                            break
                        wave.append(nxt)
                        wave_pids.update(nxt_pids)
                        sess.touched_profile_ids.update(nxt_pids)
                        j += 1

                # 1) Emit `step_start` for EVERY call in the concurrent wave upfront so all target windows
                #    light up their AI rainbow borders and attach live WebSocket streams simultaneously!
                wave_meta: list[dict[str, Any]] = []
                for w_spec in wave:
                    w_title, w_detail, w_prof = describe_tool_call(w_spec["tool"], w_spec["args"])
                    w_pub_prof = _strip_dir(w_prof)
                    w_target_profs = [
                        p for pid in w_spec["pids"]
                        if (p := _strip_dir(_hook("_profile_brief", _profile_brief)(pid))) is not None
                    ]
                    meta = {
                        **w_spec,
                        "title": w_title,
                        "detail": w_detail,
                        "prof": w_prof,
                        "public_prof": w_pub_prof,
                    }
                    wave_meta.append(meta)
                    yield _sse(
                        {
                            "type": "step_start",
                            "call_id": w_spec["call_id"],
                            "tool": w_spec["tool"],
                            "title": w_title,
                            "detail": w_detail,
                            "args_preview": self._safe_args_preview(w_spec["args"]),
                            "round": round_num,
                            "max_rounds": max_rounds,
                            "profile": w_pub_prof,
                            "profiles": w_target_profs,
                        }
                    )

                # 2) Execute single call directly or multi-window wave truly concurrently in ThreadPoolExecutor!
                ordered_outcomes: list[dict[str, Any] | None] = [None] * len(wave_meta)

                def _exec_member(w_idx: int, m: dict[str, Any]) -> dict[str, Any]:
                    parse_err = m.get("parse_error")
                    if parse_err:
                        return {
                            "w_idx": w_idx,
                            "ok": False,
                            "result": {"error": parse_err, "code": "JSON_PARSE_ERROR"},
                            "summary": f"参数错误：{parse_err[:80]}",
                            "preview_image": None,
                            "window_frames": [],
                            "cursors": {},
                            "card": None,
                        }
                    try:
                        run_args = (
                            {**m["args"], "_cancel_event": ev_flag}
                            if m["tool"] in ("run_browser_steps", "batch_dispatch_windows")
                            else m["args"]
                        )
                        out = _hook("execute_agent_tool", execute_agent_tool)(m["tool"], run_args)
                        return {
                            "w_idx": w_idx,
                            "ok": True,
                            "result": out["result"],
                            "summary": out["summary"],
                            "profile": out.get("profile"),
                            "preview_image": out.get("preview_image"),
                            "window_frames": out.get("window_frames") or [],
                            "cursors": out.get("cursors") or {},
                            "card": out.get("card"),
                        }
                    except Exception as exc:  # noqa: BLE001
                        return {
                            "w_idx": w_idx,
                            "ok": False,
                            "result": {"error": str(exc)},
                            "summary": f"失败：{exc}",
                            "preview_image": None,
                            "window_frames": [],
                            "cursors": {},
                            "card": None,
                        }

                if len(wave_meta) == 1:
                    single_out = _exec_member(0, wave_meta[0])
                    ordered_outcomes[0] = single_out
                    m0 = wave_meta[0]
                    yield _sse(
                        {
                            "type": "step_done",
                            "call_id": m0["call_id"],
                            "tool": m0["tool"],
                            "ok": single_out["ok"],
                            "title": m0["title"],
                            "summary": single_out["summary"],
                            "error_detail": (
                                str(single_out["result"].get("error") or "")
                                if (not single_out["ok"] and isinstance(single_out.get("result"), dict))
                                else ""
                            ),
                            "profile": single_out.get("profile") or m0["public_prof"],
                            "preview_image": single_out["preview_image"],
                            "window_frames": single_out["window_frames"],
                            "cursors": single_out["cursors"],
                            "card": single_out["card"],
                        }
                    )
                else:
                    done_q: queue.Queue[dict[str, Any]] = queue.Queue()

                    def _worker(w_idx: int, m: dict[str, Any]) -> None:
                        done_q.put(_exec_member(w_idx, m))

                    with ThreadPoolExecutor(max_workers=min(6, len(wave_meta))) as pool:
                        for w_idx, m in enumerate(wave_meta):
                            pool.submit(_worker, w_idx, m)
                        for _ in range(len(wave_meta)):
                            item_out = done_q.get()
                            w_i = item_out["w_idx"]
                            ordered_outcomes[w_i] = item_out
                            mw = wave_meta[w_i]
                            yield _sse(
                                {
                                    "type": "step_done",
                                    "call_id": mw["call_id"],
                                    "tool": mw["tool"],
                                    "ok": item_out["ok"],
                                    "title": mw["title"],
                                    "summary": item_out["summary"],
                                    "error_detail": (
                                        str(item_out["result"].get("error") or "")
                                        if (not item_out["ok"] and isinstance(item_out.get("result"), dict))
                                        else ""
                                    ),
                                    "profile": item_out.get("profile") or mw["public_prof"],
                                    "preview_image": item_out["preview_image"],
                                    "window_frames": item_out["window_frames"],
                                    "cursors": item_out["cursors"],
                                    "card": item_out["card"],
                                }
                            )

                # 3) Record tool results in strict `tool_calls` order so DeepSeek history invariant holds 100%
                for w_idx, m in enumerate(wave_meta):
                    out_i = ordered_outcomes[w_idx]
                    if out_i is None:
                        continue
                    cid = m["call_id"]
                    if (
                        (m["tool"] == "screenshot_page" and out_i["ok"] and out_i.get("preview_image"))
                        or (
                            m["tool"] == "run_scrape"
                            and isinstance(out_i.get("card"), dict)
                            and out_i["card"].get("screenshot")
                            and isinstance(out_i.get("result"), dict)
                            and out_i["result"].get("diagnosis_required")
                        )
                    ):
                        raw_img = str(
                            out_i.get("preview_image")
                            or (out_i["card"].get("screenshot") if isinstance(out_i.get("card"), dict) else "")
                            or ""
                        )
                        prof_meta = out_i.get("profile") or m["public_prof"] or {}
                        prof_label = str(
                            (prof_meta.get("name") if isinstance(prof_meta, dict) else "")
                            or m["args"].get("profile_id")
                            or ""
                        ).strip()
                        prepared = agent_vision.prepare_data_url_for_vision(
                            raw_img,
                            label=prof_label or "screenshot",
                            asset_id=cid,
                        )
                        if prepared is not None:
                            sess.tool_vision_images[cid] = prepared
                            while len(sess.tool_vision_images) > 6:
                                oldest_key = next(iter(sess.tool_vision_images))
                                sess.tool_vision_images.pop(oldest_key, None)
                    sess.messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": cid,
                            "content": json.dumps(out_i["result"], ensure_ascii=False),
                        }
                    )
                    answered_ids.add(cid)
                    sess.ui_events.append(
                        {
                            "type": "step",
                            "tool": m["tool"],
                            "ok": out_i["ok"],
                            "title": m["title"],
                            "summary": out_i["summary"],
                            "card": out_i["card"],
                        }
                    )
                    db.log("agent.tool", m["prof"]["id"] if m["prof"] else None, {"tool": m["tool"], "ok": out_i["ok"]})

                pos += len(wave_meta)

                if sess.pause_event.is_set():
                    sess.pause_event.clear()
                    for rem_spec in parsed_specs[pos:]:
                        cid = rem_spec["call_id"]
                        if cid not in answered_ids:
                            sess.messages.append(
                                {
                                    "role": "tool",
                                    "tool_call_id": cid,
                                    "content": json.dumps(
                                        {
                                            "paused_for_human_takeover": True,
                                            "message": "用户主动接管了浏览器窗口，AI 已暂停。待用户交还控制权后请先调用 snapshot_page 确认最新页面状态。",
                                        },
                                        ensure_ascii=False,
                                    ),
                                }
                            )
                            answered_ids.add(cid)
                    paused_for_confirm = True
                    yield _sse(self._build_takeover_confirm_event(sess, mode=mode, model=model))
                    return True

            return False
        finally:
            if not paused_for_confirm:
                for spec in parsed_specs:
                    cid = spec["call_id"]
                    if cid not in answered_ids:
                        sess.messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": cid,
                                "content": json.dumps(
                                    {"cancelled": True, "reason": "当前工具批次已中断"},
                                    ensure_ascii=False,
                                ),
                            }
                        )

