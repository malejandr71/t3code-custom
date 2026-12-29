"""Upper-Layer Data Scraping & Lead Discovery Workbench (`domain='scraper'`).

Key capabilities:
1. Multi-Window Pool Rotation: splits target URL queues across a pool of scraper
   browser profiles (`rotate_every_n_urls`), strictly excluding `store_guard_enabled=1`
   e-commerce store environments so scraping never touches protected shop IPs.
2. Time-Slice + Auto-Swap Memory Governance: acquires a `memory_governor` lease for
   the active scraper window, performs humanized scroll + isolated-world `cdp.snapshot`
   extraction (zero `Runtime.enable`), and immediately hibernates the window afterward
   when `swap_out_after=1`.
3. Compliance Circuit Breaker: never solves or bypasses CAPTCHAs, Turnstile, or
   verification gates. When a rate-limit (429), login wall, or verification challenge
   is detected, the window enters cooldown and the job rotates or pauses cleanly for
   manual inspection.
4. Cross-Module Bridge: 1-click export of scraped KOLs / B2B leads / pain-point threads
   into `social_signals` (`#page-social-radar`) as `high_intent` outreach opportunities,
   plus CSV / JSONL / Webhook delivery.
"""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import re
import threading
from typing import Any
import urllib.parse
import urllib.request

from .. import cdp, config


SCRAPER_TEMPLATES: dict[str, dict[str, Any]] = {
    "kol_contact": {
        "key": "kol_contact",
        "label": "社媒达人主页与合作邮箱",
        "description": "提取达人账号、粉丝数、公开合作邮箱与主页简介，支持一键转去社媒跟进。",
        "default_fields": ["handle", "display_name", "platform", "followers", "email", "bio_summary"],
    },
    "b2b_lead_directory": {
        "key": "b2b_lead_directory",
        "label": "企业官网 / 黄页找联系方式",
        "description": "提取海外独立站或行业名录里的公司名、公开邮箱、电话与社媒主页链接。",
        "default_fields": ["company_name", "website", "email", "phone", "social_links", "summary"],
    },
    "ecommerce_product_reviews": {
        "key": "ecommerce_product_reviews",
        "label": "电商商品价格、评分与差评",
        "description": "提取商品标题、价格、星级评分、评价数与买家高频差评。",
        "default_fields": ["product_title", "price", "rating", "review_count", "pain_points"],
    },
    "social_pain_points": {
        "key": "social_pain_points",
        "label": "论坛 / 评论区舆情与痛点",
        "description": "提取帖子与高赞评论里的差评槽点、求推荐原话与阅读互动量。",
        "default_fields": ["topic_title", "author_handle", "pain_points", "high_intent_quotes", "views_or_votes"],
    },
    "article_markdown": {
        "key": "article_markdown",
        "label": "文章 / 新闻正文转 Markdown",
        "description": "提取文章标题、发布日期、正文字数与干净 Markdown 全文，适合存知识库或改写素材。",
        "default_fields": ["title", "published_date", "word_count", "summary", "markdown_body"],
    },
    "list_table_items": {
        "key": "list_table_items",
        "label": "网页列表 / 排行榜 / 表格提取",
        "description": "自动提取目录页、搜索结果页或表格里的条目名称、子链接与价格列表。",
        "default_fields": ["page_title", "item_count", "items_list", "sublinks", "prices"],
    },
    "job_listing": {
        "key": "job_listing",
        "label": "招聘岗位 / 分类黄页信息",
        "description": "提取岗位或供需标题、薪资/预算报价、发布方、地点与详情链接。",
        "default_fields": ["role_or_title", "company_or_poster", "salary_or_budget", "location", "email", "summary"],
    },
    "ai_prompt": {
        "key": "ai_prompt",
        "label": "AI 按要求自由提取（任意网站）",
        "description": "直接用中文描述你想从网页提取的内容，AI 自动将其整理为结构化字段。",
        "default_fields": ["title", "ai_extracted", "email", "summary"],
    },
    "custom_schema": {
        "key": "custom_schema",
        "label": "自定义字段提取",
        "description": "按你勾选或填写的字段名从网页正文中自动提取对应文字与数值。",
        "default_fields": ["title", "price", "email", "phone", "summary"],
    },
}

