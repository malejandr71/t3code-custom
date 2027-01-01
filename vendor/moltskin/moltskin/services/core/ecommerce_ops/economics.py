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

from typing import Any

from .. import db


from .constants import (
    _new_id,
    _normalize_ecom_platform,
)

# ---------------------------------------------------------------------------
# 3. Unit Economics, FBA/Affiliate Commission & Break-Even ROAS Calculator
# ---------------------------------------------------------------------------

def calculate_unit_economics(payload: dict[str, Any]) -> dict[str, Any]:
    """Compute exact unit profit, net margin %, ROI %, break-even price, and break-even ROAS."""
    fx_rate = max(0.01, float(payload.get("fx_rate") or 7.20))
    sale_price = max(0.0, float(payload.get("sale_price") or 0.0))
    cogs_cny = max(0.0, float(payload.get("cogs_cny") or 0.0))
    first_leg_cny = max(0.0, float(payload.get("first_leg_cny") or 0.0))
    fulfillment_fee = max(0.0, float(payload.get("fulfillment_fee") or 0.0))
    platform_fee_pct = max(0.0, min(95.0, float(payload.get("platform_fee_pct") if payload.get("platform_fee_pct") is not None else 15.0)))
    affiliate_or_ad_pct = max(0.0, min(95.0, float(payload.get("affiliate_or_ad_pct") if payload.get("affiliate_or_ad_pct") is not None else 12.0)))
    return_rate_pct = max(0.0, min(95.0, float(payload.get("return_rate_pct") if payload.get("return_rate_pct") is not None else 4.0)))
    other_cost = max(0.0, float(payload.get("other_cost") or 0.0))

    landed_cogs_usd = (cogs_cny + first_leg_cny) / fx_rate
    fixed_unit_cost = landed_cogs_usd + fulfillment_fee + other_cost

    platform_fee_usd = sale_price * (platform_fee_pct / 100.0)
    ad_or_aff_usd = sale_price * (affiliate_or_ad_pct / 100.0)
    return_loss_usd = sale_price * (return_rate_pct / 100.0)

    total_cost_usd = fixed_unit_cost + platform_fee_usd + ad_or_aff_usd + return_loss_usd
    net_profit_usd = sale_price - total_cost_usd
    net_profit_cny = net_profit_usd * fx_rate

    margin_pct = (net_profit_usd / sale_price * 100.0) if sale_price > 0 else 0.0
    roi_pct = (net_profit_usd / landed_cogs_usd * 100.0) if landed_cogs_usd > 0 else 0.0

    keep_ratio = 1.0 - (platform_fee_pct + affiliate_or_ad_pct + return_rate_pct) / 100.0
    breakeven_price = (fixed_unit_cost / keep_ratio) if keep_ratio > 0.02 else 0.0

    # Break-even ROAS = 1 / (gross margin ratio before ad/affiliate spend)
    pre_ad_margin_ratio = (
        (sale_price - fixed_unit_cost - platform_fee_usd - return_loss_usd) / sale_price
        if sale_price > 0
        else 0.0
    )
    breakeven_roas = (1.0 / pre_ad_margin_ratio) if pre_ad_margin_ratio > 0.02 else 0.0
    max_cpa_usd = max(0.0, sale_price - fixed_unit_cost - platform_fee_usd - return_loss_usd)

    return {
        "fx_rate": round(fx_rate, 4),
        "sale_price": round(sale_price, 2),
        "cogs_cny": round(cogs_cny, 2),
        "first_leg_cny": round(first_leg_cny, 2),
        "landed_cogs_usd": round(landed_cogs_usd, 2),
        "fulfillment_fee": round(fulfillment_fee, 2),
        "platform_fee_pct": round(platform_fee_pct, 2),
        "platform_fee_usd": round(platform_fee_usd, 2),
        "affiliate_or_ad_pct": round(affiliate_or_ad_pct, 2),
        "ad_or_aff_usd": round(ad_or_aff_usd, 2),
        "return_rate_pct": round(return_rate_pct, 2),
        "return_loss_usd": round(return_loss_usd, 2),
        "other_cost": round(other_cost, 2),
        "total_cost_usd": round(total_cost_usd, 2),
        "net_profit_usd": round(net_profit_usd, 2),
        "net_profit_cny": round(net_profit_cny, 2),
        "margin_pct": round(margin_pct, 2),
        "roi_pct": round(roi_pct, 2),
        "breakeven_price": round(breakeven_price, 2),
        "breakeven_roas": round(breakeven_roas, 2),
        "max_cpa_usd": round(max_cpa_usd, 2),
    }


