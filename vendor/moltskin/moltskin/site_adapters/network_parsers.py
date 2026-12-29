"""Proxy-safe isolated window.fetch JSON fast paths and passive CDP Network JSON parsers."""

from __future__ import annotations

import json
import re
import time
from typing import Any
from urllib.parse import quote_plus, urlparse


_WINDOW_FETCH_ALLOWED_HOSTS: frozenset[str] = frozenset({
    "hn.algolia.com",
    "api.github.com",
    "www.reddit.com",
})
_WINDOW_FETCH_MIN_INTERVAL_SEC: float = 0.8
_WINDOW_FETCH_COOLDOWN_SEC: float = 120.0
_WINDOW_FETCH_JSON_ONLY: frozenset[tuple[str, str]] = frozenset(
    ("reddit", a) for a in (
        "rising", "controversial", "comments", "user_posts", "user_comments", "user_about",
        "subreddit_info", "subreddit_rules", "search_subreddits", "search_users", "search_comments",
        "trending", "domain", "new", "top",
    )
)
_window_fetch_last_at: dict[str, float] = {}
_window_fetch_cooldown_until: dict[str, float] = {}


def _reddit_sub(q: str) -> str:
    return re.sub(r"^/?r/", "", (q or "").strip()).strip("/")


def _reddit_user(q: str) -> str:
    u = re.sub(r"^https?://(www\.)?reddit\.com", "", (q or "").strip())
    return re.sub(r"^/?(u|user)/", "", u).strip("/").split("/")[0]


def _reddit_post_id(q: str) -> str:
    m = re.search(r"/comments/([a-z0-9]+)", q or "", re.I)
    return m.group(1) if m else re.sub(r"[^a-z0-9]", "", (q or "").lower())[:12]


def _build_reddit_json_url(action: str, q: str, lim: int) -> str | None:
    """Hardcoded public Reddit ``.json`` endpoints (unsigned, same-site, read-only)."""
    base = "https://www.reddit.com"
    tail = f"limit={lim}&raw_json=1"
    sub = _reddit_sub(q)
    if action == "popular":
        return f"{base}/r/popular/hot.json?{tail}"
    if action in ("hot", "new", "top", "rising", "controversial") and action != "hot":
        path = f"/r/{quote_plus(sub)}" if sub else ""
        extra = "&t=week" if action in ("top", "controversial") else ""
        return f"{base}{path}/{action}.json?{tail}{extra}"
    if action == "comments" and _reddit_post_id(q):
        return f"{base}/comments/{_reddit_post_id(q)}.json?limit={lim}&raw_json=1&depth=1"
    if action in ("user_posts", "user_comments", "user_about") and _reddit_user(q):
        u = quote_plus(_reddit_user(q))
        leaf = {"user_posts": "submitted.json?" + tail, "user_comments": "comments.json?" + tail, "user_about": "about.json?raw_json=1"}[action]
        return f"{base}/user/{u}/{leaf}"
    if action == "subreddit_info" and sub:
        return f"{base}/r/{quote_plus(sub)}/about.json?raw_json=1"
    if action == "subreddit_rules" and sub:
        return f"{base}/r/{quote_plus(sub)}/about/rules.json?raw_json=1"
    if action == "search_subreddits" and q:
        return f"{base}/subreddits/search.json?q={quote_plus(q)}&{tail}"
    if action == "search_users" and q:
        return f"{base}/users/search.json?q={quote_plus(q)}&{tail}"
    if action == "search_comments" and q:
        return f"{base}/search.json?q={quote_plus(q)}&type=comment&{tail}"
    if action == "trending":
        return f"{base}/api/trending_searches_v1.json?raw_json=1"
    if action == "domain" and q:
        return f"{base}/domain/{quote_plus(q.strip('/'))}/.json?{tail}"
    return None


