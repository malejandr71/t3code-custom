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

import csv
from datetime import datetime, timedelta, timezone
import io
import sqlite3
from typing import Any

from .. import config, cookies as cookie_store, data_export, db, secret_store, social_accounts


from .constants import (
    get_seller_bookmarks,
    ECOM_CATALOG,
    _ECOM_SLUG_BY_PLATFORM,
    ECOM_PLATFORMS,
    PLATFORM_FEE_PRESETS,
    _PROHIBITED_VOC_PHRASES,
    _new_id,
    _normalize_ecom_platform,
)
from .economics import list_profit_models
from .listings import list_listing_monitors
from .store_guard import _compute_store_health_status, audit_store_isolation, ensure_discovered_stores
from .store_ops import _hydrate_store_row

# ---------------------------------------------------------------------------
# 4. VOC Compliant After-Sales Tickets & Creator Affiliate Seeding
# ---------------------------------------------------------------------------

def build_compliant_voc_reply(
    *,
    ticket_type: str,
    buyer_handle: str,
    order_or_asin: str,
    content: str,
) -> str:
    """Draft a warm, platform-compliant buyer resolution message (zero review-manipulation risk)."""
    buyer = (buyer_handle or "Customer").strip()
    ref = f" (Ref: {order_or_asin})" if order_or_asin else ""
    low = (content or "").lower()

    if ticket_type == "return_dispute" or any(k in low for k in ("broken", "defective", "dead", "damaged", "missing")):
        return (
            f"Hello {buyer}, thank you for contacting us{ref}. We sincerely apologize that your item arrived "
            "with an issue. We have authorized a hassle-free replacement unit or full refund — please reply "
            "with your preference and shipping confirmation, and we will dispatch it within 1 business day."
        )
    if ticket_type == "buyer_message":
        return (
            f"Hello {buyer}, thanks for reaching out{ref}! Here are the details regarding your inquiry. "
            "Please let us know if you need quick-start setup steps or compatibility assistance — our support "
            "team responds within 12 hours."
        )
    if ticket_type == "policy_warning":
        return (
            "Root-Cause & Corrective Action Plan (POA) Draft: 1) Identified root cause in listing/fulfillment documentation; "
            "2) Immediately audited affected inventory and updated compliance attributes; "
            "3) Implemented pre-shipment QC verification to prevent recurrence."
        )
    return (
        f"Hello {buyer}, we truly appreciate you sharing your experience{ref} and apologize that the product "
        "did not meet expectations. Our engineering support team would like to help troubleshoot or arrange a "
        "complimentary warranty replacement — please message us via official Order Support if we can assist."
    )


def validate_voc_reply_compliance(reply_text: str) -> None:
    """Block prohibited review-manipulation phrases that trigger Amazon/TikTok account suspension."""
    low = (reply_text or "").lower()
    for bad in _PROHIBITED_VOC_PHRASES:
        if bad in low:
            raise ValueError(
                f"平台合规红线拦截：回复草稿包含疑似诱导改评/删差评敏感词（{bad}），极易触发操纵评论封店，请使用纯净售后关怀措辞"
            )


def list_voc_tickets(status: str = "all") -> list[dict[str, Any]]:
    clauses = ["1=1"]
    params: list[Any] = []
    if status and status != "all":
        clauses.append("t.status = ?")
        params.append(status)
    where_sql = " AND ".join(clauses)
    with db.session() as conn:
        rows = conn.execute(
            f"""
            SELECT t.*, p.name AS profile_name
              FROM ecommerce_voc_tickets t
              LEFT JOIN profiles p ON p.id = t.profile_id
             WHERE {where_sql}
             ORDER BY
               CASE t.status WHEN 'pending' THEN 0 WHEN 'replied' THEN 1 ELSE 2 END,
               CASE t.severity WHEN 'urgent_sla' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
               t.created_at DESC
            """,
            tuple(params),
        ).fetchall()
    return [dict(r) for r in rows]