SEARCH_ENGINE_BUILDERS: dict[str, tuple[str, str]] = {
    "google": ("Google 搜索", "https://www.google.com/search?q={q}"),
    "tiktok": ("TikTok 搜索", "https://www.tiktok.com/search?q={q}"),
    "youtube": ("YouTube 搜索", "https://www.youtube.com/results?search_query={q}"),
    "reddit": ("Reddit 搜索", "https://www.reddit.com/search/?q={q}"),
    "x": ("X (Twitter) 搜索", "https://x.com/search?q={q}&f=live"),
    "amazon": ("Amazon 商品搜索", "https://www.amazon.com/s?k={q}"),
    "github": ("GitHub 搜索", "https://github.com/search?q={q}&type=repositories"),
    "bing": ("Bing 搜索", "https://www.bing.com/search?q={q}"),
}


def expand_url_patterns(raw_urls: list[str]) -> list[str]:
    """Expand `{1..10}` or `[1-10]` pagination placeholders into concrete URLs (max 100 per rule)."""
    expanded: list[str] = []
    pat = re.compile(r"\{(\d{1,4})\.\.(\d{1,4})\}|\[(\d{1,4})-(\d{1,4})\]")
    for raw in raw_urls:
        u = raw.strip()
        if not u:
            continue
        if not u.startswith(("http://", "https://")):
            u = "https://" + u
        m = pat.search(u)
        if m:
            s_str = m.group(1) if m.group(1) is not None else m.group(3)
            e_str = m.group(2) if m.group(2) is not None else m.group(4)
            start_n, end_n = int(s_str), int(e_str)
            step = 1 if end_n >= start_n else -1
            count = 0
            for n in range(start_n, end_n + step, step):
                cand = pat.sub(str(n), u, count=1)
                if cand not in expanded:
                    expanded.append(cand)
                count += 1
                if count >= 100:
                    break
        else:
            if u not in expanded:
                expanded.append(u)
    return expanded


def build_search_urls(keywords: list[str], search_platform: str = "google") -> list[str]:
    _, tpl = SEARCH_ENGINE_BUILDERS.get(search_platform, SEARCH_ENGINE_BUILDERS["google"])
    urls: list[str] = []
    for kw in keywords:
        clean_kw = str(kw or "").strip()
        if not clean_kw:
            continue
        u = tpl.format(q=urllib.parse.quote_plus(clean_kw))
        if u not in urls:
            urls.append(u)
    return urls

_COOLDOWN_URL_TOKENS = (
    "/captcha",
    "/challenge",
    "challenge-platform",
    "/sorry/index",
    "validatecaptcha",
)
_COOLDOWN_TEXT_PATTERNS = (
    r"429\s+too\s+many\s+requests",
    r"rate\s+limit\s+exceeded",
    r"verify\s+you\s+are\s+(?:a\s+)?human",
    r"unusual\s+traffic\s+from\s+your\s+computer",
    r"complete\s+the\s+security\s+check",
    r"cloudflare\s+ray\s+id.*challenge",
    r"访问过于频繁",
    r"请完成安全验证",
)

_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]{2,64}@[A-Za-z0-9.-]{2,120}\.[A-Za-z]{2,12}\b")
_IGNORE_EMAIL_DOMAINS = ("example.com", "sentry.io", "wixpress.com", "schema.org", "w3.org")
_IGNORE_EMAIL_SUFFIXES = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".css", ".js")
_PHONE_RE = re.compile(r"(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b")
_HANDLE_RE = re.compile(r"(?:^|[\s(])(@[A-Za-z0-9_.-]{3,32}|u/[A-Za-z0-9_-]{3,32})")
_PRICE_RE = re.compile(r"(?:US\$|\$|€|£|¥)\s?\d{1,6}(?:,\d{3})*(?:\.\d{1,2})?")
_RATING_RE = re.compile(r"\b([1-4]\.\d|5\.0)\s*(?:out of 5|/\s*5|★|stars|星)", re.IGNORECASE)
_REVIEW_COUNT_RE = re.compile(
    r"(\d[\d,.]*\s*[KMBW万]?)\s*(?:ratings|reviews|条评价|条评论|comments)",
    re.IGNORECASE,
)
_PAIN_KEYWORDS = (
    "expensive", "broken", "slow", "missing", "wish it", "hard to", "issue", "problem",
    "alternative", "looking for", "recommend", "how much", "moq", "wholesale", "quote",
    "太贵", "坏了", "不好用", "求推荐", "平替", "痛点", "缺点", "怎么买", "报价",
)

