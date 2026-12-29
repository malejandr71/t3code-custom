"""Upper-Layer Social Media Operations Suite (Calendar, Analytics/Shadowban Check & Radar).

Designed as a vertical operations shell on top of Moltskin's anti-detect browser kernel
and `memory_governor` time-sliced memory pool, with domain-extensible task tables ready
for E-Commerce (`domain='ecommerce'`) and Data Scraping (`domain='scraper'`).
"""

from __future__ import annotations

from typing import Any

from .. import db


from .common import _new_id, classify_signal_intent

# ---------------------------------------------------------------------------
# 3. Competitor Watchlist & High-Intent B2B Leads / Sentiment Radar
# ---------------------------------------------------------------------------

def list_competitors(platform: str = "all") -> list[dict[str, Any]]:
    with db.session() as conn:
        if platform and platform != "all":
            rows = conn.execute(
                "SELECT c.*, p.name AS scout_profile_name FROM social_competitors c "
                "LEFT JOIN profiles p ON p.id = c.scout_profile_id "
                "WHERE lower(c.platform) = lower(?) ORDER BY c.viral_alert DESC, c.followers DESC",
                (platform,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT c.*, p.name AS scout_profile_name FROM social_competitors c "
                "LEFT JOIN profiles p ON p.id = c.scout_profile_id "
                "ORDER BY c.viral_alert DESC, c.followers DESC"
            ).fetchall()
    out = [dict(r) for r in rows]
    for item in out:
        item["viral_alert"] = bool(item.get("viral_alert"))
    return out


def create_competitor(payload: dict[str, Any]) -> dict[str, Any]:
    handle = str(payload.get("handle") or "").strip()
    if not handle:
        raise ValueError("请填写竞品账号 Handle（如 @brand_global）")
    platform = str(payload.get("platform") or "TikTok").strip() or "TikTok"
    display_name = str(payload.get("display_name") or handle.lstrip("@")).strip()
    profile_url = str(payload.get("profile_url") or "").strip()
    if not profile_url:
        clean_h = handle.lstrip("@")
        url_templates = {
            "TikTok": f"https://www.tiktok.com/@{clean_h}",
            "X": f"https://x.com/{clean_h}",
            "Instagram": f"https://www.instagram.com/{clean_h}/",
            "YouTube": f"https://www.youtube.com/@{clean_h}",
            "Reddit": f"https://www.reddit.com/user/{clean_h}/",
            "LinkedIn": f"https://www.linkedin.com/company/{clean_h}/",
        }
        profile_url = url_templates.get(platform, f"https://x.com/{clean_h}")

    followers = max(0, int(payload.get("followers") or 0))
    avg_views = max(0, int(payload.get("avg_views") or 0))
    viral_views = max(0, int(payload.get("latest_viral_views") or 0))
    viral_alert = 1 if (payload.get("viral_alert") or (avg_views > 0 and viral_views >= avg_views * 2.2)) else 0

    cid = _new_id("comp")
    now_iso = db.now()
    scout_pid = str(payload.get("scout_profile_id") or "").strip() or None

    with db.session() as conn:
        conn.execute(
            """
            INSERT INTO social_competitors (
              id, platform, handle, display_name, profile_url, scout_profile_id, category,
              followers, followers_delta, posts_per_week, avg_views, engagement_rate,
              viral_alert, latest_viral_title, latest_viral_views, latest_viral_url,
              last_checked_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                cid,
                platform,
                handle if handle.startswith(("@", "u/", "r/")) else f"@{handle}",
                display_name,
                profile_url,
                scout_pid,
                str(payload.get("category") or "").strip(),
                followers,
                int(payload.get("followers_delta") or 0),
                float(payload.get("posts_per_week") or 0.0),
                avg_views,
                float(payload.get("engagement_rate") or 0.0),
                viral_alert,
                str(payload.get("latest_viral_title") or "").strip(),
                viral_views,
                str(payload.get("latest_viral_url") or "").strip(),
                now_iso if followers or avg_views else None,
                now_iso,
                now_iso,
            ),
        )
        row = conn.execute("SELECT * FROM social_competitors WHERE id=?", (cid,)).fetchone()
    d = dict(row)
    d["viral_alert"] = bool(d["viral_alert"])
    return d


def delete_competitor(comp_id: str) -> bool:
    with db.session() as conn:
        deleted = conn.execute("DELETE FROM social_competitors WHERE id=?", (comp_id,)).rowcount
    return bool(deleted)


def list_signals(
    *,
    sentiment: str = "all",
    status: str = "all",
) -> list[dict[str, Any]]:
    clauses = ["1=1"]
    params: list[Any] = []
    if sentiment and sentiment != "all":
        clauses.append("s.sentiment = ?")
        params.append(sentiment)
    if status and status != "all":
        clauses.append("s.status = ?")
        params.append(status)
    where_sql = " AND ".join(clauses)
    with db.session() as conn:
        rows = conn.execute(
            f"""
            SELECT s.*, p.name AS profile_name
              FROM social_signals s
              LEFT JOIN profiles p ON p.id = s.profile_id
             WHERE {where_sql}
             ORDER BY
               CASE s.sentiment WHEN 'high_intent' THEN 0 WHEN 'negative' THEN 1 ELSE 2 END,
               s.captured_at DESC
             LIMIT 100
            """,
            tuple(params),
        ).fetchall()
    return [dict(r) for r in rows]


def create_signal(payload: dict[str, Any]) -> dict[str, Any]:
    content = str(payload.get("content") or "").strip()
    if not content:
        raise ValueError("内容不能为空")
    platform = str(payload.get("platform") or "X").strip() or "X"
    sig_type, sentiment, auto_reply = classify_signal_intent(
        content,
        str(payload.get("sentiment") or ""),
        str(payload.get("signal_type") or ""),
    )
    reply = str(payload.get("ai_suggested_reply") or auto_reply).strip()
    sid = _new_id("sig")
    now_iso = db.now()
    profile_id = str(payload.get("profile_id") or "").strip() or None

    with db.session() as conn:
        conn.execute(
            """
            INSERT INTO social_signals (
              id, platform, profile_id, signal_type, sentiment, author_handle,
              keyword_matched, content, source_url, ai_suggested_reply, status, captured_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread', ?)
            """,
            (
                sid,
                platform,
                profile_id,
                sig_type,
                sentiment,
                str(payload.get("author_handle") or "@prospect").strip(),
                str(payload.get("keyword_matched") or "").strip(),
                content,
                str(payload.get("source_url") or "").strip(),
                reply,
                now_iso,
            ),
        )
        row = conn.execute("SELECT * FROM social_signals WHERE id=?", (sid,)).fetchone()
    return dict(row)


def update_signal_status(sig_id: str, status: str, reply_override: str | None = None) -> dict[str, Any]:
    if status not in ("unread", "replied", "followed_up", "archived"):
        raise ValueError("无效的处理状态")
    with db.session() as conn:
        cur = conn.execute("SELECT id FROM social_signals WHERE id=?", (sig_id,)).fetchone()
        if cur is None:
            raise KeyError("记录不存在")
        if reply_override is not None:
            conn.execute(
                "UPDATE social_signals SET status=?, ai_suggested_reply=? WHERE id=?",
                (status, reply_override.strip(), sig_id),
            )
        else:
            conn.execute("UPDATE social_signals SET status=? WHERE id=?", (status, sig_id))
        row = conn.execute("SELECT * FROM social_signals WHERE id=?", (sig_id,)).fetchone()
    return dict(row)

