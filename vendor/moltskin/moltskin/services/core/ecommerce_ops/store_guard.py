"""Upper-Layer Cross-Border E-Commerce Multi-Store Operations Suite (`domain='ecommerce'`).

Four core seller modules:
1. Store Anti-Association Iron Gate & Read-Only Patrol (`ecommerce_stores`):
   - Pre-flight launch blocker (`STORE_GUARD_NO_PROXY`, `STORE_GUARD_IP_DRIFT`, `STORE_GUARD_IP_CONFLICT`).
   - WebRTC & timezone/region alignment hygiene checks + daily orders, GMV, pending payout & ACOS tracking.
2. Core Listing Anti-Hijack & Competitor Intelligence (`ecommerce_listing_monitors`):
   - Tracks BuyBox price, co-seller count, BSR & rating via non-store buyer scout windows.
   - Generates Cease & Desist hijack warning letters + 1-click dispatches review pain-point jobs to Scraper Hub.
3. Unit Economics, FBA/Affiliate Commission & Break-Even ROAS Calculator (`ecommerce_profit_models`):
   - Multi-platform fee presets (Amazon FBA, TikTok Shop, Shopify, Temu, Shopee, Walmart), live FX conversion,
     net margin, ROI, break-even price, and break-even ad ROAS + persistent SKU evaluation table.
4. VOC Compliant After-Sales SLA & Creator Sample Seeding (`ecommerce_voc_tickets`, `ecommerce_affiliate_seeds`):
   - 24h buyer message SLA & 1–3★ negative review queue with ToS-compliant resolution templates (strictly blocking
     prohibited review-manipulation phrases).
   - TikTok Shop / DTC affiliate sample tracking from outreach -> shipped -> delivered -> posted -> GMV conversion.
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from .. import db, geoip, proxy_checker


from .constants import (
    get_seller_bookmarks,
    _ensure_store_columns,
    _ECOM_SLUG_BY_PLATFORM,
    _ECOM_URL_BY_PLATFORM,
    _new_id,
    _normalize_ecom_platform,
    _ECOM_SLUGS,
    _NON_ECOM_PRIMARY_SLUGS,
    _SOCIAL_NAME_PREFIXES,
)

# ---------------------------------------------------------------------------
# 1. Store Anti-Association Iron Gate & Read-Only Store Patrol
# ---------------------------------------------------------------------------

def audit_store_isolation(
    conn: sqlite3.Connection,
    profile_row: sqlite3.Row | dict[str, Any],
    proxy_row: sqlite3.Row | dict[str, Any] | None = None,
) -> tuple[str | None, str | None, list[str]]:
    """Audit anti-association safety for a store profile.

    Returns `(error_code, blocking_message, notes)`.
    When `store_guard_enabled == 1`, a non-None `error_code` blocks `launcher.launch()`.
    """
    prof = dict(profile_row)
    pid = prof["id"]
    guarded = bool(int(prof.get("store_guard_enabled") or 0))
    bound_ip = str(prof.get("bound_exit_ip") or "").strip()
    notes: list[str] = []

    if proxy_row is None and prof.get("proxy_id"):
        fetched = conn.execute("SELECT * FROM proxies WHERE id=?", (prof["proxy_id"],)).fetchone()
        proxy = dict(fetched) if fetched else None
    elif proxy_row is not None:
        proxy = dict(proxy_row)
    else:
        proxy = None

    store_row = conn.execute("SELECT platform, region FROM ecommerce_stores WHERE profile_id=?", (pid,)).fetchone()
    my_platform = _normalize_ecom_platform(
        store_row["platform"] if store_row else prof.get("social_platform"),
        prof.get("name") or "",
    )
    store_region = str(store_row["region"] or "US").upper() if store_row else ""

    if proxy is None:
        msg = "防关联保护拦截：该店铺尚未绑定代理 IP，已禁止用本机网络直接打开"
        notes.append("未绑定代理 IP（已禁止本机直连）")
        return ("STORE_GUARD_NO_PROXY" if guarded else None, msg if guarded else None, notes)

    cur_ip = str(proxy.get("exit_ip") or "").strip()
    if bound_ip:
        if not cur_ip:
            msg = f"防关联保护拦截：店铺已锁定固定 IP ({bound_ip})，当前代理尚未测速确认出口 IP"
            notes.append(f"代理尚未检测出口 IP ({bound_ip})")
            return ("STORE_GUARD_IP_DRIFT" if guarded else None, msg if guarded else None, notes)
        if cur_ip != bound_ip:
            msg = (
                f"防关联保护拦截：当前代理 IP ({cur_ip}) 与店铺锁定的固定 IP ({bound_ip}) 不一致，"
                "已阻止打开以防异地跳 IP 触发平台验证"
            )
            notes.append(f"出口 IP 漂移：当前 {cur_ip} ≠ 锁定 {bound_ip}")
            return ("STORE_GUARD_IP_DRIFT" if guarded else None, msg if guarded else None, notes)
        notes.append(f"白名单静态 IP 已对齐 ({bound_ip})")

    other_rows = conn.execute(
        """
        SELECT p.id, p.name, p.proxy_id, p.social_platform, p.store_guard_enabled,
               es.platform AS store_platform,
               px.host, px.port, px.username, px.exit_ip
          FROM profiles p
          LEFT JOIN ecommerce_stores es ON es.profile_id = p.id
          LEFT JOIN proxies px ON px.id = p.proxy_id
         WHERE p.id != ? AND p.proxy_id IS NOT NULL
        """,
        (pid,),
    ).fetchall()

    my_endpoint = (
        str(proxy.get("host") or "").strip().lower(),
        int(proxy.get("port") or 0),
        str(proxy.get("username") or "").strip(),
    )

    conflicts: list[str] = []
    for other in other_rows:
        other_plat = _normalize_ecom_platform(
            other["store_platform"] or other["social_platform"],
            other["name"] or "",
            default="",
        )
        same_platform = bool(other_plat and other_plat.lower() == my_platform.lower())
        other_is_store = bool(other["store_platform"]) or bool(int(other["store_guard_enabled"] or 0))
        if not (same_platform or other_is_store):
            continue

        same_proxy_id = other["proxy_id"] == prof.get("proxy_id")
        other_ip = str(other["exit_ip"] or "").strip()
        same_exit_ip = bool(cur_ip and other_ip and cur_ip == other_ip)
        other_endpoint = (
            str(other["host"] or "").strip().lower(),
            int(other["port"] or 0),
            str(other["username"] or "").strip(),
        )
        same_endpoint = bool(my_endpoint[0] and my_endpoint == other_endpoint)

        if same_proxy_id or same_exit_ip or same_endpoint:
            conflicts.append(other["name"])

    if conflicts:
        joined = "、".join(conflicts[:3])
        msg = f"防关联保护拦截：当前代理 IP 与店铺「{joined}」重复共用，禁止多店使用同一个 IP"
        notes.append(f"代理/出口 IP 与「{joined}」冲突")
        return ("STORE_GUARD_IP_CONFLICT" if guarded else None, msg if guarded else None, notes)

    # Non-blocking environment hygiene advisories (WebRTC & region-country alignment)
    webrtc = str(prof.get("webrtc_policy") or "standard")
    if webrtc == "standard":
        notes.append("建议开启 WebRTC 跟随代理 (proxy) 强化防泄漏")
    px_country = str(proxy.get("country") or "").upper()
    if store_region and px_country and store_region in ("US", "GB", "UK", "DE", "JP", "SG"):
        norm_reg = "GB" if store_region == "UK" else store_region
        if px_country != norm_reg:
            notes.append(f"站点区域 ({store_region}) 与代理国家 ({px_country}) 不一致")

    if not notes:
        notes.append(f"独享代理隔离正常 ({cur_ip or proxy.get('host', '已绑定')})")
    return (None, None, notes)


def check_pre_launch_store_guard(
    conn: sqlite3.Connection,
    profile_row: sqlite3.Row | dict[str, Any],
    proxy_row: sqlite3.Row | dict[str, Any] | None,
) -> None:
    """Enforce Pre-Flight Store Anti-Association Gate inside `launcher.launch()`."""
    from .. import launcher

    if int(profile_row["store_guard_enabled"] or 0) != 1:
        return
    code, msg, _notes = audit_store_isolation(conn, profile_row, proxy_row)
    if code and msg:
        raise launcher.LaunchError(code, msg, 409)


def _compute_store_health_status(
    *,
    has_ip_conflict: bool,
    score: float,
    unshipped_urgent: int,
    unread_tickets: int,
    low_stock_skus: int,
    negative_reviews_7d: int,
) -> str:
    if has_ip_conflict:
        return "ip_conflict"
    if unshipped_urgent > 0 or score < 70.0 or unread_tickets >= 5:
        return "urgent_action"
    if low_stock_skus > 0 or negative_reviews_7d > 0 or score < 85.0:
        return "risk_warning"
    return "healthy"




def ensure_discovered_stores() -> None:
    """Auto-register genuine e-commerce profiles and prune false-positive social windows."""
    with db.session() as conn:
        _ensure_store_columns(conn)
        # Remove previously auto-discovered rows whose primary platform or name is social/AI and not explicitly guarded
        stale_rows = conn.execute(
            """
            SELECT s.id, s.store_name, s.orders_today, s.gmv_today,
                   p.name AS profile_name, p.social_platform, p.store_guard_enabled,
                   g.name AS group_name
              FROM ecommerce_stores s
              JOIN profiles p ON p.id = s.profile_id
              LEFT JOIN groups g ON g.id = p.group_id
            """
        ).fetchall()
        for sr in stale_rows:
            if int(sr["store_guard_enabled"] or 0) == 1:
                continue
            if int(sr["orders_today"] or 0) > 0 or float(sr["gmv_today"] or 0.0) > 0:
                continue
            if str(sr["store_name"] or "") != str(sr["profile_name"] or ""):
                continue
            gname = str(sr["group_name"] or "")
            pname = str(sr["profile_name"] or "")
            if "电商" in gname or "店铺" in gname or "旗舰店" in pname or "Shop" in pname:
                continue
            tokens = [t.strip().lower() for t in str(sr["social_platform"] or "").split(",") if t.strip()]
            is_social_win = (tokens and tokens[0] in _NON_ECOM_PRIMARY_SLUGS) or pname.strip().lower().startswith(_SOCIAL_NAME_PREFIXES)
            if is_social_win:
                conn.execute("DELETE FROM ecommerce_stores WHERE id = ?", (sr["id"],))

        dismissed_pids = {
            str(r["target_id"])
            for r in conn.execute(
                "SELECT DISTINCT target_id FROM logs WHERE action='ecommerce.store_dismiss' AND target_id IS NOT NULL"
            ).fetchall()
        }
        candidates = conn.execute(
            """
            SELECT p.*, g.name AS group_name, px.country AS proxy_country, px.exit_ip
              FROM profiles p
              LEFT JOIN groups g ON g.id = p.group_id
              LEFT JOIN proxies px ON px.id = p.proxy_id
             WHERE p.id NOT IN (SELECT profile_id FROM ecommerce_stores)
            """
        ).fetchall()
        now_iso = db.now()
        for p in candidates:
            if str(p["id"]) in dismissed_pids:
                continue
            tokens = [t.strip().lower() for t in str(p["social_platform"] or "").split(",") if t.strip()]
            primary_tok = tokens[0] if tokens else ""
            gname = str(p["group_name"] or "")
            pname = str(p["name"] or "")
            if int(p["store_guard_enabled"] or 0) == 0 and pname.strip().lower().startswith(_SOCIAL_NAME_PREFIXES):
                continue
            is_ecom = (
                int(p["store_guard_enabled"] or 0) == 1
                or primary_tok in _ECOM_SLUGS
                or ("店铺" in gname or "电商" in gname or "旗舰店" in pname or "Shop" in pname)
            )
            if not is_ecom:
                continue
            plat = _normalize_ecom_platform(primary_tok or p["social_platform"], pname)
            startup_urls = json.loads(p["startup_urls"] or "[]")
            seller_url = startup_urls[0] if startup_urls else ""
            region = str(p["proxy_country"] or "US").upper()
            sid = _new_id("sto")
            conn.execute(
                """
                INSERT OR IGNORE INTO ecommerce_stores (
                  id, profile_id, platform, store_name, seller_url, region,
                  account_health_score, health_status, orders_today, gmv_today,
                  pending_payout, return_rate, acos,
                  unshipped_urgent, low_stock_skus, negative_reviews_7d, unread_tickets,
                  guard_notes, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 98.0, 'healthy', 0, 0.0, 0.0, 0.0, 0.0, 0, 0, 0, 0, '[]', ?, ?)
                """,
                (sid, p["id"], plat, pname, seller_url, region, now_iso, now_iso),
            )


def configure_store_guard(profile_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    enabled = 1 if payload.get("store_guard_enabled", True) else 0
    lock_current_ip = bool(payload.get("lock_current_ip", True))
    explicit_ip = payload.get("bound_exit_ip")

    with db.session() as conn:
        prof = conn.execute("SELECT * FROM profiles WHERE id=?", (profile_id,)).fetchone()
        if prof is None:
            raise KeyError("浏览器窗口不存在")
        proxy = (
            conn.execute("SELECT * FROM proxies WHERE id=?", (prof["proxy_id"],)).fetchone()
            if prof["proxy_id"]
            else None
        )
        if explicit_ip is not None:
            bound_ip = str(explicit_ip).strip()
        elif enabled and lock_current_ip:
            bound_ip = str(proxy["exit_ip"] or "").strip() if proxy else str(prof["bound_exit_ip"] or "").strip()
        elif not enabled:
            bound_ip = ""
        else:
            bound_ip = str(prof["bound_exit_ip"] or "").strip()

        now_iso = db.now()
        conn.execute(
            "UPDATE profiles SET store_guard_enabled=?, bound_exit_ip=?, updated_at=? WHERE id=?",
            (enabled, bound_ip, now_iso, profile_id),
        )
        updated_prof = conn.execute("SELECT * FROM profiles WHERE id=?", (profile_id,)).fetchone()
        code, _msg, notes = audit_store_isolation(conn, updated_prof, proxy)

        store = conn.execute("SELECT * FROM ecommerce_stores WHERE profile_id=?", (profile_id,)).fetchone()
        if store:
            new_health = _compute_store_health_status(
                has_ip_conflict=bool(code) or any("冲突" in n or "未绑定" in n or "漂移" in n for n in notes),
                score=float(store["account_health_score"] or 100.0),
                unshipped_urgent=int(store["unshipped_urgent"] or 0),
                unread_tickets=int(store["unread_tickets"] or 0),
                low_stock_skus=int(store["low_stock_skus"] or 0),
                negative_reviews_7d=int(store["negative_reviews_7d"] or 0),
            )
            conn.execute(
                "UPDATE ecommerce_stores SET health_status=?, guard_notes=?, updated_at=? WHERE profile_id=?",
                (new_health, json.dumps(notes, ensure_ascii=False), now_iso, profile_id),
            )

    db.log(
        "ecommerce.store_guard",
        profile_id,
        {"store_guard_enabled": bool(enabled), "bound_exit_ip": bound_ip},
    )
    return {
        "profile_id": profile_id,
        "store_guard_enabled": bool(enabled),
        "bound_exit_ip": bound_ip,
        "guard_notes": notes,
        "isolation_ok": code is None,
    }





def should_open_store_gate_by_id(profile_id: str) -> bool:
    """Return True if this profile is an e-commerce store with Pre-Flight Security Gate enabled."""
    try:
        with db.session() as conn:
            _ensure_store_columns(conn)
            row = conn.execute(
                "SELECT preflight_gate FROM ecommerce_stores WHERE profile_id=?",
                (profile_id,),
            ).fetchone()
            return bool(row and int(row["preflight_gate"] or 0) == 1)
    except Exception:  # noqa: BLE001
        return False


def build_workbench_store_gate_context(conn: sqlite3.Connection, profile_id: str) -> dict[str, Any] | None:
    """Return rich Store Security Gate metadata for `web/workbench.html`, or None if not a store."""
    try:
        _ensure_store_columns(conn)
        row = conn.execute(
            """
            SELECT s.*, p.store_guard_enabled, p.bound_exit_ip, p.webrtc_policy,
                   p.browser_language, p.browser_timezone,
                   px.exit_ip AS proxy_exit_ip, px.country AS proxy_country, px.timezone AS proxy_timezone
              FROM ecommerce_stores s
              JOIN profiles p ON p.id = s.profile_id
              LEFT JOIN proxies px ON px.id = p.proxy_id
             WHERE s.profile_id = ?
            """,
            (profile_id,),
        ).fetchone()
    except Exception:  # noqa: BLE001
        return None
    if row is None:
        return None
    plat = str(row["platform"] or "Amazon")
    slug = _ECOM_SLUG_BY_PLATFORM.get(plat.lower(), "amazon")
    default_url = _ECOM_URL_BY_PLATFORM.get(plat.lower(), "https://sellercentral.amazon.com/")
    seller_url = str(row["seller_url"] or "").strip() or default_url
    reg = str(row["region"] or row["proxy_country"] or "US").upper()
    exp_country = "GB" if reg == "UK" else reg
    return {
        "is_store_gate": True,
        "preflight_gate": bool(int(row["preflight_gate"] or 0)),
        "account_role": "master" if str(row["account_role"] or "sub") == "master" else "sub",
        "store_name": str(row["store_name"] or ""),
        "platform": plat,
        "platform_slug": slug,
        "region": reg,
        "expected_country": exp_country,
        "seller_url": seller_url,
        "store_guard_enabled": bool(row["store_guard_enabled"]),
        "bound_exit_ip": str(row["bound_exit_ip"] or row["proxy_exit_ip"] or ""),
        "webrtc_policy": str(row["webrtc_policy"] or "standard"),
        "browser_timezone": str(row["browser_timezone"] or ""),
        "browser_language": str(row["browser_language"] or ""),
        "seller_bookmarks": get_seller_bookmarks(plat, seller_url),
    }


def run_store_preflight(profile_id: str, *, align_environment: bool = True) -> dict[str, Any]:
    """Probe the store's dedicated proxy in real time, verify ASN/ISP purity, and audit 5 isolation gates."""
    ensure_discovered_stores()
    with db.session() as conn:
        _ensure_store_columns(conn)
        prof = conn.execute("SELECT * FROM profiles WHERE id=?", (profile_id,)).fetchone()
        if prof is None:
            raise KeyError("店铺浏览器窗口不存在")
        store = conn.execute("SELECT * FROM ecommerce_stores WHERE profile_id=?", (profile_id,)).fetchone()
        if store is None:
            raise KeyError("该窗口尚未纳管为跨境店铺")
        proxy = (
            conn.execute("SELECT * FROM proxies WHERE id=?", (prof["proxy_id"],)).fetchone()
            if prof["proxy_id"]
            else None
        )

    probe: dict[str, Any] = {}
    if proxy is not None:
        probe = proxy_checker.check_and_save(dict(proxy))

    now_iso = db.now()
    with db.session() as conn:
        _ensure_store_columns(conn)
        prof = conn.execute("SELECT * FROM profiles WHERE id=?", (profile_id,)).fetchone()
        store = conn.execute("SELECT * FROM ecommerce_stores WHERE profile_id=?", (profile_id,)).fetchone()
        proxy = (
            conn.execute("SELECT * FROM proxies WHERE id=?", (prof["proxy_id"],)).fetchone()
            if prof["proxy_id"]
            else None
        )

        # Optionally auto-align WebRTC + timezone/language + initial IP lock on successful probe
        if align_environment and proxy is not None and probe.get("status") in ("ok", "slow"):
            new_tz = str(probe.get("timezone") or proxy["timezone"] or prof["browser_timezone"] or "")
            new_lang = str(
                geoip.locale_for_country(probe.get("country") or proxy["country"], probe.get("locale"))
                or prof["browser_language"]
                or "en-US"
            )
            new_bound = str(prof["bound_exit_ip"] or "").strip()
            if int(prof["store_guard_enabled"] or 0) == 1 and not new_bound and probe.get("exit_ip"):
                new_bound = str(probe["exit_ip"]).strip()
            conn.execute(
                """
                UPDATE profiles
                   SET webrtc_policy = CASE WHEN webrtc_policy = 'standard' THEN 'proxy' ELSE webrtc_policy END,
                       browser_timezone = CASE WHEN ? != '' THEN ? ELSE browser_timezone END,
                       browser_language = CASE WHEN ? != '' THEN ? ELSE browser_language END,
                       bound_exit_ip = ?,
                       updated_at = ?
                 WHERE id = ?
                """,
                (new_tz, new_tz, new_lang, new_lang, new_bound, now_iso, profile_id),
            )
            prof = conn.execute("SELECT * FROM profiles WHERE id=?", (profile_id,)).fetchone()

        code, block_msg, notes = audit_store_isolation(conn, prof, proxy)
        exit_ip = str(probe.get("exit_ip") or (proxy["exit_ip"] if proxy else "") or "").strip()
        country = str(probe.get("country") or (proxy["country"] if proxy else "") or "").strip().upper()
        tz = str(probe.get("timezone") or (proxy["timezone"] if proxy else "") or "").strip()
        latency_ms = probe.get("latency_ms") if probe else (proxy["latency_ms"] if proxy else None)
        isp_org = str(probe.get("isp_org") or "").strip()
        ip_type = str(probe.get("ip_type") or "unknown")
        ip_type_label = str(probe.get("ip_type_label") or "待识别网络")

        checks: list[dict[str, str]] = []
        # 1. Proxy Connectivity
        if proxy is None:
            checks.append({"key": "proxy", "status": "block", "label": "代理连通与 IP", "detail": "尚未绑定代理 IP（默认禁止本机网络直连打开）"})
        elif probe.get("status") == "failed":
            checks.append({"key": "proxy", "status": "block", "label": "代理连通与 IP", "detail": f"代理连接失败：{probe.get('error') or '超时或无法连接'}"})
        else:
            ms_txt = f"{latency_ms} ms" if latency_ms is not None else "连通正常"
            checks.append({"key": "proxy", "status": "pass", "label": "代理连通与 IP", "detail": f"出口 {exit_ip}（{country or '未知地区'} · {ms_txt}）"})

        # 2. Same-Platform Shared IP Isolation
        shared_note = next((n for n in notes if "冲突" in n), "")
        if shared_note:
            checks.append({"key": "isolation", "status": "block", "label": "多店防撞 IP", "detail": shared_note})
        else:
            checks.append({"key": "isolation", "status": "pass", "label": "多店防撞 IP", "detail": f"当前 {store['platform']} 无其他店铺共用该代理或出口 IP"})

        # 3. Bound Exit IP Whitelist
        bound_ip = str(prof["bound_exit_ip"] or "").strip()
        if bound_ip and exit_ip and bound_ip != exit_ip:
            checks.append({"key": "whitelist", "status": "block", "label": "固定 IP 锁定", "detail": f"出口 IP 已变动（原锁定 {bound_ip} ≠ 当前 {exit_ip}）"})
        elif bound_ip:
            checks.append({"key": "whitelist", "status": "pass", "label": "固定 IP 锁定", "detail": f"出口与锁定的固定 IP {bound_ip} 完全一致"})
        else:
            checks.append({"key": "whitelist", "status": "warn", "label": "固定 IP 锁定", "detail": "尚未锁定固定出口 IP（建议开启锁定防止 IP 跳变）"})

        # 4. ASN / ISP Purity
        if proxy is None or probe.get("status") == "failed":
            checks.append({"key": "isp", "status": "warn", "label": "网络类型（宽带 / 机房）", "detail": "代理连通后自动识别家庭宽带 ISP 或云服务器机房 IP"})
        elif ip_type == "datacenter":
            checks.append({"key": "isp", "status": "warn", "label": "网络类型（宽带 / 机房）", "detail": f"{ip_type_label}（{isp_org}）· 高风控平台建议使用家庭/静态住宅宽带 IP"})
        elif isp_org:
            checks.append({"key": "isp", "status": "pass", "label": "网络类型（宽带 / 机房）", "detail": f"{ip_type_label}（{isp_org}）"})
        else:
            checks.append({"key": "isp", "status": "pass", "label": "网络类型（宽带 / 机房）", "detail": "代理通信正常（当前查询源未返回运营商名称）"})

        # 5. Timezone / Language / WebRTC Alignment
        webrtc_ok = str(prof["webrtc_policy"] or "standard") in ("proxy", "disabled")
        reg_code = "GB" if str(store["region"] or "US").upper() == "UK" else str(store["region"] or "US").upper()
        region_mismatch = bool(country and reg_code and country != reg_code)
        if not webrtc_ok:
            checks.append({"key": "env", "status": "warn", "label": "时区 · 语言 · WebRTC", "detail": "WebRTC 尚未锁代理，存在局域网真实 IP 泄露风险"})
        elif region_mismatch:
            checks.append({"key": "env", "status": "warn", "label": "时区 · 语言 · WebRTC", "detail": f"代理国家 ({country}) 与登记站点 ({store['region']}) 不一致，请确认是否为跨区运营"})
        else:
            checks.append({
                "key": "env",
                "status": "pass",
                "label": "时区 · 语言 · WebRTC",
                "detail": f"WebRTC 已锁代理 · 时区 {prof['browser_timezone'] or tz or '自动'} · 语言 {prof['browser_language'] or 'en-US'}",
            })

        if any(c["status"] == "block" for c in checks):
            verdict = "block"
        elif any(c["status"] == "warn" for c in checks):
            verdict = "warn"
        else:
            verdict = "pass"

        report = {
            "profile_id": profile_id,
            "store_name": store["store_name"],
            "platform": store["platform"],
            "platform_slug": _ECOM_SLUG_BY_PLATFORM.get(str(store["platform"] or "").lower(), "amazon"),
            "region": store["region"],
            "checked_at": now_iso,
            "verdict": verdict,
            "can_open": code is None and (proxy is not None or not bool(prof["store_guard_enabled"])),
            "blocking_alert": block_msg,
            "exit_ip": exit_ip,
            "country": country,
            "timezone": str(prof["browser_timezone"] or tz or ""),
            "latency_ms": latency_ms,
            "isp_org": isp_org,
            "ip_type": ip_type,
            "ip_type_label": ip_type_label,
            "checks": checks,
        }
        conn.execute(
            "UPDATE ecommerce_stores SET last_preflight=?, guard_notes=?, last_patrol_at=?, updated_at=? WHERE profile_id=?",
            (json.dumps(report, ensure_ascii=False), json.dumps(notes, ensure_ascii=False), now_iso, now_iso, profile_id),
        )
    db.log("ecommerce.preflight", profile_id, {"verdict": verdict, "exit_ip": exit_ip, "ip_type": ip_type})
    return report


def run_all_stores_preflight() -> dict[str, Any]:
    ensure_discovered_stores()
    with db.session() as conn:
        pids = [str(r["profile_id"]) for r in conn.execute("SELECT profile_id FROM ecommerce_stores ORDER BY created_at ASC").fetchall()]
    results = [run_store_preflight(pid, align_environment=True) for pid in pids]
    return {
        "checked_count": len(results),
        "pass_count": sum(1 for r in results if r["verdict"] == "pass"),
        "warn_count": sum(1 for r in results if r["verdict"] == "warn"),
        "block_count": sum(1 for r in results if r["verdict"] == "block"),
        "results": results,
    }

