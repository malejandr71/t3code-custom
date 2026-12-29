"""Enterprise Own-Number SMS OTP Gateway (BYO Webhook / Intranet Modem Pool HTTP API / Twilio).

Designed strictly for legitimate user/company-owned SIM numbers (e.g. Android SmsForwarder,
iOS Shortcuts automation, intranet 4G/5G IP Modem Gateway HTTP APIs, or Twilio enterprise numbers).
Never bundles third-party disposable card-dealer platforms or raw serial hardware drivers.
"""

from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
import hmac
import json
import os
import re
import secrets
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

from . import db, email_otp, launcher
from .secret_store import decrypt, encrypt, is_encrypted

_SETTING_KEY = "sms_gateway_config"
_VALID_MODES = ("webhook", "custom_api", "twilio")

_PHONE_EXTRACT_RE = re.compile(r"\+?[0-9][0-9\-\s()]{5,18}[0-9]")
_SMS_EXTRA_CONTEXT_RE = re.compile(
    r"(分钟内有效|秒内有效|请勿泄露|切勿告知|打死不要告诉|valid\s+for|expires?\s+in|do\s+not\s+share|don't\s+share|^\s*【[^】]{1,20}】)",
    re.IGNORECASE,
)


def normalize_phone_digits(raw: str | None) -> str:
    """Strip all non-digits for canonical matching (e.g. '+1 (415) 555-0199' -> '14155550199')."""
    return re.sub(r"\D+", "", str(raw or ""))


def format_phone_e164(raw: str | None) -> str:
    s = str(raw or "").strip()
    digits = normalize_phone_digits(s)
    if not digits:
        return ""
    if s.startswith("+"):
        return f"+{digits}"
    if len(digits) == 11 and digits.startswith("1") and digits[1] in "3456789":
        # Common CN 11-digit mobile without prefix -> keep digits or +86 depending on caller
        return f"+86{digits}"
    return f"+{digits}"


def phones_match(bound_phone: str, msg_phone: str, *, allow_unaddressed: bool = True) -> bool:
    """Match bound profile phone against an incoming SMS recipient phone (handles country code prefixes)."""
    da = normalize_phone_digits(bound_phone)
    db_digits = normalize_phone_digits(msg_phone)
    if not da:
        return False
    if not db_digits:
        return allow_unaddressed
    if da == db_digits:
        return True
    shorter = min(len(da), len(db_digits))
    if shorter >= 8 and (da.endswith(db_digits) or db_digits.endswith(da)):
        return True
    return False


def _ensure_raw_config() -> dict[str, Any]:
    cfg = db.get_setting(_SETTING_KEY, None)
    if not isinstance(cfg, dict):
        cfg = {}
    changed = False
    if not cfg.get("webhook_secret"):
        cfg["webhook_secret"] = "smsk_" + secrets.token_hex(16)
        changed = True
    if cfg.get("mode") not in _VALID_MODES:
        cfg["mode"] = "webhook"
        changed = True
    for k, default in (
        ("api_url", ""),
        ("api_header", "Authorization"),
        ("api_token_enc", ""),
        ("twilio_sid", ""),
        ("twilio_token_enc", ""),
    ):
        if k not in cfg:
            cfg[k] = default
            changed = True
    if changed:
        db.set_setting(_SETTING_KEY, cfg)
    return cfg


def get_public_gateway_config(*, base_url: str = "http://127.0.0.1:8765") -> dict[str, Any]:
    cfg = _ensure_raw_config()
    sec = str(cfg.get("webhook_secret") or "")
    clean_base = (base_url or "http://127.0.0.1:8765").rstrip("/")
    return {
        "mode": cfg["mode"],
        "webhook_secret": sec,
        "webhook_url": f"{clean_base}/api/v1/sms-inbox/webhook?key={sec}",
        "api_url": str(cfg.get("api_url") or ""),
        "api_header": str(cfg.get("api_header") or "Authorization"),
        "has_api_token": bool(cfg.get("api_token_enc")),
        "twilio_sid": str(cfg.get("twilio_sid") or ""),
        "has_twilio_token": bool(cfg.get("twilio_token_enc")),
    }


