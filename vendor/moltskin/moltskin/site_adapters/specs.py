"""Declarative specifications, aliases, and query rules for built-in Site CLI platforms."""

from __future__ import annotations

from typing import Any


EXTERNAL_CLIS: tuple[dict[str, str], ...] = (
    {
        "name": "gh",
        "platform": "GitHub Official",
        "binary": "gh",
        "purpose": "Official GitHub CLI (PRs, issues, releases, workflows)",
    },
)


PLATFORM_ALIASES: dict[str, str] = {
    "yt": "youtube",
    "twitter": "x",
    "ig": "instagram",
    "ins": "instagram",
    "gh": "github",
    "hackernews": "hn",
    "amz": "amazon",
    "li": "linkedin",
    "fb": "facebook",
    "meta": "facebook",
    "th": "threads",
}


SITE_SPECS: dict[str, dict[str, Any]] = {
    "youtube": {
        "label": "YouTube",
        "actions": (
            "search", "trending", "channel", "video", "shorts",
            "transcript", "comments", "search_channels", "playlist", "live",
            "search_shorts", "search_playlists", "search_live", "search_recent", "suggest", "oembed",
            "thumbnails", "channel_rss", "playlist_rss", "channel_about", "channel_playlists",
            "channel_community", "hashtag", "shorts_feed", "trending_music", "trending_gaming",
            "home", "subscriptions", "liked", "watch_later", "chapters",
        ),
        "default_profile": "YouTube · 频道主号",
        "examples": [
            'moltskin-browser site youtube channel "@JeffSu" --limit 5 --format table',
            'moltskin-browser site youtube search "AI agent" --limit 5',
            'moltskin-browser site youtube video "https://www.youtube.com/watch?v=FwOTs4UxQS4"',
            'moltskin-browser site youtube transcript "https://www.youtube.com/watch?v=FwOTs4UxQS4"',
        ],
    },
    "x": {
        "label": "X (Twitter)",
        "actions": ("search", "home", "thread", "profile", "trending", "search_users", "media", "hashtag"),
        "default_profile": "X · 推文运营号",
        "examples": [
            'moltskin-browser site x search "moltskin" --limit 8',
            'moltskin-browser site x profile "@elonmusk" --limit 5',
            'moltskin-browser site x thread "https://x.com/user/status/123456"',
        ],
    },
    "tiktok": {
        "label": "TikTok",
        "actions": (
            "search", "feed", "profile", "video", "search_users", "hashtag", "music", "comments", "explore",
            "user_likes", "user_reposts", "user_favorites", "playlists", "followers", "following",
            "search_live", "live", "live_recommend", "related_users", "photo", "video_related",
            "trending_hashtags", "trending_songs", "trending_creators", "trending_videos", "top_ads",
            "shop_search", "shop_product", "shop_reviews", "shop_seller", "shop_hot",
        ),
        "default_profile": "TikTok · 短视频主号",
        "examples": [
            'moltskin-browser site tiktok profile "@tiktok" --limit 6 --format table',
            'moltskin-browser site tiktok video "https://www.tiktok.com/@tiktok/video/..."',
            'moltskin-browser site tiktok hashtag "aitools" --limit 8',
        ],
    },
    "instagram": {
        "label": "Instagram",
        "actions": (
            "profile", "search", "post", "reels", "explore", "tagged",
            "followers", "following", "stories", "highlights", "comments", "likes", "similar_users",
            "location", "music", "search_users", "search_hashtags", "search_locations",
            "recommended_reels", "reposts", "shortcode_to_id", "id_to_shortcode",
        ),
        "default_profile": "Instagram · 视觉种草号",
        "examples": [
            'moltskin-browser site instagram profile "@instagram" --limit 6',
            'moltskin-browser site ig search "minimalist" --limit 8',
            'moltskin-browser site ig reels "@instagram" --limit 6',
        ],
    },
    "linkedin": {
        "label": "LinkedIn",
        "actions": ("search", "jobs", "profile", "company", "people", "companies"),
        "default_profile": "LinkedIn · B2B 品牌号",
        "examples": [
            'moltskin-browser site linkedin search "AI founder" --limit 8',
            'moltskin-browser site linkedin jobs "AI Engineer" --limit 8',
            'moltskin-browser site linkedin company "openai"',
        ],
    },
    "amazon": {
        "label": "Amazon",
        "actions": (
            "search", "product", "reviews", "bestsellers", "new_releases", "deals",
            "movers_shakers", "most_wished", "most_gifted", "offers", "questions", "seller",
            "seller_products", "brand", "category", "wishlist", "suggest", "search_prime",
            "search_used", "search_low_price", "search_top_rated",
        ),
        "default_profile": "cli-amazon",
        "examples": [
            'moltskin-browser site amazon search "usb c hub" --limit 8',
            'moltskin-browser site amazon product B09B8V1LZ3',
            'moltskin-browser site amazon reviews B09B8V1LZ3 --limit 8',
        ],
    },
    "reddit": {
        "label": "Reddit",
        "actions": (
            "search", "hot", "new", "top", "post", "user",
            "popular", "rising", "controversial", "comments", "user_posts", "user_comments", "user_about",
            "subreddit_info", "subreddit_rules", "search_subreddits", "search_users", "search_comments",
            "trending", "domain",
        ),
        "default_profile": "Reddit · 社区口碑号",
        "examples": [
            'moltskin-browser site reddit search "local llm" --limit 8',
            'moltskin-browser site reddit hot LocalLLaMA --limit 8',
            'moltskin-browser site reddit top LocalLLaMA --limit 8',
        ],
    },
    "github": {
        "label": "GitHub",
        "actions": ("search", "trending", "repo", "issues", "releases", "user", "contributors"),
        "default_profile": "agent-github",
        "examples": [
            'moltskin-browser site github repo yushui2022/Moltskin-Browser',
            'moltskin-browser site github issues yushui2022/Moltskin-Browser --limit 8',
            'moltskin-browser site github search "fingerprint browser" --limit 6',
        ],
    },
    "threads": {
        "label": "Threads",
        "actions": ("profile", "replies", "reposts", "post", "search", "recent", "search_users"),
        "default_profile": "Threads · 话题运营号",
        "examples": [
            'moltskin-browser site threads profile "@zuck" --limit 6',
            'moltskin-browser site threads search "AI agent" --limit 8',
            'moltskin-browser site threads post "https://www.threads.com/@zuck/post/..."',
        ],
    },
    "facebook": {
        "label": "Facebook",
        "actions": (
            "page", "videos", "reels", "post", "search", "search_pages", "search_groups", "marketplace",
            "about", "photos", "reviews", "events", "group", "group_members", "search_people",
            "search_videos", "search_events", "search_photos", "search_places", "marketplace_item",
            "marketplace_category", "watch", "reels_feed", "live_now", "ad_library", "ad_library_page",
        ),
        "default_profile": "Facebook · 主页运营号",
        "examples": [
            'moltskin-browser site facebook page "nasa" --limit 6',
            'moltskin-browser site fb search "ai tools" --limit 8',
            'moltskin-browser site fb marketplace "iphone 15" --limit 8',
        ],
    },
    "hn": {
        "label": "Hacker News",
        "actions": ("top", "search", "new", "ask", "show", "item"),
        "default_profile": "agent-hn",
        "examples": [
            'moltskin-browser site hn top --limit 10 --format table',
            'moltskin-browser site hn show --limit 8 --format table',
            'moltskin-browser site hn search "chromium" --limit 8',
        ],
    },
}


