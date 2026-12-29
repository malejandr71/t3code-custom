"""Stateful multi-turn Agent sessions, SQLite thread persistence, takeover, and confirmation handling."""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import logging
import os
import threading
import time
from typing import Any, Callable, Iterator
import uuid

from . import agent_vision, db
from .agent_context import _sanitize_tool_call_history, _trim_messages_preserving_turns
from .agent_memory import _GENERIC_GREETINGS, _clean_auto_title, _profile_brief, _strip_dir
from .agent_providers import (
    AGENT_INPUT_MODES,
    AGENT_MODES,
    SETTING_INPUT_MODE,
    SETTING_MODE,
    AgentError,
    resolve_model_target,
)
from .agent_stream import stream_deepseek_completion
from .agent_tools import (
    DEFAULT_SCRAPE_WINDOW_NAME,
    _apply_autofill_overrides,
    _apply_draft_overrides,
    _capture_preview_jpeg,
    _filter_calls_by_selected_profiles,
    is_local_llm_url,
)
from .agent_tools.common import _hook

def _sse(data: dict[str, Any]) -> str:
    return f"data: {json.dumps(data, ensure_ascii=False)}\n\n"



@dataclass
class PendingConfirmation:
    confirm_id: str
    confirm_kind: str  # "account" | "publish" | "picker" | "scrape_window"
    mode: str
    model: str
    remaining_calls: list[dict[str, Any]]
    profile: dict[str, Any] | None
    profiles: list[dict[str, Any]]
    actions: list[dict[str, str]]
    question: str = ""
    allow_multiple: bool = True
    editable_drafts: list[dict[str, Any]] = field(default_factory=list)
    default_id: str = ""


@dataclass
class AgentSession:
    session_id: str
    title: str = "新对话"
    title_custom: bool = False
    pinned_profile_ids: list[str] = field(default_factory=list)
    attached_endpoints: list[dict[str, Any]] = field(default_factory=list)
    workspace: str = ""
    input_mode: str = "auto"
    scrape_window: str = ""  # collection window chosen via the card in this conversation
    scrape_allow_ops: bool = False
    touched_profile_ids: set[str] = field(default_factory=set)
    messages: list[dict[str, Any]] = field(default_factory=list)
    ui_events: list[dict[str, Any]] = field(default_factory=list)
    tool_vision_images: dict[str, agent_vision.VisionImage] = field(default_factory=dict)
    approved_profiles_in_turn: set[str] = field(default_factory=set)
    approved_profiles_in_session: set[str] = field(default_factory=set)
    pending: PendingConfirmation | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event)
    pause_event: threading.Event = field(default_factory=threading.Event)
    paused_profile_id: str = ""
    pause_reason: str = ""
    turn_lock: threading.Lock = field(default_factory=threading.Lock)
    created_at: str = field(default_factory=db.now)
    updated_at: float = field(default_factory=time.time)
    last_persist_error: str = ""
    deleted: bool = False


