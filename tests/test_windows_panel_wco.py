"""Tests for Windows desktop panel frameless WCO support and cross-platform shortcuts."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess

import pytest

from chromium import open_panel

REPO_ROOT = Path(__file__).resolve().parents[1]


def _run_open_manager_capture_args(monkeypatch, tmp_path: Path, *, platform: str, caps: frozenset[str], disable_env: str | None = None):
    tmp_path.mkdir(parents=True, exist_ok=True)
    data = tmp_path / "data"
    fake_bin = tmp_path / ("chrome.exe" if platform == "win32" else "Chromium")
    fake_bin.write_text("", encoding="utf-8")

    monkeypatch.setattr(open_panel.sys, "platform", platform)
    if disable_env is None:
        monkeypatch.delenv("MOLTSKIN_DISABLE_PANEL_WCO", raising=False)
    else:
        monkeypatch.setenv("MOLTSKIN_DISABLE_PANEL_WCO", disable_env)

    monkeypatch.setattr(open_panel, "ensure_service", lambda port, d, log: None)
    monkeypatch.setattr(open_panel, "manager_pid", lambda *a, **kw: None)
    monkeypatch.setattr(open_panel, "_ensure_panel_preferences", lambda *a, **kw: None)
    monkeypatch.setattr(open_panel, "_current_app_version", lambda: "1.0.20")
    monkeypatch.setattr(open_panel, "_read_background_resident_flag", lambda d: True)
    monkeypatch.setattr(open_panel, "_ensure_panel_dock_shim", lambda d: None)
    monkeypatch.setattr(open_panel.native, "default_binary", lambda: fake_bin)
    monkeypatch.setattr(open_panel.native, "probe", lambda p, capability="": (fake_bin, "159.0.8154.113"))
    monkeypatch.setattr(open_panel.native, "probe_capabilities", lambda p: (fake_bin, "159.0.8154.113", caps))
    monkeypatch.setattr(open_panel.native, "chromium_owns_directory", lambda p: True)
    monkeypatch.setattr(open_panel.macos_bundle, "ensure_panel_app", lambda b, d: b)

    captured: dict[str, list[str]] = {}

    class _DummyChild:
        def poll(self):
            return None

    def _fake_popen(args, **kwargs):
        captured["args"] = list(args)
        return _DummyChild()

    monkeypatch.setattr(open_panel.subprocess, "Popen", _fake_popen)
    open_panel.open_manager(18765, data)
    return captured["args"]


def test_open_manager_passes_panel_wco_only_on_windows_with_capability(monkeypatch, tmp_path):
    win_args = _run_open_manager_capture_args(
        monkeypatch, tmp_path / "win_on", platform="win32",
        caps=frozenset({"moltskin-panel", "moltskin-panel-wco"}),
    )
    assert "--moltskin-panel-wco" in win_args
    assert "--moltskin-panel-port=18765" in win_args

    win_old_kernel = _run_open_manager_capture_args(
        monkeypatch, tmp_path / "win_old", platform="win32",
        caps=frozenset({"moltskin-panel"}),
    )
    assert "--moltskin-panel-wco" not in win_old_kernel

    win_disabled = _run_open_manager_capture_args(
        monkeypatch, tmp_path / "win_off", platform="win32",
        caps=frozenset({"moltskin-panel", "moltskin-panel-wco"}),
        disable_env="1",
    )
    assert "--moltskin-panel-wco" not in win_disabled

    mac_args = _run_open_manager_capture_args(
        monkeypatch, tmp_path / "mac", platform="darwin",
        caps=frozenset({"moltskin-panel", "moltskin-panel-wco"}),
    )
    assert "--moltskin-panel-wco" not in mac_args


def test_chromium_patches_scope_panel_wco_strictly_to_windows_panel_app():
    p0001 = (REPO_ROOT / "chromium" / "patches" / "0001-moltskin-switches-and-flags.patch").read_text(encoding="utf-8")
    p0002 = (REPO_ROOT / "chromium" / "patches" / "0002-moltskin-ui-panel-and-branding.patch").read_text(encoding="utf-8")

    assert '+#if BUILDFLAG(IS_WIN)\n+      puts("moltskin-panel-wco");\n+#endif' in p0001
    assert "bool BrowserView::IsMoltskinPanelWco() const" in p0002
    assert "BrowserWindowInterface::Type::TYPE_APP" in p0002
    assert 'cmd->HasSwitch("moltskin-panel-port")' in p0002
    assert 'cmd->HasSwitch("moltskin-panel-wco")' in p0002
    assert "UpdateMoltskinDraggableRegions" in p0002
    assert "overlay_rect_ = GetBoundsBetweenExclusionZones(params);" in p0002
    assert "BrowserFrameViewWin::GetTitlebarColor()" in p0002
    assert "WindowsCaptionButton::GetBaseForegroundColor()" in p0002


def test_wco_css_rules_cover_drag_regions_headers_and_agent_dock():
    css = (REPO_ROOT / "web" / "styles" / "agent.css").read_text(encoding="utf-8")
    for snippet in (
        ':root[data-win-wco="1"] .side .brand,',
        "-webkit-app-region: drag;",
        "-webkit-app-region: no-drag;",
        ':root[data-win-wco="1"] .page-head {',
        ':root[data-win-wco="1"] .proxy-hero.page-head {',
        ':root[data-win-wco="1"] .agent-head {',
        ':root[data-win-wco="1"] .shell:has(#agentDock.open:not(.focus)) {',
        ':root[data-win-wco="1"] .shell:has(#agentDock.open) .page-head {',
        ':root[data-win-wco="1"][data-win-wco-side="left"]',
    ):
        assert snippet in css, f"Missing expected WCO CSS rule: {snippet}"


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_frontend_wco_js_and_platform_shortcuts_in_node():
    script = r"""
