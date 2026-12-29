"""Per-row field normalization, proxy/cookie/module/platform parsing, validation, and preview."""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import re
from typing import Any

from .. import (
    chromium_presets,
    config,
    cookies as cookie_store,
    db,
    default_browser,
    email_oauth,
    proxy_parser,
    proxy_settings,
    social_accounts,
)
from ..secret_store import decrypt
from .schema import (
    FIELD_SPECS,
    _CTRL_CHAR_RE,
    _MODULE_ALIASES,
    max_import_rows,
)
from .source_parsers import (
    _DIRECT_PROXY_TOKENS,
    _SOURCE_LABELS,
    _VENDOR_PROXY_SOFT_TOKENS,
    _parse_input_table_with_source,
    detect_import_source,
    guess_column_mapping,
    sanitize_mapping,
)


def _cell(row: list[str], mapping: dict[str, int | None], key: str) -> str:
    idx = mapping.get(key)
    if idx is None or idx < 0 or idx >= len(row):
        return ""
    return row[idx].strip()


def _parse_proxy_for_row(row: list[str], mapping: dict[str, int | None]) -> tuple[dict[str, Any] | None, str | None]:
    """Parse either single-column proxy string or 5-column split proxy fields."""
    single = _cell(row, mapping, "proxy")
    p_proto = _cell(row, mapping, "proxy_protocol")
    p_host = _cell(row, mapping, "proxy_host")
    p_port = _cell(row, mapping, "proxy_port")
    p_user = _cell(row, mapping, "proxy_username")
    p_pass = _cell(row, mapping, "proxy_password")

    if not any((single, p_host, p_port, p_user, p_pass)):
        return None, None

    proto = "http"
    host = ""
    port: int | None = None
    username = ""
    password = ""

    if single:
        # Handle explicit `direct` / `noproxy` / `无` / `直连` gracefully
        if single.lower() in _DIRECT_PROXY_TOKENS:
            return None, None
        try:
            parsed = proxy_parser.parse_proxy_text(single)
        except ValueError:
            return None, "代理格式无法识别（支持 socks5://user:pass@host:port 或 host:port:user:pass）"
        proto = str(parsed.get("protocol") or "http").lower()
        host = str(parsed.get("host") or "").strip()
        try:
            port = int(parsed.get("port") or 0)
        except (TypeError, ValueError):
            port = 0
        username = str(parsed.get("username") or "").strip()
        password = str(parsed.get("password") or "").strip()
    else:
        norm_p_proto = (p_proto or "").strip().lower()
        norm_p_host = (p_host or "").strip().lower()
        if norm_p_proto in _DIRECT_PROXY_TOKENS or norm_p_host in _DIRECT_PROXY_TOKENS:
            return None, None
        if not norm_p_host and (p_port in ("", "0")):
            return None, None
        if norm_p_proto in _VENDOR_PROXY_SOFT_TOKENS and not norm_p_host:
            return None, None
        # Split columns (also tolerates proxy_host containing host:port or full URL)
        if p_host and not p_port and ("://" in p_host or ":" in p_host):
            try:
                parsed = proxy_parser.parse_proxy_text(p_host)
            except ValueError:
                parsed = None
            if parsed:
                raw_proto = (p_proto or str(parsed.get("protocol") or "http")).strip().lower()
                proto = str(parsed.get("protocol") or "http").lower() if raw_proto in _VENDOR_PROXY_SOFT_TOKENS else raw_proto
                host = str(parsed.get("host") or "").strip()
                port = int(parsed.get("port") or 0)
                username = p_user or str(parsed.get("username") or "").strip()
                password = p_pass or str(parsed.get("password") or "").strip()
            else:
                host = p_host
        else:
            proto = norm_p_proto or "http"
            if proto in _VENDOR_PROXY_SOFT_TOKENS:
                proto = "socks5" if ("s5" in proto or "socks" in proto) else "http"
            host = p_host.strip()
            if p_port:
                if re.fullmatch(r"\d{1,5}", p_port):
                    port = int(p_port)
                else:
                    return None, f"代理端口无效：{p_port}"
            username = p_user
            password = p_pass

    if proto == "socks5h":
        proto = "socks5"
    if proto not in ("http", "https", "socks5"):
        return None, f"不支持的代理协议：{proto}（仅支持 http / https / socks5）"
    if not host or any(c.isspace() for c in host) or _CTRL_CHAR_RE.search(host):
        return None, "代理主机为空或包含非法字符"
    try:
        host = proxy_settings.normalize_host(host)
    except ValueError as exc:
        return None, f"代理主机无效（{host}）：{exc}"
    if port is None or not (1 <= port <= 65535):
        return None, f"代理端口必须是 1-65535 的整数（当前：{port or '空'}）"
    for val in (username, password):
        if val and _CTRL_CHAR_RE.search(val):
            return None, "代理账号或密码包含非法控制字符"
    if password and not username:
        return None, "填写代理密码时必须同时填写代理账号"
    if username and ":" in username and proto != "socks5":
        return None, "HTTP/HTTPS 代理用户名不能包含冒号"

    return {
        "protocol": proto,
        "host": host,
        "port": port,
        "username": username or None,
        "password": password or None,
        "name": f"{host}:{port}",
    }, None


