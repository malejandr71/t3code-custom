"""Isolated-world DOM extractors and generic DOM-drift fallback snapshot."""

from __future__ import annotations

import json
from typing import Any

from .specs import resolve_platform


_TT_ITEM = 'a[href*="/video/"], a[href*="/photo/"]'
_TT_USER = 'a[href^="/@"], a[href*="tiktok.com/@"]'
_CC_ITEM = 'a[href*="/inspiration/"], [class*="CardPc"], [class*="card"] a, [class*="Card"] a'
_HARVEST_RULES: dict[tuple[str, str], tuple[str, str, str]] = {
    ("youtube", "search_shorts"): ("", 'a[href*="/shorts/"]', r"accounts.google"),
    ("youtube", "search_playlists"): ("", 'a[href*="/playlist?list="]', r"accounts.google"),
    ("youtube", "search_live"): ("", 'a#video-title, a[href*="/watch?v="]', r"accounts.google"),
    ("youtube", "search_recent"): ("", 'a#video-title, a#video-title-link', r"accounts.google"),
    ("youtube", "channel_about"): ("", '#description-container, ytd-channel-about-metadata-renderer, yt-attributed-string', r"accounts.google"),
    ("youtube", "channel_playlists"): ("", 'a[href*="/playlist?list="]', r"accounts.google"),
    ("youtube", "channel_community"): ("", 'ytd-backstage-post-renderer #content-text, ytd-post-renderer #content-text', r"accounts.google"),
    ("youtube", "hashtag"): ("", 'a#video-title, a#video-title-link, a[href*="/shorts/"]', r"accounts.google"),
    ("youtube", "shorts_feed"): ("", 'a[href*="/shorts/"]', r"accounts.google"),
    ("youtube", "trending_music"): ("", 'a#video-title, a#video-title-link', r"accounts.google"),
    ("youtube", "trending_gaming"): ("", 'a#video-title, a#video-title-link', r"accounts.google"),
    ("youtube", "home"): ("", 'a#video-title-link, a#video-title', r"accounts.google"),
    ("youtube", "subscriptions"): ("", 'a#video-title-link, a#video-title', r"accounts.google|ServiceLogin"),
    ("youtube", "liked"): ("", 'a#video-title, ytd-playlist-video-renderer a[href*="/watch"]', r"accounts.google|ServiceLogin"),
    ("youtube", "watch_later"): ("", 'a#video-title, ytd-playlist-video-renderer a[href*="/watch"]', r"accounts.google|ServiceLogin"),
    ("youtube", "chapters"): ("", 'ytd-macro-markers-list-item-renderer, ytd-engagement-panel-section-list-renderer ytd-macro-markers-list-item-renderer a', r"accounts.google"),
    ("amazon", "offers"): ("", '#aod-offer, #aod-pinned-offer', r"ap/signin"),
    ("amazon", "questions"): ("", '[id^="question"], .a-section.askTeaserQuestions > div', r"ap/signin"),
    ("amazon", "seller"): ("", '#seller-name, #page-section-detail-seller-info, #feedback-summary-table', r"ap/signin"),
    ("amazon", "wishlist"): ("", '#g-items li, li[id^="item_"]', r"ap/signin"),
    ("facebook", "about"): ("", '[role="main"] div[dir="auto"], [role="main"] span[dir="auto"]', r"/login|checkpoint"),
    ("facebook", "photos"): ("", 'a[href*="/photo"]', r"/login|checkpoint"),
    ("facebook", "reviews"): ("", '[role="article"]', r"/login|checkpoint"),
    ("facebook", "events"): ("", 'a[href*="/events/"]', r"/login|checkpoint"),
    ("facebook", "group_members"): ("", 'a[href*="/groups/"][href*="/user/"], [role="listitem"] a', r"/login|checkpoint"),
    ("facebook", "search_people"): ("", '[role="article"] a[role="link"], [role="feed"] a[role="link"]', r"/login|checkpoint"),
    ("facebook", "search_events"): ("", 'a[href*="/events/"]', r"/login|checkpoint"),
    ("facebook", "search_photos"): ("", 'a[href*="/photo"]', r"/login|checkpoint"),
    ("facebook", "search_places"): ("", '[role="article"] a[role="link"], [role="feed"] a[role="link"]', r"/login|checkpoint"),
    ("facebook", "search_videos"): ("", 'a[href*="/watch/"], a[href*="/videos/"], a[href*="/reel/"]', r"/login|checkpoint"),
    ("facebook", "watch"): ("", 'a[href*="/watch/?v="], a[href*="/videos/"]', r"/login|checkpoint"),
    ("facebook", "reels_feed"): ("", 'a[href*="/reel/"]', r"/login|checkpoint"),
    ("facebook", "live_now"): ("", 'a[href*="/watch/live"], a[href*="/videos/"]', r"/login|checkpoint"),
    ("facebook", "ad_library"): ("", 'a[href*="/ads/library/?id="], a[href*="view_all_page_id"], [role="main"] div[dir="auto"]', r"/login|checkpoint"),
    ("facebook", "ad_library_page"): ("", 'a[href*="/ads/library/?id="], [role="main"] div[dir="auto"]', r"/login|checkpoint"),
    ("facebook", "marketplace_item"): ("", '[role="main"] div[dir="auto"]', r"/login|checkpoint"),
    ("facebook", "marketplace_category"): ("", 'a[href*="/marketplace/item/"]', r"/login|checkpoint"),
    ("tiktok", "user_likes"): ('[data-e2e="liked-tab"], [data-e2e="likes-tab"]', _TT_ITEM, r"login"),
    ("tiktok", "user_reposts"): ('[data-e2e="repost-tab"], [data-e2e="reposts-tab"]', _TT_ITEM, r"login"),
    ("tiktok", "user_favorites"): ('[data-e2e="favorites-tab"], [data-e2e="collect-tab"]', _TT_ITEM, r"login"),
    ("tiktok", "playlists"): ('[data-e2e="playlist-tab"], [data-e2e="collection-tab"]', 'a[href*="/playlist/"], a[href*="/collection/"], a[href*="/video/"]', r"login"),
    ("tiktok", "followers"): ('[data-e2e="followers"], [data-e2e="followers-count"]', 'div[role="dialog"] ' + _TT_USER + ', [data-e2e*="follow"] ' + _TT_USER, r"login"),
    ("tiktok", "following"): ('[data-e2e="following"], [data-e2e="following-count"]', 'div[role="dialog"] ' + _TT_USER + ', [data-e2e*="follow"] ' + _TT_USER, r"login"),
    ("tiktok", "related_users"): ("", '[data-e2e*="suggest"] ' + _TT_USER + ', aside ' + _TT_USER, r"login"),
    ("tiktok", "search_live"): ("", 'a[href*="/live"], ' + _TT_USER, r"login"),
    ("tiktok", "live"): ("", 'a[href*="/live"], ' + _TT_USER, r"login"),
    ("tiktok", "live_recommend"): ("", 'a[href*="/live"], ' + _TT_USER, r"login"),
    ("tiktok", "video_related"): ("", '[data-e2e*="related"] ' + _TT_ITEM + ', ' + _TT_ITEM, r"login"),
    ("tiktok", "photo"): ("", _TT_ITEM, r"login"),
    ("tiktok", "trending_hashtags"): ("", _CC_ITEM, r"login"),
    ("tiktok", "trending_songs"): ("", _CC_ITEM, r"login"),
    ("tiktok", "trending_creators"): ("", _CC_ITEM, r"login"),
    ("tiktok", "trending_videos"): ("", _CC_ITEM, r"login"),
    ("tiktok", "top_ads"): ("", _CC_ITEM, r"login"),
    ("tiktok", "shop_hot"): ("", 'a[href*="/shop/pdp/"], a[href*="/view/product/"]', r"login"),
    ("tiktok", "shop_search"): ("", 'a[href*="/shop/pdp/"], a[href*="/view/product/"]', r"login"),
    ("tiktok", "shop_product"): ("", 'a[href*="/shop/pdp/"], a[href*="/view/product/"]', r"login"),
    ("tiktok", "shop_reviews"): ("", '[class*="review"], [class*="Review"]', r"login"),
    ("tiktok", "shop_seller"): ("", 'a[href*="/shop/pdp/"], a[href*="/view/product/"]', r"login"),
    ("instagram", "followers"): ('a[href$="/followers/"]', 'div[role="dialog"] a[href^="/"][role="link"]', r"accounts/login"),
    ("instagram", "following"): ('a[href$="/following/"]', 'div[role="dialog"] a[href^="/"][role="link"]', r"accounts/login"),
    ("instagram", "stories"): ("", 'a[href*="/stories/"], section a[href^="/"]', r"accounts/login"),
    ("instagram", "highlights"): ("", 'a[href*="/stories/highlights/"]', r"accounts/login"),
    ("instagram", "comments"): ("", 'ul li, article ul > div', r"accounts/login"),
    ("instagram", "likes"): ("", 'main a[href^="/"][role="link"]', r"accounts/login"),
    ("instagram", "similar_users"): ('svg[aria-label*="Similar"], [aria-label*="Similar accounts"]', 'a[href^="/"][role="link"]', r"accounts/login"),
    ("instagram", "location"): ("", 'a[href*="/p/"], a[href*="/reel/"]', r"accounts/login"),
    ("instagram", "music"): ("", 'a[href*="/p/"], a[href*="/reel/"]', r"accounts/login"),
    ("instagram", "search_users"): ("", 'a[href^="/"][role="link"]', r"accounts/login"),
    ("instagram", "search_hashtags"): ("", 'a[href*="/explore/tags/"]', r"accounts/login"),
    ("instagram", "search_locations"): ("", 'a[href*="/explore/locations/"]', r"accounts/login"),
    ("instagram", "recommended_reels"): ("", 'a[href*="/reel/"]', r"accounts/login"),
    ("instagram", "reposts"): ("", 'a[href*="/p/"], a[href*="/reel/"]', r"accounts/login"),
}


