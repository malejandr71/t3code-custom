# ruff: noqa: F401
"""Multi-Platform Site CLI orchestrator & public facade (`moltskin-browser site`).

This module is intentionally kept thin (~380 lines). The underlying implementation is
modularized inside `moltskin/site_adapters/`:
- `specs.py`: platform registry, aliases, and query rules
- `urls.py`: target URL normalizers and builders
- `fast_api.py`: Tier 1 sub-second public API fast paths
- `network_parsers.py`: isolated `window.fetch` JSON & passive CDP network interceptors
- `dom_extractors.py`: isolated-world DOM extractors & generic DOM-drift fallback snapshot
- `registry.py`: 2-tier support metadata & hot-loadable `~/.moltskin/adapters/*.py`
"""

from __future__ import annotations

import json
import shutil
import time
from typing import Any
from urllib.parse import urlparse

from .site_adapters import (
    get_custom_adapter,
    get_platform_support_meta,
    list_custom_adapters,
    load_custom_adapters,
)
from .site_adapters.dom_extractors import (
    _HARVEST_RULES,
    _extract_generic_fallback_snapshot,
    _extractor_js,
    _generic_fallback_snapshot_js,
    _harvest_js,
)
from .site_adapters.fast_api import (
    _http_get_json,
    _try_direct_fast_path,
)
from .site_adapters.network_parsers import (
    NETWORK_JSON_RULES,
    _WINDOW_FETCH_ALLOWED_HOSTS,
    _WINDOW_FETCH_COOLDOWN_SEC,
    _WINDOW_FETCH_JSON_ONLY,
    _WINDOW_FETCH_MIN_INTERVAL_SEC,
    _build_reddit_json_url,
    _build_window_fetch_spec,
    _is_allowed_window_fetch_url,
    _parse_network_json,
    _parse_reddit_json,
    _parse_window_fetch_responses,
    _reddit_post_id,
    _reddit_sub,
    _reddit_user,
    _strip_html_tags,
    _try_window_fetch_path,
    _window_fetch_cooldown_until,
    _window_fetch_last_at,
)
from .site_adapters.specs import (
    EXTERNAL_CLIS,
    NO_QUERY_ACTIONS,
    OPTIONAL_QUERY_ACTIONS,
    PLATFORM_ALIASES,
    SITE_SPECS,
    resolve_platform,
)
from .site_adapters.urls import (
    _normalize_amazon_product_url,
    _normalize_handle,
    _normalize_yt_url,
    build_site_url,
)


def list_site_directory() -> dict[str, Any]:
    """Return all built-in platform CLIs (with support tiers), custom adapters, and host CLIs."""
    load_custom_adapters()
    external = []
    for item in EXTERNAL_CLIS:
        path = shutil.which(item["binary"])
        external.append({**item, "installed": bool(path), "path": path or ""})
    builtin_sites = []
    for key, spec in SITE_SPECS.items():
        tier_meta = get_platform_support_meta(key)
        builtin_sites.append(
            {
                "platform": key,
                "label": spec["label"],
                "actions": list(spec["actions"]),
                "examples": list(spec["examples"]),
                **tier_meta,
            }
        )
    custom_list = list_custom_adapters()
    total_actions = sum(len(s["actions"]) for s in SITE_SPECS.values())
    return {
        "platforms_count": len(SITE_SPECS),
        "actions_count": total_actions,
        "builtin_sites": builtin_sites,
        "custom_adapters": custom_list,
        "external_official_clis": external,
    }


