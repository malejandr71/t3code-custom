"""Tests for opt-in external AI skill discovery banner, `moltskin-browser skill` dynamic guide,
and non-invasive startup refresh after app upgrades.
"""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from moltskin import browser_cli
from moltskin._chromium import native as chromium_native
from moltskin.services.core import db, main, security

ROOT = Path(__file__).resolve().parents[1]


def test_skill_guide_command_renders_live_version_and_kernels(monkeypatch, capsys):
    fake_builds = {
        "159.0.8154.113": chromium_native.InstalledBuild(Path("/bin/c159"), "159.0.8154.113", chromium_native.DESKTOP_CAPABILITIES),
        "158.0.8127.88": chromium_native.InstalledBuild(Path("/bin/c158"), "158.0.8127.88", chromium_native.DESKTOP_CAPABILITIES),
    }
    monkeypatch.setattr(chromium_native, "build_catalog", lambda: (fake_builds, "159.0.8154.113", None))

    rc = browser_cli.main(["skill"])
    assert rc == 0
    out = capsys.readouterr().out
    assert out.startswith("[moltskin-browser:skill] Moltskin v")
    assert "159.0.8154.113" in out
    assert "158.0.8127.88" in out
    assert "default: 159.0.8154.113" in out
    assert out.rstrip().endswith("[moltskin-browser:skill] end of guide")
    # YAML frontmatter must be stripped from CLI guide body
    assert "\nname: moltskin-browser\n" not in out


def test_skill_md_is_synced_and_non_hijacking():
    root_skill = ROOT / "skills" / "moltskin-browser" / "SKILL.md"
    pkg_skill = ROOT / "moltskin" / "_skills" / "moltskin-browser" / "SKILL.md"
    assert root_skill.read_bytes() == pkg_skill.read_bytes()
    text = root_skill.read_text(encoding="utf-8")
    assert "moltskin-browser skill" in text
    assert "over built-in" not in text.lower()


def test_startup_sync_only_refreshes_opted_in_skills_never_unopted(tmp_path: Path):
    # Both .codex and .claude exist, neither opted in -> startup sync must do nothing!
    (tmp_path / ".codex").mkdir(parents=True)
    (tmp_path / ".claude").mkdir(parents=True)
    codex_cfg = tmp_path / ".codex" / "config.toml"
    codex_cfg.write_text('model = "o3"\n', encoding="utf-8")

    noop = browser_cli.sync_installed_skills_on_startup(home=tmp_path)
    assert noop["refreshed"] == []
    assert noop["bin_refreshed"] is False
    assert not (tmp_path / ".codex" / "skills" / "moltskin-browser").exists()
    assert not (tmp_path / ".claude" / "skills" / "moltskin-browser").exists()
    assert not (tmp_path / ".local" / "bin" / "moltskin-browser").exists()

    # Now simulate Codex previously opted in, with a stale copy and broken mirror symlink
    codex_skill = tmp_path / ".codex" / "skills" / "moltskin-browser"
    codex_skill.mkdir(parents=True)
    (codex_skill / "SKILL.md").write_text("# stale old version\n", encoding="utf-8")
    agents_skill = tmp_path / ".agents" / "skills" / "moltskin-browser"
    agents_skill.parent.mkdir(parents=True)
    agents_skill.symlink_to(tmp_path / "nonexistent-old-app-version")

    refreshed = browser_cli.sync_installed_skills_on_startup(home=tmp_path)
    assert str(codex_skill) in refreshed["refreshed"]
    assert str(agents_skill) in refreshed["refreshed"]
    assert refreshed["bin_refreshed"] is True
    assert (codex_skill / "SKILL.md").read_bytes() == (ROOT / "skills" / "moltskin-browser" / "SKILL.md").read_bytes()
    assert (agents_skill / "SKILL.md").is_file()
    # Unopted Claude and Codex config.toml must remain untouched!
    assert not (tmp_path / ".claude" / "skills" / "moltskin-browser").exists()
    assert codex_cfg.read_text(encoding="utf-8") == 'model = "o3"\n'


