"""Generating patch 0040 (Windows desktop guards) from a patched Chromium tree."""

import subprocess

import pytest

from chromium import windows_support

MAIN_DELEGATE = """\
bool HandleVersionSwitches(const base::CommandLine& command_line) {
  if (command_line.HasSwitch("moltskin-capabilities")) {
    puts("moltskin-disable-local-font-access");
#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
      puts("moltskin-panel");
      puts("moltskin-toolbar");
      puts("moltskin-workbench-button");
#endif
  }
}
"""

NAVIGATOR = """\
  CHECK(params);
#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
  // Resolve before target selection.
  if (!params->is_renderer_initiated && !params->initiator_origin) {
    startup::ResolveMoltskinPanelURL(&params->url);
  }
#endif
"""

URL_UTIL = """\
#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
  // Only the exact panel shortcut may be passed by a native launcher.
  if (url.spec() == kMoltskinPanelURL) {
    return true;
  }
#endif  // BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
"""

TOOLBAR = """\
  if (brand) {
    toolbar_->AddChildView(MoltskinToolbarIcon());
  }
  if (workbench) {
#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
    workbench_button_ = AddChildView(std::make_unique<views::Button>());
#endif  // BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
  }
  if (namespace) {
#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
    LayoutWorkbenchButton();
#endif  // BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
  }
  if (profile_chip) {
#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
    AddProfileChip();
#endif  // BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)
  }
"""

SOURCES = {
    "chrome/app/chrome_main_delegate.cc": MAIN_DELEGATE,
    "chrome/browser/ui/navigator/browser_navigator.cc": NAVIGATOR,
    "chrome/browser/ui/startup/url_util.cc": URL_UTIL,
    "chrome/browser/ui/views/toolbar/toolbar_view.cc": TOOLBAR,
}


def _write_tree(root):
    for relative, content in SOURCES.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")


def test_apply_widens_every_guard(tmp_path):
    _write_tree(tmp_path)
    changed = windows_support.apply(tmp_path)
    assert changed == {
        "chrome/app/chrome_main_delegate.cc": 1,
        "chrome/browser/ui/navigator/browser_navigator.cc": 1,
        "chrome/browser/ui/startup/url_util.cc": 1,
        "chrome/browser/ui/views/toolbar/toolbar_view.cc": 3,
    }
    assert windows_support.is_applied(tmp_path)
    for relative in SOURCES:
        text = (tmp_path / relative).read_text(encoding="utf-8")
        lines = [line.strip() for line in text.splitlines()]
        assert windows_support.WINDOWS_GUARD in lines
        assert windows_support.GUARD not in lines
        assert windows_support.ENDIF_GUARD not in lines
    assert "moltskin-dock-badge" not in (tmp_path / "chrome/app/chrome_main_delegate.cc").read_text()


def test_apply_is_idempotent(tmp_path):
    _write_tree(tmp_path)
    windows_support.apply(tmp_path)
    assert set(windows_support.apply(tmp_path).values()) == {0}


def test_apply_requires_patched_tree(tmp_path):
    _write_tree(tmp_path)
    (tmp_path / "chrome/browser/ui/startup/url_util.cc").write_text("int main() {}\n", encoding="utf-8")
    with pytest.raises(windows_support.WindowsSupportError, match="missing"):
        windows_support.apply(tmp_path)


def test_apply_rejects_unexpected_toolbar_guard_count(tmp_path):
    _write_tree(tmp_path)
    toolbar = tmp_path / "chrome/browser/ui/views/toolbar/toolbar_view.cc"
    toolbar.write_text(SOURCES["chrome/browser/ui/views/toolbar/toolbar_view.cc"].split("  if (namespace)")[0])
    with pytest.raises(windows_support.WindowsSupportError, match="expected 3"):
        windows_support.apply(tmp_path)


def test_export_patch_contains_all_targets(tmp_path):
    _write_tree(tmp_path)
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=tmp_path, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=tmp_path, check=True)
    subprocess.run(["git", "add", "-A"], cwd=tmp_path, check=True)
    subprocess.run(["git", "commit", "-qm", "series"], cwd=tmp_path, check=True)
    windows_support.apply(tmp_path)
    destination = windows_support.export_patch(tmp_path, tmp_path / "0040-windows-support.patch")
    patch = destination.read_text(encoding="utf-8")
    for relative in SOURCES:
        assert relative in patch
    assert patch.count("+") > 0 and "IS_WIN" in patch
    # The exported patch must be re-applicable to the pristine tree.
    subprocess.run(["git", "checkout", "--", "."], cwd=tmp_path, check=True)
    subprocess.run(["git", "apply", "--check", str(destination)], cwd=tmp_path, check=True)


def test_committed_patch_is_lf_and_covers_all_targets():
    patches_dir = windows_support.PATCH_PATH.parent
    patch_files = sorted(patches_dir.glob("*.patch"))
    assert patch_files, f"No committed patches found in {patches_dir}"
    combined = "\n".join(p.read_text(encoding="utf-8") for p in patch_files)
    assert "\r\n" not in combined
    for relative in SOURCES:
        assert f"a/{relative}" in combined
    assert combined.count("BUILDFLAG(IS_WIN)") >= 4


def test_export_patch_requires_clean_baseline(tmp_path):
    _write_tree(tmp_path)
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    with pytest.raises((windows_support.WindowsSupportError, subprocess.CalledProcessError)):
        windows_support.apply(tmp_path)
        windows_support.export_patch(tmp_path, tmp_path / "out.patch")
