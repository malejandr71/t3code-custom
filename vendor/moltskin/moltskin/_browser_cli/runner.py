"""Heredoc script executor, JSON step runner, and desktop notifications."""

from __future__ import annotations

import shutil
import subprocess
import sys
import time
from typing import TYPE_CHECKING, Any

from moltskin.input_mode import InputMode, parse_request_input_mode

from .schema import BrowserCLIError

if TYPE_CHECKING:
    from .session_social import MoltskinBrowserSession

def run_script(code: str, session: MoltskinBrowserSession) -> dict[str, Any]:
    ns = session.build_namespace()
    compiled = compile(code, "<moltskin-browser>", "exec")
    exec(compiled, ns, ns)  # noqa: S102
    return ns


ALLOWED_BATCH_ACTIONS = frozenset(
    {
        "open_or_reuse_tab",
        "snapshot_text",
        "click",
        "fill",
        "select_option",
        "hover",
        "drag",
        "press",
        "scroll",
        "wait_for",
        "handle_dialog",
        "go_back",
        "go_forward",
        "reload",
        "use_tab",
        "sleep",
    }
)


def _step_input_override(step: dict[str, Any], default: InputMode) -> InputMode | None:
    if any(key in step and step[key] is not None for key in ("input_mode", "fast", "humanize")):
        return parse_request_input_mode(step, default=default)
    return None


