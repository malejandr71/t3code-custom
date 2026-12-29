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

import re
from typing import Any

from .. import db


from .constants import (
    _new_id,
    _normalize_ecom_platform,
)

# ---------------------------------------------------------------------------
# 2. Core Listing Anti-Hijack, Cease & Desist & Review Scraper Bridge
# ---------------------------------------------------------------------------

def _hydrate_listing_row(row: Any) -> dict[str, Any]:
    d = dict(row)
    d["hijack_alert"] = bool(d.get("hijack_alert", 0))
    return d


def list_listing_monitors(platform: str = "all") -> list[dict[str, Any]]:
    clauses = ["1=1"]
    params: list[Any] = []
    if platform and platform != "all":
        clauses.append("LOWER(m.platform) = LOWER(?)")
        params.append(platform)
    where_sql = " AND ".join(clauses)
    with db.session() as conn:
        rows = conn.execute(
            f"""
            SELECT m.*, p.name AS scout_profile_name
              FROM ecommerce_listing_monitors m
              LEFT JOIN profiles p ON p.id = m.scout_profile_id
             WHERE {where_sql}
             ORDER BY m.hijack_alert DESC, m.updated_at DESC
            """,
            tuple(params),
        ).fetchall()
    return [_hydrate_listing_row(r) for r in rows]