const fs = require("fs");
const vm = require("vm");
const path = require("path");

function makeRoot() {
  const attrs = new Map();
  const props = new Map();
  return {
    attrs,
    props,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    style: {
      setProperty(k, v) { props.set(k, String(v)); },
      removeProperty(k) { props.delete(k); },
    },
  };
}

function runAppearance({ wcoVisible, rect, dockOpen, mode }) {
  const root = makeRoot();
  const meta = makeRoot();
  meta.setAttribute("content", "#f5f7fb");
  const dockClasses = new Set(dockOpen ? ["open"] : []);
  const dock = { classList: { contains: (c) => dockClasses.has(c), add: (c) => dockClasses.add(c), remove: (c) => dockClasses.delete(c) } };
  const listeners = {};
  const sandbox = {
    window: {
      innerWidth: 1680,
      location: { hash: "" },
      addEventListener() {},
      dispatchEvent() {},
    },
    document: {
      readyState: "complete",
      documentElement: root,
      querySelector(sel) { return sel === 'meta[name="theme-color"]' ? meta : null; },
      querySelectorAll() { return []; },
      getElementById(id) { return id === "agentDock" ? dock : null; },
      addEventListener() {},
    },
    navigator: {
      platform: "Win32",
      windowControlsOverlay: {
        visible: wcoVisible,
        getTitlebarAreaRect: () => rect,
        addEventListener(ev, fn) { listeners[ev] = fn; },
      },
    },
    localStorage: {
      _m: new Map(mode ? [["moltskin_ui_mode", mode]] : []),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
    },
    fetch: () => Promise.resolve({ ok: false }),
    MutationObserver: class { observe() {} },
    console,
  };
  sandbox.window.window = sandbox.window;
  const code = fs.readFileSync(path.join(process.cwd(), "web/js/appearance-usage.js"), "utf8");
  vm.runInNewContext(code, sandbox);
  return { root, meta, dock, api: sandbox.window.MoltskinAppearance };
}

