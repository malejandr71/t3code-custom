"""Regression tests for the 6 real-world multi-platform workflow upgrades (X 0-to-1 tutorial audit)."""

from __future__ import annotations

import json
from pathlib import Path
import random
from typing import Any

import pytest

from moltskin import browser_cli, site_cli
from moltskin.browser_cli import BrowserCLIError, MoltskinBrowserSession
from moltskin.client import MoltskinError
from moltskin.services.core import agent_tools, cdp_common, humanize
from moltskin.services.routers import agent_skills as agent_skills_router


def _reconstruct_typed_text(plan: list[humanize.KeyStep]) -> str:
    out: list[str] = []
    for step in plan:
        if step.kind == "key" and step.key == "Enter":
            out.append("\n")
        else:
            out.append(step.text)
    return "".join(out)


def test_adaptive_long_text_human_typing_plan_speed_and_lossless_graphemes() -> None:
    rng = random.Random(42)
    short_sample = "Hello 世界 👨‍💻!\r\nLine 2"
    short_plan = humanize.generate_typing_plan(short_sample, rng=rng)
    assert _reconstruct_typed_text(short_plan) == "Hello 世界 👨‍💻!\nLine 2"
    # Short inputs keep fine-grained physical keystrokes
    assert sum(1 for s in short_plan if s.kind == "key") >= 12

    # Long 2,600+ char multi-paragraph article with CJK, ASCII, ZWJ family emoji & regional flags
    paragraphs = [
        f"第 {idx} 段：给 Antigravity 换上开源指纹浏览器 Moltskin-Browser 后，多平台自动化起飞了 🇺🇸👨‍👩‍👧‍👦！Zero-clipboard biometric input test #{idx}."
        for idx in range(1, 32)
    ]
    long_article = "\r\n\r\n".join(paragraphs)
    assert len(long_article) > 2200

    long_plan = humanize.generate_typing_plan(long_article, speed=1.0, rng=random.Random(7))
    expected_norm = long_article.replace("\r\n", "\n")
    assert _reconstruct_typed_text(long_plan) == expected_norm

    # Opening lead-in still emits genuine physical keystrokes / short IME commits
    assert any(s.kind == "key" for s in long_plan[:18])
    # Paragraph breaks emit physical Enter keys so Draft.js / ProseMirror / Lexical create real blocks
    enter_steps = [s for s in long_plan if s.kind == "key" and s.key == "Enter"]
    assert len(enter_steps) == expected_norm.count("\n")

    # Total planned delay stays under 4.0s instead of 120-200s
    total_delay = sum(s.flight_sec + s.dwell_sec for s in long_plan)
    assert 0.8 <= total_delay <= 4.0