_job_lock = threading.Lock()
_running_jobs: set[str] = set()
_window_cooldown_until: dict[str, float] = {}


def _new_id(prefix: str) -> str:
    return f"{prefix}_{os.urandom(6).hex()}"


def _infer_platform_from_url(url: str) -> str:
    low = (url or "").lower()
    mapping = (
        ("tiktok.com", "TikTok"),
        ("x.com", "X"),
        ("twitter.com", "X"),
        ("instagram.com", "Instagram"),
        ("youtube.com", "YouTube"),
        ("reddit.com", "Reddit"),
        ("linkedin.com", "LinkedIn"),
        ("facebook.com", "Facebook"),
        ("pinterest.com", "Pinterest"),
        ("amazon.", "Amazon"),
        ("shopify.com", "Shopify"),
    )
    for token, label in mapping:
        if token in low:
            return label
    return "Web"


def detect_cooldown_trigger(url: str, title: str, text: str) -> str | None:
    """Return human-readable cooldown reason if anti-bot / rate-limit gate is present.

    Compliance invariant: Moltskin NEVER solves or bypasses CAPTCHAs or human-verification
    gates; we immediately pause the window and rotate or yield to the human operator.
    """
    low_url = (url or "").lower()
    for tok in _COOLDOWN_URL_TOKENS:
        if tok in low_url:
            return f"检测到站点验证页 ({tok})，已暂停该窗口避免触发风控"

    combined = f"{title or ''}\n{(text or '')[:2500]}"
    for pat in _COOLDOWN_TEXT_PATTERNS:
        if re.search(pat, combined, re.IGNORECASE):
            return "检测到访问频控或人机校验提示，已自动熔断保护并切换窗口"
    return None


def _clean_emails(text: str) -> list[str]:
    found: list[str] = []
    seen: set[str] = set()
    for raw in _EMAIL_RE.findall(text or ""):
        em = raw.strip().rstrip(".")
        low = em.lower()
        if any(low.endswith(suf) for suf in _IGNORE_EMAIL_SUFFIXES):
            continue
        domain = low.split("@", 1)[-1]
        if any(domain == d or domain.endswith("." + d) for d in _IGNORE_EMAIL_DOMAINS):
            continue
        if low not in seen:
            seen.add(low)
            found.append(em)
    return found[:5]


def _extract_handles(text: str, url: str) -> list[str]:
    handles: list[str] = []
    seen: set[str] = set()
    # Try URL path handle first (e.g. tiktok.com/@creator, x.com/creator, reddit.com/user/name)
    m_at = re.search(r"/@([A-Za-z0-9_.-]{2,40})", url or "")
    if m_at:
        h = f"@{m_at.group(1)}"
        seen.add(h.lower())
        handles.append(h)
    for m in _HANDLE_RE.finditer(text or ""):
        h = m.group(1).strip()
        if h.lower() not in seen:
            seen.add(h.lower())
            handles.append(h)
    return handles[:5]


def _extract_followers_text(text: str) -> str:
    m = re.search(
        r"(\d+(?:[.,]\d+)?\s*[KMBW万]?)\s*(?:Followers|Subscribers|粉丝|关注者)",
        text or "",
        re.IGNORECASE,
    )
    return m.group(1).strip() if m else ""


def _extract_pain_sentences(text: str) -> list[str]:
    lines = [ln.strip() for ln in re.split(r"[\r\n。！？!?]+", text or "") if 8 <= len(ln.strip()) <= 200]
    matched: list[str] = []
    for ln in lines:
        low = ln.lower()
        if any(kw in low for kw in _PAIN_KEYWORDS):
            matched.append(ln)
        if len(matched) >= 4:
            break
    return matched