def save_gateway_config(payload: dict[str, Any]) -> dict[str, Any]:
    cfg = _ensure_raw_config()
    if "mode" in payload:
        mode = str(payload.get("mode") or "webhook").strip().lower()
        if mode not in _VALID_MODES:
            raise ValueError(f"短信接入模式无效：{mode}")
        cfg["mode"] = mode

    if "api_url" in payload:
        url = str(payload.get("api_url") or "").strip()
        if url and not url.startswith(("http://", "https://")):
            raise ValueError("企业短信 API 地址必须以 http:// 或 https:// 开头")
        cfg["api_url"] = url

    if "api_header" in payload:
        hdr = str(payload.get("api_header") or "Authorization").strip() or "Authorization"
        if any(ch in hdr for ch in ("\r", "\n", ":")):
            raise ValueError("请求头名称包含非法字符")
        cfg["api_header"] = hdr

    if "api_token" in payload:
        raw_tok = str(payload.get("api_token") or "").strip()
        if payload.get("clear_api_token"):
            cfg["api_token_enc"] = ""
        elif raw_tok:
            cfg["api_token_enc"] = encrypt(raw_tok)

    if "twilio_sid" in payload:
        cfg["twilio_sid"] = str(payload.get("twilio_sid") or "").strip()

    if "twilio_token" in payload:
        raw_tw = str(payload.get("twilio_token") or "").strip()
        if payload.get("clear_twilio_token"):
            cfg["twilio_token_enc"] = ""
        elif raw_tw:
            cfg["twilio_token_enc"] = encrypt(raw_tw)

    db.set_setting(_SETTING_KEY, cfg)
    return get_public_gateway_config()


def rotate_webhook_secret(*, base_url: str = "http://127.0.0.1:8765") -> dict[str, Any]:
    cfg = _ensure_raw_config()
    cfg["webhook_secret"] = "smsk_" + secrets.token_hex(16)
    db.set_setting(_SETTING_KEY, cfg)
    return get_public_gateway_config(base_url=base_url)


def verify_webhook_secret_value(candidate: str | None) -> bool:
    cand = str(candidate or "").strip()
    if not cand:
        return False
    cfg = _ensure_raw_config()
    expected = str(cfg.get("webhook_secret") or "")
    if not expected:
        return False
    return hmac.compare_digest(cand.encode("utf-8"), expected.encode("utf-8"))


def _decrypt_optional(val: str | None) -> str:
    raw = str(val or "").strip()
    if not raw:
        return ""
    try:
        return decrypt(raw) if is_encrypted(raw) else raw
    except Exception:  # noqa: BLE001
        return ""


def extract_code_from_sms_text(
    body: str,
    *,
    sender: str = "",
    domain_hints: tuple[str, ...] = (),
    expected_len: int = 0,
) -> dict[str, Any] | None:
    """Extract a 4-8 digit verification code from an SMS body with brand/domain scoring."""
    text = str(body or "").strip()
    if not text:
        return None
    hit = email_otp.extract_otp_from_mail_items(
        [{"subject": "", "sender": sender, "body": text, "unread": True}],
        domain_hints=domain_hints,
        expected_len=expected_len,
    )
    if hit:
        return hit

    # Fallback for concise SMS templates without the word '验证码' (e.g. "【TikTok】482910，5分钟内有效")
    if _SMS_EXTRA_CONTEXT_RE.search(text):
        synthesized = f"验证码 {text}"
        return email_otp.extract_otp_from_mail_items(
            [{"subject": "", "sender": sender, "body": synthesized, "unread": True}],
            domain_hints=domain_hints,
            expected_len=expected_len,
        )
    return None


def _pick_first_str(data: dict[str, Any], keys: tuple[str, ...]) -> str:
    for k in keys:
        if k in data and data[k] is not None:
            v = str(data[k]).strip()
            if v:
                return v
    # Case-insensitive fallback
    lower_map = {str(k).lower(): v for k, v in data.items() if v is not None}
    for k in keys:
        v = str(lower_map.get(k.lower()) or "").strip()
        if v:
            return v
    return ""