def _build_window_fetch_spec(
    platform: str,
    action: str,
    query: str,
    limit: int,
) -> dict[str, Any] | None:
    """Return hardcoded unsigned public JSON spec for isolated-world fetch, or None."""
    lim = max(1, min(30, int(limit or 8)))
    q = (query or "").strip()

    if platform == "hn" and action in ("top", "search"):
        api_url = (
            f"https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage={lim}"
            if action == "top"
            else f"https://hn.algolia.com/api/v1/search?query={quote_plus(q)}&tags=story&hitsPerPage={lim}"
        )
        return {"origin": "https://news.ycombinator.com/", "urls": [api_url], "credentials": "omit"}

    if platform == "github" and action == "search" and q:
        return {
            "origin": "https://github.com/",
            "urls": [f"https://api.github.com/search/repositories?q={quote_plus(q)}&sort=stars&per_page={lim}"],
            "credentials": "omit",
        }

    if platform == "github" and action == "repo" and q:
        slug = re.sub(r"^https?://github\.com/", "", q).strip("/")
        parts = slug.split("/")
        if len(parts) >= 2:
            return {
                "origin": "https://github.com/",
                "urls": [f"https://api.github.com/repos/{parts[0]}/{parts[1]}"],
                "credentials": "omit",
            }

    if platform == "reddit" and action == "hot":
        sub = re.sub(r"^/?r/", "", q).strip("/") or "popular"
        return {
            "origin": "https://www.reddit.com/",
            "urls": [f"https://www.reddit.com/r/{quote_plus(sub)}/hot.json?limit={lim}&raw_json=1"],
            "credentials": "include",
        }

    if platform == "reddit" and action == "search" and q:
        return {
            "origin": "https://www.reddit.com/",
            "urls": [f"https://www.reddit.com/search.json?q={quote_plus(q)}&limit={lim}&sort=relevance&raw_json=1"],
            "credentials": "include",
        }

    if platform == "reddit":
        spec = _build_reddit_json_url(action, q, lim)
        if spec:
            return {"origin": "https://www.reddit.com/", "urls": [spec], "credentials": "include"}

    return None


def _is_allowed_window_fetch_url(url: str) -> bool:
    try:
        parsed = urlparse(url)
        return parsed.scheme == "https" and (parsed.hostname or "").lower() in _WINDOW_FETCH_ALLOWED_HOSTS
    except Exception:
        return False


def _parse_reddit_json(action: str, data: Any, lim: int) -> dict[str, Any] | None:
    def children(d: Any) -> list[dict[str, Any]]:
        raw = ((d or {}).get("data") or {}).get("children") or [] if isinstance(d, dict) else []
        return [c.get("data") for c in raw if isinstance(c, dict) and isinstance(c.get("data"), dict)]

    def post_item(d: dict[str, Any]) -> dict[str, Any]:
        pl = str(d.get("permalink") or "")
        return {
            "title": str(d.get("title") or ""), "author": str(d.get("author") or ""),
            "subreddit": str(d.get("subreddit_name_prefixed") or ""), "points": d.get("score") or 0,
            "comments": d.get("num_comments") or 0,
            "url": f"https://www.reddit.com{pl}" if pl.startswith("/") else str(d.get("url") or ""),
        }

    if action in ("popular", "new", "top", "rising", "controversial", "user_posts", "domain"):
        items = [post_item(d) for d in children(data) if d.get("title")][:lim]
        return {"items": items} if items else None
    if action in ("user_comments", "search_comments"):
        items = []
        for d in children(data)[:lim]:
            pl = str(d.get("permalink") or "")
            items.append({
                "author": str(d.get("author") or ""), "text": str(d.get("body") or "")[:300],
                "subreddit": str(d.get("subreddit_name_prefixed") or ""), "points": d.get("score") or 0,
                "title": str(d.get("link_title") or ""),
                "url": f"https://www.reddit.com{pl}" if pl.startswith("/") else "",
            })
        return {"items": items} if items else None
    if action == "comments":
        if not isinstance(data, list) or len(data) < 2:
            return None
        head = children(data[0])
        items = [
            {"author": str(d.get("author") or ""), "text": str(d.get("body") or "")[:300],
             "points": d.get("score") or 0,
             "url": f"https://www.reddit.com{d.get('permalink')}" if str(d.get("permalink") or "").startswith("/") else ""}
            for d in children(data[1]) if d.get("body")
        ][:lim]
        out: dict[str, Any] = {"items": items}
        if head:
            out["video"] = {
                "title": str(head[0].get("title") or ""), "author": str(head[0].get("author") or ""),
                "subreddit": str(head[0].get("subreddit_name_prefixed") or ""),
                "points": head[0].get("score") or 0, "comments": head[0].get("num_comments") or 0,
                "text": str(head[0].get("selftext") or "")[:400],
            }
        return out if items or head else None
    if action == "user_about":
        d = (data.get("data") or {}) if isinstance(data, dict) else {}
        if not d.get("name"):
            return None
        return {"profile_meta": {
            "name": str(d.get("name") or ""), "followers": d.get("link_karma") or 0,
            "likes": d.get("comment_karma") or 0, "bio": str((d.get("subreddit") or {}).get("public_description") or "")[:240],
            "created_utc": d.get("created_utc") or 0,
        }}
    if action == "subreddit_info":
        d = (data.get("data") or {}) if isinstance(data, dict) else {}
        if not d.get("display_name"):
            return None
        return {"profile_meta": {
            "name": str(d.get("display_name_prefixed") or ""), "followers": d.get("subscribers") or 0,
            "active_users": d.get("active_user_count") or 0, "bio": str(d.get("public_description") or "")[:240],
            "created_utc": d.get("created_utc") or 0,
        }}
    if action == "subreddit_rules":
        rules = data.get("rules") if isinstance(data, dict) else None
        if not rules:
            return None
        return {"items": [
            {"title": str(r.get("short_name") or ""), "text": str(r.get("description") or "")[:300], "url": ""}
            for r in rules[:lim]
        ]}
    if action == "search_subreddits":
        items = [
            {"title": str(d.get("display_name_prefixed") or ""), "points": d.get("subscribers") or 0,
             "text": str(d.get("public_description") or "")[:200],
             "url": f"https://www.reddit.com{d.get('url')}" if str(d.get("url") or "").startswith("/") else ""}
            for d in children(data)[:lim]
        ]
        return {"items": items} if items else None
    if action == "search_users":
        items = [
            {"title": str(d.get("name") or ""), "points": d.get("link_karma") or 0,
             "url": f"https://www.reddit.com/user/{d.get('name')}/"}
            for d in children(data)[:lim] if d.get("name")
        ]
        return {"items": items} if items else None
    if action == "trending":
        raw = data.get("trending_searches") if isinstance(data, dict) else None
        if not raw:
            return None
        return {"items": [
            {"title": str(t.get("display_string") or t.get("query_string") or ""),
             "url": f"https://www.reddit.com/search/?q={quote_plus(str(t.get('query_string') or ''))}"}
            for t in raw[:lim]
        ]}
    return None


