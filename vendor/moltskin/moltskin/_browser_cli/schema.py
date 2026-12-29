"""Errors, constants, API schema, and publish-guard heuristics for ``moltskin-browser``."""

from __future__ import annotations

from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]
_PACKAGED_SKILL_DIR = Path(__file__).resolve().parents[1] / "_skills" / "moltskin-browser"
SKILL_SOURCE_DIR = (
    ROOT / "skills" / "moltskin-browser"
    if (ROOT / "skills" / "moltskin-browser" / "SKILL.md").is_file()
    else _PACKAGED_SKILL_DIR
)

_REF_RE = re.compile(r"^@e?(\d+)$")

_TRANSIENT_CODES = {
    "ELEMENT_NOT_FOUND",
    "ELEMENT_DETACHED",
    "ELEMENT_NOT_VISIBLE",
    "NODE_NOT_FOUND",
    "EXECUTION_CONTEXT_DESTROYED",
    "TARGET_BUSY",
    "TIMEOUT",
    "SNAPSHOT_UNAVAILABLE",
}

_TRANSIENT_HTTP_STATUSES = {408, 429, 502, 503, 504}


class BrowserCLIError(RuntimeError):
    """Structured error with transient vs. permanent classification."""

    def __init__(self, code: str, message: str, *, transient: bool = False):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.transient = transient


