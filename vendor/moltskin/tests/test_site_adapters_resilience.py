"""Tests for pluggable Site CLI adapters, support tiers, and DOM-drift fallback."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from moltskin import site_cli
from moltskin.site_adapters import (
    clear_custom_adapters,
    get_platform_support_meta,
    load_custom_adapters,
)


class _DummySession:
    """Minimal fake browser session for testing DOM-drift fallback and custom adapters."""

    def __init__(self, responses: list[dict[str, Any]]) -> None:
        self._responses = list(responses)
        self.js_calls = 0

    def list_profiles(self) -> list[dict[str, Any]]:
        return []

    def use_profile(self, name: str, **kwargs: Any) -> dict[str, Any]:
        return {"id": "prof-test-1", "name": name}

    def open_or_reuse_tab(self, url: str, wait: bool = False) -> dict[str, Any]:
        return {"previous_url": "", "url": url}

    def js(self, script: str, isolated: bool = True, await_promise: bool = True) -> dict[str, Any]:
        self.js_calls += 1
        if self._responses:
            return {"result": self._responses.pop(0)}
        return {"result": {}}


def test_directory_exposes_support_tiers_for_all_platforms() -> None:
    clear_custom_adapters()
    directory = site_cli.list_site_directory()
    sites = {s["platform"]: s for s in directory["builtin_sites"]}
    assert len(sites) == 11
    assert "douyin" not in sites
    assert "bilibili" not in sites
    assert "xhs" not in sites
    for name in ("github", "hn", "reddit", "youtube", "amazon"):
        assert sites[name]["support_tier"] == "stable"
        assert "Tier 1" in sites[name]["support_label"]
    for name in ("x", "tiktok", "instagram", "linkedin", "facebook", "threads"):
        assert sites[name]["support_tier"] == "community"
        assert "Tier 2" in sites[name]["support_label"]
    assert get_platform_support_meta("instagram")["support_tier"] == "community"


def test_hot_loaded_custom_adapter_can_override_or_add_platform(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    clear_custom_adapters()
    adapter_file = tmp_path / "custom_hotfix.py"
    adapter_file.write_text(
        """
def _run(session, action, *, query="", limit=8, **kwargs):
    return {
        "url": f"https://example.com/{action}?q={query}",
        "items": [{"title": f"hotfix:{query}", "url": "https://example.com/1"}],
        "count": 1,
    }

ADAPTER = {
    "platform": "instagram",
    "label": "Instagram Hotfix",
    "actions": ("search",),
    "run": _run,
}
""",
        encoding="utf-8",
    )
    monkeypatch.setenv("MOLTSKIN_ADAPTERS_DIR", str(tmp_path))
    loaded = load_custom_adapters(force=True)
    assert "instagram" in loaded

    session = _DummySession([])
    res = site_cli.run_site_action(session, "instagram", "search", query="desk setup")
    assert res["mode"] == "custom_adapter"
    assert res["support_tier"] == "custom"
    assert res["count"] == 1
    assert res["items"][0]["title"] == "hotfix:desk setup"
    assert str(adapter_file) in res["adapter_source"]
    clear_custom_adapters()


def test_dom_drift_triggers_graceful_fallback_snapshot(monkeypatch: pytest.MonkeyPatch) -> None:
    clear_custom_adapters()
    # Disable any real ~/.moltskin/adapters on host during test
    monkeypatch.setenv("MOLTSKIN_ADAPTERS_DIR", "/nonexistent/moltskin-adapters-test")
    # Force fast loop exit so test runs in milliseconds
    monkeypatch.setattr(site_cli.time, "sleep", lambda _s: None)

    # First call: vertical DOM extractor returns empty items (simulating platform DOM redesign)
    # Second call: generic fallback snapshot returns readable headings, links & text excerpt
    empty_dom = {"url": "https://www.instagram.com/explore/tags/test/", "title": "Instagram", "items": []}
    fallback_snap = {
        "url": "https://www.instagram.com/explore/tags/test/",
        "title": "Instagram - #test",
        "headings": ["Top Posts"],
        "links": [{"title": "Desk Setup Guide", "url": "https://www.instagram.com/p/123/"}],
        "text_excerpt": "Top Posts Desk Setup Guide",
    }

    # Simulate deadline expiring after first DOM attempt so fallback runs immediately
    ticks = iter([0.0, 0.1, 99.0, 99.1])
    monkeypatch.setattr(site_cli.time, "monotonic", lambda: next(ticks, 100.0))

    session = _DummySession([empty_dom, fallback_snap])
    res = site_cli.run_site_action(session, "instagram", "search", query="test", wait_seconds=2.0)

    assert res["mode"] == "isolated_browser"
    assert res["support_tier"] == "community"
    assert res["count"] == 0
    assert res["fallback_used"] is True
    assert res["fallback_reason"] == "dom_extractor_empty"
    assert res["fallback_snapshot"]["headings"] == ["Top Posts"]
    assert len(res["fallback_snapshot"]["links"]) == 1
    assert "~/.moltskin/adapters/" in res["hint"]