def _parse_window_fetch_responses(
    platform: str,
    action: str,
    payloads: list[Any],
    limit: int,
) -> dict[str, Any] | None:
    lim = max(1, min(30, int(limit or 8)))
    if not payloads or not isinstance(payloads[0], (dict, list)):
        return None
    data = payloads[0]
    if platform == "reddit" and action not in ("comments",) and not isinstance(data, dict):
        return None
    if platform != "reddit" and not isinstance(data, dict):
        return None
    if platform == "reddit" and action != "hot" and action != "search":
        return _parse_reddit_json(action, data, lim)

    if platform == "hn" and action in ("top", "search"):
        hits = data.get("hits") or []
        if not hits:
            return None
        items = [
            {
                "title": h.get("title") or "",
                "author": h.get("author") or "",
                "points": h.get("points") or 0,
                "comments": h.get("num_comments") or 0,
                "url": h.get("url") or f"https://news.ycombinator.com/item?id={h.get('objectID', '')}",
            }
            for h in hits[:lim]
        ]
        return {"items": items}

    if platform == "github" and action == "search":
        raw = data.get("items") or []
        if not raw:
            return None
        items = [
            {
                "repo": r.get("full_name") or "",
                "stars": r.get("stargazers_count") or 0,
                "language": r.get("language") or "",
                "description": (r.get("description") or "")[:180],
                "url": r.get("html_url") or "",
            }
            for r in raw[:lim]
        ]
        return {"items": items}

    if platform == "github" and action == "repo":
        if not data.get("full_name"):
            return None
        return {
            "items": [
                {
                    "repo": data.get("full_name") or "",
                    "stars": data.get("stargazers_count") or 0,
                    "forks": data.get("forks_count") or 0,
                    "language": data.get("language") or "",
                    "description": (data.get("description") or "")[:240],
                    "url": data.get("html_url") or "",
                }
            ]
        }

    if platform == "reddit" and action in ("hot", "search"):
        children = (data.get("data") or {}).get("children") or []
        if not children:
            return None
        items = []
        for ch in children[:lim]:
            post = ch.get("data") if isinstance(ch, dict) else None
            if not isinstance(post, dict) or not post.get("title"):
                continue
            permalink = str(post.get("permalink") or "")
            items.append({
                "title": str(post.get("title") or ""),
                "author": str(post.get("author") or ""),
                "subreddit": str(post.get("subreddit_name_prefixed") or ""),
                "points": post.get("score") or 0,
                "comments": post.get("num_comments") or 0,
                "url": f"https://www.reddit.com{permalink}" if permalink.startswith("/") else str(post.get("url") or ""),
            })
        return {"items": items} if items else None

    return None