class _AgentSessionMixin:
    """Manages multi-window Side Agent conversations, per-window context, and interactive cards."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, AgentSession] = {}

    def drop_cached_session(self, session_id: str) -> None:
        with self._lock:
            old = self._sessions.pop(session_id, None)
            if old:
                old.deleted = True
                old.cancel_event.set()

    def update_cached_session_title(self, session_id: str, title: str, *, custom: bool = True) -> None:
        with self._lock:
            sess = self._sessions.get(session_id)
            if sess is not None:
                sess.title = title
                sess.title_custom = custom

    def get_or_create_session(self, session_id: str = "") -> AgentSession:
        with self._lock:
            cutoff = time.time() - 43200
            for sid in [k for k, v in self._sessions.items() if v.updated_at < cutoff and not v.turn_lock.locked()]:
                self._sessions.pop(sid, None)
            if session_id and session_id in self._sessions:
                sess = self._sessions[session_id]
                sess.updated_at = time.time()
                return sess

        # Try hydrating from SQLite `agent_threads`
        if session_id:
            with db.session() as conn:
                row = conn.execute("SELECT * FROM agent_threads WHERE id=?", (session_id,)).fetchone()
            if row is not None:
                try:
                    msgs = json.loads(row["messages_json"] or "[]")
                except Exception:  # noqa: BLE001
                    msgs = []
                try:
                    scope = json.loads(row["scope_profiles"] or "[]")
                except Exception:  # noqa: BLE001
                    scope = []
                try:
                    ui_evs = json.loads(row["ui_events_json"] or "[]")
                except Exception:  # noqa: BLE001
                    ui_evs = []
                hydrated = AgentSession(
                    session_id=row["id"],
                    title=row["title"] or "新对话",
                    title_custom=bool(row["title_custom"]) if "title_custom" in row.keys() else False,
                    pinned_profile_ids=scope if isinstance(scope, list) else [],
                    messages=_sanitize_tool_call_history(msgs) if isinstance(msgs, list) else [],
                    ui_events=ui_evs if isinstance(ui_evs, list) else [],
                    created_at=row["created_at"],
                )
                with self._lock:
                    existing = self._sessions.get(hydrated.session_id)
                    if existing is not None:
                        existing.updated_at = time.time()
                        return existing
                    self._sessions[hydrated.session_id] = hydrated
                return hydrated

        new_sid = session_id or f"ag_{uuid.uuid4().hex[:12]}"
        sess = AgentSession(session_id=new_sid)
        with self._lock:
            existing = self._sessions.get(new_sid)
            if existing is not None:
                existing.updated_at = time.time()
                return existing
            self._sessions[new_sid] = sess
        return sess

    def _persist_session(self, sess: AgentSession) -> bool:
        if sess.deleted or (not sess.messages and not sess.ui_events):
            return True
        ts = db.now()
        # Keep stored UI events compact (strip raw base64 screenshots & huge raw scrape blobs from SQLite)
        slim_ui = []
        for ev in sess.ui_events[-80:]:
            copy_ev = {k: v for k, v in ev.items() if k not in ("preview_image", "window_frames")}
            if isinstance(copy_ev.get("card"), dict):
                card_copy = {ck: cv for ck, cv in copy_ev["card"].items() if ck not in ("screenshot", "raw")}
                if "items" in card_copy and isinstance(card_copy["items"], list):
                    card_copy["items"] = [
                        {ik: iv for ik, iv in it.items() if ik != "preview_image"}
                        if isinstance(it, dict)
                        else it
                        for it in card_copy["items"]
                    ]
                if "rows" in card_copy and isinstance(card_copy["rows"], list) and len(card_copy["rows"]) > 25:
                    card_copy["rows"] = card_copy["rows"][:25]
                    card_copy["rows_truncated_in_history"] = True
                copy_ev["card"] = card_copy
            slim_ui.append(copy_ev)
        # Live previews have already been streamed. Keep only the same UI history
        # that can be restored from disk, without trimming the model conversation.
        sess.ui_events = slim_ui
        trimmed_msgs = _trim_messages_preserving_turns(sess.messages, limit=60)
        if sess.pending is None:
            trimmed_msgs = _sanitize_tool_call_history(trimmed_msgs)
        try:
            with db.session() as conn:
                conn.execute(
                    """
                    INSERT INTO agent_threads(id, title, title_custom, scope_profiles, messages_json, ui_events_json, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                      title = CASE WHEN agent_threads.title_custom = 1 THEN agent_threads.title ELSE excluded.title END,
                      title_custom = MAX(agent_threads.title_custom, excluded.title_custom),
                      scope_profiles = excluded.scope_profiles,
                      messages_json = excluded.messages_json,
                      ui_events_json = excluded.ui_events_json,
                      updated_at = excluded.updated_at
                    """,
                    (
                        sess.session_id,
                        sess.title[:60],
                        1 if sess.title_custom else 0,
                        json.dumps(sess.pinned_profile_ids, ensure_ascii=False),
                        json.dumps(trimmed_msgs, ensure_ascii=False),
                        json.dumps(slim_ui, ensure_ascii=False),
                        sess.created_at,
                        ts,
                    ),
                )
                if sess.deleted:
                    conn.rollback()
                    return True
            sess.last_persist_error = ""
            return True
        except Exception as exc:  # noqa: BLE001
            err_msg = str(exc)[:300]
            sess.last_persist_error = err_msg
            logging.getLogger(__name__).warning("Failed to persist agent session %s: %s", sess.session_id, err_msg)
            try:
                db.log("agent.persist_failed", sess.session_id, {"error": err_msg})
            except Exception:  # noqa: BLE001
                pass
            return False

    def reset_session(self, session_id: str) -> dict[str, Any]:
        with self._lock:
            old = self._sessions.get(session_id)
            if old:
                old.cancel_event.set()
            new_sess = AgentSession(session_id=f"ag_{uuid.uuid4().hex[:12]}")
            self._sessions[new_sess.session_id] = new_sess
            return {"session_id": new_sess.session_id}

    def stop_session(self, session_id: str) -> dict[str, Any]:
        with self._lock:
            sess = self._sessions.get(session_id)
        if sess is not None:
            sess.pause_event.clear()
            sess.paused_profile_id = ""
            sess.pause_reason = ""
            sess.cancel_event.set()
            acquired = sess.turn_lock.acquire(timeout=0.5)
            try:
                if acquired and sess.pending is not None:
                    for tc in sess.pending.remaining_calls:
                        sess.messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": tc["id"],
                                "content": json.dumps({"cancelled": True, "reason": "用户已停止操作"}, ensure_ascii=False),
                            }
                        )
                    sess.pending = None
                    self._persist_session(sess)
            finally:
                if acquired:
                    sess.turn_lock.release()
        return {"stopped": True, "session_id": session_id}

    def rewind_session(self, session_id: str, turn_index: int) -> dict[str, Any]:
        """Truncate a conversation back to *turn_index* (0-based user turn), dropping that turn and any later turns."""
        sess = self.get_or_create_session(session_id)
        sess.pause_event.clear()
        sess.paused_profile_id = ""
        sess.pause_reason = ""
        sess.cancel_event.set()
        idx = max(0, int(turn_index))
        acquired = sess.turn_lock.acquire(timeout=1.5)
        if not acquired:
            raise AgentError("当前任务仍在收尾退出，请稍后再回退对话")
        try:
            sess.pending = None
            ui_user_pos = [
                i for i, ev in enumerate(sess.ui_events)
                if isinstance(ev, dict) and ev.get("type") == "user"
            ]
            total_ui_turns = len(ui_user_pos)
            if idx < total_ui_turns:
                turns_to_drop = total_ui_turns - idx
                sess.ui_events = sess.ui_events[: ui_user_pos[idx]]
                msg_user_pos = [
                    i for i, m in enumerate(sess.messages)
                    if isinstance(m, dict) and m.get("role") == "user"
                ]
                if turns_to_drop >= len(msg_user_pos):
                    sess.messages = []
                elif turns_to_drop > 0:
                    cut = msg_user_pos[-turns_to_drop]
                    sess.messages = _sanitize_tool_call_history(sess.messages[:cut])
            else:
                turns_to_drop = 0

            remaining = len([
                ev for ev in sess.ui_events
                if isinstance(ev, dict) and ev.get("type") == "user"
            ])
            if not sess.messages and not sess.ui_events:
                if not sess.title_custom:
                    sess.title = "新对话"
                try:
                    with db.session() as conn:
                        conn.execute("DELETE FROM agent_threads WHERE id=?", (sess.session_id,))
                except Exception:  # noqa: BLE001
                    pass
            else:
                self._persist_session(sess)
        finally:
            sess.turn_lock.release()
        return {
            "session_id": sess.session_id,
            "turn_index": idx,
            "dropped_turns": turns_to_drop,
            "remaining_turns": remaining,
        }

    def pause_for_takeover(self, session_id: str, *, profile_id: str = "", reason: str = "") -> dict[str, Any]:
        """Pause an active Side Agent turn cleanly for manual browser takeover without dropping the conversation."""
        with self._lock:
            sess = self._sessions.get(session_id) if session_id else None
            if sess is None and profile_id:
                # Locate the most recent active session touching this profile (e.g. takeover clicked from Live Viewport)
                candidates = [
                    s for s in self._sessions.values()
                    if not s.deleted and (
                        profile_id in s.touched_profile_ids
                        or profile_id in s.pinned_profile_ids
                        or s.turn_lock.locked()
                    )
                ]
                candidates.sort(key=lambda s: (s.turn_lock.locked(), s.updated_at), reverse=True)
                sess = candidates[0] if candidates else None
        if sess is None:
            return {"paused": False, "active_turn": False, "session_id": session_id}
        active_turn = sess.turn_lock.locked()
        if not active_turn:
            return {"paused": False, "active_turn": False, "session_id": sess.session_id}
        sess.paused_profile_id = profile_id or (next(iter(sess.touched_profile_ids), "") if sess.touched_profile_ids else "")
        sess.pause_reason = reason or "你已手动接管该窗口，AI 已暂停操控。完成验证或登录操作后点击「交还 AI 继续」。"
        sess.pause_event.set()
        sess.cancel_event.set()
        return {
            "paused": True,
            "active_turn": True,
            "session_id": sess.session_id,
            "profile_id": sess.paused_profile_id,
        }

    def _build_takeover_confirm_event(
        self,
        sess: AgentSession,
        *,
        mode: str,
        model: str,
        profile_id: str = "",
        reason: str = "",
        instructions: str = "",
        remaining_calls: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        confirm_id = f"cfm_{uuid.uuid4().hex[:10]}"
        pid = (profile_id or sess.paused_profile_id or (sess.pinned_profile_ids[0] if sess.pinned_profile_ids else "")).strip()
        prof = _strip_dir(_hook("_profile_brief", _profile_brief)(pid)) if pid else None
        frames: list[dict[str, Any]] = []
        if pid and prof and prof.get("status") == "running":
            snap = _hook("_capture_preview_jpeg", _capture_preview_jpeg)(pid)
            if snap:
                frames.append({"profile": prof, "preview_image": snap})
        clean_reason = (reason or sess.pause_reason or "需要你在接管大屏中完成人工操作，完成后点击「交还 AI 继续」。").strip()
        clean_instr = (instructions or "").strip()
        question = f"{clean_reason}\n{clean_instr}" if clean_instr else clean_reason
        sess.pending = PendingConfirmation(
            confirm_id=confirm_id,
            confirm_kind="takeover",
            mode=mode,
            model=model,
            remaining_calls=list(remaining_calls or []),
            profile=prof,
            profiles=[prof] if prof else [],
            actions=[],
            question=question,
            allow_multiple=False,
        )
        return {
            "type": "confirm_required",
            "confirm_id": confirm_id,
            "confirm_kind": "takeover",
            "question": question,
            "reason": clean_reason,
            "instructions": clean_instr,
            "profile": prof,
            "profiles": [prof] if prof else [],
            "actions": [],
            "editable_drafts": [],
            "window_frames": frames,
        }

    def stream_user_turn(
        self,
        *,
        user_message: str,
        session_id: str = "",
        mode: str = "",
        input_mode: str = "",
        model: str = "",
        pinned_profile_ids: list[str] | None = None,
        attached_endpoints: list[dict[str, Any]] | None = None,
        attached_media: list[dict[str, Any]] | None = None,
        workspace: str = "",
        completion_fn: Callable[..., Iterator[dict[str, Any]]] | None = None,
    ) -> Iterator[str]:
        fn_impl = completion_fn or _hook("stream_deepseek_completion", stream_deepseek_completion)
        sess = self.get_or_create_session(session_id)
        # Signal any in-flight turn on this session to abort before acquiring the turn lock
        sess.cancel_event.set()
        with sess.turn_lock:
            turn_cancel = threading.Event()
            sess.cancel_event = turn_cancel
            sess.pause_event.clear()
            sess.paused_profile_id = ""
            sess.pause_reason = ""
            sess.workspace = (workspace or "").strip().lower()[:32]
            sess.attached_endpoints = list(attached_endpoints or [])
            sess.updated_at = time.time()
            sess.approved_profiles_in_turn.clear()

            if pinned_profile_ids is not None:
                pins = [str(x).strip() for x in pinned_profile_ids if str(x).strip()]
                if pins and pins != sess.pinned_profile_ids:
                    # A new explicit selection supersedes previous turns' implicit scope.
                    sess.touched_profile_ids.clear()
                sess.pinned_profile_ids = pins
                sess.touched_profile_ids.update(sess.pinned_profile_ids)

            if sess.pending is not None:
                for tc in sess.pending.remaining_calls:
                    sess.messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tc["id"],
                            "content": json.dumps({"cancelled": True, "reason": "用户发起了新指令"}, ensure_ascii=False),
                        }
                    )
                sess.pending = None

            sess.messages = _sanitize_tool_call_history(sess.messages)

            # DeepSeek R1 rule: clear reasoning_content on prior turns before starting a new user message
            for msg in sess.messages:
                if msg.get("role") == "assistant":
                    msg.pop("reasoning_content", None)

            normalized_media = agent_vision.normalize_attached_media(attached_media, inline_text=user_message)
            clean_prompt = user_message.strip()
            if not clean_prompt and normalized_media:
                has_img = any(m["kind"] == "image" for m in normalized_media)
                clean_prompt = (
                    "请查看并分析附带的图片内容"
                    if has_img
                    else f"请帮我把附带的 {len(normalized_media)} 个素材排入定时发帖日历"
                )
            if (
                not sess.title_custom
                and (sess.title == "新对话" or sess.title.lower() in _GENERIC_GREETINGS)
                and len(clean_prompt) >= 2
                and not clean_prompt.isdigit()
            ):
                derived = _clean_auto_title(clean_prompt)
                if derived and derived != "新对话":
                    sess.title = derived

            settings = db.get_settings({
                SETTING_MODE: "confirm_account",
                SETTING_INPUT_MODE: "auto",
                "agent_local_only": False,
            })
            eff_mode = mode if mode in AGENT_MODES else settings[SETTING_MODE]
            if eff_mode not in AGENT_MODES:
                eff_mode = "confirm_account"
            raw_in_mode = (input_mode or "").strip().lower()
            eff_input_mode = raw_in_mode if raw_in_mode in AGENT_INPUT_MODES else str(settings[SETTING_INPUT_MODE] or "auto")
            if eff_input_mode not in AGENT_INPUT_MODES:
                eff_input_mode = "auto"
            sess.input_mode = eff_input_mode
            resolved = resolve_model_target(model)
            local_only = bool(settings["agent_local_only"]) or os.environ.get("MOLTSKIN_AGENT_LOCAL_ONLY", "").strip() == "1"
            if local_only and not is_local_llm_url(str(resolved.get("base_url") or "")):
                yield _sse(
                    {
                        "type": "error",
                        "code": "LOCAL_ONLY_BLOCKED",
                        "message": "已开启「禁止上云」本地安全模式，当前模型接口为远程云端地址，已阻止发送数据。请切换至本地 Ollama / LM Studio 或关闭禁止上云开关。",
                    }
                )
                yield _sse({"type": "done", "awaiting_confirm": False})
                return
            eff_model = f"{resolved['provider']}::{resolved['model']}" if "::" in (model or "") else resolved["model"]
            api_key = resolved["api_key"]

            yield _sse(
                {
                    "type": "session",
                    "session_id": sess.session_id,
                    "title": sess.title,
                    "mode": eff_mode,
                    "input_mode": eff_input_mode,
                    "model": resolved["model"],
                    "provider": resolved["provider"],
                    "pinned_profile_ids": sess.pinned_profile_ids,
                }
            )

            if not api_key and fn_impl is stream_deepseek_completion:
                yield _sse(
                    {
                        "type": "error",
                        "code": "NO_API_KEY",
                        "message": f"尚未配置 {resolved['provider_name']} API Key，请点击右上角接口设置图标或前往「设置」填写。",
                    }
                )
                yield _sse({"type": "done"})
                return

            llm_user_content = clean_prompt
            if sess.attached_endpoints:
                ep_tags = "、".join(
                    f"「{ep.get('title') or ep.get('endpoint')}」(platform={ep.get('platform')!r}, action={ep.get('action')!r})"
                    for ep in sess.attached_endpoints[:8]
                    if ep.get("platform") and ep.get("action")
                )
                if ep_tags:
                    llm_user_content = (
                        f"[用户已从左侧拖入指定采集接口：{ep_tags}。"
                        f"用户说的「这个/它/帮我爬一下」即指上述接口，请直接调用 run_scrape 执行，不要说没收到附件或链接]\n"
                        f"{clean_prompt}"
                    )
            if normalized_media and not any(m["url"] in llm_user_content for m in normalized_media):
                media_lines = "\n".join(
                    f"- {m['filename']} ({m['kind']}): {m['url']}"
                    for m in normalized_media
                )
                llm_user_content = (
                    f"{llm_user_content}\n\n"
                    f"[用户附带的本地媒体附件（图片已随多模态输入传入模型；如需排入定时发帖，可将以下 URL 传入 schedule_calendar_post 的 media_urls）：\n"
                    f"{media_lines}\n]"
                )
            user_msg: dict[str, Any] = {"role": "user", "content": llm_user_content}
            if normalized_media:
                user_msg["attachments"] = normalized_media
            sess.messages.append(user_msg)
            user_ui_ev: dict[str, Any] = {
                "type": "user",
                "text": clean_prompt,
                "pinned": list(sess.pinned_profile_ids),
                "endpoints": list(sess.attached_endpoints),
                "ts": db.now(),
            }
            if normalized_media:
                user_ui_ev["media"] = normalized_media
            sess.ui_events.append(user_ui_ev)
            yield from self._drive_loop(
                sess,
                mode=eff_mode,
                model=eff_model,
                api_key=api_key,
                completion_fn=fn_impl,
                cancel_ev=turn_cancel,
            )

    def stream_confirmation(
        self,
        *,
        session_id: str,
        confirm_id: str,
        approved: bool,
        mode_override: str = "",
        input_mode_override: str = "",
        selected_profile_ids: list[str] | None = None,
        draft_overrides: dict[str, str] | None = None,
        trust_session: bool = False,
        autofill_overrides: dict[str, dict[str, Any]] | None = None,
        reject_note: str = "",
        completion_fn: Callable[..., Iterator[dict[str, Any]]] | None = None,
    ) -> Iterator[str]:
        fn_impl = completion_fn or _hook("stream_deepseek_completion", stream_deepseek_completion)
        sess = self.get_or_create_session(session_id)
        sess.cancel_event.set()
        with sess.turn_lock:
            turn_cancel = threading.Event()
            sess.cancel_event = turn_cancel
            sess.pause_event.clear()
            sess.paused_profile_id = ""
            sess.pause_reason = ""
            pending = sess.pending
            if pending is None or pending.confirm_id != confirm_id:
                yield _sse({"type": "error", "code": "CONFIRM_EXPIRED", "message": "该确认请求已过期或已处理"})
                yield _sse({"type": "done"})
                return

            sess.pending = None
            eff_mode = mode_override if mode_override in AGENT_MODES else pending.mode
            raw_in_ov = (input_mode_override or "").strip().lower()
            if raw_in_ov in AGENT_INPUT_MODES:
                sess.input_mode = raw_in_ov
            eff_model = pending.model
            resolved_cfm = resolve_model_target(eff_model)
            local_only = bool(db.get_setting("agent_local_only", False)) or os.environ.get("MOLTSKIN_AGENT_LOCAL_ONLY", "").strip() == "1"
            if local_only and not is_local_llm_url(str(resolved_cfm.get("base_url") or "")):
                yield _sse(
                    {
                        "type": "error",
                        "code": "LOCAL_ONLY_BLOCKED",
                        "message": "已开启「禁止上云」本地安全模式，当前模型接口为远程云端地址，已阻止继续发送数据。",
                    }
                )
                yield _sse({"type": "done", "awaiting_confirm": False})
                return
            api_key = resolved_cfm["api_key"]

            yield _sse({"type": "session", "session_id": sess.session_id, "title": sess.title, "mode": eff_mode, "model": eff_model})

            # Pre-scrape window picker: rewrite the pending run_scrape call with the user's choice, then run it
            if pending.confirm_kind == "scrape_window":
                lead_tc = pending.remaining_calls[0]
                lead_cid = str(lead_tc.get("id") or "call_0")
                chosen = [str(x).strip() for x in (selected_profile_ids or []) if str(x).strip()]
                if not approved or not chosen:
                    sess.messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": lead_tc["id"],
                            "content": json.dumps(
                                {"cancelled": True, "message": "用户取消了采集窗口选择，未执行采集。请询问用户是否换窗口或不再采集。"},
                                ensure_ascii=False,
                            ),
                        }
                    )
                    yield _sse({"type": "confirm_resolved", "confirm_id": confirm_id, "approved": False})
                    rest, approved_rest = pending.remaining_calls[1:], set()
                else:
                    pick = chosen[0]
                    fn = lead_tc.setdefault("function", {})
                    try:
                        raw = fn.get("arguments") or "{}"
                        call_args = json.loads(raw) if isinstance(raw, str) else dict(raw)
                    except Exception:  # noqa: BLE001
                        call_args = {}
                    if pick == "__new__":
                        call_args["new_window"] = True
                        win_name, is_ops = DEFAULT_SCRAPE_WINDOW_NAME, False
                    else:
                        brief = _hook("_profile_brief", _profile_brief)(pick)
                        win_name = str(brief["name"]) if brief else pick
                        is_ops = bool(brief and (brief["social_platform"] or brief["account_username"]))
                        call_args["profile"] = win_name
                        if is_ops:
                            call_args["allow_account_window"] = True  # the user picked this window explicitly
                    fn["arguments"] = json.dumps(call_args, ensure_ascii=False)
                    sess.scrape_window, sess.scrape_allow_ops = win_name, is_ops
                    yield _sse({"type": "confirm_resolved", "confirm_id": confirm_id, "approved": True, "selected_profile_ids": [pick]})
                    rest, approved_rest = pending.remaining_calls, {lead_cid}
                if rest:
                    paused = yield from self._execute_tool_batch(
                        sess, rest, mode=eff_mode, model=eff_model, approved_call_ids=approved_rest, cancel_ev=turn_cancel
                    )
                    if paused:
                        self._persist_session(sess)
                        yield _sse({"type": "done", "awaiting_confirm": True})
                        return
                yield from self._drive_loop(
                    sess, mode=eff_mode, model=eff_model, api_key=api_key, completion_fn=fn_impl, cancel_ev=turn_cancel
                )
                return

            # Special handling for Human Takeover Card (AI-requested or user-initiated pause)
            if pending.confirm_kind == "takeover":
                clean_note = (reject_note or "").strip()[:320]
                if not approved:
                    for tc in pending.remaining_calls:
                        sess.messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": tc["id"],
                                "content": json.dumps(
                                    {"cancelled": True, "human_completed": False, "message": clean_note or "用户中止了接管后的任务"},
                                    ensure_ascii=False,
                                ),
                            }
                        )
                    yield _sse({"type": "confirm_resolved", "confirm_id": confirm_id, "approved": False, "reject_note": clean_note})
                    self._persist_session(sess)
                    yield _sse({"type": "done", "awaiting_confirm": False})
                    return

                if pending.remaining_calls and str((pending.remaining_calls[0].get("function") or {}).get("name") or "") == "request_human_takeover":
                    lead_tc = pending.remaining_calls[0]
                    sess.messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": lead_tc["id"],
                            "content": json.dumps(
                                {
                                    "approved": True,
                                    "human_completed": True,
                                    "note": clean_note or "用户已完成人工操作并交还控制权，请先调用 snapshot_page 确认最新页面状态后继续。",
                                },
                                ensure_ascii=False,
                            ),
                        }
                    )
                    yield _sse({"type": "confirm_resolved", "confirm_id": confirm_id, "approved": True, "reject_note": clean_note})
                    rest_calls = pending.remaining_calls[1:]
                    if rest_calls:
                        paused = yield from self._execute_tool_batch(
                            sess, rest_calls, mode=eff_mode, model=eff_model, approved_call_ids=set(), cancel_ev=turn_cancel
                        )
                        if paused:
                            self._persist_session(sess)
                            yield _sse({"type": "done", "awaiting_confirm": True})
                            return
                else:
                    resume_txt = (
                        f"我已完成手动接管操作（补充说明：{clean_note}），现在交还控制权给你。请先调用 snapshot_page 确认页面最新状态，再继续完成之前的任务。"
                        if clean_note
                        else "我已完成手动接管操作，现在交还控制权给你。请先调用 snapshot_page 确认页面最新状态，再继续完成之前的任务。"
                    )
                    sess.messages.append({"role": "user", "content": resume_txt})
                    yield _sse({"type": "confirm_resolved", "confirm_id": confirm_id, "approved": True, "reject_note": clean_note})
                yield from self._drive_loop(
                    sess, mode=eff_mode, model=eff_model, api_key=api_key, completion_fn=fn_impl, cancel_ev=turn_cancel
                )
                return

            # Special handling for Interactive Account Picker Card (`ask_account_choice`)
            if pending.confirm_kind == "picker":
                lead_tc = pending.remaining_calls[0]
                chosen = [str(x).strip() for x in (selected_profile_ids or []) if str(x).strip()]
                if not approved or not chosen:
                    sess.messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": lead_tc["id"],
                            "content": json.dumps({"cancelled": True, "selected_profiles": []}, ensure_ascii=False),
                        }
                    )
                    yield _sse({"type": "confirm_resolved", "confirm_id": confirm_id, "approved": False})
                else:
                    sess.touched_profile_ids.update(chosen)
                    chosen_briefs = [_strip_dir(_hook("_profile_brief", _profile_brief)(pid)) for pid in chosen]
                    sess.messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": lead_tc["id"],
                            "content": json.dumps(
                                {"approved": True, "selected_profile_ids": chosen, "selected_profiles": chosen_briefs},
                                ensure_ascii=False,
                            ),
                        }
                    )
                    yield _sse(
                        {
                            "type": "confirm_resolved",
                            "confirm_id": confirm_id,
                            "approved": True,
                            "selected_profile_ids": chosen,
                        }
                    )
                if len(pending.remaining_calls) > 1:
                    paused = yield from self._execute_tool_batch(
                        sess,
                        pending.remaining_calls[1:],
                        mode=eff_mode,
                        model=eff_model,
                        approved_call_ids=set(),
                        cancel_ev=turn_cancel,
                    )
                    if paused:
                        self._persist_session(sess)
                        yield _sse({"type": "done", "awaiting_confirm": True})
                        return
                yield from self._drive_loop(
                    sess, mode=eff_mode, model=eff_model, api_key=api_key, completion_fn=fn_impl, cancel_ev=turn_cancel
                )
                return

            if not approved:
                clean_note = (reject_note or "").strip()[:320]
                cancel_msg = (
                    f"用户取消了此次操作并补充说明：{clean_note}"
                    if clean_note
                    else "用户取消了此次操作，请询问用户是否需要更换账号或修改内容"
                )
                for tc in pending.remaining_calls:
                    payload_obj: dict[str, Any] = {"approved": False, "message": cancel_msg}
                    if clean_note:
                        payload_obj["user_feedback"] = clean_note
                    sess.messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tc["id"],
                            "content": json.dumps(payload_obj, ensure_ascii=False),
                        }
                    )
                yield _sse({"type": "confirm_resolved", "confirm_id": confirm_id, "approved": False, "reject_note": clean_note})
                yield from self._drive_loop(
                    sess, mode=eff_mode, model=eff_model, api_key=api_key, completion_fn=fn_impl, cancel_ev=turn_cancel
                )
                return

            if draft_overrides:
                _apply_draft_overrides(pending.remaining_calls, draft_overrides)
            if autofill_overrides:
                _apply_autofill_overrides(pending.remaining_calls, autofill_overrides)

            calls_to_run = list(pending.remaining_calls)
            active_pids: set[str] = {
                str(p_obj["id"]) for p_obj in pending.profiles if p_obj and p_obj.get("id")
            }
            if selected_profile_ids is not None and len(pending.profiles) > 1:
                chosen_set = {str(x).strip() for x in selected_profile_ids if str(x).strip()}
                calls_to_run, skipped_msgs = _filter_calls_by_selected_profiles(calls_to_run, chosen_set)
                sess.messages.extend(skipped_msgs)
                active_pids = chosen_set

            for pid in active_pids:
                sess.approved_profiles_in_turn.add(pid)
                sess.touched_profile_ids.add(pid)
                if trust_session:
                    sess.approved_profiles_in_session.add(pid)

            if pending.confirm_kind == "publish":
                approved_cids = {
                    str(tc.get("id") or f"call_{i}")
                    for i, tc in enumerate(calls_to_run)
                }
            else:
                lead_cid = str(calls_to_run[0].get("id") or "call_0") if calls_to_run else ""
                approved_cids = {lead_cid} if lead_cid else set()

            yield _sse({
                "type": "confirm_resolved",
                "confirm_id": confirm_id,
                "approved": True,
                "trust_session": bool(trust_session),
            })

            if calls_to_run:
                paused = yield from self._execute_tool_batch(
                    sess,
                    calls_to_run,
                    mode=eff_mode,
                    model=eff_model,
                    approved_call_ids=approved_cids,
                    cancel_ev=turn_cancel,
                )
                if paused:
                    self._persist_session(sess)
                    yield _sse({"type": "done", "awaiting_confirm": True})
                    return

            yield from self._drive_loop(
                sess, mode=eff_mode, model=eff_model, api_key=api_key, completion_fn=fn_impl, cancel_ev=turn_cancel
            )