def extract_structured_record(
    *,
    template_key: str,
    url: str,
    title: str = "",
    text: str = "",
    elements: list[dict[str, Any]] | None = None,
    schema_fields: list[str] | None = None,
) -> dict[str, Any]:
    """Deterministically extract structured fields from an isolated-world page snapshot."""
    clean_title = (title or "").strip()
    clean_text = (text or "").strip()
    platform = _infer_platform_from_url(url)
    emails = _clean_emails(clean_text)
    phones = [m.group(0).strip() for m in _PHONE_RE.finditer(clean_text)][:3]
    handles = _extract_handles(f"{clean_title}\n{clean_text}", url)
    prices = _PRICE_RE.findall(clean_text)
    followers_raw = _extract_followers_text(clean_text)
    pain_quotes = _extract_pain_sentences(clean_text)

    links: list[str] = []
    for el in (elements or []):
        href = str(el.get("href") or "").strip()
        if href.startswith(("http://", "https://")) and href not in links:
            links.append(href)
        if len(links) >= 6:
            break

    summary_lines = [ln.strip() for ln in clean_text.splitlines() if len(ln.strip()) >= 12]
    summary = " · ".join(summary_lines[:2])[:220] if summary_lines else clean_title[:220]

    if template_key == "kol_contact":
        return {
            "handle": handles[0] if handles else "",
            "display_name": clean_title.split("|")[0].split("-")[0].strip()[:80] or (handles[0] if handles else "Creator"),
            "platform": platform,
            "followers": followers_raw or "—",
            "email": emails[0] if emails else "",
            "bio_summary": summary,
        }

    if template_key == "b2b_lead_directory":
        social_links = [
            u for u in links
            if any(d in u.lower() for d in ("linkedin.com", "x.com", "twitter.com", "instagram.com", "tiktok.com", "youtube.com"))
        ]
        return {
            "company_name": clean_title.split("|")[0].split("—")[0].split("-")[0].strip()[:90] or url,
            "website": url,
            "email": ", ".join(emails[:2]),
            "phone": phones[0] if phones else "",
            "social_links": ", ".join(social_links[:3]) or (", ".join(handles[:2])),
            "summary": summary,
        }

    if template_key == "social_pain_points":
        views_m = re.search(
            r"(\d+(?:[.,]\d+)?\s*[KMBW万]?)\s*(?:views|upvotes|likes|播放|赞)",
            clean_text,
            re.IGNORECASE,
        )
        return {
            "topic_title": clean_title[:120] or summary[:120],
            "author_handle": handles[0] if handles else "@community_user",
            "platform": platform,
            "pain_points": " | ".join(pain_quotes[:3]) or summary[:180],
            "high_intent_quotes": pain_quotes[0] if pain_quotes else summary[:140],
            "views_or_votes": views_m.group(1).strip() if views_m else "—",
        }

    if template_key == "ecommerce_product_reviews":
        rating_m = _RATING_RE.search(clean_text)
        rev_m = _REVIEW_COUNT_RE.search(clean_text)
        return {
            "product_title": clean_title[:120] or url,
            "platform": platform,
            "price": prices[0] if prices else "",
            "rating": rating_m.group(1) if rating_m else "",
            "review_count": rev_m.group(1).strip() if rev_m else "",
            "pain_points": " | ".join(pain_quotes[:3]) or summary[:180],
        }

    if template_key == "article_markdown":
        date_m = re.search(r"\b(20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)\b", clean_text)
        md_lines = [f"# {clean_title or url}", f"> 来源：{url}", ""]
        for ln in [x.strip() for x in clean_text.splitlines() if len(x.strip()) >= 2][:80]:
            md_lines.append(ln)
        md_body = "\n\n".join(md_lines)[:4000]
        return {
            "title": clean_title[:140] or url,
            "published_date": date_m.group(1) if date_m else "",
            "word_count": str(len(clean_text)),
            "email": emails[0] if emails else "",
            "summary": summary,
            "markdown_body": md_body,
        }

    if template_key == "list_table_items":
        item_lines = [ln.strip() for ln in clean_text.splitlines() if 6 <= len(ln.strip()) <= 110][:12]
        return {
            "page_title": clean_title[:120] or url,
            "item_count": str(max(len(item_lines), len(links))),
            "items_list": " | ".join(item_lines[:6]),
            "sublinks": ", ".join(links[:5]),
            "prices": ", ".join(prices[:5]),
            "email": ", ".join(emails[:3]),
        }

    if template_key == "job_listing":
        loc_m = re.search(
            r"\b(Remote|Hybrid|New York|San Francisco|London|Berlin|Singapore|Tokyo|深圳|上海|北京|杭州|广州|远程)\b",
            clean_text,
            re.IGNORECASE,
        )
        return {
            "role_or_title": clean_title.split("|")[0].split("-")[0].strip()[:100] or summary[:80],
            "company_or_poster": clean_title.split("|")[-1].split("-")[-1].strip()[:80] if ("|" in clean_title or "-" in clean_title) else platform,
            "salary_or_budget": prices[0] if prices else "",
            "location": loc_m.group(1) if loc_m else "",
            "email": emails[0] if emails else "",
            "summary": summary,
        }

    if template_key == "ai_prompt":
        return {
            "title": clean_title[:120] or url,
            "email": ", ".join(emails[:3]),
            "phone": ", ".join(phones[:2]),
            "price": ", ".join(prices[:3]),
            "summary": summary,
        }

    # Custom schema extraction
    fields = [f.strip() for f in (schema_fields or []) if str(f).strip()] or ["title", "price", "email", "summary"]
    out: dict[str, Any] = {}
    for field in fields[:12]:
        fl = field.lower()
        if fl in ("title", "name", "标题", "名称"):
            out[field] = clean_title or summary[:80]
        elif "email" in fl or "邮箱" in fl:
            out[field] = emails[0] if emails else ""
        elif "phone" in fl or "电话" in fl:
            out[field] = phones[0] if phones else ""
        elif "price" in fl or "价格" in fl or "售价" in fl:
            out[field] = prices[0] if prices else ""
        elif "handle" in fl or "author" in fl or "账号" in fl or "达人" in fl:
            out[field] = handles[0] if handles else ""
        elif "follower" in fl or "粉丝" in fl:
            out[field] = followers_raw
        elif "url" in fl or "link" in fl or "链接" in fl:
            out[field] = url
        else:
            # Match `Field: value` or line containing the field label
            pat = re.compile(rf"{re.escape(field)}\s*[:：\-]\s*([^\r\n]{{1,160}})", re.IGNORECASE)
            m = pat.search(clean_text)
            if m:
                out[field] = m.group(1).strip()
            else:
                line_hit = next(
                    (ln.strip() for ln in clean_text.splitlines() if fl in ln.lower() and len(ln.strip()) <= 180),
                    "",
                )
                out[field] = line_hit or (summary[:120] if len(fields) == 1 else "")
    return out


