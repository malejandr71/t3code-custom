"""Registry for built-in support tiers and hot-loadable community site adapters."""

from __future__ import annotations

import importlib.util
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

DEFAULT_ADAPTERS_DIR = Path.home() / ".moltskin" / "adapters"

# Explicit Core vs Community support boundary for the 11 built-in platforms.
# - "stable": Backed by public APIs, RSS/oEmbed, or low-churn structured endpoints.
# - "community": Dynamic anti-bot social frontends maintained best-effort via real
#   isolated browser sessions + passive network JSON + generic snapshot fallback.
PLATFORM_SUPPORT_TIERS: dict[str, dict[str, str]] = {
    "github": {
        "support_tier": "stable",
        "support_label": "Tier 1 · Public API / Stable",
        "support_label_zh": "Tier 1 · 公开接口 / 高稳定",
    },
    "hn": {
        "support_tier": "stable",
        "support_label": "Tier 1 · Public API / Stable",
        "support_label_zh": "Tier 1 · 公开接口 / 高稳定",
    },
    "reddit": {
        "support_tier": "stable",
        "support_label": "Tier 1 · Public JSON / Stable",
        "support_label_zh": "Tier 1 · 公开 JSON / 高稳定",
    },
    "youtube": {
        "support_tier": "stable",
        "support_label": "Tier 1 · Stable Endpoints & Browser",
        "support_label_zh": "Tier 1 · 稳定端点与浏览器混合",
    },
    "amazon": {
        "support_tier": "stable",
        "support_label": "Tier 1 · Stable DOM",
        "support_label_zh": "Tier 1 · 稳定页面结构",
    },
    "x": {
        "support_tier": "community",
        "support_label": "Tier 2 · Community Best-Effort (Browser + Fallback)",
        "support_label_zh": "Tier 2 · 社区维护（浏览器会话 + 自动回退）",
    },
    "tiktok": {
        "support_tier": "community",
        "support_label": "Tier 2 · Community Best-Effort (Browser + Fallback)",
        "support_label_zh": "Tier 2 · 社区维护（浏览器会话 + 自动回退）",
    },
    "instagram": {
        "support_tier": "community",
        "support_label": "Tier 2 · Community Best-Effort (Browser + Fallback)",
        "support_label_zh": "Tier 2 · 社区维护（浏览器会话 + 自动回退）",
    },
    "linkedin": {
        "support_tier": "community",
        "support_label": "Tier 2 · Community Best-Effort (Browser + Fallback)",
        "support_label_zh": "Tier 2 · 社区维护（浏览器会话 + 自动回退）",
    },
    "facebook": {
        "support_tier": "community",
        "support_label": "Tier 2 · Community Best-Effort (Browser + Fallback)",
        "support_label_zh": "Tier 2 · 社区维护（浏览器会话 + 自动回退）",
    },
    "threads": {
        "support_tier": "community",
        "support_label": "Tier 2 · Community Best-Effort (Browser + Fallback)",
        "support_label_zh": "Tier 2 · 社区维护（浏览器会话 + 自动回退）",
    },
}


@dataclass
class CustomSiteAdapter:
    """A hot-loaded user/community adapter that adds or overrides platform actions."""

    platform: str
    label: str
    actions: tuple[str, ...]
    run: Callable[..., dict[str, Any]]
    source_path: str = ""
    default_profile: str = ""
    examples: tuple[str, ...] = field(default_factory=tuple)
    support_tier: str = "custom"


_CUSTOM_ADAPTERS: dict[str, CustomSiteAdapter] = {}
_LOADED_DIRS: set[str] = set()


def get_platform_support_meta(platform: str) -> dict[str, str]:
    """Return support tier metadata for a built-in or custom platform."""
    key = (platform or "").strip().lower()
    if key in _CUSTOM_ADAPTERS:
        return {
            "support_tier": "custom",
            "support_label": "Custom Hot-Loaded Adapter",
            "support_label_zh": "本地热加载自定义适配器",
        }
    return dict(
        PLATFORM_SUPPORT_TIERS.get(
            key,
            {
                "support_tier": "community",
                "support_label": "Tier 2 · Community Best-Effort",
                "support_label_zh": "Tier 2 · 社区维护",
            },
        )
    )