def create_listing_monitor(payload: dict[str, Any]) -> dict[str, Any]:
    sku_or_asin = str(payload.get("sku_or_asin") or "").strip()
    product_title = str(payload.get("product_title") or "").strip()
    if not sku_or_asin or not product_title:
        raise ValueError("请填写 ASIN / SKU 编号与商品标题")

    platform = _normalize_ecom_platform(
        payload.get("platform") or "Amazon", product_title, str(payload.get("product_url") or "")
    )
    product_url = str(payload.get("product_url") or "").strip()
    if not product_url and platform == "Amazon" and re.match(r"^B0[A-Z0-9]{8}$", sku_or_asin.upper()):
        product_url = f"https://www.amazon.com/dp/{sku_or_asin.upper()}"

    scout_pid = str(payload.get("scout_profile_id") or "").strip() or None
    with db.session() as conn:
        if scout_pid:
            sprof = conn.execute("SELECT name, store_guard_enabled FROM profiles WHERE id=?", (scout_pid,)).fetchone()
            if sprof and int(sprof["store_guard_enabled"] or 0) == 1:
                raise ValueError(
                    f"防关联保护拦截：严禁使用主力店铺窗口「{sprof['name']}」去抓取前台竞品/跟卖页，请选择普通买家侦察号"
                )

        our_price = max(0.0, float(payload.get("our_price") or 0.0))
        buybox_price = max(
            0.0, float(payload["buybox_price"]) if payload.get("buybox_price") is not None else our_price
        )
        seller_count = max(1, int(payload.get("seller_count") or 1))
        hijacker_names = str(payload.get("hijacker_names") or "").strip()
        bsr_rank = max(0, int(payload.get("bsr_rank") or 0))
        rating = max(0.0, min(5.0, float(payload["rating"]) if payload.get("rating") is not None else 4.8))
        review_count = max(0, int(payload.get("review_count") or 0))

        hijack_alert = 1 if (
            payload.get("hijack_alert")
            or seller_count > 1
            or (our_price > 0 and 0 < buybox_price < our_price * 0.96)
        ) else 0

        mid = _new_id("lst")
        now_iso = db.now()
        conn.execute(
            """
            INSERT INTO ecommerce_listing_monitors (
              id, platform, sku_or_asin, product_title, product_url, scout_profile_id,
              our_price, buybox_price, seller_count, hijack_alert, hijacker_names,
              bsr_rank, rating, review_count, last_checked_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                mid, platform, sku_or_asin, product_title[:160], product_url, scout_pid,
                our_price, buybox_price, seller_count, hijack_alert, hijacker_names,
                bsr_rank, rating, review_count, now_iso, now_iso, now_iso,
            ),
        )
        row = conn.execute(
            """
            SELECT m.*, p.name AS scout_profile_name
              FROM ecommerce_listing_monitors m
              LEFT JOIN profiles p ON p.id = m.scout_profile_id
             WHERE m.id = ?
            """,
            (mid,),
        ).fetchone()
    db.log("ecommerce.listing_create", mid, {"sku_or_asin": sku_or_asin, "hijack_alert": bool(hijack_alert)})
    return _hydrate_listing_row(row)


def update_listing_monitor(item_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    with db.session() as conn:
        cur = conn.execute("SELECT * FROM ecommerce_listing_monitors WHERE id=?", (item_id,)).fetchone()
        if cur is None:
            raise KeyError("监控条目不存在")
        our_price = float(payload["our_price"]) if payload.get("our_price") is not None else float(cur["our_price"])
        buybox_price = float(payload["buybox_price"]) if payload.get("buybox_price") is not None else float(cur["buybox_price"])
        seller_count = int(payload["seller_count"]) if payload.get("seller_count") is not None else int(cur["seller_count"])
        hijacker_names = str(payload["hijacker_names"]).strip() if "hijacker_names" in payload else str(cur["hijacker_names"] or "")
        bsr_rank = int(payload["bsr_rank"]) if payload.get("bsr_rank") is not None else int(cur["bsr_rank"])
        rating = float(payload["rating"]) if payload.get("rating") is not None else float(cur["rating"])
        review_count = int(payload["review_count"]) if payload.get("review_count") is not None else int(cur["review_count"] or 0)
        hijack_alert = 1 if (
            seller_count > 1 or (our_price > 0 and 0 < buybox_price < our_price * 0.96)
        ) else 0
        now_iso = db.now()
        conn.execute(
            """
            UPDATE ecommerce_listing_monitors
               SET our_price=?, buybox_price=?, seller_count=?, hijack_alert=?, hijacker_names=?,
                   bsr_rank=?, rating=?, review_count=?, last_checked_at=?, updated_at=?
             WHERE id=?
            """,
            (
                our_price, buybox_price, seller_count, hijack_alert, hijacker_names,
                bsr_rank, rating, review_count, now_iso, now_iso, item_id,
            ),
        )
        row = conn.execute(
            """
            SELECT m.*, p.name AS scout_profile_name
              FROM ecommerce_listing_monitors m
              LEFT JOIN profiles p ON p.id = m.scout_profile_id
             WHERE m.id = ?
            """,
            (item_id,),
        ).fetchone()
    return _hydrate_listing_row(row)


def delete_listing_monitor(item_id: str) -> bool:
    with db.session() as conn:
        deleted = conn.execute("DELETE FROM ecommerce_listing_monitors WHERE id=?", (item_id,)).rowcount
    return bool(deleted)


def generate_hijack_warning_letter(item_id: str, brand_name: str = "Our Registered Brand") -> dict[str, Any]:
    """Generate a formal Cease & Desist notice + Test Buy evidence checklist for hijacked ASIN/SKU."""
    with db.session() as conn:
        item = conn.execute("SELECT * FROM ecommerce_listing_monitors WHERE id=?", (item_id,)).fetchone()
    if item is None:
        raise KeyError("监控商品不存在")
    brand = (brand_name or "").strip() or "Our Registered Brand"
    hijacker = str(item["hijacker_names"] or "Unauthorized Seller").strip()
    letter = (
        f"Subject: Urgent Notice of Unauthorized Listing & Trademark Infringement — {item['platform']} {item['sku_or_asin']}\n\n"
        f"To {hijacker},\n\n"
        f"We are writing as the exclusive trademark owner and manufacturer of {brand} ({item['product_title']}, "
        f"ID: {item['sku_or_asin']}). We do not distribute through unauthorized resellers, and any unit sold by "
        f"your storefront lacks manufacturer warranty, authenticity verification, and safety certification — "
        f"rendering it materially different from the genuine {brand} product.\n\n"
        f"Please remove your offer from {item['sku_or_asin']} (current BuyBox price ${float(item['buybox_price']):.2f} vs "
        f"MSRP ${float(item['our_price']):.2f}) within 24 hours. If the unauthorized offer remains active, we will "
        f"complete a documented Test Buy inspection and submit a formal intellectual property & counterfeit report "
        f"through Brand Registry.\n\n"
        f"Sincerely,\nBrand Protection Team — {brand}"
    )
    checklist = [
        "1. 使用非店铺独立买家窗口截图对方 Seller Profile、Business Address 与跟卖报价",
        "2. 先通过买家号发送本封站内 Cease & Desist 警告信（严禁包含威胁或辱骂字眼，保持客观法务措辞）",
        "3. 若 24 小时未下架，用买家号执行 Test Buy 下单留存 Order ID，收货拍摄包装/钢印/UPC 差异对比照并提交 Brand Registry",
    ]
    return {"item_id": item_id, "sku_or_asin": item["sku_or_asin"], "letter": letter, "checklist": checklist}


def dispatch_listing_review_scrape(item_id: str) -> dict[str, Any]:
    """Create a Scraper Hub `ecommerce_product_reviews` job directly from a monitored listing."""
    from .. import scraper_ops

    with db.session() as conn:
        item = conn.execute("SELECT * FROM ecommerce_listing_monitors WHERE id=?", (item_id,)).fetchone()
    if item is None:
        raise KeyError("监控商品不存在")
    target_url = str(item["product_url"] or "").strip()
    if not target_url:
        raise ValueError("该监控条目未配置商品 URL，请先补充前台商品链接")

    pool = [item["scout_profile_id"]] if item["scout_profile_id"] else []
    job = scraper_ops.create_job(
        {
            "name": f"差评痛点拆解 · {item['sku_or_asin']}",
            "template_key": "ecommerce_product_reviews",
            "target_urls": [target_url],
            "pool_profile_ids": pool,
            "rotate_every_n_urls": 5,
            "scroll_rounds": 3,
            "swap_out_after": True,
        }
    )
    return job