def create_voc_ticket(payload: dict[str, Any]) -> dict[str, Any]:
    content = str(payload.get("content") or "").strip()
    if not content:
        raise ValueError("请填写客诉、买家站内信或差评内容")
    ticket_type = str(payload.get("ticket_type") or "negative_review").strip()
    if ticket_type not in ("negative_review", "buyer_message", "return_dispute", "policy_warning"):
        ticket_type = "negative_review"

    rating = max(1, min(5, int(payload.get("rating") or (5 if ticket_type == "buyer_message" else 1))))
    severity = str(payload.get("severity") or "").strip()
    if severity not in ("urgent_sla", "high", "normal"):
        severity = "urgent_sla" if ticket_type in ("buyer_message", "return_dispute", "policy_warning") else ("high" if rating <= 2 else "normal")

    profile_id = str(payload.get("profile_id") or "").strip() or None
    store_name = str(payload.get("store_name") or "").strip()
    platform = _normalize_ecom_platform(payload.get("platform") or "Amazon", store_name)

    with db.session() as conn:
        if profile_id and not store_name:
            srow = conn.execute("SELECT store_name, platform FROM ecommerce_stores WHERE profile_id=?", (profile_id,)).fetchone()
            if srow:
                store_name = srow["store_name"]
                platform = srow["platform"]

        buyer_handle = str(payload.get("buyer_handle") or "Buyer").strip()
        order_or_asin = str(payload.get("order_or_asin") or "").strip()
        custom_reply = str(payload.get("compliant_reply") or "").strip()
        if custom_reply:
            validate_voc_reply_compliance(custom_reply)
            reply = custom_reply
        else:
            reply = build_compliant_voc_reply(
                ticket_type=ticket_type,
                buyer_handle=buyer_handle,
                order_or_asin=order_or_asin,
                content=content,
            )

        now_dt = datetime.now(timezone.utc)
        now_iso = now_dt.isoformat()
        sla_due = (now_dt + timedelta(hours=24)).isoformat() if severity == "urgent_sla" else None
        tid = _new_id("voc")
        conn.execute(
            """
            INSERT INTO ecommerce_voc_tickets (
              id, profile_id, store_name, platform, ticket_type, severity,
              order_or_asin, buyer_handle, rating, content, compliant_reply,
              sla_due_at, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
            """,
            (
                tid, profile_id, store_name or platform, platform, ticket_type, severity,
                order_or_asin, buyer_handle, rating, content, reply, sla_due, now_iso, now_iso,
            ),
        )
        row = conn.execute(
            "SELECT t.*, p.name AS profile_name FROM ecommerce_voc_tickets t "
            "LEFT JOIN profiles p ON p.id = t.profile_id WHERE t.id=?",
            (tid,),
        ).fetchone()
    return dict(row)