class _RichFakeClient:
    def __init__(self) -> None:
        self.profiles: dict[str, dict[str, Any]] = {
            "pf_default_personal": {
                "id": "pf_default_personal",
                "name": "个人浏览器",
                "status": "running",
                "running": True,
                "is_default_browser": True,
                "sort_order": 0,
                "group": None,
                "tags": [],
                "proxy": None,
                "chromium_version": "159.0.8154.113",
            },
            "pf_x_en": {
                "id": "pf_x_en",
                "name": "英文 X 主号",
                "status": "ready",
                "running": False,
                "is_default_browser": False,
                "sort_order": 1,
                "group": {"id": "grp_social", "name": "海外社媒矩阵"},
                "tags": ["美区原生", "AI托管"],
                "proxy": {"id": "px_us1", "name": "US Static", "exit_ip": "104.28.194.52", "country": "US"},
                "chromium_version": "159.0.8154.113",
            },
            "pf_amz_de": {
                "id": "pf_amz_de",
                "name": "Amazon 德国旗舰店",
                "status": "ready",
                "running": False,
                "is_default_browser": False,
                "sort_order": 2,
                "group": {"id": "grp_shop", "name": "跨境品牌店铺"},
                "tags": ["主力店", "独享IP"],
                "proxy": {"id": "px_de1", "name": "DE ISP", "exit_ip": "45.89.112.39", "country": "DE"},
                "chromium_version": "159.0.8154.113",
            },
            "pf_tt_us": {
                "id": "pf_tt_us",
                "name": "TikTok 美区种草号",
                "status": "running",
                "running": True,
                "is_default_browser": False,
                "sort_order": 3,
                "group": {"id": "grp_social", "name": "海外社媒矩阵"},
                "tags": ["美区原生", "种草"],
                "proxy": {"id": "px_us2", "name": "US Resi", "exit_ip": "38.154.227.167", "country": "US"},
                "chromium_version": "159.0.8154.113",
            },
        }
        self.calls: list[tuple[str, Any]] = []
        self.fill_timeout_code: str = ""
        self.dom_eval_result: str = "ok"

    def __enter__(self) -> "_RichFakeClient":
        return self

    def __exit__(self, *args: Any) -> None:
        return None

    def list_profiles(
        self,
        *,
        identity_only: bool = False,
        include_personal: bool = False,
        page: int = 1,
        page_size: int = 200,
    ) -> list[dict[str, Any]]:
        rows = [
            p
            for p in self.profiles.values()
            if include_personal or identity_only or p["id"] != "pf_default_personal"
        ]
        if identity_only and not include_personal:
            rows = [p for p in rows if p["id"] != "pf_default_personal"]
        sliced = rows[(page - 1) * page_size : page * page_size]
        if identity_only:
            return [{"id": p["id"], "name": p["name"]} for p in sliced]
        return list(sliced)

    def get_default_browser(self, *, create_if_missing: bool = True) -> dict[str, Any]:
        return {"profile": self.profiles["pf_default_personal"]}

    def create_profile(self, **kwargs: Any) -> dict[str, Any]:
        pid = f"pf_new_{len(self.profiles) + 1}"
        created = {
            "id": pid,
            "name": kwargs.get("name", pid),
            "status": "ready",
            "running": False,
            "is_default_browser": False,
            "sort_order": len(self.profiles),
            "group": None,
            "tags": kwargs.get("tags") or [],
            "proxy": None,
            "chromium_version": kwargs.get("chromium_kernel_version", "159.0.8154.113"),
        }
        self.profiles[pid] = created
        self.calls.append(("create_profile", kwargs))
        return created

    def status(self, profile_id: str) -> dict[str, Any]:
        return {"running": bool(self.profiles[profile_id].get("running"))}

    def launch(self, profile_id: str, *, background: bool = False) -> dict[str, Any]:
        self.profiles[profile_id]["running"] = True
        self.profiles[profile_id]["status"] = "running"
        self.calls.append(("launch", profile_id))
        return {"running": True}

    def list_pages(self, profile_id: str) -> list[dict[str, Any]]:
        return [{"target_id": "tab-1", "url": "https://x.com/compose/articles", "title": "Compose"}]

    def snapshot(self, profile_id: str, **kwargs: Any) -> dict[str, Any]:
        return {
            "target_id": "tab-1",
            "url": "https://x.com/compose/articles",
            "title": "X Articles",
            "scope": kwargs.get("scope", "all"),
            "elements": [
                {
                    "ref": "snap-ref:pk:1:1:aaaa",
                    "selector": "div[contenteditable='true']",
                    "tag": "div",
                    "role": "textbox",
                    "label": "Write your article",
                },
                {
                    "ref": "snap-ref:pk:1:2:bbbb",
                    "selector": "input#coverFile",
                    "tag": "input",
                    "type": "file",
                    "label": "上传封面 (accept=image/*)",
                    "hidden": True,
                    "rect": {"x": 0, "y": 0, "width": 0, "height": 0},
                },
                {
                    "ref": "snap-ref:pk:1:3:cccc",
                    "selector": "button.save-draft",
                    "tag": "button",
                    "role": "button",
                    "label": "保存并提交草稿",
                },
                {
                    "ref": "snap-ref:pk:1:4:dddd",
                    "selector": "button.publish-now",
                    "tag": "button",
                    "role": "button",
                    "label": "发布文章",
                },
            ],
            "text": "Draft editor",
        }

    def fill(self, profile_id: str, selector: str, value: str, **kwargs: Any) -> dict[str, Any]:
        self.calls.append(("fill", (profile_id, selector, len(value))))
        if self.fill_timeout_code:
            raise MoltskinError(self.fill_timeout_code, "Request timed out during typing", status=504)
        return {"ok": True, "selector": selector}

    def click(self, profile_id: str, selector: str | None = None, **kwargs: Any) -> dict[str, Any]:
        self.calls.append(("click", (profile_id, selector)))
        return {"ok": True, "selector": selector}

    def upload_files(self, profile_id: str, files: list[str], *, selector: str = "", target_id: str = "") -> dict[str, Any]:
        self.calls.append(("upload", (profile_id, selector, files)))
        return {"uploaded_count": len(files), "files": files}

    def evaluate(self, profile_id: str, expression: str, **kwargs: Any) -> Any:
        self.calls.append(("evaluate", expression[:40]))
        return self.dom_eval_result