API_SCHEMA: dict[str, dict[str, str]] = {
    "profiles": {
        "use_default_browser(focus=False)": (
            "Select and launch the personal Default Main Browser ('个人浏览器'). Called automatically when --profile is omitted."
        ),
        "list_profiles(group='', tag='', running_only=False)": (
            "List isolated Moltskin panel profiles (id, serial_number, name, running, is_default_browser, group_id, group_name, tags, proxy_id, proxy_summary, kernel_version)."
        ),
        "create_profile(name, os_family='auto', kernel='', proxy='', proxy_id=None, group_id=None, tags=None, remark='', startup_urls=None, launch=True)": (
            "Explicitly create a new fingerprint profile in the control panel (and optionally launch & select it)."
        ),
        "use_profile(name_or_id, create=True, kernel='', proxy='', os_family='auto')": (
            "Select an existing panel profile (or auto-create if create=True) and launch it. Never touches built-in Agent state."
        ),
        "stop_profile(profile_id=None)": "Stop the active or specified profile.",
    },
    "tabs": {
        "list_tabs()": "List open tabs in the active profile.",
        "open_or_reuse_tab(url, wait=True, timeout=20.0)": (
            "Reuse an existing tab matching url/origin (or about:blank), or open a new tab, activate it, and navigate."
        ),
        "new_tab(url='about:blank')": "Open a new tab and make it active.",
        "use_tab(target_id)": "Switch active tab handle by target_id and restore its cached @N refs.",
        "activate_tab(target_id=None)": "Bring the tab active inside Chromium (without stealing OS window focus).",
        "close_tab(target_id=None)": "Close the active or specified tab.",
        "go_back(timeout=15.0) / go_forward(timeout=15.0) / reload(timeout=15.0)": "Navigate browser history or reload the active tab.",
    },
    "inspect": {
        "snapshot_text(max_elements=80, include_text=True, text_limit=2400, scope='all')": (
            "Compact page digest with persistent @1/@2/... refs (pierces open Shadow DOM & same-origin iframes; scope='all'|'viewport')."
        ),
        "js(expression, isolated=True, await_promise=True)": (
            "Evaluate JavaScript in the active tab (defaults to isolated world to avoid main-world probes)."
        ),
        "screenshot(path=None, full_page=False)": "Save PNG screenshot to disk and return the file path.",
        "capture_network_json(url, url_patterns, timeout=8.0, min_captures=1, max_captures=6)": (
            "Navigate and passively capture matching JSON XHR/Fetch responses without Runtime.enable."
        ),
        "cdp(method, params=None, browser_level=False)": (
            "Raw safe CDP escape hatch (enforces stealth policy: blocks Runtime/Debugger/Console.enable)."
        ),
    },
    "interact": {
        "click(target=None, x=None, y=None, button='left', click_count=1, humanize=None, speed=1.0, dialog=None, prompt_text='', retries=3)": (
            "Click @N, a locator, selector, or (x, y). Follows session input_mode (default 'auto': biometric on social/high-risk sites, fast on normal tasks) unless humanize=True/False/'fast'/'human'. "
            "Returns new tabs in popups. Pass dialog='accept'|'dismiss' for an expected dialog."
        ),
        "fill(target, value, clear=True, submit=False, humanize=None, speed=1.0, retries=3)": (
            "Fill input/textarea/select resolved via @N, loc=..., or selector (with post-fill verification & recovery)."
        ),
        "select_option(target, value, humanize=None, retries=3)": "Select a <select> option by value or visible label.",
        "upload(target, files)": "Upload one or more local file paths into an <input type='file'>.",
        "hover(target=None, x=None, y=None, humanize=None, speed=1.0, retries=2)": "Hover over element or (x, y) coordinates.",
        "move_mouse(x, y, humanize=None, speed=1.0)": "Move mouse cursor to viewport (x, y) coordinates.",
        "drag(source=None, target=None, source_x=None, source_y=None, target_x=None, target_y=None, humanize=None, speed=1.0)": (
            "Drag and drop between two selectors/@N refs or (x, y) coordinate pairs."
        ),
        "press(key, humanize=None, speed=1.0)": "Press keyboard key (e.g. 'Enter', 'Escape', 'Tab', 'Backspace').",
        "scroll(delta_y=600, delta_x=0, target=None, x=None, y=None, humanize=None, speed=1.0)": "Scroll the active page or a specific container.",
        "handle_dialog(accept=True, prompt_text='')": "Accept or dismiss an already-open JS alert/confirm/prompt dialog.",
        "wait_for_download(action, save_dir=None, timeout=30.0, humanize=None)": (
            "Configure download directory, invoke action (callable or target to click), wait for completion, and return {path, name, size}."
        ),
        "wait_for(selector=None, text=None, url_contains=None, state='visible', timeout=15.0)": (
            "Wait for a selector (visible, attached or hidden), page text or URL substring."
        ),
        "wait_for_human(reason='请完成人工验证', url_contains=None, selector=None, text=None, timeout=180.0)": (
            "Notify user to handle 2FA/login/CAPTCHA in the visible window and auto-resume once condition is met."
        ),
    },
    "social": {
        "get_totp(platform='')": "Generate the current 6-digit RFC 6238 2FA TOTP code for the active profile.",
        "autofill(submit=False, platform='', speed=1.15)": "Detect visible login/2FA inputs on the active page and human-type saved credentials.",
        "autofill_email_otp(submit=False, timeout_sec=12.0)": "Fetch and fill the latest email verification code bound to the active profile.",
        "autofill_sms_otp(submit=False, timeout_sec=10.0)": "Fetch and fill the latest SMS verification code bound to the active profile.",
        "paste_human(text, target=None, clear=False, submit=False, speed=1.2)": "Type text character-by-character with biometric cadence (no Ctrl+V paste event).",
        "warmup(preset='social_global', urls=None, dwell_seconds=2.0, scroll_rounds=2)": "Run Cookie Robot warm-up ('social_global', 'ecommerce_us', 'tech_creator', or custom urls).",
        "broadcast(action='navigate', profiles=None, url='', text='', texts_per_window=None, selector='', delta_y=500.0, clear=False, submit=False, speed=1.3)": "Synchronize an action ('navigate', 'paste_same', 'paste_unique', 'scroll') across multiple open windows.",
        "arrange_windows(layout='grid', profiles=None, columns=0)": "Tile or cascade open browser windows ('grid', 'horizontal', or 'cascade').",
        "stage_social_media(file_path)": "Ingest a local video/image into Moltskin's media vault and return its /api/v1/social-ops/media/... URL.",
        "schedule_social_post(title, content_body='', media_paths=None, media_urls=None, profile='', platform='TikTok', scheduled_at='', target_url='', jitter_minutes=12, slice_duration_min=10, swap_out_after=True, publish_mode='auto', run_now=False)": "Push a video/image post into the Social Calendar (optional run_now=True to execute immediately).",
        "fanout_social_post(title, profiles, content_body='', media_paths=None, media_urls=None, platform='', scheduled_at='', target_url='', stagger_minutes=15, jitter_minutes=12, auto_match_platform=True, slice_duration_min=10, swap_out_after=True, publish_mode='auto')": "Fan out one post across multiple windows with automatic staggered scheduling.",
        "batch_schedule_social_posts(items, profile='', platform='TikTok', start_at='', interval_minutes=720, jitter_minutes=12, swap_out_after=True, publish_mode='auto')": "Batch-schedule multiple posts with staggered intervals (auto-stages media_paths).",
        "list_social_calendar(month='', profile='', status='all')": "List scheduled or completed Social Calendar tasks.",
        "run_social_calendar_task(task_id)": "Immediately execute a scheduled Social Calendar task inside a managed time-slice.",
    },
    "util": {
        "log(*args)": "Print structured message to stdout.",
        "help(topic='')": "Print API reference (topics: profiles, tabs, inspect, interact, social, util).",
        "sleep(seconds)": "Pause briefly between steps.",
        "set_input_mode(mode)": "Set input mode: 'auto' (social/high-risk biometric, normal fast), 'fast', or 'human'.",
        "set_pace(enabled)": "Override randomized inter-action human pacing on/off.",
        "set_draft_only(enabled=True)": "Enable/disable hard publish safety lock (blocks clicking publish/send/checkout targets while allowing draft saves).",
    },
}


