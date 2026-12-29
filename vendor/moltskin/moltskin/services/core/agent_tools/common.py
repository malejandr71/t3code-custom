"""Shared Agent tool helpers: PII redaction, hook resolution, navigation guards, and previews."""

from __future__ import annotations

from pathlib import Path
import re
from typing import Any
from urllib.parse import urlparse

from .. import cdp, config, db, launcher
from ..agent_providers import AgentError, active_provider_base_url

_CARD_CANDIDATE_RE = re.compile(r"(?<!\d)(?:\d(?:[ -]?\d){12,18})(?!\d)")

_PII_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\b(?:sk|msk|ghp|gho|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{12,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b", re.I), "Bearer [REDACTED_SECRET]"),
    (re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"), "[REDACTED_EMAIL]"),
    (re.compile(r"(?<!\d)(?:\+\d{1,3}[\s.-]?(?:\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})|\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}|(?<![A-Za-z0-9_/-])1[3-9]\d{9})(?!\d)"), "[REDACTED_PHONE]"),
)


def _luhn_valid_card(raw: str) -> bool:
    digits = [int(ch) for ch in raw if ch.isdigit()]
    if not (13 <= len(digits) <= 19):
        return False
    # Payment networks (Amex 3, Visa 4, Mastercard 5/2, Discover/UnionPay 6) — avoids redacting Unix ms timestamps & tweet IDs (1...)
    if digits[0] not in (3, 4, 5, 6):
        return False
    total = 0
    for idx, d in enumerate(reversed(digits)):
        if idx % 2 == 1:
            d *= 2
            if d > 9:
                d -= 9
        total += d
    return (total % 10) == 0


def is_local_llm_url(base_url: str) -> bool:
    host = (urlparse((base_url or "").strip()).hostname or "").lower()
    return host in ("127.0.0.1", "localhost", "::1")


def redact_pii_text(text: str) -> str:
    out = text
    for pat, repl in _PII_PATTERNS:
        out = pat.sub(repl, out)
    out = _CARD_CANDIDATE_RE.sub(
        lambda m: "[REDACTED_CARD]" if _luhn_valid_card(m.group(0)) else m.group(0),
        out,
    )
    return out


def redact_pii_for_cloud_llm(obj: Any) -> Any:
    """Recursively redact sensitive PII/secrets from webpage snapshots before sending to remote LLMs."""
    if isinstance(obj, str):
        return redact_pii_text(obj)
    if isinstance(obj, list):
        return [redact_pii_for_cloud_llm(item) for item in obj]
    if isinstance(obj, dict):
        skip_keys = {"url", "href", "target_id", "ref", "selector", "tag", "role"}
        return {
            k: (v if k in skip_keys else redact_pii_for_cloud_llm(v))
            for k, v in obj.items()
        }
    return obj


def _is_cloud_llm_active() -> bool:
    try:
        return not is_local_llm_url(active_provider_base_url())
    except Exception:  # noqa: BLE001
        return True

def _hook(name: str, fallback: Any) -> Any:
    import sys

    mod = sys.modules.get("moltskin.services.core.agent")
    if mod is not None:
        val = getattr(mod, name, None)
        if val is not None:
            return val
    return fallback


_ALLOWED_NAV_SCHEMES = frozenset({"http", "https"})


def _validate_agent_navigation_url(raw_url: str) -> str:
    """Enforce http(s)-only navigation for Agent tools and block local-file / internal-browser / panel self-navigation."""
    url = str(raw_url or "").strip()
    if not url:
        raise AgentError("URL 不能为空")
    parsed = urlparse(url)
    scheme = (parsed.scheme or "").lower()
    if scheme not in _ALLOWED_NAV_SCHEMES:
        raise AgentError(f"安全拦截：Agent 仅允许访问 http/https 网页，已拒绝危险协议 `{scheme or 'unknown'}://`")
    host = (parsed.hostname or "").lower()
    port = parsed.port
    if host in ("127.0.0.1", "localhost", "::1") and port == config.PORT:
        raise AgentError("安全拦截：禁止 Agent 导航至 Moltskin 本地控制台接口")
    return url


def _extract_target_profile_ids(tool_name: str, args: dict[str, Any]) -> list[str]:
    pids: list[str] = []
    single = str(args.get("profile_id") or "").strip()
    if single:
        pids.append(single)
    for key in ("profile_ids", "candidate_profile_ids"):
        raw = args.get(key)
        if isinstance(raw, list):
            for x in raw:
                sx = str(x or "").strip()
                if sx and sx not in pids:
                    pids.append(sx)
    if tool_name == "batch_dispatch_windows" and isinstance(args.get("tasks"), list):
        for task in args["tasks"]:
            if isinstance(task, dict):
                sx = str(task.get("profile_id") or "").strip()
                if sx and sx not in pids:
                    pids.append(sx)
    if tool_name == "run_scrape":
        prof_ref = str(args.get("profile") or "").strip()
        if prof_ref:
            if prof_ref.startswith("pf_"):
                if prof_ref not in pids:
                    pids.append(prof_ref)
            else:
                try:
                    with db.session() as conn:
                        row = conn.execute("SELECT id FROM profiles WHERE name=?", (prof_ref,)).fetchone()
                    if row and row["id"] and row["id"] not in pids:
                        pids.append(str(row["id"]))
                except Exception:  # noqa: BLE001
                    pass
    return list(dict.fromkeys(pids))

_PUBLISH_HINT_RE = re.compile(
    r"(post|tweet|publish|submit|reply|send|share|confirm|delete|remove|"
    r"checkout|place\s*order|pay\s*now|"
    r"发布|发帖|推文|发送|提交|确认发布|删除|群发|投稿|立即投稿|发布笔记|发表|上架|下架|改价|支付|付款|确认支付|立即购买)",
    re.IGNORECASE,
)

_DRAFT_SAFE_HINT_RE = re.compile(
    r"(save\s*(?:as\s*|to\s*)?drafts?|draft\s*only|保存.{0,6}草稿|存.{0,4}草稿|提交草稿|暂存草稿|草稿箱)",
    re.IGNORECASE,
)


def is_publish_or_irreversible_hint(text: str) -> bool:
    """Return True when selector/label text denotes a publish or irreversible action (excluding draft saves)."""
    raw = (text or "").strip()
    if not raw or _DRAFT_SAFE_HINT_RE.search(raw):
        return False
    return bool(_PUBLISH_HINT_RE.search(raw))



def _running_profile_dir(profile_id: str) -> Path:
    launcher.reap_stale(profile_ids=[profile_id])
    with db.session() as conn:
        row = conn.execute(
            "SELECT id, name, status, user_data_dir FROM profiles WHERE id=?", (profile_id,)
        ).fetchone()
    if row is None:
        raise AgentError(f"窗口环境不存在：{profile_id}")
    if row["status"] != "running":
        raise AgentError(f"窗口「{row['name']}」尚未运行，请先打开窗口")
    return config.stored_profile_directory(row["id"], row["user_data_dir"])


def _capture_preview_jpeg(profile_id: str, *, target_id: str = "") -> str | None:
    try:
        pdir = _hook("_running_profile_dir", _running_profile_dir)(profile_id)
        shot = cdp.screenshot(pdir, target_id=target_id, image_format="jpeg", timeout=1.8)
        b64 = shot.get("data_base64")
        if b64:
            return f"data:image/jpeg;base64,{b64}"
    except Exception:  # noqa: BLE001
        return None
    return None

