"""Target URL normalizers and builders for built-in Site CLI platforms."""

from __future__ import annotations

import re
from urllib.parse import quote, quote_plus

from .specs import resolve_platform


def _normalize_yt_url(q: str) -> str:
    s = (q or "").strip()
    return s if s.startswith("http") else f"https://www.youtube.com/watch?v={s}"


def _normalize_amazon_product_url(q: str) -> str:
    s = (q or "").strip()
    return s if s.startswith("http") else f"https://www.amazon.com/dp/{s}"


def _normalize_handle(q: str) -> str:
    return (q or "").strip().lstrip("@").strip("/")


def build_site_url(platform: str, action: str, query: str = "") -> str:
    """Resolve the direct target URL for a `(platform, action, query)` triple."""
    p = resolve_platform(platform)
    a = (action or "").strip().lower()
    q = (query or "").strip()
    enc = quote_plus(q)

    if p == "youtube":
        if a == "search":
            return f"https://www.youtube.com/results?search_query={enc}"
        if a == "search_channels":
            return f"https://www.youtube.com/results?search_query={enc}&sp=EgIQAg%253D%253D"
        if a == "trending":
            return "https://www.youtube.com/feed/trending"
        if a == "channel":
            if q.startswith("http"):
                return q.rstrip("/") + ("/videos" if "/videos" not in q else "")
            handle = q if q.startswith("@") else f"@{q}"
            return f"https://www.youtube.com/{handle}/videos"
        if a == "shorts":
            if q.startswith("http"):
                return q.rstrip("/") + ("/shorts" if "/shorts" not in q else "")
            handle = q if q.startswith("@") else f"@{q}"
            return f"https://www.youtube.com/{handle}/shorts"
        if a == "live":
            if q.startswith("http"):
                return q.rstrip("/") + ("/streams" if "/streams" not in q else "")
            handle = q if q.startswith("@") else f"@{q}"
            return f"https://www.youtube.com/{handle}/streams"
        if a == "playlist":
            return q if q.startswith("http") else f"https://www.youtube.com/playlist?list={quote(q)}"
        if a in ("video", "transcript", "comments", "chapters", "oembed", "thumbnails"):
            return _normalize_yt_url(q)
        if a == "search_shorts":
            return f"https://www.youtube.com/results?search_query={quote_plus(q + ' #shorts')}"
        if a == "search_playlists":
            return f"https://www.youtube.com/results?search_query={enc}&sp=EgIQAw%253D%253D"
        if a == "search_live":
            return f"https://www.youtube.com/results?search_query={enc}&sp=EgJAAQ%253D%253D"
        if a == "search_recent":
            return f"https://www.youtube.com/results?search_query={enc}&sp=CAI%253D"
        if a == "suggest":
            return f"https://www.youtube.com/results?search_query={enc}"
        if a in ("channel_rss", "playlist_rss"):
            return "https://www.youtube.com/"
        if a in ("channel_about", "channel_playlists", "channel_community"):
            suffix = {"channel_about": "/about", "channel_playlists": "/playlists", "channel_community": "/community"}[a]
            if q.startswith("http"):
                return q.rstrip("/") + suffix
            handle = q if q.startswith("@") else f"@{q}"
            return f"https://www.youtube.com/{handle}{suffix}"
        if a == "hashtag":
            return f"https://www.youtube.com/hashtag/{quote(q.lstrip('#'))}"
        if a == "shorts_feed":
            return "https://www.youtube.com/shorts"
        if a == "trending_music":
            return "https://www.youtube.com/feed/trending?bp=4gINGgt5dG1hX2NoYXJ0cw%3D%3D"
        if a == "trending_gaming":
            return "https://www.youtube.com/feed/trending?bp=4gIcGhpnYW1pbmdfY29ycHVzX21vc3RfcG9wdWxhcg%3D%3D"
        if a == "home":
            return "https://www.youtube.com/"
        if a == "subscriptions":
            return "https://www.youtube.com/feed/subscriptions"
        if a == "liked":
            return "https://www.youtube.com/playlist?list=LL"
        if a == "watch_later":
            return "https://www.youtube.com/playlist?list=WL"
    elif p == "amazon":
        if a == "search":
            return f"https://www.amazon.com/s?k={enc}"
        if a == "product":
            return _normalize_amazon_product_url(q)
        if a == "reviews":
            if q.startswith("http"):
                return q
            return f"https://www.amazon.com/product-reviews/{quote(q)}/"
        if a == "bestsellers":
            slug = q.strip("/")
            return f"https://www.amazon.com/gp/bestsellers/{quote(slug)}" if slug else "https://www.amazon.com/gp/bestsellers/"
        if a == "new_releases":
            slug = q.strip("/")
            return f"https://www.amazon.com/gp/new-releases/{quote(slug)}" if slug else "https://www.amazon.com/gp/new-releases/"
        if a == "deals":
            return "https://www.amazon.com/deals"
        if a in ("movers_shakers", "most_wished", "most_gifted"):
            seg = {"movers_shakers": "movers-and-shakers", "most_wished": "most-wished-for", "most_gifted": "most-gifted"}[a]
            slug = q.strip("/")
            return f"https://www.amazon.com/gp/{seg}/{quote(slug)}" if slug else f"https://www.amazon.com/gp/{seg}/"
        if a == "offers":
            asin = re.search(r"([A-Z0-9]{10})", q.upper())
            return q if q.startswith("http") else f"https://www.amazon.com/dp/{asin.group(1) if asin else q}?aod=1"
        if a == "questions":
            asin = re.search(r"([A-Z0-9]{10})", q.upper())
            return f"https://www.amazon.com/ask/questions/asin/{asin.group(1) if asin else q}"
        if a == "seller":
            return q if q.startswith("http") else f"https://www.amazon.com/sp?seller={quote(q)}"
        if a == "seller_products":
            return f"https://www.amazon.com/s?me={quote(q)}"
        if a == "brand":
            return f"https://www.amazon.com/s?k={enc}&rh=p_89%3A{enc}"
        if a == "category":
            return q if q.startswith("http") else (f"https://www.amazon.com/b?node={q}" if q.isdigit() else f"https://www.amazon.com/s?k={enc}")
        if a == "wishlist":
            return q if q.startswith("http") else f"https://www.amazon.com/hz/wishlist/ls/{quote(q)}"
        if a == "suggest":
            return f"https://www.amazon.com/s?k={enc}"
        if a == "search_prime":
            return f"https://www.amazon.com/s?k={enc}&rh=p_85%3A2470955011"
        if a == "search_used":
            return f"https://www.amazon.com/s?k={enc}&rh=p_n_condition-type%3A2224371011"
        if a == "search_low_price":
            return f"https://www.amazon.com/s?k={enc}&s=price-asc-rank"
        if a == "search_top_rated":
            return f"https://www.amazon.com/s?k={enc}&s=review-rank"
    elif p == "x":
        if a == "search":
            return f"https://x.com/search?q={enc}&src=typed_query&f=live"
        if a == "search_users":
            return f"https://x.com/search?q={enc}&src=typed_query&f=user"
        if a == "hashtag":
            tag = q.lstrip("#").strip()
            return f"https://x.com/hashtag/{quote(tag)}?f=live"
        if a == "home":
            return "https://x.com/home"
        if a == "trending":
            return "https://x.com/explore/tabs/trending"
        if a == "thread":
            return q if q.startswith("http") else f"https://x.com/i/status/{q}"
        if a == "profile":
            return f"https://x.com/{_normalize_handle(q)}"
        if a == "media":
            return f"https://x.com/{_normalize_handle(q)}/media"
    elif p == "tiktok":
        if a == "search":
            return f"https://www.tiktok.com/search?q={enc}"
        if a == "search_users":
            return f"https://www.tiktok.com/search/user?q={enc}"
        if a == "feed":
            return "https://www.tiktok.com/"
        if a == "explore":
            return "https://www.tiktok.com/explore"
        if a == "profile":
            return f"https://www.tiktok.com/@{_normalize_handle(q)}"
        if a == "hashtag":
            tag = re.sub(r"[^0-9A-Za-z_\u4e00-\u9fff]", "", q.lstrip("#"))
            return f"https://www.tiktok.com/tag/{quote(tag)}"
        if a == "music":
            return q if q.startswith("http") else f"https://www.tiktok.com/music/{quote(q)}"
        if a in ("video", "comments", "video_related", "photo"):
            return q if q.startswith("http") else f"https://www.tiktok.com/video/{q}"
        if a in ("user_likes", "user_reposts", "user_favorites", "playlists", "followers", "following", "related_users"):
            return f"https://www.tiktok.com/@{_normalize_handle(q)}"
        if a == "live":
            return f"https://www.tiktok.com/@{_normalize_handle(q)}/live"
        if a == "search_live":
            return f"https://www.tiktok.com/search/live?q={enc}"
        if a == "live_recommend":
            return "https://www.tiktok.com/live"
        _cc = "https://ads.tiktok.com/business/creativecenter/inspiration"
        if a == "trending_hashtags":
            return f"{_cc}/popular/hashtag/pc/en"
        if a == "trending_songs":
            return f"{_cc}/popular/music/pc/en"
        if a == "trending_creators":
            return f"{_cc}/popular/creator/pc/en"
        if a == "trending_videos":
            return f"{_cc}/popular/pc/en"
        if a == "top_ads":
            return f"{_cc}/topads/pc/en"
        if a == "shop_hot":
            return "https://www.tiktok.com/shop"
        if a == "shop_search":
            return f"https://www.tiktok.com/shop/s/{quote(q)}"
        if a in ("shop_product", "shop_reviews"):
            return q if q.startswith("http") else f"https://www.tiktok.com/shop/pdp/{quote(q.strip('/'))}"
        if a == "shop_seller":
            return q if q.startswith("http") else f"https://www.tiktok.com/shop/store/{quote(q.strip('/'))}"
    elif p == "instagram":
        if a == "profile":
            return f"https://www.instagram.com/{_normalize_handle(q)}/"
        if a == "reels":
            return f"https://www.instagram.com/{_normalize_handle(q)}/reels/"
        if a == "tagged":
            return f"https://www.instagram.com/{_normalize_handle(q)}/tagged/"
        if a == "explore":
            return "https://www.instagram.com/explore/"
        if a == "search":
            tag = re.sub(r"[^0-9A-Za-z_\u4e00-\u9fff]", "", q.lstrip("#"))
            return f"https://www.instagram.com/explore/tags/{quote(tag)}/" if tag else "https://www.instagram.com/explore/"
        if a in ("post", "comments"):
            return q if q.startswith("http") else f"https://www.instagram.com/p/{q.strip('/')}/"
        if a == "likes":
            base = q.rstrip("/") if q.startswith("http") else f"https://www.instagram.com/p/{q.strip('/')}"
            return base + "/liked_by/"
        if a in ("followers", "following", "similar_users"):
            return f"https://www.instagram.com/{_normalize_handle(q)}/"
        if a == "stories":
            return f"https://www.instagram.com/stories/{_normalize_handle(q)}/"
        if a == "highlights":
            return f"https://www.instagram.com/{_normalize_handle(q)}/"
        if a == "reposts":
            return f"https://www.instagram.com/{_normalize_handle(q)}/reposts/"
        if a == "location":
            return q if q.startswith("http") else f"https://www.instagram.com/explore/locations/{q.strip('/')}/"
        if a == "music":
            return q if q.startswith("http") else f"https://www.instagram.com/reels/audio/{q.strip('/')}/"
        if a in ("search_users", "search_hashtags", "search_locations"):
            return f"https://www.instagram.com/explore/search/keyword/?q={enc}"
        if a == "recommended_reels":
            return "https://www.instagram.com/reels/"
        if a in ("shortcode_to_id", "id_to_shortcode"):
            return "https://www.instagram.com/"
    elif p == "linkedin":
        if a == "search":
            return f"https://www.linkedin.com/search/results/all/?keywords={enc}"
        if a == "people":
            return f"https://www.linkedin.com/search/results/people/?keywords={enc}"
        if a == "companies":
            return f"https://www.linkedin.com/search/results/companies/?keywords={enc}"
        if a == "jobs":
            return f"https://www.linkedin.com/jobs/search/?keywords={enc}"
        if a == "profile":
            return q if q.startswith("http") else f"https://www.linkedin.com/in/{q.strip('/')}/"
        if a == "company":
            return q if q.startswith("http") else f"https://www.linkedin.com/company/{q.strip('/')}/"
    elif p == "reddit":
        def _clean_sub(raw_q: str) -> str:
            return re.sub(r"^/?r/", "", (raw_q or "").strip(), flags=re.IGNORECASE).strip("/")

        def _clean_user(raw_q: str) -> str:
            return re.sub(r"^/?u/", "", (raw_q or "").strip(), flags=re.IGNORECASE).strip("/")

        if a == "search":
            return f"https://www.reddit.com/search/?q={enc}"
        if a == "hot":
            sub = _clean_sub(q)
            return f"https://www.reddit.com/r/{sub}/hot/" if sub else "https://www.reddit.com/hot/"
        if a == "new":
            sub = _clean_sub(q)
            return f"https://www.reddit.com/r/{sub}/new/" if sub else "https://www.reddit.com/new/"
        if a == "top":
            sub = _clean_sub(q)
            return f"https://www.reddit.com/r/{sub}/top/?t=week" if sub else "https://www.reddit.com/top/?t=week"
        if a in ("post", "comments"):
            return q if q.startswith("http") else f"https://www.reddit.com/comments/{q.strip('/')}/"
        if a == "popular":
            return "https://www.reddit.com/r/popular/"
        if a == "rising":
            sub = _clean_sub(q)
            return f"https://www.reddit.com/r/{sub}/rising/" if sub else "https://www.reddit.com/rising/"
        if a == "controversial":
            sub = _clean_sub(q)
            return f"https://www.reddit.com/r/{sub}/controversial/?t=week" if sub else "https://www.reddit.com/controversial/?t=week"
        if a in ("user_posts", "user_about"):
            u = _clean_user(q)
            return f"https://www.reddit.com/user/{u}/submitted/" if a == "user_posts" else f"https://www.reddit.com/user/{u}/"
        if a == "user_comments":
            u = _clean_user(q)
            return f"https://www.reddit.com/user/{u}/comments/"
        if a in ("subreddit_info", "subreddit_rules"):
            sub = _clean_sub(q)
            return f"https://www.reddit.com/r/{sub}/"
        if a == "search_subreddits":
            return f"https://www.reddit.com/search/?q={enc}&type=sr"
        if a == "search_users":
            return f"https://www.reddit.com/search/?q={enc}&type=user"
        if a == "search_comments":
            return f"https://www.reddit.com/search/?q={enc}&type=comment"
        if a == "trending":
            return "https://www.reddit.com/"
        if a == "domain":
            return f"https://www.reddit.com/domain/{q.strip('/')}/"
        if a == "user":
            u = _clean_user(q)
            return q if q.startswith("http") else f"https://www.reddit.com/user/{u}/"
    elif p == "github":
        if a == "search":
            return f"https://github.com/search?q={enc}&type=repositories"
        if a == "trending":
            return "https://github.com/trending"
        if a == "repo":
            return q if q.startswith("http") else f"https://github.com/{q.strip('/')}"
        if a == "issues":
            return q if q.startswith("http") else f"https://github.com/{q.strip('/')}/issues"
        if a == "releases":
            return q if q.startswith("http") else f"https://github.com/{q.strip('/')}/releases"
        if a == "contributors":
            return q if q.startswith("http") else f"https://github.com/{q.strip('/')}/graphs/contributors"
        if a == "user":
            return q if q.startswith("http") else f"https://github.com/{_normalize_handle(q)}"
    elif p == "threads":
        handle = _normalize_handle(q)
        if a == "profile":
            return q if q.startswith("http") else f"https://www.threads.com/@{handle}"
        if a == "replies":
            return f"https://www.threads.com/@{handle}/replies"
        if a == "reposts":
            return f"https://www.threads.com/@{handle}/reposts"
        if a == "post":
            return q if q.startswith("http") else f"https://www.threads.com/post/{q.strip('/')}"
        if a == "search":
            return f"https://www.threads.com/search?q={enc}&serp_type=default"
        if a == "recent":
            return f"https://www.threads.com/search?q={enc}&serp_type=default&filter=recent"
        if a == "search_users":
            return f"https://www.threads.com/search?q={enc}&serp_type=accounts"
    elif p == "facebook":
        slug = q.strip("/").lstrip("@")
        if a == "page":
            return q if q.startswith("http") else f"https://www.facebook.com/{slug}"
        if a == "videos":
            return q.rstrip("/") + "/videos" if q.startswith("http") else f"https://www.facebook.com/{slug}/videos"
        if a == "reels":
            return q.rstrip("/") + "/reels" if q.startswith("http") else f"https://www.facebook.com/{slug}/reels"
        if a == "post":
            return q if q.startswith("http") else f"https://www.facebook.com/{slug}"
        if a == "search":
            return f"https://www.facebook.com/search/posts?q={enc}"
        if a == "search_pages":
            return f"https://www.facebook.com/search/pages?q={enc}"
        if a == "search_groups":
            return f"https://www.facebook.com/search/groups?q={enc}"
        if a == "marketplace":
            return f"https://www.facebook.com/marketplace/search?query={enc}"
        if a in ("about", "photos", "reviews", "events"):
            base = q.rstrip("/") if q.startswith("http") else f"https://www.facebook.com/{slug}"
            return f"{base}/{a}"
        if a == "group":
            return q if q.startswith("http") else f"https://www.facebook.com/groups/{slug}"
        if a == "group_members":
            base = q.rstrip("/") if q.startswith("http") else f"https://www.facebook.com/groups/{slug}"
            return f"{base}/members"
        if a in ("search_people", "search_videos", "search_events", "search_photos", "search_places"):
            return f"https://www.facebook.com/search/{a.split('_', 1)[1]}?q={enc}"
        if a == "marketplace_item":
            return q if q.startswith("http") else f"https://www.facebook.com/marketplace/item/{slug}"
        if a == "marketplace_category":
            return f"https://www.facebook.com/marketplace/category/{quote(slug)}"
        if a == "watch":
            return "https://www.facebook.com/watch/"
        if a == "reels_feed":
            return "https://www.facebook.com/reel/"
        if a == "live_now":
            return "https://www.facebook.com/watch/live/"
        if a == "ad_library":
            return f"https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=ALL&q={enc}&search_type=keyword_unordered"
        if a == "ad_library_page":
            return f"https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=ALL&view_all_page_id={quote(slug)}&search_type=page"
    elif p == "hn":
        if a == "top":
            return "https://news.ycombinator.com/"
        if a == "new":
            return "https://news.ycombinator.com/newest"
        if a == "ask":
            return "https://news.ycombinator.com/ask"
        if a == "show":
            return "https://news.ycombinator.com/show"
        if a == "item":
            id_m = re.search(r"(\d+)", q)
            return f"https://news.ycombinator.com/item?id={id_m.group(1) if id_m else q}"
        if a == "search":
            return f"https://hn.algolia.com/?q={enc}"

    raise ValueError(f"Unsupported platform/action: {platform!r} / {action!r}")


# 页面链接采集器配置：(platform, action) -> (点击选择器, 链接选择器, 登录墙正则)