def _try_window_fetch_path(
    session: Any,
    platform: str,
    action: str,
    query: str,
    limit: int,
    *,
    profile_info: dict[str, Any],
    chosen_profile: str,
    target_url: str,
    t0: float,
    min_interval_sec: float | None = None,
) -> dict[str, Any] | None:
    """Execute allowlisted unsigned JSON fetch inside isolated world with rate-limit & circuit breaker."""
    spec = _build_window_fetch_spec(platform, action, query, limit)
    if spec is None or not hasattr(session, "js"):
        return None
    urls = [u for u in spec["urls"] if _is_allowed_window_fetch_url(u)]
    if len(urls) != len(spec["urls"]):
        return None

    breaker_key = f"{platform}:{profile_info.get('id') or chosen_profile}"
    now = time.monotonic()
    cooldown_left = _window_fetch_cooldown_until.get(breaker_key, 0.0) - now
    if cooldown_left > 0:
        if (platform, action) in _WINDOW_FETCH_JSON_ONLY:
            # No meaningful DOM fallback exists: fail fast instead of burning wait_seconds.
            return {
                "platform": platform, "action": action, "query": query, "mode": "window_fetch",
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "profile": profile_info.get("name") or chosen_profile,
                "profile_id": profile_info.get("id") or "", "url": target_url,
                "count": 0, "items": [], "login_required": True,
                "hint": f"该窗口刚被平台限流，熔断冷却中（剩余约 {int(cooldown_left)}s），已跳过请求。请稍后重试，或在可见窗口手动验证。",
            }
        return None

    last_at = _window_fetch_last_at.get(breaker_key, 0.0)
    gap = now - last_at
    if last_at > 0 and gap < _WINDOW_FETCH_MIN_INTERVAL_SEC:
        time.sleep(_WINDOW_FETCH_MIN_INTERVAL_SEC - gap)
    _window_fetch_last_at[breaker_key] = time.monotonic()

    # Only navigate to seed origin when credentials='include' and no tab on that host is open yet.
    creds = str(spec.get("credentials") or "omit")
    if creds == "include" and hasattr(session, "open_or_reuse_tab"):
        try:
            need_seed = True
            if hasattr(session, "client") and hasattr(session.client, "list_pages") and getattr(session, "active_profile_id", ""):
                seed_host = (urlparse(spec["origin"]).hostname or "").replace("www.", "")
                for t in session.client.list_pages(session.active_profile_id):
                    if seed_host and seed_host in str(t.get("url") or ""):
                        session.active_target_id = str(t.get("target_id") or t.get("id") or "")
                        need_seed = False
                        break
            if need_seed:
                session.open_or_reuse_tab(spec["origin"], wait=False)
        except Exception:
            pass

    fetch_js = f"""
    (async () => {{
      const urls = {json.dumps(urls)};
      const out = [];
      for (const u of urls) {{
        const r = await fetch(u, {{ credentials: {json.dumps(creds)}, headers: {{ "Accept": "application/json" }} }});
        if (r.status === 429 || r.status === 401 || r.status === 403) {{
          return {{ blocked_status: r.status, url: u }};
        }}
        if (!r.ok) return {{ error_status: r.status, url: u }};
        out.push(await r.json());
      }}
      return {{ ok: true, payloads: out }};
    }})()
    """
    try:
        res = session.js(fetch_js, isolated=True, await_promise=True)
        payload = res.get("result") if isinstance(res, dict) and isinstance(res.get("result"), dict) else res
    except Exception:
        return None

    if not isinstance(payload, dict):
        return None
    if payload.get("blocked_status") in (401, 403, 429):
        _window_fetch_cooldown_until[breaker_key] = time.monotonic() + _WINDOW_FETCH_COOLDOWN_SEC
        return {
            "platform": platform,
            "action": action,
            "query": query,
            "mode": "window_fetch",
            "elapsed_ms": int((time.monotonic() - t0) * 1000),
            "profile": profile_info.get("name") or chosen_profile,
            "profile_id": profile_info.get("id") or "",
            "url": target_url,
            "count": 0,
            "items": [],
            "login_required": True,
            "hint": f"触发平台限流或访问校验（HTTP {payload['blocked_status']}），已自动冷却熔断 {_WINDOW_FETCH_COOLDOWN_SEC:.0f}s，请在可见指纹窗口手动验证。",
        }
    if not payload.get("ok"):
        return None

    parsed = _parse_window_fetch_responses(platform, action, payload.get("payloads") or [], limit)
    if parsed is None:
        return None

    result: dict[str, Any] = {
        "platform": platform,
        "action": action,
        "query": query,
        "mode": "window_fetch",
        "elapsed_ms": int((time.monotonic() - t0) * 1000),
        "profile": profile_info.get("name") or chosen_profile,
        "profile_id": profile_info.get("id") or "",
        "url": target_url,
    }
    for k in ("profile_meta", "video", "note"):
        if k in parsed:
            result[k] = parsed[k]
    if "items" in parsed:
        result["count"] = len(parsed["items"])
        result["items"] = parsed["items"]
    return result