def _proxy_dedup_key(px: dict[str, Any]) -> tuple[str, str, int, str, str]:
    return (
        str(px["protocol"]).lower(),
        str(px["host"]).strip().lower(),
        int(px["port"]),
        str(px.get("username") or "").strip(),
        str(px.get("password") or ""),
    )


def _parse_modules_cell(raw: str, default_modules: list[str] | None) -> tuple[str, list[str]]:
    tokens = [t.strip() for t in re.split(r"[,，;；|/]+", raw or "") if t.strip()]
    resolved: list[str] = []
    unknown: list[str] = []
    for tok in tokens:
        mapped = _MODULE_ALIASES.get(tok.lower()) or _MODULE_ALIASES.get(tok)
        if mapped:
            if mapped not in resolved:
                resolved.append(mapped)
        else:
            unknown.append(tok)
    if not resolved and default_modules:
        for m in default_modules:
            if m in db.PROFILE_MODULES and m not in resolved:
                resolved.append(m)
    formatted = db.format_profile_modules(resolved) if resolved else ""
    return formatted, unknown


_PLATFORM_PLACEHOLDER_TOKENS = frozenset({
    "other", "none", "null", "n/a", "-", "无", "其他", "其它",
})


def _parse_platform_cell(raw: str) -> tuple[str, list[str]]:
    """Return (canonical_social_platform, extra_tags_for_unknown_platforms)."""
    if not raw.strip():
        return "", []
    tokens = [t.strip() for t in re.split(r"[,，;；/]+", raw) if t.strip()]
    known: list[str] = []
    extra_tags: list[str] = []
    for tok in tokens:
        if tok.lower() in _PLATFORM_PLACEHOLDER_TOKENS:
            continue
        try:
            canon = social_accounts.parse_platforms(tok)
            for item in canon:
                if item not in known:
                    known.append(item)
        except ValueError:
            if tok not in extra_tags:
                extra_tags.append(tok)
    return ",".join(known), extra_tags


def _parse_startup_urls_cell(raw: str) -> tuple[list[str], str | None]:
    text = (raw or "").strip()
    if not text or text.lower() in ("[]", "none", "null", "无", "-"):
        return [], None
    parts: list[str] = []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                parts = [str(item).strip() for item in parsed if item is not None and str(item).strip()]
        except ValueError:
            parts = []
    if not parts:
        parts = [p.strip() for p in re.split(r"[\s,，;；|]+", text) if p.strip()]
    if not parts:
        return [], None
    normalized: list[str] = []
    for p in parts:
        if p.lower() in ("none", "null", "about:blank"):
            continue
        if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", p):
            p = "https://" + p
        normalized.append(p)
    if not normalized:
        return [], None
    try:
        validated = config.validate_startup_urls(normalized)
        return validated, None
    except ValueError as exc:
        return [], f"起始页网址无效：{exc}"


def _parse_tags_cell(raw: str) -> list[str]:
    text = (raw or "").strip()
    if not text or text.lower() in ("[]", "none", "null", "无", "-"):
        return []
    raw_items: list[str] = []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                raw_items = [str(item).strip() for item in parsed if item is not None and str(item).strip()]
        except ValueError:
            raw_items = []
    if not raw_items:
        raw_items = [t.strip() for t in re.split(r"[,，;；]+", text) if t.strip()]
    out: list[str] = []
    for clean in raw_items:
        if clean and clean not in out:
            out.append(clean[:40])
    return out[:20]


