"""Profile workspace module registry, parsing, formatting, and inference helpers."""

from __future__ import annotations

import sqlite3
from typing import Iterable


PROFILE_MODULES: tuple[str, ...] = ("social", "ai_web", "ecommerce", "scraper", "ai_accounts", "sales")


def valid_profile_modules() -> tuple[str, ...]:
    """Return core profile module keys plus any keys declared by discovered loadable plugins."""
    mods: list[str] = list(PROFILE_MODULES)
    try:
        from .. import extensions_loader

        for rec in extensions_loader.discover_all_records().values():
            raw_mods = (
                getattr(rec.ext, "profile_modules", None)
                if rec.ext is not None
                else getattr(rec, "profile_modules", None)
            )
            for mod in raw_mods or ():
                key = str(mod.get("key") or "").strip().lower()
                if key and key not in mods:
                    mods.append(key)
    except Exception:  # noqa: BLE001
        pass
    return tuple(mods)


_MODULE_SOCIAL = {
    "x", "tiktok", "instagram", "facebook", "reddit", "youtube", "discord",
    "linkedin", "telegram", "pinterest", "xiaohongshu", "douyin", "bilibili", "threads",
    "gmail", "outlook", "protonmail", "yahoo", "email",
}
_MODULE_AI = {"chatgpt", "claude", "gemini", "grok", "perplexity", "deepseek", "muse", "cue", "hark", "doubao"}
_MODULE_SHOP = {"amazon", "tiktok_shop", "shopify", "shopee", "temu", "ebay", "etsy", "walmart"}


def parse_profile_modules(raw: str | Iterable[str] | None, *, strict: bool = True) -> list[str]:
    """Normalize a single module key, comma-separated string, or list into canonical order.

    When ``strict=False`` (used when reading existing DB rows), unknown module tags left behind
    by previously unloaded or disabled third-party plugins are preserved instead of raising.
    """
    if raw is None:
        return []
    tokens: list[str] = []
    if isinstance(raw, str):
        tokens = [part.strip().lower() for part in raw.split(",") if part.strip()]
    else:
        for item in raw:
            for part in str(item or "").split(","):
                tok = part.strip().lower()
                if tok:
                    tokens.append(tok)
    allowed = valid_profile_modules()
    invalid = [tok for tok in tokens if tok not in allowed]
    if invalid and strict:
        raise ValueError(f"所属模块只能包含 {', '.join(allowed)}，无效值：{', '.join(invalid)}")
    chosen = set(tokens)
    ordered = [m for m in allowed if m in chosen]
    if not strict and invalid:
        seen = set(ordered)
        for tok in invalid:
            if tok not in seen:
                ordered.append(tok)
                seen.add(tok)
    return ordered


def format_profile_modules(raw: str | Iterable[str] | None, *, strict: bool = True) -> str:
    return ",".join(parse_profile_modules(raw, strict=strict))


def infer_profile_module(name: str, platforms: str, username: str, group_name: str, store_guard: bool) -> str:
    """Best-effort module for a window that predates the 所属模块 field ("" when nothing matches)."""
    plats = {p.strip().lower() for p in (platforms or "").split(",") if p.strip()}
    label = f"{name} {group_name}".lower()
    if store_guard or plats & _MODULE_SHOP or "电商" in label or "店铺" in label:
        return "ecommerce"
    if plats & _MODULE_AI or label.startswith("ai ") or "防封稳定" in label:
        return "ai_web"
    if str(name).lower().startswith("cli-") or name == "数据采集" or "采集" in group_name:
        return "scraper"
    if plats & _MODULE_SOCIAL or username:
        return "social"
    return ""


def ensure_profile_modules(conn: sqlite3.Connection) -> int:
    """Give every window that has no 所属模块 row one (inferred). Idempotent; never overwrites a user's choice."""
    rows = conn.execute(
        "SELECT p.id, p.name, p.social_platform, p.account_username, p.store_guard_enabled, g.name AS group_name "
        "FROM profiles p LEFT JOIN groups g ON g.id = p.group_id "
        "WHERE p.id NOT IN (SELECT profile_id FROM profile_modules)"
    ).fetchall()
    for r in rows:
        module = infer_profile_module(
            r["name"] or "", r["social_platform"] or "", r["account_username"] or "",
            r["group_name"] or "", bool(r["store_guard_enabled"]),
        )
        conn.execute("INSERT OR IGNORE INTO profile_modules(profile_id, module) VALUES (?, ?)", (r["id"], module))
    return len(rows)