const rLightClosed = runAppearance({ wcoVisible: true, rect: { x: 0, y: 0, width: 1542, height: 38 }, dockOpen: false, mode: "light" });
const rLightOpen = runAppearance({ wcoVisible: true, rect: { x: 0, y: 0, width: 1542, height: 38 }, dockOpen: true, mode: "light" });
const rDarkClosed = runAppearance({ wcoVisible: true, rect: { x: 0, y: 0, width: 1542, height: 38 }, dockOpen: false, mode: "dark" });
const rDarkOpen = runAppearance({ wcoVisible: true, rect: { x: 0, y: 0, width: 1542, height: 38 }, dockOpen: true, mode: "dark" });
const rLeftRtl = runAppearance({ wcoVisible: true, rect: { x: 138, y: 0, width: 1542, height: 38 }, dockOpen: false, mode: "light" });
const rOff = runAppearance({ wcoVisible: false, rect: { x: 0, y: 0, width: 0, height: 0 }, dockOpen: false, mode: "light" });

function runI18nShortcut(platform) {
  const root = makeRoot();
  const sandbox = {
    window: {
      __MOLTSKIN_I18N_PATTERNS: [],
      addEventListener() {},
      dispatchEvent() {},
    },
    document: {
      readyState: "loading",
      documentElement: root,
      addEventListener() {},
    },
    navigator: { platform },
    localStorage: { getItem() { return null; }, setItem() {} },
    console,
  };
  const code = fs.readFileSync(path.join(process.cwd(), "web/i18n.js"), "utf8");
  vm.runInNewContext(code, sandbox);
  const fmt = sandbox.window.MoltskinI18n.formatShortcut;
  return {
    k: fmt("⌘K"),
    j: fmt("⌘J"),
    tipK: fmt("快速查找窗口 (⌘K)"),
    tipJ: fmt("Expand AI sidebar (⌘J)"),
    save: fmt("保存（⌘ + Enter）"),
    dual: fmt("快捷键 ⌘Enter / Ctrl+Enter"),
  };
}

console.log(JSON.stringify({
  lightClosed: { wco: rLightClosed.root.getAttribute("data-win-wco"), right: rLightClosed.root.props.get("--wco-right"), height: rLightClosed.root.props.get("--wco-height"), theme: rLightClosed.meta.getAttribute("content") },
  lightOpen: { theme: rLightOpen.meta.getAttribute("content") },
  darkClosed: { theme: rDarkClosed.meta.getAttribute("content") },
  darkOpen: { theme: rDarkOpen.meta.getAttribute("content") },
  leftRtl: { side: rLeftRtl.root.getAttribute("data-win-wco-side"), left: rLeftRtl.root.props.get("--wco-left"), theme: rLeftRtl.meta.getAttribute("content") },
  off: { wco: rOff.root.getAttribute("data-win-wco"), right: rOff.root.props.get("--wco-right") || null },
  winShortcuts: runI18nShortcut("Win32"),
  macShortcuts: runI18nShortcut("MacIntel"),
}));
"""
    proc = subprocess.run(["node", "-e", script], cwd=REPO_ROOT, capture_output=True, text=True, check=True)
    data = json.loads(proc.stdout)

    assert data["lightClosed"] == {"wco": "1", "right": "138px", "height": "38px", "theme": "#f5f7fb"}
    assert data["lightOpen"] == {"theme": "#ffffff"}
    assert data["darkClosed"] == {"theme": "#0f141c"}
    assert data["darkOpen"] == {"theme": "#121822"}
    assert data["leftRtl"] == {"side": "left", "left": "138px", "theme": "#f5f7fa"}
    assert data["off"] == {"wco": None, "right": None}

    assert data["winShortcuts"] == {
        "k": "Ctrl K",
        "j": "Ctrl J",
        "tipK": "快速查找窗口 (Ctrl K)",
        "tipJ": "Expand AI sidebar (Ctrl J)",
        "save": "保存（Ctrl + Enter）",
        "dual": "快捷键 Ctrl+Enter",
    }
    assert data["macShortcuts"] == {
        "k": "⌘K",
        "j": "⌘J",
        "tipK": "快速查找窗口 (⌘K)",
        "tipJ": "Expand AI sidebar (⌘J)",
        "save": "保存（⌘ + Enter）",
        "dual": "快捷键 ⌘Enter / Ctrl+Enter",
    }