def format_api_help(topic: str = "") -> str:
    topic_norm = (topic or "").strip().lower()
    if topic_norm and topic_norm in API_SCHEMA:
        sections = {topic_norm: API_SCHEMA[topic_norm]}
    else:
        sections = API_SCHEMA
    lines = ["Moltskin Browser Batch API (stdin heredoc helpers):"]
    for sec, entries in sections.items():
        lines.append(f"\n[{sec}]")
        for sig, desc in entries.items():
            lines.append(f"  {sig}")
            lines.append(f"    {desc}")
    lines.append(
        "\nTarget locators: @1 (from snapshot_text), loc=css:..., loc=text:..., "
        "loc=role:button:Submit, loc=href:..., or raw CSS selector."
    )
    return "\n".join(lines)


_SERIAL_REF_RE = re.compile(r"^#(\d+)$")

_PERSONAL_BROWSER_ALIASES = frozenset(
    {
        "个人浏览器",
        "个人主浏览器",
        "主浏览器",
        "默认浏览器",
        "我的主浏览器",
        "personal browser",
        "default browser",
    }
)

_CLI_PUBLISH_HINT_RE = re.compile(
    r"(post|tweet|publish|submit|reply|send|share|confirm|delete|remove|"
    r"checkout|place\s*order|pay\s*now|"
    r"发布|发帖|推文|发送|提交|确认发布|删除|群发|投稿|立即投稿|发布笔记|发表|上架|下架|改价|支付|付款|确认支付|立即购买)",
    re.IGNORECASE,
)

_CLI_DRAFT_SAFE_RE = re.compile(
    r"(save\s*(?:as\s*|to\s*)?drafts?|draft\s*only|保存.{0,6}草稿|存.{0,4}草稿|提交草稿|暂存草稿|草稿箱)",
    re.IGNORECASE,
)


def _is_cli_publish_hint(text: str) -> bool:
    raw = (text or "").strip()
    if not raw or _CLI_DRAFT_SAFE_RE.search(raw):
        return False
    return bool(_CLI_PUBLISH_HINT_RE.search(raw))


