"""Regression tests for PR 6 MCP Server, CLI, SDK, Site Adapters, and JS Package fixes."""

from __future__ import annotations

from pathlib import Path
import re
import tomllib

import pytest

from moltskin import browser_cli, client as client_mod
from moltskin.services.core import mcp_server, security
from moltskin.site_adapters import dom_extractors, fast_api, network_parsers, urls


def test_mcp_probe_live_service_uses_32_hex_challenge(monkeypatch):
    seen_challenges: list[str] = []

    class FakeResp:
        status_code = 200

        def json(self):
            return {"panel_proof": "00"}

    def fake_get(url, params=None, **kwargs):
        if params and "panel_challenge" in params:
            seen_challenges.append(params["panel_challenge"])
        return FakeResp()

    monkeypatch.setattr(mcp_server.httpx, "get", fake_get)
    mcp_server._probe_live_service("http://127.0.0.1:8765", "master-tok")
    assert len(seen_challenges) == 1
    assert re.fullmatch(r"[0-9a-f]{32}", seen_challenges[0])


def test_mcp_main_passes_host_and_port_to_run_for_http_transport(monkeypatch):
    calls: list[tuple[tuple, dict]] = []
    monkeypatch.setattr(mcp_server, "register_plugin_mcp_tools", lambda *a, **kw: None)
    monkeypatch.setattr(mcp_server.mcp, "run", lambda *a, **kw: calls.append((a, kw)))

    mcp_server.main(["--transport", "streamable-http", "--host", "127.0.0.1", "--port", "9988"])
    assert calls == [((), {"transport": "streamable-http", "host": "127.0.0.1", "port": 9988})]


def test_execute_steps_scroll_passes_target_kwarg():
    recorded: list[dict] = []

    class FakeSession:
        input_mode = "fast"
        active_target_id = "t1"

        def scroll(self, delta_y=600, *, delta_x=0, target=None, x=None, y=None, humanize=None, speed=1.0):
            recorded.append({"delta_y": delta_y, "delta_x": delta_x, "target": target})

    res = browser_cli.execute_steps(FakeSession(), [{"action": "scroll", "delta_y": 300, "selector": "@5"}])
    assert res["ok"] is True
    assert recorded == [{"delta_y": 300.0, "delta_x": 0.0, "target": "@5"}]


def test_draft_only_blocks_raw_css_publish_button_when_evaluate_returns_dict():
    class FakeClient:
        def evaluate(self, pid, expr, **kwargs):
            return {"target_id": "t1", "result": "Publish Now"}

    sess = browser_cli.MoltskinBrowserSession(FakeClient(), draft_only=True)
    sess.active_profile_id = "pf_1"
    sess.active_target_id = "t1"
    with pytest.raises(browser_cli.BrowserCLIError) as exc_info:
        sess._check_click_guards("button.primary", "button.primary")
    assert exc_info.value.code == "PUBLISH_BLOCKED_DRAFT_ONLY"


def test_codex_toml_update_preserves_windows_backslashes(tmp_path: Path, monkeypatch):
    codex_dir = tmp_path / ".codex"
    codex_dir.mkdir()
    cfg_path = codex_dir / "config.toml"
    cfg_path.write_text(
        '[mcp_servers.moltskin]\ncommand = "old"\nargs = []\n\n[other]\nkey = 1\n',
        encoding="utf-8",
    )
    win_cmd = r"C:\Users\alice\.local\bin\moltskin-mcp.cmd"
    monkeypatch.setattr(browser_cli, "default_mcp_config_paths", lambda _h=None: {"codex": cfg_path})
    monkeypatch.setattr(
        browser_cli,
        "_build_mcp_server_entry",
        lambda *a, **kw: {"command": win_cmd, "args": ["--toolset", "safe"]},
    )
    browser_cli.install_mcp_configs(
        targets=["codex"],
        home=tmp_path,
        toolset="safe",
        tokens_by_agent={"codex": "msk_demo123"},
    )
    parsed = tomllib.loads(cfg_path.read_text(encoding="utf-8"))
    assert parsed["mcp_servers"]["moltskin"]["command"] == win_cmd
    assert parsed["other"]["key"] == 1


def test_reddit_urls_do_not_corrupt_r_or_u_prefixed_names():
    assert urls.build_site_url("reddit", "hot", "rust") == "https://www.reddit.com/r/rust/hot/"
    assert urls.build_site_url("reddit", "top", "r/reactjs") == "https://www.reddit.com/r/reactjs/top/?t=week"
    assert urls.build_site_url("reddit", "user_posts", "ubuntu") == "https://www.reddit.com/user/ubuntu/submitted/"
    assert urls.build_site_url("reddit", "user_about", "u/ubuntu") == "https://www.reddit.com/user/ubuntu/"


def test_youtube_video_extractor_reachable_and_comments_skips_sidebar_videos():
    js = dom_extractors._extractor_js("youtube", "video", 5)
    assert "ytd-watch-metadata" in js
    parsed = network_parsers._parse_network_json(
        "youtube",
        "comments",
        [{"data": {"videoRenderer": {"videoId": "abc", "title": {"runs": [{"text": "Sidebar"}]}}}}],
        limit=5,
    )
    assert parsed is None


def test_instagram_id_to_shortcode_accepts_media_user_pair_and_zero():
    res = fast_api._try_direct_fast_path("instagram", "id_to_shortcode", "1234567890_99999", 5, t0=0.0)
    assert res is not None
    assert res["items"][0]["media_id"] == "1234567890"
    res0 = fast_api._try_direct_fast_path("instagram", "id_to_shortcode", "0", 5, t0=0.0)
    assert res0 is not None
    assert res0["items"][0]["shortcode"] == "A"


def test_mcp_click_page_recovers_default_browser_not_running(monkeypatch):
    calls: list[tuple[str, str]] = []
    monkeypatch.setitem(mcp_server._DEFAULT_PROFILE_CACHE, "default", "pf_default")

    def fake_request(method, path, **kwargs):
        calls.append((method, path))
        if len(calls) == 1:
            raise mcp_server.ToolError("[NOT_RUNNING] stopped")
        if path == "/default-browser/launch":
            return {"profile": {"id": "pf_default"}}
        return {"ok": True}

    monkeypatch.setattr(mcp_server, "_request", fake_request)
    res = mcp_server.click_page(selector="button.ok")
    assert res == {"ok": True}
    assert calls == [
        ("POST", "/profiles/pf_default/pages/click"),
        ("POST", "/default-browser/launch"),
        ("POST", "/profiles/pf_default/pages/click"),
    ]


def test_fingerprint_preset_allowed_for_browser_control_and_detect_agent_env(monkeypatch):
    assert security.required_scope_for_request("POST", "/api/v1/chromium/fingerprint-preset") == "browser-control"
    monkeypatch.setenv("MOLTSKIN_AGENT", "antigravity")
    assert client_mod.detect_caller_agent() == "antigravity"