def register_custom_adapter(adapter: CustomSiteAdapter) -> CustomSiteAdapter:
    """Register a custom or override adapter in-memory."""
    key = (adapter.platform or "").strip().lower()
    if not key:
        raise ValueError("CustomSiteAdapter.platform must be non-empty")
    if not adapter.actions:
        raise ValueError(f"CustomSiteAdapter '{key}' must declare at least one action")
    if not callable(adapter.run):
        raise ValueError(f"CustomSiteAdapter '{key}' must provide a callable 'run'")
    normalized = CustomSiteAdapter(
        platform=key,
        label=adapter.label or key,
        actions=tuple(str(a).strip().lower() for a in adapter.actions if str(a).strip()),
        run=adapter.run,
        source_path=adapter.source_path,
        default_profile=adapter.default_profile or f"cli-{key}",
        examples=tuple(adapter.examples or ()),
        support_tier=adapter.support_tier or "custom",
    )
    _CUSTOM_ADAPTERS[key] = normalized
    return normalized


def clear_custom_adapters() -> None:
    """Clear all loaded custom adapters (primarily for tests/reloads)."""
    _CUSTOM_ADAPTERS.clear()
    _LOADED_DIRS.clear()


def get_custom_adapter(platform: str, action: str | None = None) -> CustomSiteAdapter | None:
    """Look up a custom adapter by platform (and optionally verify it handles ``action``)."""
    key = (platform or "").strip().lower()
    adapter = _CUSTOM_ADAPTERS.get(key)
    if adapter is None:
        return None
    if action is not None and (action or "").strip().lower() not in adapter.actions:
        return None
    return adapter


def list_custom_adapters() -> list[dict[str, Any]]:
    """Return serializable metadata for all registered custom adapters."""
    return [
        {
            "platform": a.platform,
            "label": a.label,
            "actions": list(a.actions),
            "examples": list(a.examples),
            "source_path": a.source_path,
            "support_tier": a.support_tier,
        }
        for a in _CUSTOM_ADAPTERS.values()
    ]


def _resolve_adapters_dir(adapters_dir: Path | str | None = None) -> Path:
    if adapters_dir is not None:
        return Path(adapters_dir)
    env_dir = (os.environ.get("MOLTSKIN_ADAPTERS_DIR") or "").strip()
    if env_dir:
        return Path(env_dir)
    return DEFAULT_ADAPTERS_DIR


def load_custom_adapters(
    adapters_dir: Path | str | None = None,
    *,
    force: bool = False,
) -> list[str]:
    """Load hot-pluggable ``*.py`` adapters from ``~/.moltskin/adapters`` (or custom dir).

    Each adapter module may expose an ``ADAPTER`` dict with keys:
    ``platform`` (str), ``label`` (str), ``actions`` (list/tuple of str),
    ``run`` (callable), and optional ``examples`` / ``default_profile``.
    """
    target_dir = _resolve_adapters_dir(adapters_dir)
    key = str(target_dir.resolve()) if target_dir.exists() else str(target_dir)
    if not force and key in _LOADED_DIRS:
        return []
    _LOADED_DIRS.add(key)
    if not target_dir.is_dir():
        return []

    loaded: list[str] = []
    for path in sorted(target_dir.glob("*.py")):
        if path.name.startswith("_"):
            continue
        mod_name = f"moltskin_user_adapter_{path.stem}"
        try:
            spec = importlib.util.spec_from_file_location(mod_name, str(path))
            if spec is None or spec.loader is None:
                continue
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            raw = getattr(mod, "ADAPTER", None)
            if isinstance(raw, CustomSiteAdapter):
                raw.source_path = str(path)
                register_custom_adapter(raw)
                loaded.append(raw.platform)
            elif isinstance(raw, dict) and raw.get("platform") and callable(raw.get("run")):
                adapter = CustomSiteAdapter(
                    platform=str(raw["platform"]),
                    label=str(raw.get("label") or raw["platform"]),
                    actions=tuple(raw.get("actions") or ()),
                    run=raw["run"],
                    source_path=str(path),
                    default_profile=str(raw.get("default_profile") or ""),
                    examples=tuple(raw.get("examples") or ()),
                )
                register_custom_adapter(adapter)
                loaded.append(adapter.platform)
        except Exception:
            # Never let a faulty user adapter crash the core Moltskin runtime.
            continue
    return loaded