def execute_steps(
    session: MoltskinBrowserSession,
    steps: list[dict[str, Any]],
    *,
    max_steps: int = 20,
    cancel_event: Any = None,
    return_on_error: bool = False,
) -> dict[str, Any]:
    """Execute a whitelisted list of structured browser steps (no exec/shell, safe for built-in Agent)."""
    if not isinstance(steps, list) or not steps:
        raise BrowserCLIError("INVALID_STEPS", "steps must be a non-empty list.", transient=False)
    if len(steps) > max_steps:
        raise BrowserCLIError("TOO_MANY_STEPS", f"At most {max_steps} steps per batch.", transient=False)

    results: list[dict[str, Any]] = []
    last_snapshot = ""

    for idx, step in enumerate(steps, start=1):
        if cancel_event is not None and getattr(cancel_event, "is_set", lambda: False)():
            if return_on_error:
                return {
                    "ok": False,
                    "cancelled": True,
                    "failed_step": idx,
                    "steps_executed": len(results),
                    "active_target_id": session.active_target_id,
                    "results": results,
                    "last_snapshot": last_snapshot,
                    "error": "Batch cancelled by user.",
                }
            raise BrowserCLIError("CANCELLED", "Batch cancelled by user.", transient=False)
        if not isinstance(step, dict):
            raise BrowserCLIError("INVALID_STEP", f"Step #{idx} must be an object.", transient=False)
        action = str(step.get("action") or "").strip().lower()
        if action not in ALLOWED_BATCH_ACTIONS:
            raise BrowserCLIError(
                "DISALLOWED_ACTION",
                f"Step #{idx} action '{action}' is not allowed. Allowed: {sorted(ALLOWED_BATCH_ACTIONS)}",
                transient=False,
            )

        try:
            if action == "open_or_reuse_tab":
                url = str(step.get("url") or "").strip()
                res = session.open_or_reuse_tab(
                    url,
                    wait=bool(step.get("wait", True)),
                    timeout=float(step.get("timeout", 20.0)),
                )
                results.append({"step": idx, "action": action, "url": res.get("url", url), "reused": bool(res.get("reused"))})
            elif action == "snapshot_text":
                snap = session.snapshot_text(
                    max_elements=int(step.get("max_elements", 80)),
                    include_text=bool(step.get("include_text", True)),
                    text_limit=int(step.get("text_limit", 2400)),
                    scope=str(step.get("scope") or "all"),
                )
                last_snapshot = snap
                results.append({"step": idx, "action": action, "chars": len(snap)})
            elif action == "click":
                target = str(step.get("target") or step.get("selector") or "").strip()
                step_mode = _step_input_override(step, session.input_mode)
                res = session.click(
                    target or None,
                    x=float(step["x"]) if step.get("x") is not None else None,
                    y=float(step["y"]) if step.get("y") is not None else None,
                    button=str(step.get("button") or "left"),
                    click_count=int(step.get("click_count", 1)),
                    humanize=step_mode,
                    speed=float(step.get("speed") or 1.0),
                    dialog=str(step["dialog"]) if step.get("dialog") else None,
                    prompt_text=str(step.get("prompt_text") or ""),
                )
                rec: dict[str, Any] = {
                    "step": idx,
                    "action": action,
                    "target": target,
                    "ok": True,
                    "selector": res.get("selector", ""),
                }
                if res.get("popups"):
                    rec["popups"] = res["popups"]
                    if step.get("switch_to_popup") and isinstance(res["popups"], list) and res["popups"][0].get("target_id"):
                        session.use_tab(str(res["popups"][0]["target_id"]))
                if res.get("dialogs"):
                    rec["dialogs"] = res["dialogs"]
                results.append(rec)
            elif action == "fill":
                target = str(step.get("target") or step.get("selector") or "").strip()
                val = str(step.get("value") if step.get("value") is not None else step.get("text") or "")
                step_mode = _step_input_override(step, session.input_mode)
                res = session.fill(
                    target,
                    val,
                    clear=bool(step.get("clear", True)),
                    submit=bool(step.get("submit", False)),
                    humanize=step_mode,
                    speed=float(step.get("speed") or 1.0),
                )
                results.append({"step": idx, "action": action, "target": target, "chars": len(val), "ok": True})
            elif action == "select_option":
                target = str(step.get("target") or step.get("selector") or "").strip()
                val = str(step.get("value") if step.get("value") is not None else step.get("text") or "")
                step_mode = _step_input_override(step, session.input_mode)
                session.select_option(target, val, humanize=step_mode)
                results.append({"step": idx, "action": action, "target": target, "value": val, "ok": True})
            elif action == "hover":
                target = str(step.get("target") or step.get("selector") or "").strip()
                step_mode = _step_input_override(step, session.input_mode)
                session.hover(
                    target or None,
                    x=float(step["x"]) if step.get("x") is not None else None,
                    y=float(step["y"]) if step.get("y") is not None else None,
                    humanize=step_mode,
                    speed=float(step.get("speed") or 1.0),
                )
                results.append({"step": idx, "action": action, "target": target, "ok": True})
            elif action == "drag":
                src = str(step.get("source") or step.get("source_selector") or "").strip()
                tgt = str(step.get("target") or step.get("target_selector") or "").strip()
                step_mode = _step_input_override(step, session.input_mode)
                session.drag(
                    src or None,
                    tgt or None,
                    source_x=float(step["source_x"]) if step.get("source_x") is not None else None,
                    source_y=float(step["source_y"]) if step.get("source_y") is not None else None,
                    target_x=float(step["target_x"]) if step.get("target_x") is not None else None,
                    target_y=float(step["target_y"]) if step.get("target_y") is not None else None,
                    humanize=step_mode,
                    speed=float(step.get("speed") or 1.0),
                )
                results.append({"step": idx, "action": action, "source": src, "target": tgt, "ok": True})
            elif action == "press":
                key = str(step.get("key") or "Enter")
                step_mode = _step_input_override(step, session.input_mode)
                session.press(key, humanize=step_mode, speed=float(step.get("speed") or 1.0))
                results.append({"step": idx, "action": action, "key": key, "ok": True})
            elif action == "scroll":
                dy = float(step.get("delta_y", 600))
                dx = float(step.get("delta_x", 0))
                target = str(step.get("target") or step.get("selector") or "").strip()
                step_mode = _step_input_override(step, session.input_mode)
                session.scroll(
                    delta_y=dy,
                    delta_x=dx,
                    target=target or None,
                    x=float(step["x"]) if step.get("x") is not None else None,
                    y=float(step["y"]) if step.get("y") is not None else None,
                    humanize=step_mode,
                    speed=float(step.get("speed") or 1.0),
                )
                results.append({"step": idx, "action": action, "delta_y": dy, "ok": True})
            elif action == "wait_for":
                res = session.wait_for(
                    selector=step.get("selector") or step.get("target"),
                    text=step.get("text"),
                    url_contains=step.get("url_contains"),
                    state=str(step.get("state") or "visible"),
                    timeout=float(step.get("timeout", 15.0)),
                )
                results.append({"step": idx, "action": action, "ok": True, "matched": res})
            elif action == "handle_dialog":
                res = session.handle_dialog(
                    accept=bool(step.get("accept", True)),
                    prompt_text=str(step.get("prompt_text") or ""),
                )
                results.append({"step": idx, "action": action, "ok": True, **res})
            elif action == "go_back":
                res = session.go_back()
                results.append({"step": idx, "action": action, "ok": True, "url": res.get("url", "")})
            elif action == "go_forward":
                res = session.go_forward()
                results.append({"step": idx, "action": action, "ok": True, "url": res.get("url", "")})
            elif action == "reload":
                res = session.reload()
                results.append({"step": idx, "action": action, "ok": True, "url": res.get("url", "")})
            elif action == "use_tab":
                tid = str(step.get("target_id") or "").strip()
                if tid:
                    session.use_tab(tid)
                results.append({"step": idx, "action": action, "ok": True, "target_id": session.active_target_id})
            elif action == "sleep":
                secs = max(0.0, min(5.0, float(step.get("seconds", 0.5))))
                time.sleep(secs)
                results.append({"step": idx, "action": action, "seconds": secs})
        except Exception as exc:  # noqa: BLE001
            if return_on_error:
                return {
                    "ok": False,
                    "failed_step": idx,
                    "failed_action": action,
                    "steps_executed": len(results),
                    "active_target_id": session.active_target_id,
                    "results": results,
                    "last_snapshot": last_snapshot,
                    "error": str(exc),
                }
            raise

    return {
        "ok": True,
        "steps_executed": len(results),
        "active_target_id": session.active_target_id,
        "results": results,
        "last_snapshot": last_snapshot,
    }


def _notify_desktop(title: str, message: str) -> None:
    try:
        if sys.platform == "darwin":
            # Pass title & message via argv so quotes/backslashes/newlines can never inject AppleScript.
            script = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run"
            subprocess.run(
                ["osascript", "-e", script, "--", str(title), str(message)],
                check=False,
                capture_output=True,
                timeout=2.0,
            )
        elif sys.platform.startswith("linux") and shutil.which("notify-send"):
            subprocess.run(
                ["notify-send", str(title), str(message)],
                check=False,
                capture_output=True,
                timeout=2.0,
            )
    except Exception:  # noqa: BLE001
        pass