def _harvest_js(lim: int, click_sel: str, link_sel: str, login_re: str) -> str:
    """Generic isolated-world link/card harvester with one-shot tab click and settle delay."""
    return f"""(() => {{
  const lim = {lim};
  const clickSel = {json.dumps(click_sel)};
  const now = Date.now();
  if (clickSel) {{
    let c = null;
    try {{ c = JSON.parse(document.documentElement?.dataset?.mkClick || 'null'); }} catch (_) {{ c = null; }}
    if (!c || c.sel !== clickSel || c.url !== location.href) {{
      const b = document.querySelector(clickSel);
      if (b) {{
        if (document.documentElement?.dataset) {{
          document.documentElement.dataset.mkClick = JSON.stringify({{ sel: clickSel, url: location.href, at: now }});
        }}
        b.click();
        return {{ url: location.href, title: document.title, items: [], pending: true }};
      }}
      return {{ url: location.href, title: document.title, items: [], pending: true }};
    }} else if (now - c.at < 1200) {{
      return {{ url: location.href, title: document.title, items: [], pending: true }};
    }}
  }}
  const out = [];
  const seen = new Set();
  for (const el of document.querySelectorAll({json.dumps(link_sel)})) {{
    if (out.length >= lim) break;
    const a = el.tagName === 'A' ? el : el.querySelector('a[href]');
    const href = (a?.href || '').split('?')[0];
    const img = el.querySelector?.('img');
    const text = ((el.innerText || img?.getAttribute('alt') || a?.getAttribute('aria-label') || '') + '').replace(/\\s+/g, ' ').trim().slice(0, 240);
    const key = href || text;
    if (!key || seen.has(key) || (!text && !href)) continue;
    seen.add(key);
    out.push({{ text, url: href || location.href }});
  }}
  const login = new RegExp({json.dumps(login_re)}, 'i').test(location.pathname) || Boolean(document.querySelector('input[name="password"], input[type="password"]'));
  return {{ url: location.href, title: document.title, login_required: login && out.length === 0, items: out }};
}})()"""


