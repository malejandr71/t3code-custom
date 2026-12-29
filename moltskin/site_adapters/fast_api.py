"""Tier 1 sub-second public API fast paths (HN, GitHub, YouTube RSS/oEmbed, etc.)."""

from __future__ import annotations

import json
import re
import time
from typing import Any
from urllib.parse import quote, quote_plus
from urllib.request import Request, urlopen

from .specs import resolve_platform
from .urls import _normalize_yt_url


def _http_get_json(url: str, timeout: float = 8.0, headers: dict[str, str] | None = None) -> Any:
    hdrs = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
        "Accept": "application/json",
    }
    if headers:
        hdrs.update(headers)
    req = Request(url, headers=hdrs)
    with urlopen(req, timeout=timeout) as resp:  # noqa: S310
        return json.loads(resp.read().decode("utf-8"))


def _try_direct_fast_path(
    platform: str,
    action: str,
    query: str,
    limit: int,
    *,
    t0: float,
) -> dict[str, Any] | None:
    """Return fast-path structured JSON for public API endpoints, or None."""
    p = resolve_platform(platform)
    a = (action or "").strip().lower()
    lim = max(1, min(30, int(limit or 8)))
    q = (query or "").strip()

    try:
        if p == "youtube" and a == "suggest":
            data = _http_get_json(f"https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q={quote_plus(q)}")
            sugg = data[1] if isinstance(data, list) and len(data) > 1 else []
            items = [{"title": str(x), "url": f"https://www.youtube.com/results?search_query={quote_plus(str(x))}"} for x in sugg[:lim]]
            return {"platform": "youtube", "action": a, "query": q, "mode": "fast_api",
                    "elapsed_ms": int((time.monotonic() - t0) * 1000), "count": len(items), "items": items}

        if p == "youtube" and a == "oembed":
            data = _http_get_json(f"https://www.youtube.com/oembed?url={quote_plus(_normalize_yt_url(q))}&format=json")
            return {"platform": "youtube", "action": a, "query": q, "mode": "fast_api",
                    "elapsed_ms": int((time.monotonic() - t0) * 1000),
                    "video": {"title": data.get("title") or "", "author": data.get("author_name") or "",
                              "author_url": data.get("author_url") or "", "thumbnail": data.get("thumbnail_url") or "",
                              "url": _normalize_yt_url(q)}}

        if p == "youtube" and a == "thumbnails":
            m = re.search(r"(?:v=|youtu\.be/|shorts/|embed/)([\w-]{11})", q) or re.fullmatch(r"([\w-]{11})", q)
            if not m:
                raise ValueError("youtube thumbnails expects a video ID or URL.")
            vid = m.group(1)
            sizes = [("maxresdefault", "1280x720"), ("sddefault", "640x480"), ("hqdefault", "480x360"),
                     ("mqdefault", "320x180"), ("default", "120x90")]
            items = [{"title": f"{name} ({res})", "resolution": res, "url": f"https://img.youtube.com/vi/{vid}/{name}.jpg"} for name, res in sizes]
            return {"platform": "youtube", "action": a, "query": vid, "mode": "local_compute",
                    "elapsed_ms": int((time.monotonic() - t0) * 1000), "count": len(items), "items": items}

        if p == "youtube" and a in ("channel_rss", "playlist_rss"):
            if a == "channel_rss":
                m = re.search(r"(UC[\w-]{22})", q)
                if not m:
                    raise ValueError("youtube channel_rss expects a channel ID (UC…) or a /channel/UC… URL.")
                feed = f"https://www.youtube.com/feeds/videos.xml?channel_id={m.group(1)}"
            else:
                m = re.search(r"(?:list=)?((?:PL|UU|OL|FL)[\w-]{10,})", q)
                if not m:
                    raise ValueError("youtube playlist_rss expects a playlist ID (PL…) or URL with list=.")
                feed = f"https://www.youtube.com/feeds/videos.xml?playlist_id={m.group(1)}"
            import xml.etree.ElementTree as ET

            req = Request(feed, headers={"User-Agent": "Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36"})
            with urlopen(req, timeout=8.0) as resp:  # noqa: S310
                root = ET.fromstring(resp.read())
            ns = {"a": "http://www.w3.org/2005/Atom", "m": "http://search.yahoo.com/mrss/", "y": "http://www.youtube.com/xml/schemas/2015"}
            items = []
            for e in root.findall("a:entry", ns)[:lim]:
                stat = e.find("m:group/m:community/m:statistics", ns)
                items.append({
                    "title": (e.findtext("a:title", "", ns) or "").strip(),
                    "author": (e.findtext("a:author/a:name", "", ns) or "").strip(),
                    "published": (e.findtext("a:published", "", ns) or "")[:10],
                    "views": int(stat.get("views", 0)) if stat is not None else 0,
                    "url": (e.find("a:link", ns).get("href") if e.find("a:link", ns) is not None else ""),
                })
            return {"platform": "youtube", "action": a, "query": q, "mode": "fast_api",
                    "elapsed_ms": int((time.monotonic() - t0) * 1000),
                    "title": (root.findtext("a:title", "", ns) or "").strip(), "count": len(items), "items": items}

        if p == "amazon" and a == "suggest":
            data = _http_get_json(f"https://completion.amazon.com/api/2017/suggestions?mid=ATVPDKIKX0DER&alias=aps&prefix={quote_plus(q)}&limit=11&lop=en_US")
            items = [{"title": str(x.get("value") or ""), "url": f"https://www.amazon.com/s?k={quote_plus(str(x.get('value') or ''))}"}
                     for x in (data.get("suggestions") or [])[:lim] if x.get("value")]
            return {"platform": "amazon", "action": a, "query": q, "mode": "fast_api",
                    "elapsed_ms": int((time.monotonic() - t0) * 1000), "count": len(items), "items": items}

        if p == "instagram" and a in ("shortcode_to_id", "id_to_shortcode"):
            alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
            raw = re.sub(r"^https?://(www\.)?instagram\.com/(p|reel|tv)/", "", q).strip("/").split("/")[0].split("?")[0]
            if a == "shortcode_to_id":
                if not raw or any(ch not in alphabet for ch in raw):
                    raise ValueError("shortcode_to_id expects an Instagram shortcode or post URL.")
                num = 0
                for ch in raw:
                    num = num * 64 + alphabet.index(ch)
                out = {"shortcode": raw, "media_id": str(num)}
            else:
                media_num_str = raw.split("_", 1)[0]
                if not media_num_str.isdigit():
                    raise ValueError("id_to_shortcode expects a numeric Instagram media ID.")
                num, code = int(media_num_str), ""
                if num == 0:
                    code = alphabet[0]
                while num:
                    num, rem = divmod(num, 64)
                    code = alphabet[rem] + code
                out = {"media_id": media_num_str, "shortcode": code}
            return {
                "platform": "instagram", "action": a, "query": q, "mode": "local_compute",
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "count": 1, "items": [{"title": f"{out['shortcode']} \u2194 {out['media_id']}", **out, "url": f"https://www.instagram.com/p/{out['shortcode']}/"}],
            }

        if p == "hn" and a in ("top", "search", "new", "ask", "show"):
            if a == "top":
                api_url = f"https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage={lim}"
            elif a == "new":
                api_url = f"https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage={lim}"
            elif a == "ask":
                api_url = f"https://hn.algolia.com/api/v1/search?tags=ask_hn&hitsPerPage={lim}"
            elif a == "show":
                api_url = f"https://hn.algolia.com/api/v1/search?tags=show_hn&hitsPerPage={lim}"
            else:
                api_url = f"https://hn.algolia.com/api/v1/search?query={quote_plus(q)}&tags=story&hitsPerPage={lim}"
            data = _http_get_json(api_url)
            items = [
                {
                    "id": str(h.get("objectID") or ""),
                    "title": h.get("title") or "",
                    "author": h.get("author") or "",
                    "points": h.get("points") or 0,
                    "comments": h.get("num_comments") or 0,
                    "url": h.get("url") or f"https://news.ycombinator.com/item?id={h.get('objectID', '')}",
                }
                for h in (data.get("hits") or [])[:lim]
            ]
            return {
                "platform": "hn",
                "action": a,
                "query": q,
                "mode": "fast_api",
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "count": len(items),
                "items": items,
            }

        if p == "hn" and a == "item":
            id_m = re.search(r"(\d+)", q)
            if not id_m:
                raise ValueError("hn item expects a Hacker News story ID or item URL.")
            item_id = id_m.group(1)
            data = _http_get_json(f"https://hn.algolia.com/api/v1/items/{item_id}")
            children = [c for c in (data.get("children") or []) if c.get("text")][:lim]
            items = [
                {
                    "author": c.get("author") or "",
                    "text": re.sub(r"<[^>]+>", " ", c.get("text") or "").strip()[:300],
                    "points": c.get("points") or 0,
                    "url": f"https://news.ycombinator.com/item?id={c.get('id', '')}",
                }
                for c in children
            ]
            return {
                "platform": "hn",
                "action": "item",
                "query": item_id,
                "mode": "fast_api",
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "title": data.get("title") or "",
                "author": data.get("author") or "",
                "points": data.get("points") or 0,
                "url": data.get("url") or f"https://news.ycombinator.com/item?id={item_id}",
                "count": len(items),
                "items": items,
            }

        if p == "github" and a == "search":
            api_url = f"https://api.github.com/search/repositories?q={quote_plus(q)}&sort=stars&per_page={lim}"
            data = _http_get_json(api_url)
            items = [
                {
                    "repo": r.get("full_name") or "",
                    "description": (r.get("description") or "")[:200],
                    "stars": r.get("stargazers_count") or 0,
                    "forks": r.get("forks_count") or 0,
                    "language": r.get("language") or "",
                    "url": r.get("html_url") or "",
                }
                for r in (data.get("items") or [])[:lim]
            ]
            return {
                "platform": "github",
                "action": "search",
                "query": q,
                "mode": "fast_api",
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "count": len(items),
                "items": items,
            }

        if p == "github" and a == "repo":
            slug = re.sub(r"^https?://github\.com/", "", q).strip("/")
            parts = [s for s in slug.split("/") if s]
            if len(parts) < 2:
                raise ValueError("github repo expects '<owner>/<name>' or a GitHub repo URL.")
            owner_repo = f"{parts[0]}/{parts[1]}"
            r = _http_get_json(f"https://api.github.com/repos/{owner_repo}")
            latest_tag = ""
            try:
                rel = _http_get_json(f"https://api.github.com/repos/{owner_repo}/releases/latest", timeout=4.0)
                latest_tag = rel.get("tag_name") or ""
            except Exception:
                pass
            return {
                "platform": "github",
                "action": "repo",
                "query": owner_repo,
                "mode": "fast_api",
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "repo": {
                    "full_name": r.get("full_name") or owner_repo,
                    "description": r.get("description") or "",
                    "stars": r.get("stargazers_count") or 0,
                    "forks": r.get("forks_count") or 0,
                    "open_issues": r.get("open_issues_count") or 0,
                    "language": r.get("language") or "",
                    "license": (r.get("license") or {}).get("spdx_id") or "",
                    "latest_release": latest_tag,
                    "topics": r.get("topics") or [],
                    "updated_at": r.get("pushed_at") or "",
                    "url": r.get("html_url") or f"https://github.com/{owner_repo}",
                },
            }

        if p == "github" and a == "issues":
            slug = re.sub(r"^https?://github\.com/", "", q).strip("/")
            parts = [s for s in slug.split("/") if s]
            if len(parts) < 2:
                raise ValueError("github issues expects '<owner>/<name>' or a GitHub repo URL.")
            owner_repo = f"{parts[0]}/{parts[1]}"
            data = _http_get_json(f"https://api.github.com/repos/{owner_repo}/issues?state=open&per_page={lim}")
            items = [
                {
                    "number": it.get("number") or 0,
                    "title": it.get("title") or "",
                    "author": (it.get("user") or {}).get("login") or "",
                    "comments": it.get("comments") or 0,
                    "state": it.get("state") or "open",
                    "url": it.get("html_url") or "",
                }
                for it in (data if isinstance(data, list) else [])[:lim]
            ]
            return {
                "platform": "github",
                "action": "issues",
                "query": owner_repo,
                "mode": "fast_api",
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "count": len(items),
                "items": items,
            }

        if p == "github" and a == "releases":
            slug = re.sub(r"^https?://github\.com/", "", q).strip("/")
            parts = [s for s in slug.split("/") if s]
            if len(parts) < 2:
                raise ValueError("github releases expects '<owner>/<name>' or a GitHub repo URL.")
            owner_repo = f"{parts[0]}/{parts[1]}"
            data = _http_get_json(f"https://api.github.com/repos/{owner_repo}/releases?per_page={lim}")
            items = [
                {
                    "tag": it.get("tag_name") or "",
                    "title": it.get("name") or it.get("tag_name") or "",
                    "published_at": it.get("published_at") or "",
                    "prerelease": bool(it.get("prerelease")),
                    "url": it.get("html_url") or "",
                }
                for it in (data if isinstance(data, list) else [])[:lim]
            ]
            return {
                "platform": "github",
                "action": "releases",
                "query": owner_repo,
                "mode": "fast_api",
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "count": len(items),
                "items": items,
            }

        if p == "github" and a == "contributors":
            slug = re.sub(r"^https?://github\.com/", "", q).strip("/")
            parts = [s for s in slug.split("/") if s]
            if len(parts) < 2:
                raise ValueError("github contributors expects '<owner>/<name>' or a GitHub repo URL.")
            owner_repo = f"{parts[0]}/{parts[1]}"
            data = _http_get_json(f"https://api.github.com/repos/{owner_repo}/contributors?per_page={lim}")
            items = [
                {
                    "login": it.get("login") or "",
                    "contributions": it.get("contributions") or 0,
                    "type": it.get("type") or "",
                    "url": it.get("html_url") or "",
                }
                for it in (data if isinstance(data, list) else [])[:lim]
            ]
            return {
                "platform": "github",
                "action": "contributors",
                "query": owner_repo,
                "mode": "fast_api",
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "count": len(items),
                "items": items,
            }

        if p == "github" and a == "user":
            login = re.sub(r"^https?://github\.com/", "", q).strip("/").split("/")[0].lstrip("@")
            if not login:
                raise ValueError("github user expects a username or GitHub profile URL.")
            u = _http_get_json(f"https://api.github.com/users/{quote(login)}")
            repos = _http_get_json(f"https://api.github.com/users/{quote(login)}/repos?sort=updated&per_page={lim}")
            items = [
                {
                    "repo": r.get("full_name") or "",
                    "description": (r.get("description") or "")[:180],
                    "stars": r.get("stargazers_count") or 0,
                    "language": r.get("language") or "",
                    "url": r.get("html_url") or "",
                }
                for r in (repos if isinstance(repos, list) else [])[:lim]
            ]
            return {
                "platform": "github",
                "action": "user",
                "query": login,
                "mode": "fast_api",
                "elapsed_ms": int((time.monotonic() - t0) * 1000),
                "profile_meta": {
                    "login": u.get("login") or login,
                    "name": u.get("name") or login,
                    "bio": u.get("bio") or "",
                    "followers": u.get("followers") or 0,
                    "following": u.get("following") or 0,
                    "public_repos": u.get("public_repos") or 0,
                    "url": u.get("html_url") or f"https://github.com/{login}",
                },
                "count": len(items),
                "items": items,
            }
    except ValueError:
        raise
    except Exception:
        return None
    return None


# ---------------------------------------------------------------------------
# Tier 2: URL Resolution & Platform-Specific Isolated-World Extractors
# ---------------------------------------------------------------------------