# ---------------------------------------------------------------------------
# Tier 2A: Passive CDP Network JSON Interception (zero signature cracking,
# observes responses already fetched by Chromium, falls back to DOM cleanly)
# ---------------------------------------------------------------------------

NETWORK_JSON_RULES: dict[tuple[str, str], dict[str, Any]] = {
    # Note: SSR-initial-load search pages (e.g. youtube search) embed page-1 results in HTML
    # and do not fire XHR on initial load, so they stay on fast isolated-world DOM extraction.
    ("tiktok", "profile"): {"patterns": ("/api/post/item_list", "/api/user/detail"), "min_captures": 2, "settle_seconds": 0.6},
    ("tiktok", "search"): {"patterns": ("/api/search/general/full", "/api/search/item/full"), "min_captures": 1},
    ("tiktok", "feed"): {"patterns": ("/api/recommend/item_list",), "min_captures": 1},
    ("tiktok", "video"): {"patterns": ("/api/item/detail",), "min_captures": 1},
    ("x", "search"): {"patterns": ("/i/api/graphql/", "SearchTimeline"), "min_captures": 1},
    ("x", "profile"): {"patterns": ("/i/api/graphql/", "UserTweets", "UserByScreenName"), "min_captures": 2, "settle_seconds": 0.5},
    ("x", "home"): {"patterns": ("/i/api/graphql/", "HomeTimeline"), "min_captures": 1},
    ("x", "thread"): {"patterns": ("/i/api/graphql/", "TweetDetail"), "min_captures": 1},
    ("youtube", "comments"): {"patterns": ("/youtubei/v1/next",), "min_captures": 1},
}


def _strip_html_tags(text: str) -> str:
    return re.sub(r"<[^>]+>", "", str(text or "")).strip()