def _extractor_js(platform: str, action: str, limit: int) -> str:
    """Return an isolated-world JS snippet (sync or async) for structured extraction."""
    lim = max(1, min(30, int(limit or 8)))
    p = resolve_platform(platform)
    a = action.lower()

    if (p, a) in _HARVEST_RULES:
        click_sel, link_sel, login_re = _HARVEST_RULES[(p, a)]
        return _harvest_js(lim, click_sel, link_sel, login_re)

    if p == "youtube" and a == "transcript":
        return f"""(async () => {{
  const html = document.documentElement.innerHTML;
  const title = (document.querySelector('h1.ytd-watch-metadata, h1.title')?.textContent || document.title || '').trim();
  const channel = (document.querySelector('ytd-channel-name a, #owner-name a')?.textContent || '').trim();
  let tracks = [];
  try {{
    const m = html.match(/"captionTracks":(\\[.*?\\])(?=,"audioTracks"|,"translationLanguages"|\\}})/);
    if (m) tracks = JSON.parse(m[1]);
  }} catch (_) {{}}
  if (!tracks.length) {{
    return {{ url: location.href, title, author: channel, ready: Boolean(title), has_transcript: false, transcript_text: '', segments: [] }};
  }}
  const pick = tracks.find(t => /^en/i.test(t.languageCode || '')) || tracks.find(t => /^zh/i.test(t.languageCode || '')) || tracks[0];
  let segments = [];
  try {{
    const res = await fetch(pick.baseUrl + '&fmt=json3', {{ credentials: 'include' }});
    const txtRaw = await res.text();
    if (txtRaw.trim().startsWith('{{')) {{
      const data = JSON.parse(txtRaw);
      for (const ev of (data.events || [])) {{
        const txt = (ev.segs || []).map(s => s.utf8 || '').join('').replace(/\\s+/g, ' ').trim();
        if (txt) segments.push({{ start_sec: Math.round((ev.tStartMs || 0) / 1000), text: txt }});
      }}
    }}
  }} catch (_) {{}}
  if (!segments.length) {{
    try {{
      const res2 = await fetch(pick.baseUrl, {{ credentials: 'include' }});
      const xml = await res2.text();
      const doc = new DOMParser().parseFromString(xml, 'text/xml');
      for (const node of doc.querySelectorAll('text')) {{
        const txt = (node.textContent || '').replace(/\\s+/g, ' ').trim();
        if (txt) segments.push({{ start_sec: Math.round(Number(node.getAttribute('start') || 0)), text: txt }});
      }}
    }} catch (_) {{}}
  }}
  const fullText = segments.map(s => s.text).join(' ').slice(0, 6000);
  return {{
    url: location.href,
    title,
    author: channel,
    language: pick.languageCode || '',
    has_transcript: segments.length > 0,
    segment_count: segments.length,
    transcript_text: fullText,
    segments: segments.slice(0, {max(lim * 4, 24)}),
  }};
}})()"""

    if p == "youtube" and a == "comments":
        return f"""(() => {{
  window.scrollBy(0, 700);
  const lim = {lim};
  const out = [];
  for (const el of document.querySelectorAll('ytd-comment-thread-renderer')) {{
    if (out.length >= lim) break;
    const author = (el.querySelector('#author-text')?.textContent || '').trim();
    const text = (el.querySelector('#content-text')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 280);
    const likes = (el.querySelector('#vote-count-middle')?.textContent || '').trim();
    if (text) out.push({{ author, text, likes }});
  }}
  return {{ url: location.href, title: document.title, items: out }};
}})()"""

    if p == "youtube" and a == "channel":
        return f"""(() => {{
  const lim = {lim};
  const name = (document.querySelector('yt-dynamic-text-view-model h1, #channel-name #text, ytd-channel-name #text')?.textContent || '').trim();
  const metaParts = Array.from(document.querySelectorAll('yt-content-metadata-view-model span.yt-core-attributed-string, #subscriber-count, #videos-count'))
    .map(el => el.textContent.replace(/\\s+/g, ' ').trim()).filter(Boolean);
  const bio = (document.querySelector('yt-description-preview-view-model, #description-container')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 220);
  const out = [];
  for (const el of document.querySelectorAll('ytd-rich-item-renderer, ytd-grid-video-renderer')) {{
    if (out.length >= lim) break;
    const a = el.querySelector('a#video-title-link, a#video-title');
    if (!a) continue;
    const title = (a.getAttribute('title') || a.textContent || '').trim();
    const href = a.href || '';
    if (!title || !href) continue;
    const meta = Array.from(el.querySelectorAll('#metadata-line span')).map(s => s.textContent.trim()).filter(Boolean).join(' · ');
    const dur = (el.querySelector('ytd-thumbnail-overlay-time-status-renderer #text, badge-shape')?.textContent || '').trim();
    out.push({{ title, duration: dur, meta, url: href }});
  }}
  return {{
    url: location.href,
    title: document.title,
    profile_meta: name ? {{ name, stats: metaParts.slice(0, 4), bio }} : null,
    items: out,
  }};
}})()"""

    if p == "youtube" and a == "video":
        return """(() => {
  const title = (document.querySelector('h1.ytd-watch-metadata, h1.title')?.textContent || '').replace(/\\s+/g, ' ').trim();
  const channel = (document.querySelector('ytd-channel-name a, #owner-name a')?.textContent || '').trim();
  const subs = (document.querySelector('#owner-sub-count')?.textContent || '').trim();
  const info = (document.querySelector('#info-container, #info')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
  const desc = (document.querySelector('#description-inline-expander, #description')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 400);
  const likes = (document.querySelector('like-button-view-model button')?.getAttribute('aria-label') || '').trim();
  const vid = new URL(location.href).searchParams.get('v') || '';
  return { url: location.href, title: title || document.title,
    video: title ? { id: vid, title, author: channel, subscribers: subs, stats: info, likes, desc } : null };
})()"""

    if p == "youtube":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  for (const el of document.querySelectorAll('ytd-video-renderer, ytd-rich-item-renderer')) {{
    if (out.length >= lim) break;
    const a = el.querySelector('a#video-title, a#video-title-link');
    if (!a) continue;
    const title = (a.getAttribute('title') || a.textContent || '').trim();
    const href = a.href || '';
    if (!title || !href) continue;
    const ch = (el.querySelector('ytd-channel-name a, #channel-name a, #text.ytd-channel-name')?.textContent || '').trim();
    const meta = Array.from(el.querySelectorAll('#metadata-line span')).map(s => s.textContent.trim()).filter(Boolean).join(' · ');
    const dur = (el.querySelector('ytd-thumbnail-overlay-time-status-renderer #text, badge-shape')?.textContent || '').trim();
    out.push({{ title, author: ch, duration: dur, meta, url: href }});
  }}
  return {{ url: location.href, title: document.title, items: out }};
}})()"""

    if p == "instagram" and a == "profile":
        return f"""(() => {{
  const lim = {lim};
  const header = document.querySelector('header');
  const name = (header?.querySelector('h2, h1')?.textContent || '').trim();
  const stats = Array.from(header?.querySelectorAll('ul li, section ul li') || []).map(li => li.textContent.replace(/\\s+/g, ' ').trim()).filter(Boolean).slice(0, 4);
  const bio = (header?.querySelector('section > div:last-child, span[dir="auto"]')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 220);
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')) {{
    if (out.length >= lim) break;
    if (!a.href || seen.has(a.href)) continue;
    seen.add(a.href);
    const alt = (a.querySelector('img')?.getAttribute('alt') || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
    out.push({{ title: alt || a.pathname, url: a.href }});
  }}
  const loginWall = /accounts\\/login/i.test(location.pathname);
  return {{ url: location.href, title: document.title, login_required: loginWall, profile_meta: {{ name, stats, bio }}, items: out }};
}})()"""

    if p == "instagram":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')) {{
    if (out.length >= lim) break;
    if (!a.href || seen.has(a.href)) continue;
    seen.add(a.href);
    const alt = (a.querySelector('img')?.getAttribute('alt') || '').replace(/\\s+/g, ' ').trim().slice(0, 180);
    out.push({{ title: alt || a.pathname, url: a.href }});
  }}
  const loginWall = /accounts\\/login/i.test(location.pathname);
  return {{ url: location.href, title: document.title, login_required: loginWall, items: out }};
}})()"""

    if p == "linkedin" and a == "profile":
        return """(() => {
  const name = (document.querySelector('h1')?.textContent || '').trim();
  const headline = (document.querySelector('.text-body-medium, [data-generated-suggestion-target]')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 220);
  const loc = (document.querySelector('.text-body-small.inline')?.textContent || '').trim();
  const loginWall = /login|authwall|checkpoint/i.test(location.pathname);
  return { url: location.href, title: document.title, login_required: loginWall, profile_meta: name ? { name, headline, location: loc } : null };
})()"""

    if p == "linkedin":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  const seen = new Set();
  const sel = 'li.reusable-search__result-container, div.job-search-card, li.jobs-search-results__list-item';
  for (const el of document.querySelectorAll(sel)) {{
    if (out.length >= lim) break;
    const a = el.querySelector('a[href*="/in/"], a[href*="/company/"], a[href*="/jobs/view/"], a.base-card__full-link');
    const title = (el.querySelector('h3, .entity-result__title-text a, .job-card-list__title')?.textContent || a?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
    const sub = (el.querySelector('h4, .entity-result__primary-subtitle, .artdeco-entity-lockup__subtitle')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
    const href = a?.href || '';
    if (!title || (href && seen.has(href))) continue;
    if (href) seen.add(href);
    out.push({{ title, meta: sub, url: href }});
  }}
  const loginWall = /login|authwall|checkpoint/i.test(location.pathname);
  return {{ url: location.href, title: document.title, login_required: loginWall, items: out }};
}})()"""

    if p == "amazon" and a == "reviews":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  for (const el of document.querySelectorAll('[data-hook="review"]')) {{
    if (out.length >= lim) break;
    const title = (el.querySelector('[data-hook="review-title"]')?.textContent || '').replace(/\\s+/g, ' ').trim();
    const rating = (el.querySelector('[data-hook="review-star-rating"], [data-hook="cmps-review-star-rating"]')?.textContent || '').trim();
    const body = (el.querySelector('[data-hook="review-body"]')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
    const author = (el.querySelector('.a-profile-name')?.textContent || '').trim();
    const date = (el.querySelector('[data-hook="review-date"]')?.textContent || '').trim();
    if (body || title) out.push({{ author, rating, title, text: body, date, url: location.href }});
  }}
  const login = /ap\\/signin/i.test(location.pathname);
  return {{ url: location.href, title: document.title, login_required: login, items: out }};
}})()"""

    if p == "amazon" and a in ("bestsellers", "new_releases", "deals", "movers_shakers", "most_wished", "most_gifted"):
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  const seen = new Set();
  const cards = document.querySelectorAll('#gridItemRoot, [data-component-type="s-search-result"], div[class*="DealGridItem"], div[data-testid="deal-card"]');
  for (const el of cards) {{
    if (out.length >= lim) break;
    const a = el.querySelector('a[href*="/dp/"]');
    if (!a || seen.has(a.href)) continue;
    seen.add(a.href);
    const title = (el.querySelector('img')?.getAttribute('alt') || a.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
    const price = (el.querySelector('.a-price .a-offscreen, [class*="price"]')?.textContent || '').trim();
    const rank = (el.querySelector('.zg-bdg-text')?.textContent || '').trim();
    const m = a.href.match(/\\/dp\\/([A-Z0-9]{{10}})/i);
    out.push({{ rank, asin: m ? m[1] : '', title, price, url: a.href }});
  }}
  return {{ url: location.href, title: document.title, items: out }};
}})()"""

    if p == "amazon" and a == "product":
        return """(() => {
  const title = (document.querySelector('#productTitle')?.textContent || '').trim();
  const brand = (document.querySelector('#bylineInfo')?.textContent || '').trim();
  const price = (document.querySelector('.a-price .a-offscreen, #priceblock_ourprice, #priceblock_dealprice')?.textContent || '').trim();
  const rating = (document.querySelector('#acrPopover .a-icon-alt, span[data-hook="rating-out-of-text"]')?.textContent || '').trim();
  const reviews = (document.querySelector('#acrCustomerReviewText')?.textContent || '').trim();
  const avail = (document.querySelector('#availability span')?.textContent || '').trim();
  const bullets = Array.from(document.querySelectorAll('#feature-bullets li span.a-list-item'))
    .map(el => el.textContent.replace(/\\s+/g, ' ').trim())
    .filter(t => t && !/Make sure this fits/i.test(t))
    .slice(0, 6);
  const m = location.pathname.match(/\\/dp\\/([A-Z0-9]{10})/i);
  return {
    url: location.href,
    title: title || document.title,
    product: title ? { asin: m ? m[1] : '', title, brand, price, rating, reviews, availability: avail, bullets } : null,
  };
})()"""

    if p == "amazon":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  for (const el of document.querySelectorAll('div[data-component-type="s-search-result"]')) {{
    if (out.length >= lim) break;
    const asin = el.getAttribute('data-asin') || '';
    const a = el.querySelector('h2 a, a.a-link-normal.s-no-outline');
    const title = (el.querySelector('h2')?.textContent || '').trim();
    if (!title) continue;
    const price = (el.querySelector('.a-price .a-offscreen')?.textContent || '').trim();
    const rating = (el.querySelector('.a-icon-alt')?.textContent || '').trim();
    const reviews = (el.querySelector('span[aria-label$="ratings"], .s-underline-text')?.textContent || '').trim();
    const sponsored = Boolean(el.querySelector('.puis-sponsored-label-text'));
    const href = a?.href || (asin ? `https://www.amazon.com/dp/${{asin}}` : '');
    out.push({{ asin, title: title.slice(0, 180), price, rating, reviews, sponsored, url: href }});
  }}
  return {{ url: location.href, title: document.title, items: out }};
}})()"""

    if p == "threads":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href*="/post/"]')) {{
    if (out.length >= lim) break;
    const href = a.href.split('?')[0];
    if (!/\\/@[^/]+\\/post\\/[^/]+$/.test(href) || seen.has(href)) continue;
    seen.add(href);
    const card = a.closest('div[data-pressable-container], article') || a.parentElement?.parentElement?.parentElement;
    const text = (card?.innerText || '').replace(/\\n+/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 300);
    const author = (href.match(/\\/@([^/]+)\\//) || [])[1] || '';
    out.push({{ author, text, time: a.querySelector('time')?.getAttribute('datetime') || '', url: href }});
  }}
  const name = (document.querySelector('h1, h2')?.textContent || '').trim();
  const followers = (Array.from(document.querySelectorAll('span, a')).find(e => /followers?$/i.test((e.textContent || '').trim()))?.textContent || '').trim();
  const bio = (document.querySelector('meta[property="og:description"]')?.getAttribute('content') || '').slice(0, 240);
  const login = /login/i.test(location.pathname) || Boolean(document.querySelector('input[name="username"][type="text"]'));
  const isProfile = {json.dumps(a)} === 'profile';
  return {{ url: location.href, title: document.title, login_required: login,
    profile_meta: isProfile && name ? {{ name, followers, bio }} : null, items: out }};
}})()"""

    if p == "facebook":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  const seen = new Set();
  const pick = (sel) => Array.from(document.querySelectorAll(sel));
  const cards = pick('[role="article"], [data-pagelet*="Feed"] > div, [role="feed"] > div, a[href*="/marketplace/item/"]');
  for (const el of cards) {{
    if (out.length >= lim) break;
    const link = el.tagName === 'A' ? el : el.querySelector('a[href*="/posts/"], a[href*="/videos/"], a[href*="/reel/"], a[href*="/permalink"], a[href*="/marketplace/item/"], a[href*="/groups/"], a[role="link"][href*="facebook.com/"]');
    const href = (link?.href || '').split('?')[0];
    const text = (el.innerText || '').replace(/\\n+/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 300);
    if (!text || seen.has(href || text)) continue;
    seen.add(href || text);
    out.push({{ text, url: href || location.href }});
  }}
  const name = (document.querySelector('h1')?.textContent || '').trim();
  const bio = (document.querySelector('meta[property="og:description"]')?.getAttribute('content') || '').slice(0, 240);
  const login = /\\/login|checkpoint/i.test(location.pathname) || Boolean(document.querySelector('form[action*="login"] input[name="pass"]'));
  const isPage = {json.dumps(a)} === 'page';
  return {{ url: location.href, title: document.title, login_required: login && out.length === 0,
    profile_meta: isPage && name ? {{ name, bio }} : null, items: out }};
}})()"""

    if p == "x" and a == "profile":
        return f"""(() => {{
  const lim = {lim};
  const bio = (document.querySelector('[data-testid="UserDescription"]')?.textContent || '').trim();
  const name = (document.querySelector('[data-testid="UserName"]')?.textContent || '').trim();
  const followers = (document.querySelector('a[href$="/verified_followers"] span, a[href$="/followers"] span')?.textContent || '').trim();
  const following = (document.querySelector('a[href$="/following"] span')?.textContent || '').trim();
  const out = [];
  for (const art of document.querySelectorAll('article[data-testid="tweet"]')) {{
    if (out.length >= lim) break;
    const text = (art.querySelector('[data-testid="tweetText"]')?.textContent || '').trim();
    const timeEl = art.querySelector('time');
    if (text) out.push({{ text: text.slice(0, 280), time: timeEl?.getAttribute('datetime') || '', url: timeEl?.closest('a')?.href || '' }});
  }}
  const loginWall = /login|flow\\/login/i.test(location.pathname);
  return {{ url: location.href, title: document.title, login_required: loginWall, profile_meta: {{ name, bio, followers, following }}, items: out }};
}})()"""

    if p == "x":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  for (const art of document.querySelectorAll('article[data-testid="tweet"]')) {{
    if (out.length >= lim) break;
    const text = (art.querySelector('[data-testid="tweetText"]')?.textContent || '').trim();
    const user = (art.querySelector('[data-testid="User-Name"]')?.textContent || '').trim();
    const timeEl = art.querySelector('time');
    const likes = (art.querySelector('[data-testid="like"]')?.textContent || '').trim();
    const replies = (art.querySelector('[data-testid="reply"]')?.textContent || '').trim();
    const retweets = (art.querySelector('[data-testid="retweet"]')?.textContent || '').trim();
    if (!text && !user) continue;
    out.push({{ author: user.slice(0, 80), text: text.slice(0, 280), likes, retweets, replies, time: timeEl?.getAttribute('datetime') || '', url: timeEl?.closest('a')?.href || '' }});
  }}
  const loginWall = /login|flow\\/login/i.test(location.pathname);
  return {{ url: location.href, title: document.title, login_required: loginWall, items: out }};
}})()"""

    if p == "tiktok" and a == "profile":
        return f"""(() => {{
  const lim = {lim};
  const name = (document.querySelector('[data-e2e="user-title"]')?.textContent || '').trim();
  const subtitle = (document.querySelector('[data-e2e="user-subtitle"]')?.textContent || '').trim();
  const bio = (document.querySelector('[data-e2e="user-bio"]')?.textContent || '').trim();
  const followers = (document.querySelector('[data-e2e="followers-count"]')?.textContent || '').trim();
  const likes = (document.querySelector('[data-e2e="likes-count"]')?.textContent || '').trim();
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href*="/video/"]')) {{
    if (out.length >= lim) break;
    if (!a.href || seen.has(a.href)) continue;
    seen.add(a.href);
    const desc = (a.getAttribute('title') || a.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 160);
    out.push({{ title: desc, url: a.href }});
  }}
  return {{ url: location.href, title: document.title, profile_meta: {{ name, subtitle, bio, followers, likes }}, items: out }};
}})()"""

    if p == "tiktok" and a == "video":
        return """(() => {
  const author = (document.querySelector('[data-e2e="browse-username"], [data-e2e="video-author-uniqueid"]')?.textContent || '').trim();
  const desc = (document.querySelector('[data-e2e="browse-video-desc"], [data-e2e="video-desc"]')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
  const likes = (document.querySelector('[data-e2e="like-count"], [data-e2e="browse-like-count"]')?.textContent || '').trim();
  const comments = (document.querySelector('[data-e2e="comment-count"], [data-e2e="browse-comment-count"]')?.textContent || '').trim();
  const shares = (document.querySelector('[data-e2e="share-count"]')?.textContent || '').trim();
  const bookmarks = (document.querySelector('[data-e2e="undefined-count"]')?.textContent || '').trim();
  return { url: location.href, title: desc || document.title, video: (author || desc) ? { author, desc, likes, comments, shares, bookmarks, url: location.href } : null };
})()"""

    if p == "tiktok":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href*="/video/"]')) {{
    if (out.length >= lim) break;
    const href = a.href || '';
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const card = a.closest('[data-e2e], div') || a;
    const desc = (a.getAttribute('title') || card.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 180);
    const m = href.match(/\\/@([^\\/]+)\\//);
    out.push({{ author: m ? '@' + m[1] : '', title: desc, url: href }});
  }}
  return {{ url: location.href, title: document.title, items: out }};
}})()"""

    if p == "reddit":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('shreddit-post, [data-testid="post-container"], a[data-testid="post-title"]')) {{
    if (out.length >= lim) break;
    let title = '', href = '', sub = '';
    if (el.tagName === 'SHREDDIT-POST') {{
      title = (el.getAttribute('post-title') || '').trim();
      href = el.getAttribute('permalink') ? new URL(el.getAttribute('permalink'), location.origin).href : '';
      sub = el.getAttribute('subreddit-prefixed-name') || '';
    }} else if (el.tagName === 'A') {{
      title = (el.textContent || '').trim();
      href = el.href || '';
    }} else {{
      const a = el.querySelector('a[href*="/comments/"]');
      title = (a?.textContent || '').trim();
      href = a?.href || '';
    }}
    if (!title || !href || seen.has(href)) continue;
    seen.add(href);
    out.push({{ title: title.slice(0, 200), subreddit: sub, url: href }});
  }}
  const blocked = /blocked by network security/i.test(document.body?.innerText || '');
  return {{ url: location.href, title: document.title, login_required: blocked, items: out }};
}})()"""

    if p == "github":
        return f"""(() => {{
  const lim = {lim};
  const out = [];
  for (const el of document.querySelectorAll('article.Box-row, [data-testid="results-list"] > div')) {{
    if (out.length >= lim) break;
    const a = el.querySelector('h2 a, a[href^="/"]');
    const repo = (a?.textContent || '').replace(/\\s+/g, '').trim();
    const href = a?.href || '';
    if (!repo || !href) continue;
    const desc = (el.querySelector('p')?.textContent || '').trim().slice(0, 200);
    const stars = (el.querySelector('a[href$="/stargazers"], [aria-label*="star"]')?.textContent || '').trim();
    out.push({{ repo, description: desc, stars, url: href }});
  }}
  return {{ url: location.href, title: document.title, items: out }};
}})()"""

    return f"""(() => {{
  const lim = {lim};
  const out = [];
  for (const tr of document.querySelectorAll('tr.athing')) {{
    if (out.length >= lim) break;
    const a = tr.querySelector('.titleline a');
    if (!a) continue;
    const pts = (tr.nextElementSibling?.querySelector('.score')?.textContent || '').trim();
    out.push({{ title: a.textContent.trim(), points: pts, url: a.href }});
  }}
  return {{ url: location.href, title: document.title, items: out }};
}})()"""




def _generic_fallback_snapshot_js(limit: int = 8) -> str:
    """Generic DOM-agnostic fallback extractor used when a vertical DOM selector drifts."""
    lim = max(3, min(int(limit or 8), 20))
    return f"""(() => {{
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
    .map(el => clean(el.innerText || el.textContent))
    .filter(t => t.length >= 2 && t.length <= 200)
    .slice(0, 12);
  const seen = new Set();
  const links = [];
  for (const a of Array.from(document.querySelectorAll('a[href]'))) {{
    const href = a.href || '';
    if (!href.startsWith('http://') && !href.startsWith('https://')) continue;
    const text = clean(a.innerText || a.getAttribute('aria-label') || a.title || '');
    if (text.length < 3 || text.length > 180) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    links.push({{ title: text, url: href }});
    if (links.length >= {lim}) break;
  }}
  const bodyText = clean((document.body && document.body.innerText) || '').slice(0, 2400);
  return {{
    url: location.href,
    title: document.title || '',
    headings,
    links,
    text_excerpt: bodyText,
  }};
}})()"""


def _extract_generic_fallback_snapshot(session: Any, limit: int = 8) -> dict[str, Any] | None:
    """Capture a compact generic page snapshot inside the isolated world when vertical DOM selectors fail."""
    if not hasattr(session, "js"):
        return None
    try:
        res = session.js(_generic_fallback_snapshot_js(limit), isolated=True, await_promise=True)
        if isinstance(res, dict) and isinstance(res.get("result"), dict):
            snap = res["result"]
        elif isinstance(res, dict) and isinstance(res.get("value"), dict):
            snap = res["value"]
        else:
            snap = res
        if isinstance(snap, dict) and (snap.get("text_excerpt") or snap.get("links") or snap.get("headings")):
            return {
                "url": str(snap.get("url") or ""),
                "title": str(snap.get("title") or ""),
                "headings": list(snap.get("headings") or [])[:12],
                "links": list(snap.get("links") or [])[: max(3, min(int(limit or 8), 20))],
                "text_excerpt": str(snap.get("text_excerpt") or "")[:2400],
            }
    except Exception:
        return None
    return None


