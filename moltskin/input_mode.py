"""Unified input-mode policy shared by the Side Agent, CLI, SDK, MCP, and CDP ops.

Three modes are supported everywhere:
- ``auto``: selects biometric (``human``) input on social media and high-risk
  e-commerce / payment / authentication targets, and low-latency direct CDP
  input (``fast``) for normal browsing, documentation, forms, and local QA.
- ``human``: always uses Fitts/Bézier mouse trajectories, Gaussian hitbox
  sampling, digraph keystroke cadence, inertial scrolling, and inter-action
  pacing.
- ``fast``: always uses direct CDP input (preserving ``mousemove`` ->
  ``mousedown`` -> ``mouseup`` -> ``click`` ordering and dialog safety) with
  zero artificial pacing delays.
"""

from __future__ import annotations

from dataclasses import dataclass
import ipaddress
import re
from typing import Any, Literal
from urllib.parse import urlparse

InputMode = Literal["auto", "human", "fast"]
ResolvedInputMode = Literal["human", "fast"]

_HUMAN_ALIASES = frozenset({"human", "biometric", "paced", "stealth", "slow", "true", "1"})
_FAST_ALIASES = frozenset({"fast", "direct", "instant", "raw", "false", "0"})

# Social media platforms: always use biometric input under auto mode.
SOCIAL_MEDIA_DOMAINS: tuple[str, ...] = (
    "x.com",
    "twitter.com",
    "tiktok.com",
    "tiktokv.com",
    "instagram.com",
    "facebook.com",
    "fb.com",
    "messenger.com",
    "threads.net",
    "threads.com",
    "whatsapp.com",
    "meta.com",
    "youtube.com",
    "youtu.be",
    "linkedin.com",
    "reddit.com",
    "pinterest.com",
    "snapchat.com",
    "discord.com",
    "discordapp.com",
    "telegram.org",
    "t.me",
    "twitch.tv",
    "quora.com",
    "bsky.app",
    "tumblr.com",
    "xiaohongshu.com",
    "xhslink.com",
    "douyin.com",
    "iesdouyin.com",
    "weibo.com",
    "weibo.cn",
    "bilibili.com",
    "kuaishou.com",
    "zhihu.com",
    "weixin.qq.com",
)

# High-risk e-commerce, marketplace, payment, identity, and strict anti-bot sites.
HIGH_RISK_DOMAINS: tuple[str, ...] = (
    # E-commerce & marketplaces
    "tiktokglobalshop.com",
    "shopify.com",
    "myshopify.com",
    "shop.app",
    "temu.com",
    "pinduoduo.com",
    "aliexpress.com",
    "aliexpress.us",
    "alibaba.com",
    "1688.com",
    "taobao.com",
    "tmall.com",
    "jd.com",
    "etsy.com",
    "walmart.com",
    "target.com",
    "bestbuy.com",
    "shein.com",
    "mercari.com",
    "rakuten.co.jp",
    "ozon.ru",
    "wildberries.ru",
    "ticketmaster.com",
    "nike.com",
    "stockx.com",
    "stubhub.com",
    "airbnb.com",
    "booking.com",
    "indeed.com",
    "glassdoor.com",
    "zillow.com",
    # Identity, webmail, and ad accounts
    "accounts.google.com",
    "mail.google.com",
    "ads.google.com",
    "appleid.apple.com",
    "idmsa.apple.com",
    "icloud.com",
    "login.microsoftonline.com",
    "login.live.com",
    "account.microsoft.com",
    "outlook.live.com",
    "outlook.office.com",
    "login.yahoo.com",
    "mail.yahoo.com",
    "proton.me",
    "protonmail.com",
    "okta.com",
    "auth0.com",
    # Payments, fintech & exchanges
    "paypal.com",
    "stripe.com",
    "wise.com",
    "payoneer.com",
    "airwallex.com",
    "revolut.com",
    "coinbase.com",
    "binance.com",
    "okx.com",
    "bybit.com",
    "kraken.com",
    "chase.com",
    "bankofamerica.com",
    "wellsfargo.com",
    "citi.com",
    "americanexpress.com",
    # Consumer AI portals with strict anti-bot / Turnstile protection
    "chatgpt.com",
    "auth.openai.com",
    "claude.ai",
    "gemini.google.com",
    "grok.com",
    "perplexity.ai",
    "chat.deepseek.com",
)

# Multi-ccTLD commerce brands (e.g. amazon.co.uk, shopee.tw, ebay.de, sellercentral.amazon.jp).
_MULTI_TLD_HIGH_RISK_RE = re.compile(
    r"(?:^|\.)(?:amazon|ebay|shopee|lazada|mercadolibre|mercadolivre)"
    r"\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2,3})$"
    r"|(?:^|\.)sellercentral\.",
)

# Non-social documentation / status subdomains that remain fast unless on an auth path.
_LOW_RISK_SUBDOMAINS = frozenset(
    {
        "docs",
        "doc",
        "developer",
        "developers",
        "dev",
        "status",
        "help",
        "support",
        "blog",
        "learn",
        "academy",
        "about",
        "careers",
        "press",
    }
)