def record_sms_message(
    *,
    phone: str,
    body: str,
    sender: str = "",
    code_override: str = "",
    source: str = "webhook",
    received_at: str = "",
) -> dict[str, Any]:
    clean_body = str(body or "").strip()
    if not clean_body:
        raise ValueError("短信内容不能为空")
    clean_phone = str(phone or "").strip()
    phone_norm = normalize_phone_digits(clean_phone)
    clean_sender = str(sender or "").strip()[:120]

    extracted = extract_code_from_sms_text(clean_body, sender=clean_sender)
    code = str(code_override or (extracted["code"] if extracted else "") or "").strip()
    ts = received_at or db.now()
    cutoff_dedup = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()

    with db.session() as conn:
        dup = conn.execute(
            "SELECT * FROM sms_inbox_messages WHERE phone_norm=? AND body=? AND received_at>=? "
            "ORDER BY received_at DESC LIMIT 1",
            (phone_norm, clean_body, cutoff_dedup),
        ).fetchone()
        if dup:
            return dict(dup)

        msg_id = f"sms_{os.urandom(6).hex()}"
        conn.execute(
            """
            INSERT INTO sms_inbox_messages(id, phone, phone_norm, sender, body, code, source, received_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (msg_id, clean_phone, phone_norm, clean_sender, clean_body[:1500], code, source, ts),
        )
        # Keep SQLite compact: prune older than 48h and cap at latest 250 messages
        cutoff_prune = (datetime.now(timezone.utc) - timedelta(hours=48)).isoformat()
        conn.execute("DELETE FROM sms_inbox_messages WHERE received_at < ?", (cutoff_prune,))
        conn.execute(
            "DELETE FROM sms_inbox_messages WHERE id NOT IN ("
            "SELECT id FROM sms_inbox_messages ORDER BY received_at DESC LIMIT 250)"
        )
        row = conn.execute("SELECT * FROM sms_inbox_messages WHERE id=?", (msg_id,)).fetchone()
    return dict(row) if row else {
        "id": msg_id,
        "phone": clean_phone,
        "phone_norm": phone_norm,
        "sender": clean_sender,
        "body": clean_body,
        "code": code,
        "source": source,
        "received_at": ts,
    }


def ingest_webhook_payload(payload: dict[str, Any], *, source: str = "webhook") -> dict[str, Any]:
    """Normalize payloads from SmsForwarder, iOS Shortcuts, GoIP/4G-5G Modem Boxes, and Twilio."""
    if not isinstance(payload, dict):
        raise ValueError("Webhook 数据格式无效")

    body = _pick_first_str(
        payload,
        ("body", "Body", "content", "msg", "message", "text", "sms", "sms_content", "smscontent"),
    )
    direct_code = _pick_first_str(payload, ("code", "otp", "verify_code"))
    if not body and direct_code:
        body = f"验证码：{direct_code}"
    if not body:
        raise ValueError("未找到短信正文（支持字段：content / body / text / msg / sms）")

    phone = _pick_first_str(
        payload,
        ("phone", "to", "To", "receiver", "recipient", "sim_phone", "mobile", "number", "dest", "target_phone"),
    )
    if not phone:
        sim_info = _pick_first_str(payload, ("sim_info", "sim", "slot", "card"))
        m = _PHONE_EXTRACT_RE.search(sim_info)
        if m:
            phone = m.group(0).strip()

    sender = _pick_first_str(payload, ("sender", "from", "From", "addr", "address", "org_addr", "source"))
    return record_sms_message(
        phone=phone,
        body=body,
        sender=sender,
        code_override=direct_code,
        source=source,
    )


def list_recent_messages(*, phone: str = "", limit: int = 20) -> list[dict[str, Any]]:
    cap = max(1, min(100, int(limit or 20)))
    with db.session() as conn:
        rows = conn.execute(
            "SELECT * FROM sms_inbox_messages ORDER BY received_at DESC LIMIT ?",
            (cap * 3 if phone else cap,),
        ).fetchall()
    items = [dict(r) for r in rows]
    if phone.strip():
        items = [m for m in items if phones_match(phone, m.get("phone") or "", allow_unaddressed=True)]
    return items[:cap]


def clear_messages(*, phone: str = "") -> int:
    with db.session() as conn:
        if phone.strip():
            norm = normalize_phone_digits(phone)
            deleted = conn.execute("DELETE FROM sms_inbox_messages WHERE phone_norm=?", (norm,)).rowcount
        else:
            deleted = conn.execute("DELETE FROM sms_inbox_messages").rowcount
    return int(deleted)


def _ingest_external_list(raw_items: list[Any], fallback_phone: str, source: str) -> int:
    count = 0
    for entry in raw_items[:25]:
        if isinstance(entry, str) and entry.strip():
            record_sms_message(phone=fallback_phone, body=entry.strip(), source=source)
            count += 1
        elif isinstance(entry, dict):
            if not any(k in entry for k in ("phone", "to", "To", "receiver", "recipient", "mobile", "number")):
                entry = {**entry, "phone": fallback_phone}
            try:
                ingest_webhook_payload(entry, source=source)
                count += 1
            except ValueError:
                continue
    return count


def pull_external_sms(phone: str, *, timeout_sec: float = 6.0) -> dict[str, Any]:
    """Pull latest SMS messages from user's configured enterprise HTTP API or Twilio account."""
    cfg = _ensure_raw_config()
    mode = cfg.get("mode") or "webhook"
    clean_phone = str(phone or "").strip()
    digits = normalize_phone_digits(clean_phone)
    e164 = format_phone_e164(clean_phone)

    if mode == "custom_api":
        tpl = str(cfg.get("api_url") or "").strip()
        if not tpl:
            raise ValueError("请先填写企业短信池 HTTP API 地址")
        if not tpl.startswith(("http://", "https://")):
            raise ValueError("企业短信 API 地址必须以 http:// 或 https:// 开头")
        url = (
            tpl.replace("{phone}", urllib.parse.quote(clean_phone, safe=""))
            .replace("{phone_digits}", urllib.parse.quote(digits, safe=""))
            .replace("{phone_e164}", urllib.parse.quote(e164, safe=""))
        )
        headers = {"Accept": "application/json, text/plain;q=0.9", "User-Agent": "Moltskin-SMS-Client/1.0"}
        tok = _decrypt_optional(cfg.get("api_token_enc"))
        hdr_name = str(cfg.get("api_header") or "Authorization").strip() or "Authorization"
        if tok:
            if hdr_name.lower() == "authorization" and " " not in tok:
                headers[hdr_name] = f"Bearer {tok}"
            else:
                headers[hdr_name] = tok
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=max(2.0, min(15.0, timeout_sec))) as resp:
                raw_text = resp.read(262_144).decode("utf-8", errors="replace").strip()
        except urllib.error.HTTPError as exc:
            raise RuntimeError(f"企业短信 API 返回 HTTP {exc.code}") from exc
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"连接企业短信 API 失败：{exc}") from exc

        ingested = 0
        if raw_text:
            try:
                parsed = json.loads(raw_text)
                if isinstance(parsed, list):
                    ingested = _ingest_external_list(parsed, clean_phone, "custom_api")
                elif isinstance(parsed, dict):
                    arr = None
                    for key in ("messages", "items", "list", "sms_list", "records", "data"):
                        if isinstance(parsed.get(key), list):
                            arr = parsed[key]
                            break
                    if arr is not None:
                        ingested = _ingest_external_list(arr, clean_phone, "custom_api")
                    elif isinstance(parsed.get("data"), dict):
                        ingested = _ingest_external_list([parsed["data"]], clean_phone, "custom_api")
                    else:
                        ingested = _ingest_external_list([parsed], clean_phone, "custom_api")
            except json.JSONDecodeError:
                record_sms_message(phone=clean_phone, body=raw_text, source="custom_api")
                ingested = 1
        return {"mode": "custom_api", "ingested": ingested}

    if mode == "twilio":
        sid = str(cfg.get("twilio_sid") or "").strip()
        tok = _decrypt_optional(cfg.get("twilio_token_enc"))
        if not sid or not tok:
            raise ValueError("请先配置完整的 Twilio Account SID 与 Auth Token")
        q = urllib.parse.urlencode({"To": e164, "PageSize": "10"}) if e164 else "PageSize=10"
        url = f"https://api.twilio.com/2010-04-01/Accounts/{urllib.parse.quote(sid, safe='')}/Messages.json?{q}"
        basic = base64.b64encode(f"{sid}:{tok}".encode("utf-8")).decode("ascii")
        req = urllib.request.Request(
            url,
            headers={"Authorization": f"Basic {basic}", "Accept": "application/json"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=max(2.0, min(15.0, timeout_sec))) as resp:
                parsed = json.loads(resp.read(262_144).decode("utf-8", errors="replace"))
        except urllib.error.HTTPError as exc:
            raise RuntimeError(f"Twilio API 返回 HTTP {exc.code}") from exc
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(f"连接 Twilio API 失败：{exc}") from exc
        msgs = parsed.get("messages") if isinstance(parsed, dict) else []
        ingested = _ingest_external_list(msgs if isinstance(msgs, list) else [], clean_phone, "twilio")
        return {"mode": "twilio", "ingested": ingested}

    return {"mode": "webhook", "ingested": 0}


def find_best_sms_otp(
    phone: str,
    *,
    domain_hints: tuple[str, ...] = (),
    expected_len: int = 0,
    max_age_sec: int = 900,
) -> dict[str, Any] | None:
    """Find highest-scoring recent SMS OTP matching `phone`, `domain_hints`, and `expected_len`."""
    cutoff = (datetime.now(timezone.utc) - timedelta(seconds=max(30, max_age_sec))).isoformat()
    with db.session() as conn:
        rows = conn.execute(
            "SELECT * FROM sms_inbox_messages WHERE received_at >= ? ORDER BY received_at DESC LIMIT 40",
            (cutoff,),
        ).fetchall()

    matched_rows = [
        dict(r)
        for r in rows
        if phones_match(phone, r["phone"] or "", allow_unaddressed=True)
    ]
    if not matched_rows:
        return None

    mail_like = [
        {
            "subject": "",
            "sender": r.get("sender") or "",
            "body": (
                r["body"]
                if email_otp._OTP_CONTEXT_RE.search(r["body"] or "")
                else (f"验证码 {r['body']}" if (_SMS_EXTRA_CONTEXT_RE.search(r["body"] or "") or r.get("code")) else r["body"])
            ),
            "unread": True,
            "_row": r,
        }
        for r in matched_rows
    ]
    hit = email_otp.extract_otp_from_mail_items(
        mail_like,
        domain_hints=domain_hints,
        expected_len=expected_len,
    )
    if hit:
        return hit

    # Direct stored code fallback
    for r in matched_rows:
        c = str(r.get("code") or "").strip()
        if c and (not expected_len or len(c) == expected_len):
            return {
                "code": c,
                "sender": str(r.get("sender") or ""),
                "subject": str(r.get("body") or "")[:80],
                "matched_domain": False,
                "score": 50,
            }
    return None


def autofill_sms_otp_for_profile(
    profile_id: str,
    *,
    target_id: str = "",
    submit: bool = False,
    timeout_sec: float = 10.0,
    fill_if_possible: bool = True,
    max_age_sec: int = 900,
) -> dict[str, Any]:
    """Read newest matching SMS OTP for `profile_id` and human-type it into the open window."""
    with db.session() as conn:
        prof = conn.execute("SELECT * FROM profiles WHERE id=?", (profile_id,)).fetchone()
        if prof is None:
            raise KeyError("环境不存在")
        sess = launcher._active_session(conn, profile_id)
        target_running = bool(sess and launcher._session_alive(sess))

    bound_phone = str(prof["sms_phone"] or "").strip()
    if not bound_phone:
        raise ValueError("该窗口尚未绑定接码手机号")

    pdir = str(launcher._chromium_directory(prof))
    det: dict[str, Any] = {"found": False, "target_id": target_id, "domain_hints": [], "expected_len": 0}
    if target_running:
        try:
            det = email_otp.detect_target_otp_field(pdir, target_id=target_id)
        except Exception:  # noqa: BLE001
            pass

    domain_hints = tuple(det.get("domain_hints") or ()) or email_otp.domain_hints_for_url(
        str(det.get("url") or ""), fallback_platform=str(prof["social_platform"] or "")
    )
    expected_len = int(det.get("expected_len") or 0)

    cfg = _ensure_raw_config()
    mode = cfg.get("mode") or "webhook"
    deadline = time.monotonic() + max(0.5, min(25.0, float(timeout_sec)))
    last_pull_err = ""
    hit: dict[str, Any] | None = None

    while True:
        if mode in ("custom_api", "twilio"):
            try:
                pull_external_sms(bound_phone, timeout_sec=4.5)
            except Exception as exc:  # noqa: BLE001
                last_pull_err = str(exc)

        hit = find_best_sms_otp(
            bound_phone,
            domain_hints=domain_hints,
            expected_len=expected_len,
            max_age_sec=max_age_sec,
        )
        if hit or time.monotonic() >= deadline:
            break
        time.sleep(1.5)

    if not hit:
        extra = f"（网关拉取提示：{last_pull_err}）" if last_pull_err else ""
        raise LookupError(f"暂未收到手机号 {bound_phone} 的有效短信验证码{extra}")

    filled = False
    if fill_if_possible and target_running:
        if not det.get("found"):
            try:
                det = email_otp.detect_target_otp_field(pdir, target_id=target_id)
            except Exception:  # noqa: BLE001
                pass
        if det.get("found"):
            filled = email_otp.fill_otp_into_target(pdir, det, hit["code"], submit=submit)

    return {
        "code": hit["code"],
        "sms_phone": bound_phone,
        "sender": hit.get("sender") or "",
        "matched_domain": bool(hit.get("matched_domain")),
        "filled": filled,
        "mode": mode,
    }
