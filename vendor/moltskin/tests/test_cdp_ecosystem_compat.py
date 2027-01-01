"""Tests for Playwright / browser-use / Stagehand CDP endpoint & SDK helpers."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from moltskin.client import MoltskinClient
from moltskin.services.routers import page_control


def test_get_profile_cdp_endpoint_reads_devtools_active_port(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "DevToolsActivePort").write_text(
        "54321\n/devtools/browser/test-guid-123\n", encoding="utf-8"
    )
    monkeypatch.setattr(page_control, "_running_chromium_dir", lambda _pid: tmp_path)

    res = page_control.get_profile_cdp_endpoint("prof-1", timeout=0.5)
    data = res["data"]
    assert data["profile_id"] == "prof-1"
    assert data["port"] == 54321
    assert data["cdp_url"] == "ws://127.0.0.1:54321/devtools/browser/test-guid-123"
    assert data["ws_url"] == data["cdp_url"]
    assert data["http_url"] == "http://127.0.0.1:54321"


def test_client_cdp_url_and_cdp_session_lifecycle(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, str]] = []
    client = MoltskinClient(base_url="http://127.0.0.1:8765/api/v1", token="test-token")

    def fake_request(method: str, path: str, **kwargs: Any) -> dict[str, Any]:
        calls.append((method, path))
        if path.endswith("/status"):
            return {"state": "stopped"}
        if path.endswith("/launch"):
            return {"session_id": "sess-1", "state": "running"}
        if path.endswith("/cdp"):
            return {
                "profile_id": "prof-1",
                "port": 55555,
                "cdp_url": "ws://127.0.0.1:55555/devtools/browser/abc",
                "ws_url": "ws://127.0.0.1:55555/devtools/browser/abc",
                "http_url": "http://127.0.0.1:55555",
            }
        if path.endswith("/stop"):
            return {"state": "stopped"}
        raise AssertionError(f"Unexpected call: {method} {path}")

    monkeypatch.setattr(client, "_request", fake_request)

    with client.cdp_session("prof-1") as cdp_url:
        assert cdp_url == "ws://127.0.0.1:55555/devtools/browser/abc"

    assert calls == [
        ("GET", "/profiles/prof-1/status"),
        ("POST", "/profiles/prof-1/launch"),
        ("GET", "/profiles/prof-1/cdp"),
        ("POST", "/profiles/prof-1/stop"),
    ]