def _extract_with_ai_best_effort(
    ai_prompt: str,
    url: str,
    title: str,
    text: str,
    base_data: dict[str, Any],
) -> dict[str, Any]:
    """Use configured LLM to extract user-requested fields, falling back cleanly if no key is set."""
    prompt_clean = (ai_prompt or "").strip()
    if not prompt_clean:
        return base_data
    try:
        import httpx
        from .. import agent as agent_mod

        target = agent_mod.resolve_model_target()
        api_key = str(target.get("api_key") or "").strip()
        base_url = str(target.get("base_url") or "").rstrip("/")
        model_id = str(target.get("model") or "").strip()
        protocol = str(target.get("protocol") or "openai")
        if api_key and base_url and model_id:
            sys_msg = (
                "你是网页结构化数据提取助手。请严格根据用户的提取要求，从给定的网页标题与正文中提取信息，"
                "仅输出一个扁平的 JSON 对象（不要 Markdown 代码块，键名用简洁中文）。"
            )
            user_msg = f"提取要求：{prompt_clean}\n网址：{url}\n标题：{title}\n网页正文：\n{(text or '')[:5500]}"
            if protocol == "anthropic":
                resp = httpx.post(
                    f"{base_url}/messages",
                    headers={
                        "x-api-key": api_key,
                        "anthropic-version": "2023-06-01",
                        "content-type": "application/json",
                    },
                    json={
                        "model": model_id,
                        "max_tokens": 700,
                        "system": sys_msg,
                        "messages": [{"role": "user", "content": user_msg}],
                    },
                    timeout=12.0,
                )
                raw_txt = resp.json()["content"][0]["text"]
            else:
                resp = httpx.post(
                    f"{base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                    json={
                        "model": model_id,
                        "temperature": 0.1,
                        "messages": [
                            {"role": "system", "content": sys_msg},
                            {"role": "user", "content": user_msg},
                        ],
                    },
                    timeout=12.0,
                )
                raw_txt = resp.json()["choices"][0]["message"]["content"]
            cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw_txt.strip(), flags=re.IGNORECASE)
            parsed = json.loads(cleaned)
            if isinstance(parsed, dict) and parsed:
                merged = {k: v for k, v in parsed.items() if v is not None and str(v).strip() != ""}
                if base_data.get("email") and "邮箱" not in merged and "email" not in merged:
                    merged["email"] = base_data["email"]
                return merged
    except Exception:  # noqa: BLE001
        pass

    # Deterministic fallback when LLM key is not configured or unreachable
    tokens = [
        t.strip()
        for t in re.split(r"[、，,/\s和与及]+", re.sub(r"^(请|帮我)?(提取|抓取|找出|汇总|整理)(页面(里|中|内)的?)?", "", prompt_clean))
        if 1 <= len(t.strip()) <= 16
    ][:6]
    fallback = dict(base_data)
    fallback["提取要求"] = prompt_clean[:80]
    if tokens:
        extra = extract_structured_record(
            template_key="custom_schema",
            url=url,
            title=title,
            text=text,
            schema_fields=tokens,
        )
        for k, v in extra.items():
            if v:
                fallback[k] = v
    return fallback


