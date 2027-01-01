"""Tests for graceful system shutdown preparation and conflict-free panel port resolution."""

from __future__ import annotations

import socket

import pytest
from fastapi.testclient import TestClient

from chromium import open_panel
from moltskin.services.core import db, main
from moltskin.services.core.security import get_token


@pytest.fixture
def api(data_dir):
    db.init_db()
    with TestClient(
        main.app,
        headers={"Authorization": f"Bearer {get_token()}"},
        raise_server_exceptions=True,
    ) as client:
        yield client


def test_prepare_quit_cleanly_handles_idle_state(api):
    res = api.post("/api/v1/system/prepare-quit")
    assert res.status_code == 200
    body = res.json()["data"]
    assert body["stopped_count"] == 0
    assert body["stopped_sessions"] == []
    assert body["errors"] == []


def test_resolve_panel_port_falls_back_when_8765_occupied(tmp_path, monkeypatch):
    monkeypatch.delenv("MOLTSKIN_PORT", raising=False)
    # Occupy a custom start or verify resolve_panel_port returns a valid port even if 8765 is busy
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        try:
            sock.bind(("127.0.0.1", 8765))
            sock.listen(1)
        except OSError:
            pass  # 8765 is already occupied on host -> exercises fallback directly
        chosen = open_panel.resolve_panel_port(tmp_path / "fresh-data")
        assert chosen != 8765
        assert 8766 <= chosen <= 8799
    finally:
        sock.close()