def list_profit_models(stage: str = "all") -> list[dict[str, Any]]:
    clauses = ["1=1"]
    params: list[Any] = []
    if stage and stage != "all":
        clauses.append("stage = ?")
        params.append(stage)
    where_sql = " AND ".join(clauses)
    with db.session() as conn:
        rows = conn.execute(
            f"SELECT * FROM ecommerce_profit_models WHERE {where_sql} ORDER BY updated_at DESC",
            tuple(params),
        ).fetchall()
    return [dict(r) for r in rows]


def create_profit_model(payload: dict[str, Any]) -> dict[str, Any]:
    sku_name = str(payload.get("sku_name") or "").strip()
    if not sku_name:
        raise ValueError("请填写选品名称或 SKU 编号")
    platform = _normalize_ecom_platform(payload.get("platform") or "Amazon", sku_name)
    currency = str(payload.get("currency") or "USD").strip().upper() or "USD"
    stage = str(payload.get("stage") or "evaluating").strip()
    if stage not in ("evaluating", "sampling", "launched", "dropped"):
        stage = "evaluating"

    calc = calculate_unit_economics(payload)
    mid = _new_id("prf")
    now_iso = db.now()
    with db.session() as conn:
        conn.execute(
            """
            INSERT INTO ecommerce_profit_models (
              id, sku_name, platform, currency, fx_rate, sale_price, cogs_cny, first_leg_cny,
              fulfillment_fee, platform_fee_pct, affiliate_or_ad_pct, return_rate_pct, other_cost,
              net_profit_usd, margin_pct, roi_pct, breakeven_price, breakeven_roas,
              stage, notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                mid,
                sku_name[:140],
                platform,
                currency,
                calc["fx_rate"],
                calc["sale_price"],
                calc["cogs_cny"],
                calc["first_leg_cny"],
                calc["fulfillment_fee"],
                calc["platform_fee_pct"],
                calc["affiliate_or_ad_pct"],
                calc["return_rate_pct"],
                calc["other_cost"],
                calc["net_profit_usd"],
                calc["margin_pct"],
                calc["roi_pct"],
                calc["breakeven_price"],
                calc["breakeven_roas"],
                stage,
                str(payload.get("notes") or "").strip(),
                now_iso,
                now_iso,
            ),
        )
        row = conn.execute("SELECT * FROM ecommerce_profit_models WHERE id=?", (mid,)).fetchone()
    db.log("ecommerce.profit_model_save", mid, {"sku_name": sku_name, "margin_pct": calc["margin_pct"]})
    return dict(row)


def update_profit_model_stage(model_id: str, stage: str) -> dict[str, Any]:
    if stage not in ("evaluating", "sampling", "launched", "dropped"):
        raise ValueError("无效的选品阶段")
    with db.session() as conn:
        cur = conn.execute("SELECT id FROM ecommerce_profit_models WHERE id=?", (model_id,)).fetchone()
        if cur is None:
            raise KeyError("选品测算记录不存在")
        conn.execute(
            "UPDATE ecommerce_profit_models SET stage=?, updated_at=? WHERE id=?",
            (stage, db.now(), model_id),
        )
        row = conn.execute("SELECT * FROM ecommerce_profit_models WHERE id=?", (model_id,)).fetchone()
    return dict(row)


def delete_profit_model(model_id: str) -> bool:
    with db.session() as conn:
        deleted = conn.execute("DELETE FROM ecommerce_profit_models WHERE id=?", (model_id,)).rowcount
    return bool(deleted)