def _enrich_record_with_options(
    record_data: dict[str, Any],
    *,
    options: dict[str, Any],
    profile_dir: Path | str | None,
    url: str,
    title: str,
    text: str,
) -> dict[str, Any]:
    out = dict(record_data)
    if options.get("ai_prompt"):
        out = _extract_with_ai_best_effort(str(options["ai_prompt"]), url, title, text, out)

    if options.get("extract_contacts", True):
        ems = _clean_emails(text)
        phs = [m.group(0).strip() for m in _PHONE_RE.finditer(text or "")][:3]
        if ems and not out.get("email") and not out.get("邮箱"):
            out["email"] = ", ".join(ems[:3])
        if phs and not out.get("phone") and not out.get("电话"):
            out["phone"] = ", ".join(phs[:2])

    if options.get("save_markdown") and "markdown_body" not in out:
        paras = [ln.strip() for ln in (text or "").splitlines() if len(ln.strip()) >= 2][:80]
        out["markdown_body"] = ("\n\n".join([f"# {title or url}", f"> 来源：{url}", *paras]))[:4000]

    if options.get("save_screenshot") and profile_dir is not None:
        try:
            shot = cdp.screenshot(profile_dir, full_page=False, image_format="png", timeout=6.0)
            b64 = str(shot.get("data_base64") or "")
            if b64:
                shots_dir = config.DATA_DIR / "scraper_shots"
                shots_dir.mkdir(parents=True, exist_ok=True)
                shot_name = f"shot_{os.urandom(6).hex()}.png"
                (shots_dir / shot_name).write_bytes(base64.b64decode(b64))
                out["screenshot_file"] = shot_name
        except Exception:  # noqa: BLE001
            pass
    return out


def _extract_candidate_sublinks(base_url: str, elements: list[dict[str, Any]], max_links: int = 5) -> list[str]:
    sublinks: list[str] = []
    skip_tokens = ("/login", "/signin", "/signup", "/register", "javascript:", "mailto:", "/cart", "/privacy", "/terms")
    for el in (elements or []):
        href = str(el.get("href") or "").strip()
        if not href.startswith(("http://", "https://")):
            continue
        low = href.lower()
        if href.rstrip("/") == base_url.rstrip("/") or any(tok in low for tok in skip_tokens):
            continue
        if any( d in low for d in ("google.com/search", "bing.com/search", "accounts.google.com")):
            continue
        if href not in sublinks:
            sublinks.append(href)
        if len(sublinks) >= max(1, min(int(max_links), 15)):
            break
    return sublinks