def _parse_resolution_cell(raw: str, os_family: str = "") -> tuple[str, str]:
    """Map AdsPower/CSV resolution (e.g. '1920_1080' or '1440x900') to (chromium_screen, browser_window_size)."""
    text = (raw or "").strip()
    if not text or text.lower() in ("default", "random", "none", "null", "0_0", "0x0", "默认", "随机", "-"):
        return "", ""
    if text in config.CHROMIUM_SCREEN_PRESETS:
        dim = text.split("x24@", 1)[0]
        win = dim if dim in config.CHROMIUM_BROWSER_WINDOW_SIZES else ""
        return text, win
    m = re.match(r"^(\d{3,4})\s*[xX*_×,]\s*(\d{3,4})(?:\s*x\s*24)?(?:\s*@\s*([0-9.]+))?$", text)
    if not m:
        return "", ""
    w_s, h_s, dpr_s = m.group(1), m.group(2), m.group(3)
    dim = f"{w_s}x{h_s}"
    win = dim if dim in config.CHROMIUM_BROWSER_WINDOW_SIZES else ""
    if dpr_s:
        exact = f"{dim}x24@{dpr_s}"
        if exact in config.CHROMIUM_SCREEN_PRESETS:
            return exact, win
    preferred_dprs = ("2", "1", "1.25", "1.5") if os_family == "macos" else ("1", "1.25", "1.5", "2")
    for dpr in preferred_dprs:
        cand = f"{dim}x24@{dpr}"
        if cand in config.CHROMIUM_SCREEN_PRESETS:
            return cand, win
    return "", win


@dataclass
class ParsedImportRow:
    row_num: int
    name: str = ""
    external_id: str = ""
    duplicate_external_id: bool = False
    social_platform: str = ""
    account_username: str = ""
    account_password: str = ""
    totp_secret: str = ""
    sms_phone: str = ""
    email_otp_address: str = ""
    email_password: str = ""
    email_oauth_refresh_token: str = ""
    email_oauth_client_id: str = ""
    email_recovery_address: str = ""
    email_oauth_tenant: str = ""
    has_email_oauth: bool = False
    proxy: dict[str, Any] | None = None
    proxy_action: str = "none"  # none | reuse | create
    proxy_ref_id: str = ""
    direct_ip_warning: bool = False
    group_name: str = ""
    group_id: str | None = None
    modules: str = ""
    startup_urls: list[str] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    remark: str = ""
    cookies: list[dict[str, Any]] = field(default_factory=list)
    os_family: str = ""
    chromium_screen: str = ""
    browser_window_size: str = ""
    user_agent: str = ""
    ignored_imported_ua: bool = False
    warnings: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    @property
    def status(self) -> str:
        if self.errors:
            return "error"
        if self.warnings:
            return "warning"
        return "ok"


def _parse_cookies_for_table_row(raw_cookies: str) -> tuple[list[dict[str, Any]], list[str], str | None]:
    """Parse cookies for a batch-import row, gracefully skipping CHIPS partitioned cookies if mixed in."""
    try:
        parsed_cookies, _ = cookie_store.parse_payload(raw_cookies)
        if not parsed_cookies:
            return [], ["Cookie 列内容为空，将跳过写入"], None
        return parsed_cookies, [], None
    except cookie_store.CookieImportError as exc:
        err_msg = str(exc)
        if "分区" in err_msg:
            try:
                raw_obj = json.loads(raw_cookies.lstrip("\ufeff"))
                if isinstance(raw_obj, str):
                    raw_obj = json.loads(raw_obj)
            except (ValueError, RecursionError):
                raw_obj = None
            if isinstance(raw_obj, dict):
                raw_obj = raw_obj.get("cookies") or raw_obj.get("cookie") or raw_obj.get("data")
            if isinstance(raw_obj, list):
                valid: list[dict[str, Any]] = []
                skipped_partitioned = 0
                for entry in raw_obj:
                    if not isinstance(entry, dict):
                        continue
                    try:
                        valid.append(cookie_store._normalize(entry))
                    except cookie_store.CookieImportError as item_exc:
                        if "分区" in str(item_exc):
                            skipped_partitioned += 1
                            continue
                        return [], [], f"Cookie 格式无效：{item_exc}"
                if valid and skipped_partitioned > 0:
                    return (
                        valid,
                        [f"已跳过 {skipped_partitioned} 条 CHIPS 分区 Cookie，其余 {len(valid)} 条正常导入"],
                        None,
                    )
        return [], [], f"Cookie 格式无效：{exc}"