def test_fill_never_retypes_on_timeout_even_when_submit_is_false() -> None:
    client = _RichFakeClient()
    client.fill_timeout_code = "TIMEOUT"
    sess = MoltskinBrowserSession(client, profile_id="pf_tt_us", input_mode="fast")  # type: ignore[arg-type]
    sess.snapshot_text()

    with pytest.raises(MoltskinError) as exc_info:
        sess.fill("@1", "长文内容" * 500, submit=False, retries=3)
    assert exc_info.value.code == "TIMEOUT"
    fill_calls = [c for c in client.calls if c[0] == "fill"]
    assert len(fill_calls) == 1


def test_one_click_agent_skills_api_installs_mcp_by_default_and_path_helper(
    data_dir: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from moltskin.services.core import db

    db.init_db()
    calls: list[tuple[str, Any]] = []

    monkeypatch.setattr(
        browser_cli,
        "install_skills",
        lambda targets=None, install_bin=True: (calls.append(("skills", targets)), {"installed": {"antigravity": "ok"}})[1],
    )
    monkeypatch.setattr(
        browser_cli,
        "install_mcp_configs",
        lambda targets=None, toolset="safe", tokens_by_agent=None: (
            calls.append(("mcp", (targets, toolset, sorted((tokens_by_agent or {}).keys())))),
            {"configured": {"antigravity": "ok"}},
        )[1],
    )
    monkeypatch.setattr(browser_cli, "detect_agent_skills", lambda: {"agents": []})

    res_default = agent_skills_router.install_agent_skills({})
    assert "mcp_result" in res_default["data"]
    assert len(calls) == 2
    assert calls[0] == ("skills", None)
    assert calls[1][0] == "mcp" and calls[1][1][0] is None and calls[1][1][1] == "safe"

    calls.clear()
    res_no_mcp = agent_skills_router.install_agent_skills({"install_mcp": False})
    assert "mcp_result" not in res_no_mcp["data"]
    assert calls == [("skills", None)]

    # Verify SKILL.md byte-parity and binary path fallback documentation
    root_skill = Path(__file__).resolve().parents[1] / "skills" / "moltskin-browser" / "SKILL.md"
    pkg_skill = Path(__file__).resolve().parents[1] / "moltskin" / "_skills" / "moltskin-browser" / "SKILL.md"
    assert root_skill.read_bytes() == pkg_skill.read_bytes()
    skill_txt = root_skill.read_text(encoding="utf-8")
    assert "~/.local/bin/moltskin-browser" in skill_txt
    assert r"%USERPROFILE%\.local\bin\moltskin-browser.cmd" in skill_txt

    # Verify _ensure_bin_dir_on_user_path idempotency in an isolated HOME
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    fake_bin = fake_home / ".local" / "bin"
    fake_bin.mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setenv("SHELL", "/bin/zsh")
    assert browser_cli._ensure_bin_dir_on_user_path(fake_bin) is True
    assert str(fake_bin) in browser_cli.os.environ["PATH"].split(browser_cli.os.pathsep)
    zshrc = fake_home / ".zshrc"
    if browser_cli.sys.platform != "win32":
        assert zshrc.is_file()
        assert zshrc.read_text(encoding="utf-8").count(".local/bin") == 1


def test_profiles_cli_exposes_serial_group_tags_proxy_and_filters(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    fake = _RichFakeClient()
    monkeypatch.setattr(browser_cli, "MoltskinClient", lambda **kw: fake)

    assert browser_cli.main(["profiles", "--group", "跨境品牌店铺"]) == 0
    shop_items = json.loads(capsys.readouterr().out)
    assert len(shop_items) == 1
    assert shop_items[0]["id"] == "pf_amz_de"
    assert shop_items[0]["serial_number"] == 2
    assert shop_items[0]["group_name"] == "跨境品牌店铺"
    assert shop_items[0]["tags"] == ["主力店", "独享IP"]
    assert shop_items[0]["proxy_summary"] == "45.89.112.39 DE"

    assert browser_cli.main(["profiles", "--tag", "美区原生"]) == 0
    us_items = json.loads(capsys.readouterr().out)
    assert [x["serial_number"] for x in us_items] == [1, 3]


def test_cli_run_and_site_block_silent_direct_ip_creation_and_support_serial_and_substring(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    fake = _RichFakeClient()
    monkeypatch.setattr(browser_cli, "MoltskinClient", lambda **kw: fake)

    # 1) Typo / non-existent profile name on CLI `run --profile` MUST NOT auto-create a direct-IP profile
    rc = browser_cli.main(["run", "--profile", "美区英文 X", "-c", "pass"])
    assert rc == 1
    err = capsys.readouterr().err
    assert "PROFILE_NOT_FOUND" in err
    assert "#1 英文 X 主号 [海外社媒矩阵]" in err
    assert not [c for c in fake.calls if c[0] == "create_profile"]

    # 2) #serial_number reference works directly
    assert browser_cli.main(["run", "--profile", "#2", "-c", "log(session.active_profile_id)"]) == 0
    assert capsys.readouterr().out.strip() == "pf_amz_de"

    # 3) Unique substring match works cleanly ("英文 X" -> "英文 X 主号")
    assert browser_cli.main(["run", "--profile", "英文 X", "-c", "log(session.active_profile_id)"]) == 0
    assert capsys.readouterr().out.strip() == "pf_x_en"

    # 4) Ambiguous substring fails closed instead of guessing or creating
    fake.profiles["pf_x_jp"] = {
        **fake.profiles["pf_x_en"],
        "id": "pf_x_jp",
        "name": "日文 X 副号",
        "sort_order": 4,
    }
    assert browser_cli.main(["run", "--profile", "X ", "-c", "pass"]) == 1
    assert "AMBIGUOUS_PROFILE" in capsys.readouterr().err

    # 5) Explicit --create (or --proxy) allows creating a new profile
    assert browser_cli.main(["run", "--profile", "new-sandbox", "--create", "-c", "log(session.active_profile_id)"]) == 0
    created_id = capsys.readouterr().out.strip()
    assert created_id.startswith("pf_new_")

    # 6) `site --profile <missing>` also fails closed without silent direct-IP creation
    sess = MoltskinBrowserSession(fake)  # type: ignore[arg-type]
    before_creates = len([c for c in fake.calls if c[0] == "create_profile"])
    with pytest.raises(BrowserCLIError) as exc_info:
        site_cli.run_site_action(sess, "x", "search", query="fingerprint", profile="不存在的研究窗")
    assert exc_info.value.code == "PROFILE_NOT_FOUND"
    assert len([c for c in fake.calls if c[0] == "create_profile"]) == before_creates


def test_snapshot_exposes_hidden_file_input_and_draft_only_blocks_publish(tmp_path: Path) -> None:
    assert "isFileInput" in cdp_common._SNAPSHOT_JS
    assert "item.hidden = true" in cdp_common._SNAPSHOT_JS

    fake = _RichFakeClient()
    sess = MoltskinBrowserSession(
        fake,  # type: ignore[arg-type]
        profile_id="pf_x_en",
        input_mode="fast",
        draft_only=True,
        refs_store_path=tmp_path / "refs.json",
    )
    snap_txt = sess.snapshot_text()
    assert '@2 input(file) "上传封面 (accept=image/*)" [hidden]' in snap_txt

    # Accidental click on hidden file input guides caller to upload()
    with pytest.raises(BrowserCLIError) as click_file_exc:
        sess.click("@2")
    assert click_file_exc.value.code == "HIDDEN_FILE_INPUT"
    assert "upload('@2'" in click_file_exc.value.message

    # upload("@2", ...) works directly via snap-ref
    cover = tmp_path / "cover.png"
    cover.write_bytes(b"\x89PNG\r\n\x1a\n")
    up_res = sess.upload("@2", cover)
    assert up_res["uploaded_count"] == 1
    assert ("upload", ("pf_x_en", "snap-ref:pk:1:2:bbbb", [str(cover)])) in fake.calls

    # Draft-only mode ALLOWS clicking "保存并提交草稿" (@3) even though it contains "提交"
    sess.click("@3")
    assert ("click", ("pf_x_en", "snap-ref:pk:1:3:cccc")) in fake.calls

    # Draft-only mode BLOCKS clicking "发布文章" (@4) before any CDP click
    clicks_before = len([c for c in fake.calls if c[0] == "click"])
    with pytest.raises(BrowserCLIError) as pub_exc:
        sess.click("@4")
    assert pub_exc.value.code == "PUBLISH_BLOCKED_DRAFT_ONLY"
    assert len([c for c in fake.calls if c[0] == "click"]) == clicks_before

    # Draft-only mode ALSO blocks raw CSS selector click when isolated-world DOM text reveals a publish button
    fake.dom_eval_result = "立即投稿"
    with pytest.raises(BrowserCLIError) as raw_pub_exc:
        sess.click("button.bili-submit-primary")
    assert raw_pub_exc.value.code == "PUBLISH_BLOCKED_DRAFT_ONLY"
    assert len([c for c in fake.calls if c[0] == "click"]) == clicks_before


def test_internal_agent_publish_gate_covers_domestic_and_commerce_actions_and_exempts_drafts() -> None:
    for pub_label in ("群发", "立即投稿", "发布笔记", "上架商品", "确认支付", "立即购买", "Place Order", "Pay Now"):
        cdp_common.remember_snapshot_refs([{"ref": "snap-ref:pk:9:1:abcd", "selector": "#act", "label": pub_label}])
        assert (
            agent_tools._is_high_impact_or_publish(
                "click_element",
                {"profile_id": "pf_1", "selector": "snap-ref:pk:9:1:abcd"},
            )
            is True
        ), f"Expected publish gate for {pub_label!r}"

    for draft_label in ("保存草稿", "存草稿", "存为草稿", "保存并提交草稿", "Save draft", "Save as draft"):
        cdp_common.remember_snapshot_refs([{"ref": "snap-ref:pk:9:2:ef01", "selector": "#draft", "label": draft_label}])
        assert (
            agent_tools._is_high_impact_or_publish(
                "click_element",
                {"profile_id": "pf_1", "selector": "snap-ref:pk:9:2:ef01"},
            )
            is False
        ), f"Expected draft exemption for {draft_label!r}"


def test_run_subparser_accepts_session_flag_and_personal_browser_aliases(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    fake = _RichFakeClient()
    monkeypatch.setattr(browser_cli, "MoltskinClient", lambda **kw: fake)

    # `--session` passed AFTER `run` (as documented in SKILL.md) must be accepted
    assert (
        browser_cli.main(["run", "--profile", "个人主浏览器", "--session", "agent-tab-1", "-c", "log(session.active_profile_id, session._session_key)"])
        == 0
    )
    assert capsys.readouterr().out.strip() == "pf_default_personal agent-tab-1"


def test_autofill_mutex_prevents_concurrent_watcher_keystroke_interleaving(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import threading
    import time as _time
    from moltskin.services.core import cdp, social_accounts

    typed_events: list[str] = []
    active_typers = 0
    overlap_detected = False

    class _FakeCDPSession:
        def __init__(self, *_a: Any, **_kw: Any) -> None:
            pass

        def __enter__(self) -> "_FakeCDPSession":
            return self

        def __exit__(self, *_a: Any) -> None:
            return None

        def page_targets(self) -> list[dict[str, Any]]:
            return [{"target_id": "t1", "url": "http://127.0.0.1:8080/login"}]

        def attach_page(self, tid: str = "") -> tuple[str, dict[str, Any]]:
            return ("s1", {"target_id": tid or "t1", "url": "http://127.0.0.1:8080/login"})

        def eval_isolated(self, _sid: str, _expr: str) -> dict[str, Any]:
            return {
                "url": "http://127.0.0.1:8080/login",
                "username_selector": "#u",
                "password_selector": "#p",
                "otp_selector": "",
                "username_empty": True,
                "password_empty": True,
                "otp_empty": False,
                "user_typing": False,
            }

    def _fake_fill(_pdir: Any, selector: str, value: str, **_kw: Any) -> dict[str, Any]:
        nonlocal active_typers, overlap_detected
        active_typers += 1
        if active_typers > 1:
            overlap_detected = True
        _time.sleep(0.04)
        typed_events.append(f"{selector}={value}")
        active_typers -= 1
        return {"filled": True}

    monkeypatch.setattr(cdp, "CDPBrowserSession", _FakeCDPSession)
    monkeypatch.setattr(cdp, "fill", _fake_fill)

    pdir = str(tmp_path / "pf_race")
    site_creds = [{"site_url": "http://127.0.0.1:8080/login", "username": "alice", "password": "SecretPassword123!", "totp_secret": ""}]

    t_explicit = threading.Thread(
        target=lambda: social_accounts.autofill_credentials(pdir, site_credentials=site_creds),
    )
    t_watcher = threading.Thread(
        target=lambda: social_accounts.auto_autofill_open_tabs(pdir, site_credentials=site_creds),
    )
    t_explicit.start()
    _time.sleep(0.005)
    t_watcher.start()
    t_explicit.join(timeout=5)
    t_watcher.join(timeout=5)

    assert overlap_detected is False, "Background watcher interleaved keystrokes with explicit autofill!"
    assert "alice" in "".join(typed_events)


def test_adspower_compat_handles_real_devtools_port_path_tuple() -> None:
    from moltskin.services.core import adspower_compat

    assert (
        adspower_compat._extract_devtools_ws_url((54321, "/devtools/browser/abc-123"))
        == "ws://127.0.0.1:54321/devtools/browser/abc-123"
    )
    assert (
        adspower_compat._extract_devtools_ws_url({"ws_url": "ws://127.0.0.1:9222/devtools/browser/xyz"})
        == "ws://127.0.0.1:9222/devtools/browser/xyz"
    )


def test_multi_tab_broadcast_falls_back_to_tab_matching_selector(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from moltskin.services.core import cdp, social_accounts, window_manager

    def _fake_list_pages(_pdir: Any) -> list[dict[str, Any]]:
        return [
            {"target_id": "tab-old", "url": "https://example.com/home"},
            {"target_id": "tab-compose", "url": "https://example.com/compose"},
        ]

    def _fake_paste(_pdir: str, text: str, *, selector: str = "", target_id: str = "", **_kw: Any) -> dict[str, Any]:
        if target_id != "tab-compose":
            raise cdp.CDPError("ELEMENT_NOT_FOUND", f"No {selector} on {target_id or 'tab-old'}", 404)
        return {"typed": True, "length": len(text), "target_id": target_id}

    monkeypatch.setattr(cdp, "list_pages", _fake_list_pages)
    monkeypatch.setattr(social_accounts, "paste_as_human_typing", _fake_paste)

    res = window_manager.broadcast_action(
        [("pf_1", tmp_path / "pf_1")],
        action="paste_unique",
        texts_per_window=["Unique draft A"],
        selector="#composeBox",
    )
    assert res == [{"profile_id": "pf_1", "ok": True, "typed": len("Unique draft A"), "preview": "Unique draft A"}]