# External auth, payment, seller, and verification host prefixes / path segments.
_HIGH_RISK_SUBDOMAINS = frozenset(
    {
        "accounts",
        "account",
        "login",
        "signin",
        "auth",
        "sso",
        "passport",
        "seller",
        "sellercentral",
        "ads",
        "checkout",
        "pay",
        "billing",
        "verify",
    }
)

_HIGH_RISK_PATH_SEGMENTS = frozenset(
    {
        "login",
        "signin",
        "sign-in",
        "signup",
        "sign-up",
        "register",
        "oauth",
        "oauth2",
        "sso",
        "2fa",
        "mfa",
        "otp",
        "verify",
        "verification",
        "checkpoint",
        "challenge",
        "captcha",
        "checkout",
        "payment",
        "payments",
        "billing",
        "account-recovery",
    }
)


@dataclass(frozen=True)
class InputModeDecision:
    """Resolved input execution mode and why it was chosen."""

    mode: ResolvedInputMode
    humanized: bool
    reason: str


def normalize_input_mode(value: bool | str | None, *, default: InputMode = "auto") -> InputMode:
    """Normalize bool/string/None into canonical ``'auto'``, ``'human'``, or ``'fast'``."""
    if value is None:
        return default
    if isinstance(value, bool):
        return "human" if value else "fast"
    raw = str(value).strip().lower()
    if not raw:
        return default
    if raw == "auto":
        return "auto"
    if raw in _HUMAN_ALIASES:
        return "human"
    if raw in _FAST_ALIASES:
        return "fast"
    raise ValueError(f"Unsupported input_mode: {value!r} (expected 'auto', 'human', or 'fast')")


def parse_request_input_mode(payload: dict[str, Any] | None, *, default: InputMode = "auto") -> InputMode:
    """Extract canonical input mode from an HTTP/tool/step payload.

    Precedence: explicit ``input_mode`` > explicit ``fast`` boolean > explicit ``humanize`` > ``default``.
    """
    if not isinstance(payload, dict):
        return default
    if "input_mode" in payload and payload["input_mode"] is not None:
        raw_mode = payload["input_mode"]
        if not isinstance(raw_mode, str) or raw_mode.strip():
            return normalize_input_mode(raw_mode, default=default)
    if "fast" in payload and payload["fast"] is not None:
        return "fast" if bool(payload["fast"]) else "human"
    if "humanize" in payload and payload["humanize"] is not None:
        return normalize_input_mode(payload["humanize"], default=default)
    return default


def _is_local_host(host: str) -> bool:
    if not host:
        return True
    if host in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):
        return True
    if host.endswith((".localhost", ".local", ".test", ".invalid", ".internal", ".lan", ".home.arpa")):
        return True
    if "." not in host:
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return bool(ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_unspecified)


def _match_domain(host: str, domains: tuple[str, ...]) -> str | None:
    for domain in domains:
        if host == domain or host.endswith("." + domain):
            return domain
    return None


def classify_url_input_mode(url: str) -> InputModeDecision:
    """Classify a page URL for ``auto`` mode: social/high-risk -> ``human``, normal -> ``fast``."""
    raw = str(url or "").strip()
    if not raw:
        return InputModeDecision("fast", False, "empty_url")
    parsed = urlparse(raw)
    if parsed.scheme.lower() not in ("http", "https"):
        return InputModeDecision("fast", False, "non_http")

    host = (parsed.hostname or "").lower().rstrip(".")
    if _is_local_host(host):
        return InputModeDecision("fast", False, "local_host")

    social = _match_domain(host, SOCIAL_MEDIA_DOMAINS)
    if social:
        return InputModeDecision("human", True, f"social_domain:{social}")

    first_label = host.split(".", 1)[0]
    path_segments = [seg for seg in parsed.path.lower().split("/") if seg]

    if first_label not in _LOW_RISK_SUBDOMAINS:
        high_risk = _match_domain(host, HIGH_RISK_DOMAINS)
        if high_risk:
            return InputModeDecision("human", True, f"high_risk_domain:{high_risk}")
        multi_match = _MULTI_TLD_HIGH_RISK_RE.search(host)
        if multi_match:
            brand = multi_match.group(0).strip(".").split(".")[0]
            return InputModeDecision("human", True, f"high_risk_domain:{brand}")

    for seg in path_segments:
        if seg in _HIGH_RISK_PATH_SEGMENTS:
            return InputModeDecision("human", True, f"high_risk_path:/{seg}")

    if first_label in _HIGH_RISK_SUBDOMAINS:
        return InputModeDecision("human", True, f"high_risk_subdomain:{first_label}")

    return InputModeDecision("fast", False, "normal_task")


def resolve_input_mode(
    url: str = "",
    *,
    mode: bool | str | None = "auto",
    default: InputMode = "auto",
) -> InputModeDecision:
    """Resolve requested input mode against a live tab URL."""
    normalized = normalize_input_mode(mode, default=default)
    if normalized == "human":
        return InputModeDecision("human", True, "explicit_human")
    if normalized == "fast":
        return InputModeDecision("fast", False, "explicit_fast")
    return classify_url_input_mode(url)