def format_site_output(payload: dict[str, Any], fmt: str = "json") -> str:
    """Render a site CLI result or directory as `json`, `md`, or `table`."""
    mode = (fmt or "json").strip().lower()
    if mode == "json":
        return json.dumps(payload, ensure_ascii=False, indent=2)

    # Directory formatting
    if "builtin_sites" in payload:
        rows = payload["builtin_sites"]
        lines = [
            f"# Moltskin Platform CLI Hub ({payload.get('platforms_count', len(rows))} Platforms · {payload.get('actions_count', 0)} Actions)",
            "",
            "| Platform | Actions | Example |",
            "| :--- | :--- | :--- |",
        ]
        for s in rows:
            ex = (s.get("examples") or [""])[0]
            lines.append(f"| **{s['label']}** (`{s['platform']}`) | `{', '.join(s['actions'])}` | `{ex}` |")
        ext = payload.get("external_official_clis") or []
        if ext:
            lines += ["", "### External Official CLIs Detected"]
            for e in ext:
                st = "installed" if e.get("installed") else "not installed"
                lines.append(f"- **{e['name']}** ({e['platform']}): {st}")
        return "\n".join(lines)

    header = f"[{payload.get('platform', '')} {payload.get('action', '')}]"
    if payload.get("query"):
        header += f" {payload['query']}"
    if payload.get("elapsed_ms") is not None:
        header += f" ({payload['elapsed_ms']}ms · {payload.get('mode', '')})"

    # Compact terminal table (also prints profile_meta header if present)
    pm = payload.get("profile_meta")
    meta_lines: list[str] = []
    if isinstance(pm, dict) and pm:
        nm = pm.get("name") or ""
        stats_raw = pm.get("stats")
        if isinstance(stats_raw, list) and stats_raw:
            stat_str = " · ".join(str(x) for x in stats_raw)
        else:
            stat_str = " · ".join(f"{k}: {pm[k]}" for k in ("followers", "following", "likes", "videos") if pm.get(k) not in ("", None, 0))
        if nm or stat_str:
            meta_lines.append(f"Creator: {nm}" + (f" ({stat_str})" if stat_str else ""))
        if pm.get("bio"):
            meta_lines.append(f"Bio: {str(pm['bio'])[:140]}")

    items = payload.get("items")
    if isinstance(items, list) and items:
        cols = [k for k in ("title", "repo", "author", "price", "views", "points", "stars", "likes", "duration", "meta", "url") if any(k in it and it[k] not in ("", None) for it in items)]
        if not cols:
            cols = list(items[0].keys())[:5]
        if mode == "md":
            lines = [f"### {header}", *meta_lines, "", "| # | " + " | ".join(cols) + " |", "| ---: | " + " | ".join([":---"] * len(cols)) + " |"]
            for idx, it in enumerate(items, 1):
                vals = [str(it.get(c, "")).replace("|", "\\|").replace("\n", " ")[:90] for c in cols]
                lines.append(f"| {idx} | " + " | ".join(vals) + " |")
            return "\n".join(lines)
        lines = [header, *meta_lines, "-" * min(96, max(40, len(header) + 8))]
        for idx, it in enumerate(items, 1):
            primary = str(it.get("title") or it.get("repo") or it.get("text") or "").replace("\n", " ")[:76]
            extras = [str(it.get(k)) for k in ("author", "price", "views", "points", "stars", "duration", "meta") if it.get(k) not in ("", None)]
            lines.append(f"{idx:>2}. {primary}")
            if extras:
                lines.append(f"    {' · '.join(extras)}")
            if it.get("url"):
                lines.append(f"    {it['url']}")
        return "\n".join(lines)
    if meta_lines:
        return "\n".join([header, "-" * min(96, max(40, len(header) + 8)), *meta_lines])

    return f"{header}\n" + json.dumps(payload, ensure_ascii=False, indent=2)


def _resolve_profile_choice(
    session: Any,
    platform: str,
    spec: dict[str, Any],
    explicit_profile: str = "",
) -> tuple[str, dict[str, Any] | None]:
    """Resolve the target profile name and its existing metadata (if any)."""
    chosen = (explicit_profile or "").strip()
    existing: list[dict[str, Any]] = []
    if hasattr(session, "list_profiles"):
        try:
            existing = list(session.list_profiles() or [])
        except Exception:
            existing = []
    by_name = {str(x.get("name") or ""): x for x in existing if isinstance(x, dict)}
    by_id = {str(x.get("id") or ""): x for x in existing if isinstance(x, dict)}

    if chosen:
        return chosen, by_name.get(chosen) or by_id.get(chosen)

    if spec["default_profile"] in by_name:
        return spec["default_profile"], by_name[spec["default_profile"]]

    for x in existing:
        if not isinstance(x, dict):
            continue
        nm = str(x.get("name") or "").lower()
        if platform == "amazon" and ("店" in nm or "store" in nm):
            continue
        if platform in nm or spec["label"].split()[0].lower() in nm:
            return str(x["name"]), x

    return f"cli-{platform}", None


def _profile_has_proxy(profile_meta: dict[str, Any] | None) -> bool:
    if not isinstance(profile_meta, dict):
        return False
    return bool(
        profile_meta.get("proxy_id")
        or profile_meta.get("proxy")
        or profile_meta.get("proxy_server")
    )


def _norm_url_cmp(url: str) -> str:
    return (url or "").strip().rstrip("/")


