"""Enable the Moltskin desktop surface on Windows and export patch 0040.

Patches ``0002`` and ``0003`` guard the panel URL, the toolbar icon and the
workbench button with ``#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)``. A
Windows x64 build compiles those files, but the guarded code disappears, so
``chrome://moltskin/`` is not resolved and the toolbar stays empty.

This module widens the four affected files to include ``IS_WIN`` and writes the
result to ``chromium/patches/0040-windows-support.patch``. It runs only against
a Chromium checkout that already has the ``0001``-``0039`` series applied (see
``chromium/build_windows.py``), because the guards do not exist upstream.

    python chromium/windows_support.py C:\\chromium-baseline\\src --export
"""

from __future__ import annotations

import argparse
from pathlib import Path
import subprocess
import sys

MODULE = Path(__file__).resolve().parent
PATCH_PATH = MODULE / "patches" / "0040-windows-support.patch"

GUARD = "#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)"
WINDOWS_GUARD = "#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_WIN)"
ENDIF_GUARD = "#endif  // BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX)"
ENDIF_WINDOWS = "#endif  // BUILDFLAG(IS_MAC) || BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_WIN)"

# Each anchor appears inside exactly one macOS/Linux guard. Walking up from the
# anchor keeps the edit correct even when the surrounding line numbers move.
ANCHORED_FILES = {
    "chrome/app/chrome_main_delegate.cc": 'puts("moltskin-panel");',
    "chrome/browser/ui/navigator/browser_navigator.cc": "startup::ResolveMoltskinPanelURL(&params->url);",
    "chrome/browser/ui/startup/url_util.cc": "url.spec() == kMoltskinPanelURL",
}

# The toolbar file has two Moltskin guards in the 0001-0039 series: one wraps
# the icon/helper namespace, one wraps the button creation site. (The Windows
# guide counts three, including the #endif comment.)
COUNTED_FILES = {
    "chrome/browser/ui/views/toolbar/toolbar_view.cc": 3,
}

TARGETS = (*ANCHORED_FILES, *COUNTED_FILES)


class WindowsSupportError(RuntimeError):
    pass


def _replace_guard_line(line: str) -> str:
    indent = line[: len(line) - len(line.lstrip())]
    ending = "\n" if line.endswith("\n") else ""
    return f"{indent}{WINDOWS_GUARD}{ending}"


def _widen_anchored(text: str, anchor: str, relative: str) -> tuple[str, bool]:
    lines = text.splitlines(keepends=True)
    for index, line in enumerate(lines):
        if anchor not in line:
            continue
        for back in range(index, max(-1, index - 80), -1):
            stripped = lines[back].strip()
            if stripped == WINDOWS_GUARD:
                return text, False
            if stripped == GUARD:
                lines[back] = _replace_guard_line(lines[back])
                return "".join(lines), True
        raise WindowsSupportError(
            f"{relative}: found {anchor!r} without a Moltskin macOS/Linux guard above it"
        )
    raise WindowsSupportError(
        f"{relative}: missing {anchor!r}; apply patches 0001-0039 before this step"
    )


def _widen_counted(text: str, expected: int, relative: str, *, strict: bool) -> tuple[str, int]:
    lines = text.splitlines(keepends=True)
    changed = 0
    remaining = 0
    for index, line in enumerate(lines):
        stripped = line.strip()
        if stripped == GUARD:
            lines[index] = _replace_guard_line(line)
            changed += 1
        elif stripped == WINDOWS_GUARD:
            remaining += 1
    total = changed + remaining
    if strict and total != expected:
        raise WindowsSupportError(
            f"{relative}: expected {expected} platform guards, found {total}; "
            "review the file before building for Windows"
        )
    return "".join(lines), changed


def _finish(text: str) -> str:
    return text.replace(ENDIF_GUARD, ENDIF_WINDOWS)


def apply(root: Path, *, strict: bool = True) -> dict[str, int]:
    """Widen the guards in ``root`` (a synced Chromium ``src`` directory).

    Every file is read and validated before the first write, so a failed
    strict check leaves the checkout untouched.
    """
    root = Path(root)
    changed: dict[str, int] = {}
    updates: list[tuple[Path, str]] = []
    for relative, anchor in ANCHORED_FILES.items():
        path = root / relative
        if not path.is_file():
            raise WindowsSupportError(f"{path} does not exist; sync Chromium first")
        text = path.read_text(encoding="utf-8")
        updated, did = _widen_anchored(text, anchor, relative)
        updated = _finish(updated)
        changed[relative] = int(did)
        if updated != text:
            updates.append((path, updated))
    for relative, expected in COUNTED_FILES.items():
        path = root / relative
        if not path.is_file():
            raise WindowsSupportError(f"{path} does not exist; sync Chromium first")
        text = path.read_text(encoding="utf-8")
        updated, count = _widen_counted(text, expected, relative, strict=strict)
        updated = _finish(updated)
        changed[relative] = count
        if updated != text:
            updates.append((path, updated))
    for path, text in updates:
        # newline="" keeps the checkout's LF endings; Windows text mode would
        # rewrite every line as CRLF and turn patch 0040 into a whole-file diff.
        path.write_text(text, encoding="utf-8", newline="")
    return changed


def is_applied(root: Path) -> bool:
    root = Path(root)
    for relative in TARGETS:
        path = root / relative
        if not path.is_file():
            return False
        lines = [line.strip() for line in path.read_text(encoding="utf-8").splitlines()]
        if GUARD in lines:
            return False
    return True


def export_patch(root: Path, destination: Path = PATCH_PATH) -> Path:
    """Write ``git diff`` of the four edited files as patch 0040."""
    root = Path(root)
    destination = Path(destination)
    result = subprocess.run(
        ["git", "diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--", *TARGETS],
        cwd=root, capture_output=True, check=True,
    )
    if not result.stdout.strip():
        raise WindowsSupportError(
            "the Windows support edits are not visible in git diff; commit or stage "
            "the Chromium patches 0001-0039 first"
        )
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(result.stdout)
    return destination


def main() -> int:
    parser = argparse.ArgumentParser(description="Widen Moltskin desktop guards for Windows x64.")
    parser.add_argument("chromium", type=Path, help="Chromium src checkout with patches 0001-0039 applied")
    parser.add_argument("--export", nargs="?", const=str(PATCH_PATH), default=None,
                        help="write the generated patch (default: chromium/patches/0040-windows-support.patch)")
    parser.add_argument("--check", action="store_true", help="report status without writing files")
    args = parser.parse_args()
    root = args.chromium.expanduser().resolve()
    try:
        if args.check:
            applied = is_applied(root)
            print("Windows support guards are present." if applied else "Windows support guards are missing.")
            return 0 if applied else 1
        changed = apply(root)
        for relative, count in changed.items():
            print(f"{relative}: {count} guard(s) widened" if count else f"{relative}: already enabled")
        if args.export:
            patch = export_patch(root, Path(args.export))
            print(f"Wrote {patch}")
        return 0
    except (OSError, subprocess.SubprocessError, WindowsSupportError) as exc:
        print(f"Windows support export failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
