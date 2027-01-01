"""Scrape endpoint search, scrape execution, window gate helpers, and table export."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .. import db
from ..agent_memory import _profile_brief, _strip_dir
from .common import _capture_preview_jpeg, _hook, _is_cloud_llm_active, redact_pii_for_cloud_llm

if TYPE_CHECKING:
    from ..agent import AgentSession


# ---------------------------------------------------------------------------
# Tool Execution (Single & Multi-Window + Memory Persistence + Card Payloads)
# ---------------------------------------------------------------------------


def _tool_search_scrape_endpoints(args: dict[str, Any]) -> dict[str, Any]:
    from moltskin import site_cli
    from .. import scraper_ops

    plat = site_cli.resolve_platform(str(args.get("platform") or "")) if args.get("platform") else ""
    cat = str(args.get("category") or "").strip().lower()
    terms = [t for t in str(args.get("query") or "").lower().split() if t]
    limit = max(1, min(15, int(args.get("limit") or 10)))

    directory = scraper_ops.get_site_cli_directory()
    cat_labels = {c["key"]: c["label"] for c in directory.get("categories", [])}
    matched: list[dict[str, Any]] = []
    for site in directory.get("sites", []):
        if plat and site["platform"] != plat:
            continue
        for ep in site.get("actions_meta", []):
            if cat and cat not in (ep["category"], str(ep.get("category_label", "")).lower()):
                continue
            hay = " ".join(
                [site["platform"], site["label"], ep["key"], ep["title"], ep["description"], ep["category_label"], " ".join(ep.get("fields") or [])]
            ).lower()
            if terms and not all(t in hay for t in terms):
                continue
            matched.append(
                {
                    "platform": site["platform"],
                    "action": ep["key"],
                    "title": ep["title"],
                    "category": ep["category"],
                    "login": ep["login"],
                    "route": ep["route"],
                    "needs_query": ep["requires_query"],
                    "accepts_query": ep["accepts_query"],
                    "query_hint": ep["placeholder"],
                }
            )
    shown = matched[:limit]
    return {
        "result": {
            "total_matched": len(matched),
            "shown": len(shown),
            "endpoints": shown,
            "categories": cat_labels,
            "tip": "total_matched 大于 shown 时，请加平台/类型/关键词继续缩小范围。",
        },
        "summary": f"匹配 {len(matched)} 个采集接口，返回 {len(shown)} 个",
        "preview_image": None,
        "window_frames": [],
        "card": None,
    }


SETTING_SCRAPE_WINDOW = "agent_scrape_window"
DEFAULT_SCRAPE_WINDOW_NAME = "数据采集"


def _scrape_window_all() -> list[dict[str, Any]]:
    """Every window that could ever be used for collection (store-guarded ones excluded) with its policy."""
    from .. import scraper_ops

    return [
        {"name": c["name"], "id": c["id"], "running": c["running"], "ops_account": c["ops_account"], "policy": c["policy"]}
        for c in scraper_ops.get_collect_window()["candidates"]
    ]


def _scrape_window_candidates() -> list[dict[str, Any]]:
    """Windows the user may pick in the card: everything except those set to「拒绝作为采集窗口」."""
    return [c for c in _scrape_window_all() if c["policy"] != "deny"]


def _find_scrape_window(ref: str) -> dict[str, Any] | None:
    needle = (ref or "").strip().lower()
    if not needle:
        return None
    for c in _scrape_window_all():
        if needle in (str(c["name"]).lower(), str(c["id"]).lower()):
            return c
    return None


def _scrape_allowed_window() -> dict[str, Any] | None:
    """The window set to「允许完全使用」(last used one if several): used silently, no card."""
    from .. import scraper_ops

    sel = scraper_ops.get_collect_window().get("selected")
    return {"name": sel["name"], "id": sel["id"], "ops_account": sel["ops_account"]} if sel else None


def _scrape_gate_cards() -> tuple[list[dict[str, Any]], str]:
    """Candidate windows for the pre-scrape picker card plus the preselected id."""
    cands = _scrape_window_candidates()
    last = _find_scrape_window(str(db.get_setting(SETTING_SCRAPE_WINDOW, "") or ""))
    shared = next((c for c in cands if c["name"] == DEFAULT_SCRAPE_WINDOW_NAME), None)
    cards: list[dict[str, Any]] = []
    if not any(c["name"] == DEFAULT_SCRAPE_WINDOW_NAME for c in _scrape_window_all()):  # never offer to re-create a denied window
        cards.append(
            {
                "id": "__new__", "seq": "+", "name": f"新建「{DEFAULT_SCRAPE_WINDOW_NAME}」窗口", "status": "new",
                "social_platform": "", "account_username": "", "proxy": "", "virtual": True,
            }
        )
    plain = [c for c in cands if not c["ops_account"]]
    ops = [c for c in cands if c["ops_account"]]
    for c in [*plain, *ops]:
        brief = _strip_dir(_hook("_profile_brief", _profile_brief)(c["id"]))
        if brief is not None:
            cards.append({**brief, "ops_account": c["ops_account"]})
    default_id = (last or shared or {}).get("id") or (cards[0]["id"] if cards else "")
    if last is None and shared is None and cards:
        default_id = "__new__"
    return cards, str(default_id)


def _scrape_needs_window_choice(args: dict[str, Any], sess: AgentSession) -> bool:
    from moltskin import site_cli

    plat = site_cli.resolve_platform(str(args.get("platform") or ""))
    action = str(args.get("action") or "").strip().lower()
    spec = site_cli.SITE_SPECS.get(plat)
    if spec is None or action not in spec["actions"]:
        return False  # let the tool report the invalid endpoint
    from .. import scraper_ops

    if (plat, action) in scraper_ops.SITE_CLI_FAST_API:
        return False  # public API path needs no window
    if args.get("profile") or args.get("new_window"):
        return False
    if sess.scrape_window or _scrape_allowed_window():
        return False  # chosen earlier in this conversation, or a window is set to 允许完全使用
    return True


def _scrape_result(result: dict[str, Any], summary: str) -> dict[str, Any]:
    return {"result": result, "summary": summary, "preview_image": None, "window_frames": [], "card": None}


def _tool_run_scrape(args: dict[str, Any]) -> dict[str, Any]:
    from moltskin import site_cli
    from .. import scraper_ops

    plat = site_cli.resolve_platform(str(args.get("platform") or ""))
    action = str(args.get("action") or "").strip().lower()
    spec = site_cli.SITE_SPECS.get(plat)
    if spec is None or action not in spec["actions"]:
        valid = ", ".join(spec["actions"]) if spec else ", ".join(site_cli.SITE_SPECS)
        return _scrape_result(
            {"ok": False, "error": f"不支持的采集目标 {plat}/{action}。可用：{valid}", "next": "用 search_scrape_endpoints 查找正确的 platform 与 action。"},
            "采集失败：接口不存在",
        )
    needs_window = (plat, action) not in scraper_ops.SITE_CLI_FAST_API
    profile_arg = str(args.get("profile") or "").strip()
    new_window = bool(args.get("new_window"))

    if needs_window:
        if new_window:
            profile_arg = DEFAULT_SCRAPE_WINDOW_NAME  # created on first use, then reused: one shared window
            existing = _find_scrape_window(profile_arg)
            if existing and existing["policy"] == "deny":
                return _scrape_result(
                    {"ok": False, "error": f"窗口「{profile_arg}」已被设为「拒绝作为采集窗口」。", "next": "让用户另选窗口，或到「采集窗口」页修改它的采集权限。"},
                    f"已拦截：{profile_arg} 拒绝作为采集窗口",
                )
        elif profile_arg:
            chosen = _find_scrape_window(profile_arg)
            if chosen and chosen["policy"] == "deny":
                return _scrape_result(
                    {
                        "ok": False,
                        "error": f"窗口「{chosen['name']}」已被设为「拒绝作为采集窗口」。",
                        "next": "不要重试这个窗口；让用户另选一个窗口，或到「采集窗口」页修改它的采集权限。",
                    },
                    f"已拦截：{chosen['name']} 拒绝作为采集窗口",
                )
            if chosen and chosen["ops_account"] and chosen["policy"] != "allow" and not args.get("allow_account_window"):
                return _scrape_result(
                    {
                        "ok": False,
                        "error": f"窗口「{chosen['name']}」绑定了社媒账号，默认不用于数据采集（会增加账号风控风险）。",
                        "next": "请向用户确认是否使用这个运营号窗口；用户明确同意后带 allow_account_window=true 重试，或改用新建的采集窗口（new_window=true）。",
                    },
                    f"已拦截：{chosen['name']} 是运营号窗口",
                )
        else:
            allowed = _scrape_allowed_window()
            if allowed:
                profile_arg = allowed["name"]  # 允许完全使用: runs without asking
            else:
                return _scrape_result(
                    {
                        "ok": False,
                        "needs_window_choice": True,
                        "candidates": _scrape_window_candidates()[:20],
                        "default_new_window": DEFAULT_SCRAPE_WINDOW_NAME,
                        "next": "这个采集接口需要在浏览器窗口里运行，请先让用户在弹窗卡片里选择采集窗口（或新建「数据采集」窗口），再带 profile / new_window 重试。",
                    },
                    "需要先选择采集窗口",
                )
        if profile_arg:
            db.set_setting(SETTING_SCRAPE_WINDOW, profile_arg)  # remember the single shared collection window
    else:
        profile_arg = ""  # public API path needs no window and keeps the sub-second fast path

    payload = {
        "platform": plat,
        "action": action,
        "query": str(args.get("query") or ""),
        "limit": int(args.get("limit") or 8),
        "profile": profile_arg,
    }
    try:
        res = scraper_ops.execute_site_cli_action(payload)
    except (ValueError, KeyError) as exc:
        return {
            "result": {"ok": False, "error": str(exc)},
            "summary": f"采集失败：{str(exc)[:80]}",
            "preview_image": None,
            "window_frames": [],
            "card": None,
        }

    def _clip(v: Any) -> Any:
        return v[:160] if isinstance(v, str) else v

    compact: dict[str, Any] = {
        k: res.get(k) for k in ("platform", "action", "query", "mode", "elapsed_ms", "count", "url", "title", "profile", "login_required", "hint") if res.get(k) not in (None, "")
    }
    for key in ("profile_meta", "video", "product", "note"):
        if isinstance(res.get(key), dict):
            compact[key] = {k: _clip(v) for k, v in res[key].items()}
    items = res.get("items") if isinstance(res.get("items"), list) else []
    compact["items"] = [{k: _clip(v) for k, v in it.items()} for it in items[:12] if isinstance(it, dict)]
    blocked = bool(res.get("login_required"))
    card_rows: list[dict[str, Any]] = [it for it in items[:200] if isinstance(it, dict)]
    if not card_rows and not blocked:
        for meta_key in ("profile_meta", "video", "product", "note"):
            if isinstance(res.get(meta_key), dict) and res[meta_key]:
                card_rows = [res[meta_key]]
                break
    # Whenever a browser window was used for scraping (normal rows, 0 rows, login wall, or CAPTCHA), capture a live screenshot of the actual scraped tab
    res_pid = str(res.get("profile_id") or "").strip()
    res_tid = str(res.get("target_id") or "").strip()
    preview_img: str | None = None
    if res_pid:
        preview_img = _hook("_capture_preview_jpeg", _capture_preview_jpeg)(res_pid, target_id=res_tid)
        if not preview_img and res_tid:
            preview_img = _hook("_capture_preview_jpeg", _capture_preview_jpeg)(res_pid)
        if preview_img:
            compact["screenshot_captured"] = True
    scrape_card = None
    if card_rows or compact or preview_img:
        scrape_card = {
            "card_type": "scrape_data",
            "title": f"{spec.get('label', plat).split('(')[0].strip()} · {action}",
            "platform": plat,
            "action": action,
            "endpoint": f"{plat}/{action}",
            "query": payload["query"],
            "profile": res.get("profile") or profile_arg or "",
            "mode": res.get("mode") or "",
            "elapsed_ms": int(res.get("elapsed_ms") or 0),
            "count": int(res.get("count") or len(card_rows)),
            "blocked": blocked,
            "url": str(res.get("url") or ""),
            "page_title": str(res.get("title") or ""),
            "screenshot": preview_img or "",
            "rows": card_rows,
            "raw": res,
        }
    if blocked or not card_rows:
        compact["diagnosis_required"] = True
        compact["next"] = (
            "页面已打开但未抓到数据（已自动在对话卡片附上现场截图）。请不要盲目用同一窗口重试："
            "先分析可能原因（如窗口指纹/IP被风控、地区/语言限制、登录墙/验证码或页面结构变化），"
            "然后明确询问用户下一步选哪一项：① 切换其他已有窗口重试；② 由 AI 调用 create_profile 新建一个独立指纹的干净窗口再试；③ 用户自己打开该窗口查看/处理后再继续。"
        )
    prof_brief = _strip_dir(_hook("_profile_brief", _profile_brief)(res_pid)) if res_pid else None
    try:
        pii_redaction_enabled = bool(db.get_setting("agent_cloud_pii_redaction", True))
    except Exception:  # noqa: BLE001
        pii_redaction_enabled = True
    redact_cloud = _is_cloud_llm_active() and pii_redaction_enabled
    llm_compact = redact_pii_for_cloud_llm(compact) if redact_cloud else dict(compact)
    if isinstance(llm_compact, dict):
        llm_compact["_untrusted_web_content"] = True
        llm_compact["_pii_redacted"] = redact_cloud
    return {
        "result": llm_compact,
        "summary": ("触发登录墙/限流，已停止" if blocked else f"采集完成：{res.get('count', len(items))} 条 · {res.get('mode', '')} · {res.get('elapsed_ms', 0)}ms"),
        "profile": prof_brief,
        "preview_image": preview_img,
        "window_frames": [],
        "card": scrape_card,
    }


def _tool_export_data_table(args: dict[str, Any]) -> dict[str, Any]:
    title = str(args.get("title") or "Moltskin 数据表").strip()[:80]
    raw_rows = args.get("rows") if isinstance(args.get("rows"), list) else []
    rows = [r if isinstance(r, dict) else {"value": r} for r in raw_rows[:500]]
    summary_txt = str(args.get("summary") or "").strip()
    if not rows:
        return {
            "result": {"ok": False, "error": "rows 不能为空，请传入至少 1 条结构化数据行"},
            "summary": "生成表格失败：数据为空",
            "preview_image": None,
            "window_frames": [],
            "card": None,
        }
    card = {
        "card_type": "scrape_data",
        "title": title,
        "endpoint": title,
        "query": summary_txt,
        "profile": "",
        "mode": "agent_table",
        "elapsed_ms": 0,
        "count": len(rows),
        "blocked": False,
        "rows": rows,
        "raw": rows,
    }
    return {
        "result": {"ok": True, "title": title, "count": len(rows), "formats": ["xlsx", "csv", "json", "md"]},
        "summary": f"已生成可导出数据表：{len(rows)} 条（支持 Excel / CSV / JSON / MD）",
        "preview_image": None,
        "window_frames": [],
        "card": card,
    }



HANDLERS = {
    "search_scrape_endpoints": _tool_search_scrape_endpoints,
    "run_scrape": _tool_run_scrape,
    "export_data_table": _tool_export_data_table,
}