NO_QUERY_ACTIONS: frozenset[str] = frozenset({
    "trending", "top", "hot", "home", "feed", "explore", "new", "ask", "show",
    "discover", "bestsellers", "new_releases", "deals", "live_recommend", "trending_hashtags",
    "trending_songs", "trending_creators", "trending_videos", "top_ads", "shop_hot", "recommended_reels",
    "shorts_feed", "trending_music", "trending_gaming", "subscriptions", "liked", "watch_later",
    "watch", "reels_feed", "live_now",
})
OPTIONAL_QUERY_ACTIONS: frozenset[tuple[str, str]] = frozenset({
    ("reddit", "hot"), ("reddit", "new"), ("reddit", "top"), ("reddit", "popular"), ("reddit", "rising"),
    ("reddit", "controversial"), ("amazon", "bestsellers"), ("amazon", "new_releases"),
    ("amazon", "movers_shakers"), ("amazon", "most_wished"), ("amazon", "most_gifted"),
})


def resolve_platform(platform: str) -> str:
    p = (platform or "").strip().lower()
    return PLATFORM_ALIASES.get(p, p)


# ---------------------------------------------------------------------------
# Tier 1: Direct Public JSON Fast Path (~200–600ms, zero browser render wait)
# ---------------------------------------------------------------------------