def _parse_network_json(
    platform: str,
    action: str,
    captures: list[dict[str, Any]],
    *,
    limit: int = 8,
) -> dict[str, Any] | None:
    """Extract rich structured items/profile/video/note from passively captured JSON responses."""
    if not captures:
        return None
    lim = max(1, min(30, int(limit or 8)))
    items: list[dict[str, Any]] = []
    profile_meta: dict[str, Any] = {}
    detail_video: dict[str, Any] = {}
    detail_note: dict[str, Any] = {}

    if platform == "tiktok":
        for cap in captures:
            data = cap.get("data") or {}
            if not isinstance(data, dict):
                continue
            if action == "profile":
                ui = data.get("userInfo") or {}
                if isinstance(ui, dict) and ui.get("user"):
                    u = ui.get("user") or {}
                    st = ui.get("stats") or {}
                    profile_meta = {
                        "name": str(u.get("nickname") or ""),
                        "handle": f"@{u.get('uniqueId')}" if u.get("uniqueId") else "",
                        "followers": st.get("followerCount"),
                        "following": st.get("followingCount"),
                        "likes": st.get("heartCount"),
                        "videos": st.get("videoCount"),
                        "bio": str(u.get("signature") or "").strip(),
                    }
            if action == "video":
                it = (data.get("itemInfo") or {}).get("itemStruct")
                if isinstance(it, dict):
                    st = it.get("stats") or {}
                    author = (it.get("author") or {}).get("uniqueId") or ""
                    vid = str(it.get("id") or "")
                    detail_video = {
                        "id": vid,
                        "title": str(it.get("desc") or "").strip(),
                        "author": f"@{author}" if author else "",
                        "views": st.get("playCount"),
                        "likes": st.get("diggCount"),
                        "comments": st.get("commentCount"),
                        "shares": st.get("shareCount"),
                        "url": f"https://www.tiktok.com/@{author}/video/{vid}" if author and vid else "",
                    }
            else:
                raw_list = data.get("itemList") or data.get("item_list") or []
                if not raw_list and isinstance(data.get("data"), list):
                    raw_list = [x.get("item") for x in data["data"] if isinstance(x, dict) and isinstance(x.get("item"), dict)]
                for it in raw_list:
                    if not isinstance(it, dict) or not it.get("id"):
                        continue
                    vid = str(it["id"])
                    author = str((it.get("author") or {}).get("uniqueId") or "")
                    st = it.get("stats") or {}
                    items.append({
                        "title": str(it.get("desc") or "").strip() or f"TikTok {vid}",
                        "author": f"@{author}" if author else "",
                        "views": st.get("playCount"),
                        "likes": st.get("diggCount"),
                        "comments": st.get("commentCount"),
                        "url": f"https://www.tiktok.com/@{author}/video/{vid}" if author else "",
                    })
                    if len(items) >= lim:
                        break

    elif platform == "x":
        def _walk_tweets(obj: Any) -> None:
            if len(items) >= lim:
                return
            if isinstance(obj, dict):
                legacy = obj.get("legacy")
                if isinstance(legacy, dict) and legacy.get("full_text") and legacy.get("id_str"):
                    tid = str(legacy["id_str"])
                    core_u = ((obj.get("core") or {}).get("user_results") or {}).get("result") or {}
                    u_leg = core_u.get("legacy") or {}
                    screen = str(u_leg.get("screen_name") or "")
                    items.append({
                        "author": f"@{screen}" if screen else "",
                        "text": str(legacy.get("full_text") or "").strip(),
                        "likes": legacy.get("favorite_count"),
                        "comments": legacy.get("reply_count"),
                        "views": (obj.get("views") or {}).get("count"),
                        "url": f"https://x.com/{screen}/status/{tid}" if screen else f"https://x.com/i/web/status/{tid}",
                    })
                    return
                if not profile_meta and isinstance(legacy, dict) and legacy.get("screen_name") and "followers_count" in legacy:
                    profile_meta.update({
                        "name": str(legacy.get("name") or ""),
                        "handle": f"@{legacy.get('screen_name')}",
                        "followers": legacy.get("followers_count"),
                        "following": legacy.get("friends_count"),
                        "posts": legacy.get("statuses_count"),
                        "bio": str(legacy.get("description") or "").strip(),
                    })
                for v in obj.values():
                    _walk_tweets(v)
            elif isinstance(obj, list):
                for el in obj:
                    _walk_tweets(el)

        for cap in captures:
            _walk_tweets(cap.get("data"))

    elif platform == "youtube" and action != "comments":
        def _walk_yt(obj: Any) -> None:
            if len(items) >= lim:
                return
            if isinstance(obj, dict):
                vr = obj.get("videoRenderer")
                if isinstance(vr, dict) and vr.get("videoId"):
                    vid = str(vr["videoId"])
                    runs = (vr.get("title") or {}).get("runs") or []
                    title = "".join(str(r.get("text") or "") for r in runs).strip()
                    author_runs = (vr.get("ownerText") or {}).get("runs") or []
                    author = "".join(str(r.get("text") or "") for r in author_runs).strip()
                    views = str((vr.get("viewCountText") or {}).get("simpleText") or "")
                    dur = str((vr.get("lengthText") or {}).get("simpleText") or "")
                    if title:
                        items.append({
                            "title": title,
                            "author": author,
                            "views": views,
                            "duration": dur,
                            "url": f"https://www.youtube.com/watch?v={vid}",
                        })
                    return
                for v in obj.values():
                    _walk_yt(v)
            elif isinstance(obj, list):
                for el in obj:
                    _walk_yt(el)

        for cap in captures:
            _walk_yt(cap.get("data"))

    has_data = bool(items or (profile_meta and any(profile_meta.values())) or detail_video or detail_note)
    if not has_data:
        return None
    out: dict[str, Any] = {}
    if items:
        out["items"] = items[:lim]
    if profile_meta and any(profile_meta.values()):
        out["profile_meta"] = profile_meta
    if detail_video:
        out["video"] = detail_video
    if detail_note:
        out["note"] = detail_note
    return out