def _analyze_rows(
    data_rows: list[list[str]],
    mapping: dict[str, int | None],
    *,
    had_header: bool,
    reuse_proxy: bool = True,
    default_platform: str = "",
    default_modules: list[str] | None = None,
    default_group_id: str | None = None,
    keep_imported_ua: bool = False,
) -> tuple[list[ParsedImportRow], dict[str, Any]]:
    with db.session() as conn:
        existing_names = {
            str(r["name"]).strip().lower()
            for r in conn.execute("SELECT name FROM profiles").fetchall()
        }
        existing_external_ids = {
            str(r["external_id"]).strip()
            for r in conn.execute("SELECT external_id FROM profiles WHERE external_id != ''").fetchall()
        }
        group_rows = conn.execute("SELECT id, name FROM groups").fetchall()
        groups_by_exact = {str(r["name"]).strip(): r["id"] for r in group_rows}
        groups_by_lower = {str(r["name"]).strip().lower(): (r["id"], str(r["name"]).strip()) for r in group_rows}
        default_group_name = ""
        if default_group_id:
            match_g = next((r for r in group_rows if r["id"] == default_group_id), None)
            if match_g is not None:
                default_group_name = str(match_g["name"]).strip()
            else:
                default_group_id = None

        existing_proxies: dict[tuple[str, str, int, str, str], str] = {}
        for pr in conn.execute("SELECT id, protocol, host, port, username, password FROM proxies").fetchall():
            pr_pwd = ""
            if pr["password"]:
                try:
                    pr_pwd = decrypt(pr["password"]) or ""
                except Exception:  # noqa: BLE001
                    pr_pwd = ""
            key = (
                str(pr["protocol"]).lower(),
                str(pr["host"]).strip().lower(),
                int(pr["port"]),
                str(pr["username"] or "").strip(),
                pr_pwd,
            )
            existing_proxies[key] = pr["id"]

        profile_limit = int(db.get_setting("profile_limit", 200) or 0)
        current_count = default_browser.count_user_profiles(conn)

    seen_names_in_batch: set[str] = set()
    seen_external_ids_in_batch: set[str] = set()
    seen_proxies_in_batch: set[tuple[str, str, int, str]] = set()
    seen_new_groups: set[str] = set()
    parsed_rows: list[ParsedImportRow] = []

    row_offset = 2 if had_header else 1
    for idx, row in enumerate(data_rows):
        row_num = idx + row_offset
        item = ParsedImportRow(row_num=row_num)

        raw_name = _cell(row, mapping, "name")
        raw_external_id = _cell(row, mapping, "external_id")[:128]
        raw_platform = _cell(row, mapping, "social_platform")
        raw_user = _cell(row, mapping, "account_username")
        raw_pass = _cell(row, mapping, "account_password")
        raw_totp = _cell(row, mapping, "totp_secret")
        raw_phone = _cell(row, mapping, "sms_phone")
        raw_email_otp = _cell(row, mapping, "email_otp_address")
        raw_email_pass = _cell(row, mapping, "email_password")
        raw_email_token = _cell(row, mapping, "email_oauth_refresh_token")
        raw_email_cid = _cell(row, mapping, "email_oauth_client_id")
        raw_email_rec = _cell(row, mapping, "email_recovery_address")
        raw_group = _cell(row, mapping, "group_name")
        raw_modules = _cell(row, mapping, "modules")
        raw_urls = _cell(row, mapping, "startup_urls")
        raw_tags = _cell(row, mapping, "tags")
        raw_remark = _cell(row, mapping, "remark")
        raw_cookies = _cell(row, mapping, "cookies")
        raw_os_family = _cell(row, mapping, "os_family")
        raw_resolution = _cell(row, mapping, "resolution")
        raw_user_agent = _cell(row, mapping, "user_agent")
        raw_proxy_ref = _cell(row, mapping, "proxy_ref_id")

        effective_platform_raw = raw_platform or (default_platform or "").strip()
        plat_canon, extra_plat_tags = _parse_platform_cell(effective_platform_raw)
        item.social_platform = plat_canon
        item.account_username = raw_user[:160]
        item.account_password = raw_pass[:512]
        item.remark = raw_remark
        item.os_family = chromium_presets.infer_os_family(raw_os_family)
        parsed_raw_ua = ""
        if raw_user_agent:
            try:
                parsed_raw_ua = config.validate_chromium_user_agent(raw_user_agent)
            except ValueError:
                if keep_imported_ua:
                    item.warnings.append("自定义 User-Agent 含非法字符，已忽略并改用自动指纹 UA")
        if not item.os_family and parsed_raw_ua:
            item.os_family = chromium_presets.infer_os_family(parsed_raw_ua)
        if parsed_raw_ua:
            if keep_imported_ua:
                item.user_agent = parsed_raw_ua
            else:
                item.ignored_imported_ua = True
        if raw_resolution:
            scr, win = _parse_resolution_cell(raw_resolution, item.os_family)
            item.chromium_screen = scr
            item.browser_window_size = win

        item.external_id = raw_external_id
        if item.external_id:
            if item.external_id in existing_external_ids:
                item.duplicate_external_id = True
                item.warnings.append(f"外部编号 {item.external_id} 已导入，提交时将幂等跳过（不会重复创建）")
            elif item.external_id in seen_external_ids_in_batch:
                item.duplicate_external_id = True
                item.warnings.append(f"表格内外部编号 {item.external_id} 重复，仅保留首次出现的行")
            else:
                seen_external_ids_in_batch.add(item.external_id)

        # Name auto-generation when omitted
        if raw_name:
            item.name = raw_name[:120]
        elif effective_platform_raw and raw_user:
            first_plat = plat_canon.split(",", 1)[0] if plat_canon else ""
            plat_display = (
                raw_platform.strip()
                if raw_platform.strip()
                else str((social_accounts.SOCIAL_PLATFORMS.get(first_plat) or {}).get("label") or effective_platform_raw.strip())
            )
            item.name = f"{plat_display} · {raw_user.strip()}"[:120]
        elif raw_user:
            item.name = raw_user.strip()[:120]
        elif raw_email_otp:
            item.name = raw_email_otp.strip()[:120]
        elif item.external_id:
            item.name = item.external_id[:120]
        else:
            item.name = f"导入窗口-{row_num}"

        low_name = item.name.lower()
        if not item.duplicate_external_id and (low_name in existing_names or low_name in seen_names_in_batch):
            item.warnings.append("窗口重名，导入时将自动追加编号后缀")
        if not item.duplicate_external_id:
            seen_names_in_batch.add(low_name)

        # TOTP validation
        if raw_totp:
            try:
                social_accounts.parse_totp_input(raw_totp)
                item.totp_secret = raw_totp
            except (ValueError, social_accounts.TOTPError) as exc:
                item.errors.append(f"2FA/TOTP 无效：{exc}")

        # Phone validation
        if raw_phone:
            clean_phone = re.sub(r"[\s\-()]+", "", raw_phone)
            if not re.fullmatch(r"\+?[0-9]{6,20}", clean_phone):
                item.errors.append(f"手机号格式无效：{raw_phone}")
            else:
                item.sms_phone = clean_phone

        # Bound OTP email / OAuth2 credentials
        if raw_email_token:
            try:
                norm_oauth = email_oauth.normalize_config(
                    {
                        "email": raw_email_otp,
                        "email_password": raw_email_pass,
                        "refresh_token": raw_email_token,
                        "client_id": raw_email_cid,
                        "recovery_email": raw_email_rec,
                    }
                )
            except ValueError as exc:
                item.errors.append(f"接码邮箱 OAuth2 无效：{exc}")
            else:
                item.email_otp_address = norm_oauth["email"]
                item.email_password = norm_oauth["email_password"]
                item.email_oauth_refresh_token = norm_oauth["refresh_token"]
                item.email_oauth_client_id = norm_oauth["client_id"]
                item.email_recovery_address = norm_oauth["recovery_email"]
                item.email_oauth_tenant = norm_oauth["tenant"]
                item.has_email_oauth = True
                if not norm_oauth["email"]:
                    item.warnings.append("未填接码邮箱地址，将直接按 OAuth2 令牌收信")
                if email_oauth.looks_like_stripped_ms_token(norm_oauth["refresh_token"]):
                    item.warnings.append("检测到该微软令牌不含 * 号，请确认是否从聊天框/Markdown 复制时被吞掉了星号")
        elif any((raw_email_otp, raw_email_pass, raw_email_cid, raw_email_rec)):
            if raw_email_otp and not email_oauth.looks_like_email(raw_email_otp):
                item.errors.append(f"接码邮箱地址格式无效：{raw_email_otp}")
            else:
                item.email_otp_address = raw_email_otp[:200]
            if raw_email_rec and not email_oauth.looks_like_email(raw_email_rec):
                item.warnings.append(f"备用邮箱格式无效，已忽略：{raw_email_rec}")
            else:
                item.email_recovery_address = raw_email_rec[:200]
            if raw_email_pass:
                item.email_password = raw_email_pass[:512]
            if raw_email_cid:
                item.warnings.append("仅填了邮箱 Client ID、缺少 Refresh Token，未启用 OAuth2 直连接码")
            elif item.email_otp_address and item.email_password:
                item.warnings.append("仅含邮箱账密、无 OAuth2 令牌，未启用免开窗直连接码（开启同步保险箱时将保存邮箱密码）")

        # Proxy parsing & dedup check
        px, px_err = _parse_proxy_for_row(row, mapping)
        if px_err:
            item.errors.append(px_err)
        elif px is not None:
            item.proxy = px
            pkey = _proxy_dedup_key(px)
            if reuse_proxy and (pkey in existing_proxies or pkey in seen_proxies_in_batch):
                item.proxy_action = "reuse"
            else:
                item.proxy_action = "create"
                seen_proxies_in_batch.add(pkey)
        elif raw_proxy_ref and raw_proxy_ref.lower() not in ("0", "none", "null", "false", "-", "无"):
            item.proxy_ref_id = raw_proxy_ref[:80]
            item.direct_ip_warning = True
            item.warnings.append(
                f"仅含原平台代理编号（proxyid={item.proxy_ref_id}），缺少主机与端口，导入后将变为系统直连；请导入后先重新绑定代理 IP 再打开窗口，避免暴露真实 IP"
            )

        # Group lookup / auto-create
        if raw_group:
            if raw_group in groups_by_exact:
                item.group_id = groups_by_exact[raw_group]
                item.group_name = raw_group
            elif raw_group.lower() in groups_by_lower:
                gid, gname = groups_by_lower[raw_group.lower()]
                item.group_id = gid
                item.group_name = gname
            else:
                item.group_name = raw_group[:80]
                if raw_group.lower() not in seen_new_groups:
                    seen_new_groups.add(raw_group.lower())
                item.warnings.append(f"将自动创建分组「{item.group_name}」")
        elif default_group_id:
            item.group_id = default_group_id
            item.group_name = default_group_name

        # Modules
        mod_str, unknown_mods = _parse_modules_cell(raw_modules, default_modules)
        item.modules = mod_str
        if unknown_mods:
            item.warnings.append(f"忽略未知模块：{', '.join(unknown_mods)}")

        # Startup URLs
        urls, url_err = _parse_startup_urls_cell(raw_urls)
        if url_err:
            item.errors.append(url_err)
        else:
            item.startup_urls = urls

        # Tags (plus unknown platform tokens)
        tags = _parse_tags_cell(raw_tags)
        for et in extra_plat_tags:
            if et not in tags:
                tags.append(et)
        item.tags = tags

        # Cookies
        if raw_cookies and raw_cookies.strip().lower() not in ("[]", "{}", "null", "none", "无"):
            parsed_cookies, cookie_warns, cookie_err = _parse_cookies_for_table_row(raw_cookies)
            if cookie_err:
                item.errors.append(cookie_err)
            else:
                item.cookies = parsed_cookies
                item.warnings.extend(cookie_warns)

        parsed_rows.append(item)

    valid_count = sum(1 for r in parsed_rows if not r.errors)
    duplicate_count = sum(1 for r in parsed_rows if not r.errors and r.duplicate_external_id)
    new_valid_count = max(0, valid_count - duplicate_count)
    remaining_capacity = max(0, profile_limit - current_count) if profile_limit > 0 else None
    meta = {
        "total_rows": len(parsed_rows),
        "valid_rows": valid_count,
        "new_rows": new_valid_count,
        "duplicate_rows": duplicate_count,
        "warning_rows": sum(1 for r in parsed_rows if r.status == "warning"),
        "error_rows": sum(1 for r in parsed_rows if r.status == "error"),
        "proxies_to_create": sum(1 for r in parsed_rows if not r.errors and not r.duplicate_external_id and r.proxy_action == "create"),
        "proxies_to_reuse": sum(1 for r in parsed_rows if not r.errors and not r.duplicate_external_id and r.proxy_action == "reuse"),
        "direct_proxy_warning_rows": sum(1 for r in parsed_rows if not r.errors and not r.duplicate_external_id and r.direct_ip_warning),
        "groups_to_create": len(seen_new_groups),
        "cookies_rows": sum(1 for r in parsed_rows if not r.errors and not r.duplicate_external_id and r.cookies),
        "ignored_ua_rows": sum(1 for r in parsed_rows if not r.errors and not r.duplicate_external_id and r.ignored_imported_ua),
        "email_oauth_rows": sum(1 for r in parsed_rows if not r.errors and not r.duplicate_external_id and r.has_email_oauth),
        "profile_limit": profile_limit,
        "current_profiles": current_count,
        "remaining_capacity": remaining_capacity,
        "exceeds_limit": remaining_capacity is not None and new_valid_count > remaining_capacity,
        "max_rows": max_import_rows(),
    }
    return parsed_rows, meta