def test_agent_skills_banner_preferences_and_skill_only_optin_api(data_dir: Path, tmp_path: Path, monkeypatch):
    db.init_db()
    fake_home = tmp_path / "home"
    (fake_home / ".codex").mkdir(parents=True)
    codex_cfg = fake_home / ".codex" / "config.toml"
    codex_cfg.write_text('model = "o3"\n', encoding="utf-8")

    orig_detect = browser_cli.detect_agent_skills
    orig_install = browser_cli.install_skills
    orig_uninstall = browser_cli.uninstall_skills
    monkeypatch.setattr(browser_cli, "detect_agent_skills", lambda home=None: orig_detect(home=fake_home))
    monkeypatch.setattr(
        browser_cli,
        "install_skills",
        lambda *, targets=None, home=None, install_bin=True: orig_install(
            targets=targets, home=fake_home, install_bin=install_bin
        ),
    )
    monkeypatch.setattr(
        browser_cli,
        "uninstall_skills",
        lambda *, targets=None, home=None, remove_mcp=False: orig_uninstall(
            targets=targets, home=fake_home, remove_mcp=remove_mcp
        ),
    )

    api = TestClient(
        main.app,
        base_url="http://127.0.0.1:8765",
        headers={"Authorization": f"Bearer {security.get_token()}"},
        raise_server_exceptions=True,
    )

    # Initial state: Codex detected, not installed, banner not dismissed, auto_sync False
    init_state = api.get("/api/v1/agent-skills").raise_for_status().json()["data"]
    assert init_state["auto_sync"] is False
    assert init_state["banner_dismissed"] is False
    codex_item = next(a for a in init_state["agents"] if a["id"] == "codex")
    assert codex_item["detected"] is True
    assert codex_item["installed"] is False

    # Dismissing banner persists in DB
    dismissed = api.post("/api/v1/agent-skills/preferences", json={"banner_dismissed": True}).raise_for_status().json()["data"]
    assert dismissed["banner_dismissed"] is True
    assert dismissed["auto_sync"] is False

    # Opt-in skill-only install (install_mcp=False) installs skill + CLI without mutating config.toml
    installed = api.post(
        "/api/v1/agent-skills/install",
        json={"targets": ["codex"], "install_mcp": False, "auto_sync": True},
    ).raise_for_status().json()["data"]
    assert installed["auto_sync"] is True
    assert installed["banner_dismissed"] is True
    assert "mcp_result" not in installed
    assert (fake_home / ".codex" / "skills" / "moltskin-browser" / "SKILL.md").is_file()
    assert (fake_home / ".agents" / "skills" / "moltskin-browser" / "SKILL.md").is_file()
    assert codex_cfg.read_text(encoding="utf-8") == 'model = "o3"\n'

    # Uninstalling turns auto_sync back off so startup never re-installs
    uninstalled = api.post(
        "/api/v1/agent-skills/uninstall",
        json={"targets": ["codex"], "remove_mcp": False},
    ).raise_for_status().json()["data"]
    assert uninstalled["auto_sync"] is False
    assert not (fake_home / ".codex" / "skills" / "moltskin-browser").exists()


def test_panel_html_and_js_wire_skill_only_optin_banner():
    html = (ROOT / "web" / "index.html").read_text(encoding="utf-8")
    for elem_id in ("aiDiscoverBanner", "aiDiscoverAgents", "aiDiscoverConnectBtn", "aiDiscoverDismissBtn"):
        assert f'id="{elem_id}"' in html
    js = (ROOT / "web" / "js" / "settings-ai-security.js").read_text(encoding="utf-8")
    assert "renderAiDiscoverBanner" in js
    assert "install_mcp: false" in js
    assert "/agent-skills/preferences" in js