def update_voc_ticket(ticket_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    with db.session() as conn:
        cur = conn.execute("SELECT * FROM ecommerce_voc_tickets WHERE id=?", (ticket_id,)).fetchone()
        if cur is None:
            raise KeyError("售后工单不存在")
        status = str(payload.get("status") or cur["status"]).strip()
        if status not in ("pending", "replied", "resolved"):
            raise ValueError("无效的工单状态")
        reply = str(payload["compliant_reply"]).strip() if "compliant_reply" in payload else str(cur["compliant_reply"])
        validate_voc_reply_compliance(reply)
        conn.execute(
            "UPDATE ecommerce_voc_tickets SET status=?, compliant_reply=?, updated_at=? WHERE id=?",
            (status, reply, db.now(), ticket_id),
        )
        row = conn.execute(
            "SELECT t.*, p.name AS profile_name FROM ecommerce_voc_tickets t "
            "LEFT JOIN profiles p ON p.id = t.profile_id WHERE t.id=?",
            (ticket_id,),
        ).fetchone()
    return dict(row)


def delete_voc_ticket(ticket_id: str) -> bool:
    with db.session() as conn:
        deleted = conn.execute("DELETE FROM ecommerce_voc_tickets WHERE id=?", (ticket_id,)).rowcount
    return bool(deleted)


def list_affiliate_seeds(stage: str = "all") -> list[dict[str, Any]]:
    clauses = ["1=1"]
    params: list[Any] = []
    if stage and stage != "all":
        clauses.append("a.stage = ?")
        params.append(stage)
    where_sql = " AND ".join(clauses)
    with db.session() as conn:
        rows = conn.execute(
            f"""
            SELECT a.*, p.name AS store_profile_name
              FROM ecommerce_affiliate_seeds a
              LEFT JOIN profiles p ON p.id = a.store_profile_id
             WHERE {where_sql}
             ORDER BY a.gmv_driven DESC, a.updated_at DESC
            """,
            tuple(params),
        ).fetchall()
    return [dict(r) for r in rows]


def create_affiliate_seed(payload: dict[str, Any]) -> dict[str, Any]:
    creator = str(payload.get("creator_handle") or "").strip()
    sku = str(payload.get("product_sku") or "").strip()
    if not creator or not sku:
        raise ValueError("请填写带货达人账号与寄样商品名称/SKU")
    if not creator.startswith("@"):
        creator = "@" + creator
    stage = str(payload.get("stage") or "outreach").strip()
    if stage not in ("outreach", "shipped", "delivered", "posted", "converting"):
        stage = "outreach"

    store_pid = str(payload.get("store_profile_id") or "").strip() or None
    platform = _normalize_ecom_platform(payload.get("platform") or "TikTok Shop", sku)
    aid = _new_id("aff")
    now_iso = db.now()
    with db.session() as conn:
        conn.execute(
            """
            INSERT INTO ecommerce_affiliate_seeds (
              id, store_profile_id, platform, creator_handle, product_sku,
              commission_pct, sample_tracking_no, stage, video_url,
              orders_driven, gmv_driven, notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                aid,
                store_pid,
                platform,
                creator[:80],
                sku[:120],
                max(0.0, min(80.0, float(payload.get("commission_pct") if payload.get("commission_pct") is not None else 15.0))),
                str(payload.get("sample_tracking_no") or "").strip(),
                stage,
                str(payload.get("video_url") or "").strip(),
                max(0, int(payload.get("orders_driven") or 0)),
                max(0.0, float(payload.get("gmv_driven") or 0.0)),
                str(payload.get("notes") or "").strip(),
                now_iso,
                now_iso,
            ),
        )
        row = conn.execute(
            "SELECT a.*, p.name AS store_profile_name FROM ecommerce_affiliate_seeds a "
            "LEFT JOIN profiles p ON p.id = a.store_profile_id WHERE a.id=?",
            (aid,),
        ).fetchone()
    return dict(row)


def update_affiliate_seed(seed_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    with db.session() as conn:
        cur = conn.execute("SELECT * FROM ecommerce_affiliate_seeds WHERE id=?", (seed_id,)).fetchone()
        if cur is None:
            raise KeyError("达人寄样记录不存在")
        stage = str(payload.get("stage") or cur["stage"]).strip()
        if stage not in ("outreach", "shipped", "delivered", "posted", "converting"):
            raise ValueError("无效的寄样履约阶段")
        tracking = str(payload["sample_tracking_no"]).strip() if "sample_tracking_no" in payload else str(cur["sample_tracking_no"])
        orders = int(payload["orders_driven"]) if payload.get("orders_driven") is not None else int(cur["orders_driven"])
        gmv = float(payload["gmv_driven"]) if payload.get("gmv_driven") is not None else float(cur["gmv_driven"])
        conn.execute(
            """
            UPDATE ecommerce_affiliate_seeds
               SET stage=?, sample_tracking_no=?, orders_driven=?, gmv_driven=?, updated_at=?
             WHERE id=?
            """,
            (stage, tracking, orders, gmv, db.now(), seed_id),
        )
        row = conn.execute(
            "SELECT a.*, p.name AS store_profile_name FROM ecommerce_affiliate_seeds a "
            "LEFT JOIN profiles p ON p.id = a.store_profile_id WHERE a.id=?",
            (seed_id,),
        ).fetchone()
    return dict(row)


def delete_affiliate_seed(seed_id: str) -> bool:
    with db.session() as conn:
        deleted = conn.execute("DELETE FROM ecommerce_affiliate_seeds WHERE id=?", (seed_id,)).rowcount
    return bool(deleted)


# ---------------------------------------------------------------------------
# Unified Dashboard & Exports
# ---------------------------------------------------------------------------

def get_ecommerce_dashboard(platform: str = "all") -> dict[str, Any]:
    ensure_discovered_stores()
    with db.session() as conn:
        rows = conn.execute(
            """
            SELECT s.*, p.name AS profile_name, p.status AS profile_status,
                   p.user_data_dir,
                   p.proxy_id, p.social_platform, p.account_username, p.account_password,
                   p.totp_secret,
                   p.store_guard_enabled, p.bound_exit_ip, p.hibernated_at, p.pinned_resident,
                   p.webrtc_policy, p.browser_language, p.browser_timezone,
                   px.name AS proxy_name, px.host AS proxy_host, px.port AS proxy_port,
                   px.protocol AS proxy_protocol, px.exit_ip AS proxy_exit_ip,
                   px.country AS proxy_country, px.status AS proxy_status,
                   px.latency_ms AS proxy_latency_ms
              FROM ecommerce_stores s
              JOIN profiles p ON p.id = s.profile_id
              LEFT JOIN proxies px ON px.id = p.proxy_id
             ORDER BY s.created_at ASC
            """
        ).fetchall()
        all_profiles = conn.execute(
            """
            SELECT p.id, p.name, p.social_platform, p.store_guard_enabled, p.bound_exit_ip,
                   px.exit_ip AS proxy_exit_ip, px.country AS proxy_country
              FROM profiles p
              LEFT JOIN proxies px ON px.id = p.proxy_id
             ORDER BY p.created_at ASC
            """
        ).fetchall()

        vault_by_pid: dict[str, list[sqlite3.Row]] = {}
        has_vault_tbl = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='vault_items'"
        ).fetchone()
        if has_vault_tbl is not None:
            for vr in conn.execute("SELECT profile_id, platform, username, password_enc, totp_secret_enc FROM vault_items WHERE profile_id != ''").fetchall():
                vault_by_pid.setdefault(str(vr["profile_id"]), []).append(vr)

        counts_by_slug = {c["key"]: 0 for c in ECOM_CATALOG}
        for r in rows:
            slug = _ECOM_SLUG_BY_PLATFORM.get(str(r["platform"] or "").lower(), "")
            if slug in counts_by_slug:
                counts_by_slug[slug] += 1

        stores: list[dict[str, Any]] = []
        for r in rows:
            if platform and platform != "all" and r["platform"].lower() != platform.lower():
                continue
            prof_ctx = {
                "id": r["profile_id"],
                "name": r["profile_name"],
                "proxy_id": r["proxy_id"],
                "social_platform": r["social_platform"],
                "store_guard_enabled": r["store_guard_enabled"],
                "bound_exit_ip": r["bound_exit_ip"],
                "webrtc_policy": r["webrtc_policy"],
            }
            code, block_msg, live_notes = audit_store_isolation(conn, prof_ctx)
            d = _hydrate_store_row(r)
            d["guard_notes"] = live_notes
            d["blocking_alert"] = block_msg
            has_conflict = bool(code) or any("冲突" in n or "未绑定" in n or "漂移" in n for n in live_notes)
            d["health_status"] = _compute_store_health_status(
                has_ip_conflict=has_conflict,
                score=float(d["account_health_score"] or 100.0),
                unshipped_urgent=int(d["unshipped_urgent"] or 0),
                unread_tickets=int(d["unread_tickets"] or 0),
                low_stock_skus=int(d["low_stock_skus"] or 0),
                negative_reviews_7d=int(d["negative_reviews_7d"] or 0),
            )

            # Classify clean isolation state for UI without fake ERP noise
            if not r["proxy_id"]:
                iso_state = "no_proxy"
            elif any("冲突" in n for n in live_notes):
                iso_state = "ip_conflict"
            elif any("漂移" in n or "校验锁定" in n for n in live_notes):
                iso_state = "ip_drift"
            elif d["store_guard_enabled"]:
                iso_state = "locked_safe"
            else:
                iso_state = "proxy_unlocked"
            d["isolation_state"] = iso_state
            d["platform_slug"] = _ECOM_SLUG_BY_PLATFORM.get(str(r["platform"] or "").lower(), "amazon")

            # Resolve real seller credentials & live 6-digit 2FA status
            cred_user = str(r["account_username"] or "").strip()
            has_pw = bool(r["account_password"])
            raw_totp_enc = str(r["totp_secret"] or "")
            for vr in vault_by_pid.get(str(r["profile_id"]), []):
                cred_user = cred_user or str(vr["username"] or "").strip()
                has_pw = has_pw or bool(vr["password_enc"])
                if not raw_totp_enc and vr["totp_secret_enc"]:
                    raw_totp_enc = str(vr["totp_secret_enc"])
            has_2fa = bool(raw_totp_enc)
            totp_code = ""
            totp_remaining = 0
            if raw_totp_enc:
                try:
                    raw_totp = secret_store.decrypt(raw_totp_enc) or ""
                    if raw_totp:
                        gen = social_accounts.generate_totp(raw_totp)
                        totp_code = str(gen.get("code") or "")
                        totp_remaining = int(gen.get("remaining_seconds") or 0)
                except Exception:  # noqa: BLE001
                    totp_code = ""
                    totp_remaining = 0
            d["cred_username"] = cred_user
            d["has_password"] = has_pw
            d["has_totp"] = has_2fa
            d["totp_code"] = totp_code
            d["totp_remaining"] = totp_remaining
            d["seller_bookmarks"] = get_seller_bookmarks(str(r["platform"] or "Amazon"), str(r["seller_url"] or ""))
            cookie_cnt = 0
            try:
                pdir = config.stored_profile_directory(str(r["profile_id"]), str(r["user_data_dir"] or ""))
                cookie_cnt = len(cookie_store.read_cookies(pdir, engine="chromium"))
            except Exception:  # noqa: BLE001
                cookie_cnt = 0
            d["cookie_count"] = cookie_cnt
            d.pop("user_data_dir", None)
            d.pop("account_password", None)
            d.pop("totp_secret", None)
            stores.append(d)

    listings = list_listing_monitors(platform=platform)
    profit_models = list_profit_models()
    voc_tickets = list_voc_tickets()
    affiliates = list_affiliate_seeds()

    guarded_count = sum(1 for s in stores if s["store_guard_enabled"])
    conflict_count = sum(1 for s in stores if s["health_status"] == "ip_conflict")
    urgent_orders = sum(int(s["unshipped_urgent"] or 0) for s in stores)
    total_gmv = round(sum(float(s["gmv_today"] or 0.0) for s in stores), 2)
    total_payout = round(sum(float(s["pending_payout"] or 0.0) for s in stores), 2)
    total_orders = sum(int(s["orders_today"] or 0) for s in stores)
    hijack_alerts = sum(1 for m in listings if m["hijack_alert"])
    pending_voc = sum(1 for v in voc_tickets if v["status"] == "pending")
    affiliate_gmv = round(sum(float(a["gmv_driven"] or 0.0) for a in affiliates), 2)

    return {
        "summary": {
            "total_stores": len(stores),
            "guarded_stores": guarded_count,
            "ip_conflict_stores": conflict_count,
            "total_orders_today": total_orders,
            "total_gmv_today": total_gmv,
            "total_pending_payout": total_payout,
            "urgent_unshipped": urgent_orders,
            "hijack_alerts": hijack_alerts,
            "total_listings": len(listings),
            "saved_profit_skus": len(profit_models),
            "pending_voc_tickets": pending_voc,
            "active_affiliates": len(affiliates),
            "affiliate_gmv_total": affiliate_gmv,
        },
        "platforms": list(ECOM_PLATFORMS),
        "catalog": [
            {**c, "count": counts_by_slug.get(c["key"], 0)}
            for c in ECOM_CATALOG
        ],
        "fee_presets": PLATFORM_FEE_PRESETS,
        "profiles": [
            {
                **dict(p),
                "store_guard_enabled": bool(p["store_guard_enabled"]),
            }
            for p in all_profiles
        ],
        "stores": stores,
        "listings": listings,
        "profit_models": profit_models,
        "voc_tickets": voc_tickets,
        "affiliates": affiliates,
    }


def export_stores_csv() -> str:
    dash = get_ecommerce_dashboard()
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        [
            "store_name", "platform", "region", "window_name", "store_guard_enabled",
            "bound_exit_ip", "proxy_exit_ip", "health_status", "account_health_score",
            "orders_today", "gmv_today", "pending_payout", "acos", "return_rate",
            "unshipped_urgent", "low_stock_skus", "negative_reviews_7d", "unread_tickets", "last_patrol_at",
        ]
    )
    for s in dash["stores"]:
        writer.writerow(
            data_export.sanitize_csv_row([
                s["store_name"], s["platform"], s["region"], s.get("profile_name") or "",
                "yes" if s["store_guard_enabled"] else "no",
                s.get("bound_exit_ip") or "", s.get("proxy_exit_ip") or "",
                s["health_status"], s["account_health_score"], s["orders_today"], s["gmv_today"],
                s.get("pending_payout") or 0.0, s.get("acos") or 0.0, s.get("return_rate") or 0.0,
                s["unshipped_urgent"], s["low_stock_skus"], s["negative_reviews_7d"],
                s["unread_tickets"], s.get("last_patrol_at") or "",
            ])
        )
    return buf.getvalue()