def _mask_proxy_summary(px: dict[str, Any] | None) -> str:
    if not px:
        return ""
    auth = f"{px['username']}@" if px.get("username") else ""
    return f"{px['protocol']}://{auth}{px['host']}:{px['port']}"


def preview_table(
    *,
    filename: str = "",
    file_bytes: bytes | None = None,
    pasted_text: str = "",
    raw_mapping: dict[str, Any] | None = None,
    reuse_proxy: bool = True,
    default_platform: str = "",
    default_modules: list[str] | None = None,
    default_group_id: str | None = None,
    keep_imported_ua: bool = False,
) -> dict[str, Any]:
    headers, data_rows, had_header, source_hint = _parse_input_table_with_source(
        filename=filename,
        file_bytes=file_bytes,
        pasted_text=pasted_text,
    )
    detected_source = detect_import_source(headers, source_hint)
    auto_mapping = guess_column_mapping(headers, data_rows, had_header)
    mapping = sanitize_mapping(raw_mapping, len(headers), auto_mapping) if raw_mapping is not None else auto_mapping
    if detected_source["id"] == "generic" and not had_header and mapping.get("email_oauth_refresh_token") is not None:
        detected_source = {"id": "account_oauth_bundle", "label": _SOURCE_LABELS["account_oauth_bundle"]}

    parsed_rows, summary = _analyze_rows(
        data_rows,
        mapping,
        had_header=had_header,
        reuse_proxy=reuse_proxy,
        default_platform=default_platform,
        default_modules=default_modules,
        default_group_id=default_group_id,
        keep_imported_ua=keep_imported_ua,
    )

    # Mask secret-mapped column samples so raw passwords/keys don't leak back in column chips
    secret_col_indices = {
        idx
        for spec in FIELD_SPECS
        if spec["secret"] and (idx := mapping.get(spec["key"])) is not None
    }
    columns = []
    for idx, h in enumerate(headers):
        sample = next((r[idx] for r in data_rows if idx < len(r) and r[idx]), "")
        if idx in secret_col_indices and sample:
            sample = "••••••"
        elif len(sample) > 42:
            sample = sample[:42] + "…"
        columns.append({"index": idx, "header": h, "sample": sample})

    preview_rows = []
    for item in parsed_rows:
        preview_rows.append(
            {
                "row_num": item.row_num,
                "status": item.status,
                "warnings": item.warnings,
                "errors": item.errors,
                "name": item.name,
                "external_id": item.external_id,
                "duplicate_external_id": item.duplicate_external_id,
                "social_platform": item.social_platform,
                "account_username": item.account_username,
                "has_password": bool(item.account_password),
                "has_totp": bool(item.totp_secret),
                "sms_phone": item.sms_phone,
                "email_otp_address": item.email_otp_address,
                "has_email_password": bool(item.email_password),
                "has_email_oauth": item.has_email_oauth,
                "email_recovery_address": item.email_recovery_address,
                "proxy_summary": _mask_proxy_summary(item.proxy),
                "proxy_action": item.proxy_action,
                "proxy_ref_id": item.proxy_ref_id,
                "direct_ip_warning": item.direct_ip_warning,
                "group_name": item.group_name,
                "modules": [m for m in item.modules.split(",") if m],
                "startup_urls": item.startup_urls,
                "tags": item.tags,
                "remark": item.remark,
                "cookie_count": len(item.cookies),
                "os_family": item.os_family,
            }
        )

    return {
        "had_header": had_header,
        "detected_source": detected_source,
        "columns": columns,
        "fields": list(FIELD_SPECS),
        "mapping": mapping,
        "summary": summary,
        "rows": preview_rows,
    }