def _is_stale_navigation(cur_url: str, previous_url: str, target_url: str) -> bool:
    """Return True if the page is still on blank or the previous tab URL before commit."""
    cur = _norm_url_cmp(cur_url)
    if cur in ("", "about:blank", "chrome://newtab", "chrome://new-tab-page"):
        return True
    prev = _norm_url_cmp(previous_url)
    tgt = _norm_url_cmp(target_url)
    if prev and prev != tgt and cur == prev:
        return True
    return False


# ---------------------------------------------------------------------------
# Tier 1B: Allowlisted Isolated-World Window Fetch (100-350ms, respects
# profile proxy + Chromium TLS + cookies, zero main-world / signing bypass)
# ---------------------------------------------------------------------------



def run_site_action(
    session: Any,
    platform: str,
    action: str,
    *,
    query: str = "",
    profile: str = "",
    limit: int = 8,
    kernel: str = "",
    proxy: str = "",
    wait_seconds: float = 10.0,
) -> dict[str, Any]:
    """Execute a platform CLI action (custom adapter, fast API, Network JSON, DOM, or fallback snapshot)."""
    t0 = time.monotonic()
    load_custom_adapters()
    p = resolve_platform(platform)
    a = (action or "").strip().lower()

    # Layer 0: Hot-loaded user/community adapter override (or brand-new custom platform)
    custom = get_custom_adapter(p, a)
    if custom is not None:
        out = custom.run(
            session,
            a,
            query=query,
            limit=limit,
            profile=profile,
            kernel=kernel,
            proxy=proxy,
            wait_seconds=wait_seconds,
        )
        res_dict = dict(out) if isinstance(out, dict) else {"result": out}
        res_dict.setdefault("platform", p)
        res_dict.setdefault("action", a)
        res_dict.setdefault("query", query)
        res_dict.setdefault("mode", "custom_adapter")
        res_dict.setdefault("support_tier", "custom")
        res_dict.setdefault("adapter_source", custom.source_path)
        res_dict.setdefault("elapsed_ms", int((time.monotonic() - t0) * 1000))
        return res_dict

    if p not in SITE_SPECS:
        raise ValueError(f"Unknown platform '{platform}'. Available: {', '.join(SITE_SPECS)}")
    spec = SITE_SPECS[p]
    if a not in spec["actions"]:
        raise ValueError(f"Unsupported action '{action}' for {p}. Available: {', '.join(spec['actions'])}")
    requires_query = a not in NO_QUERY_ACTIONS and (p, a) not in OPTIONAL_QUERY_ACTIONS
    if requires_query and not (query or "").strip():
        raise ValueError(f"'{a}' on {p} requires a target query / URL / handle.")

    tier_meta = get_platform_support_meta(p)
    chosen_profile, matched_profile = _resolve_profile_choice(session, p, spec, profile)

    # Tier 1: Sub-second public API fast path only when no custom profile/proxy is requested
    # AND the resolved default profile does not have a proxy bound (fail-closed OPSEC).
    if not profile and not proxy and not _profile_has_proxy(matched_profile):
        fast = _try_direct_fast_path(p, a, query, limit, t0=t0)
        if fast is not None:
            fast.setdefault("support_tier", tier_meta["support_tier"])
            return fast

    # Tier 2: Isolated browser
    #   1B: Allowlisted unsigned public JSON fetch inside isolated world (100-350ms, proxy-safe)
    #   2A: Passive CDP Network JSON capture
    #   2B: Isolated-world DOM extractor
    #   2C: Graceful generic snapshot fallback when vertical DOM selectors drift
    target_url = build_site_url(p, a, query)
    allow_create = bool(proxy or kernel or not (profile or "").strip())
    prof_info = session.use_profile(chosen_profile, create=allow_create, kernel=kernel, proxy=proxy)

    win_fetch_res = _try_window_fetch_path(
        session,
        p,
        a,
        query,
        limit,
        profile_info=prof_info,
        chosen_profile=chosen_profile,
        target_url=target_url,
        t0=t0,
        min_interval_sec=_WINDOW_FETCH_MIN_INTERVAL_SEC,
    )
    if win_fetch_res is not None:
        win_fetch_res.setdefault("support_tier", tier_meta["support_tier"])
        return win_fetch_res

    already_navigated = False
    net_rule = NETWORK_JSON_RULES.get((p, a))
    if net_rule and hasattr(session, "capture_network_json"):
        try:
            cap_res = session.capture_network_json(
                target_url,
                net_rule["patterns"],
                timeout=min(max(2.5, float(wait_seconds)), 4.5),
                min_captures=int(net_rule.get("min_captures", 1)),
                max_captures=int(net_rule.get("max_captures", 6)),
                settle_seconds=float(net_rule.get("settle_seconds", 0.35)),
            )
            already_navigated = True
            captures = cap_res.get("captures") if isinstance(cap_res, dict) else []
            parsed = _parse_network_json(p, a, captures or [], limit=limit)
            if parsed is not None:
                elapsed_ms = int((time.monotonic() - t0) * 1000)
                result: dict[str, Any] = {
                    "platform": p,
                    "action": a,
                    "query": query,
                    "mode": "network_intercept",
                    "support_tier": tier_meta["support_tier"],
                    "elapsed_ms": elapsed_ms,
                    "profile": prof_info.get("name") or chosen_profile,
                    "profile_id": prof_info.get("id") or "",
                    "url": target_url,
                    "captured_apis": [str(c.get("url") or "") for c in (captures or [])[:6]],
                }
                for k in ("profile_meta", "video", "note"):
                    if k in parsed:
                        result[k] = parsed[k]
                if "items" in parsed:
                    result["count"] = len(parsed["items"])
                    result["items"] = parsed["items"]
                return result
        except Exception:
            pass

    previous_url = ""
    if not already_navigated:
        nav_info = session.open_or_reuse_tab(target_url, wait=False)
        previous_url = str(nav_info.get("previous_url") or "") if isinstance(nav_info, dict) else ""

    extractor = _extractor_js(p, a, limit)
    deadline = time.monotonic() + max(2.0, float(wait_seconds))
    extracted: dict[str, Any] = {"url": target_url, "title": "", "items": []}
    while True:
        try:
            res = session.js(extractor, isolated=True, await_promise=True)
            if isinstance(res, dict) and isinstance(res.get("result"), dict):
                payload = res["result"]
            elif isinstance(res, dict) and isinstance(res.get("value"), dict):
                payload = res["value"]
            else:
                payload = res
            if isinstance(payload, dict):
                cur_url = str(payload.get("url") or "")
                if _is_stale_navigation(cur_url, previous_url, target_url):
                    if time.monotonic() >= deadline:
                        break
                    time.sleep(0.2)
                    continue
                extracted = payload
                done = bool(
                    extracted.get("items")
                    or extracted.get("has_transcript")
                    or extracted.get("product")
                    or extracted.get("note")
                    or extracted.get("video")
                    or extracted.get("login_required")
                    or (
                        a != "channel"
                        and extracted.get("profile_meta")
                        and any(extracted["profile_meta"].values())
                    )
                )
                if done:
                    break
        except Exception:
            pass
        if time.monotonic() >= deadline:
            break
        time.sleep(0.2)

    elapsed_ms = int((time.monotonic() - t0) * 1000)
    result: dict[str, Any] = {
        "platform": p,
        "action": a,
        "query": query,
        "mode": "isolated_browser",
        "support_tier": tier_meta["support_tier"],
        "elapsed_ms": elapsed_ms,
        "profile": prof_info.get("name") or chosen_profile,
        "profile_id": prof_info.get("id") or "",
        "url": extracted.get("url") or target_url,
        "title": extracted.get("title") or "",
    }
    for key in ("author", "language", "has_transcript", "segment_count", "transcript_text", "segments", "product", "note", "profile_meta", "video"):
        if key in extracted and extracted[key] not in (None, ""):
            result[key] = extracted[key]
    if "items" in extracted:
        items = extracted.get("items") or []
        result["count"] = len(items)
        result["items"] = items[:limit]
    if extracted.get("login_required"):
        result["login_required"] = True
        result["hint"] = "This platform requires login or verification in the visible Moltskin window."
    else:
        has_structured = bool(
            result.get("items")
            or result.get("has_transcript")
            or result.get("product")
            or result.get("note")
            or result.get("video")
            or (isinstance(result.get("profile_meta"), dict) and any(result["profile_meta"].values()))
        )
        if not has_structured:
            snap = _extract_generic_fallback_snapshot(session, limit=limit)
            if snap is not None:
                result["fallback_used"] = True
                result["fallback_reason"] = "dom_extractor_empty"
                result["fallback_snapshot"] = snap
                if not result.get("title") and snap.get("title"):
                    result["title"] = snap["title"]
                result["hint"] = (
                    "Vertical DOM extractor returned empty (the platform layout may have changed). "
                    "Gracefully fell back to generic page snapshot; you can hot-patch this adapter "
                    "in ~/.moltskin/adapters/."
                )
    return result
