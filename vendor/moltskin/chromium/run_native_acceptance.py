r"""Run native Moltskin Chromium acceptance tests and emit a verifiable evidence bundle.

Produces:
- ``build-manifest.json``: Git commit, dirty flag, upstream Chromium pin, patch-series SHA-256,
  ``args.gn`` SHA-256, host toolchain metadata, binary SHA-256, and installer package SHA-256.
- ``junit.xml`` & ``pytest.log``: Raw machine-readable and human-readable test logs.
- ``acceptance-report.json`` & ``acceptance-report.md``: Structured summary with strict release
  gates (version match, minimum C++ capabilities, zero failures, zero unexpected skips) and an
  explicit "Explicitly Not Verified" boundary section.

Usage:
    uv run python chromium/run_native_acceptance.py \
        --binary dist/Moltskin.app/Contents/Resources/Moltskin\ Browser.app/Contents/MacOS/Chromium \
        --package dist/Moltskin-0.12.0-beta-macOS-arm64.dmg \
        --evidence-dir data/evidence-v0.12.0-beta-macos-arm64
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from chromium import native as chromium_native  # noqa: E402
from moltskin import __version__ as MOLTSKIN_VERSION  # noqa: E402

UPSTREAM_JSON = REPO_ROOT / "chromium" / "upstream.json"
PATCHES_DIR = REPO_ROOT / "chromium" / "patches"
ARGS_GN = REPO_ROOT / "chromium" / "args.gn"
TESTS_DIR = REPO_ROOT / "tests"
DEFAULT_MIN_CAPABILITIES = 31


# ---------------------------------------------------------------------------
# Hashing & environment provenance helpers
# ---------------------------------------------------------------------------


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def compute_patch_series_hashes(patches_dir: Path = PATCHES_DIR) -> tuple[str, list[dict[str, str]]]:
    """Return (combined_sha256, per_patch_list) over all sorted *.patch files."""
    files = sorted(p for p in patches_dir.glob("*.patch") if p.is_file())
    combined = hashlib.sha256()
    items: list[dict[str, str]] = []
    for p in files:
        digest = sha256_file(p)
        combined.update(f"{p.name}:{digest}\n".encode("utf-8"))
        items.append({"name": p.name, "sha256": digest})
    return combined.hexdigest(), items


def _cmd_stdout(cmd: list[str], cwd: Path | None = None) -> str:
    try:
        proc = subprocess.run(cmd, cwd=str(cwd) if cwd else None, capture_output=True, text=True, timeout=10)
        if proc.returncode == 0:
            return proc.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def collect_toolchain_info(depot_tools_dir: Path | None = None) -> dict[str, str]:
    info: dict[str, str] = {}
    if platform.system() == "Darwin":
        xcode = _cmd_stdout(["xcodebuild", "-version"]).replace("\n", " / ")
        sdk = _cmd_stdout(["xcrun", "--show-sdk-version"])
        if xcode:
            info["xcode"] = xcode
        if sdk:
            info["macos_sdk"] = sdk
    dt = depot_tools_dir or (Path.home() / "depot_tools")
    if (dt / ".git").exists():
        dt_sha = _cmd_stdout(["git", "-C", str(dt), "rev-parse", "HEAD"])
        if dt_sha:
            info["depot_tools_commit"] = dt_sha
    return info


def collect_git_provenance(repo_root: Path = REPO_ROOT) -> tuple[str, bool]:
    commit = _cmd_stdout(["git", "-C", str(repo_root), "rev-parse", "HEAD"])
    dirty_out = _cmd_stdout(["git", "-C", str(repo_root), "status", "--porcelain", "--untracked-files=no"])
    return commit, bool(dirty_out)


def build_manifest(
    *,
    binary: Path,
    chromium_version: str,
    capabilities: list[str],
    package_path: Path | None = None,
    args_gn_path: Path = ARGS_GN,
    patches_dir: Path = PATCHES_DIR,
    upstream_path: Path = UPSTREAM_JSON,
    repo_root: Path = REPO_ROOT,
    build_command: str = "",
    ci_run_url: str = "",
) -> dict[str, Any]:
    pin = json.loads(upstream_path.read_text(encoding="utf-8"))
    moltskin_commit, repo_dirty = collect_git_provenance(repo_root)
    patch_series_sha256, patch_items = compute_patch_series_hashes(patches_dir)
    args_sha = sha256_file(args_gn_path) if args_gn_path.is_file() else ""
    bin_sha = sha256_file(binary) if binary.is_file() else ""
    pkg_sha = sha256_file(package_path) if (package_path and package_path.is_file()) else ""

    return {
        "schema_version": 1,
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "moltskin_version": MOLTSKIN_VERSION,
        "moltskin_commit": moltskin_commit,
        "repo_dirty": repo_dirty,
        "chromium_version": chromium_version,
        "pinned_chromium_version": pin["version"],
        "chromium_commit": pin["commit"],
        "patch_count": len(patch_items),
        "patch_series_sha256": patch_series_sha256,
        "patches": patch_items,
        "args_gn_path": str(args_gn_path.relative_to(repo_root)) if args_gn_path.is_relative_to(repo_root) else str(args_gn_path),
        "args_gn_sha256": args_sha,
        "host_os": platform.system(),
        "host_arch": platform.machine(),
        "python_version": platform.python_version(),
        "toolchain": collect_toolchain_info(),
        "chromium_binary": str(binary),
        "chromium_binary_sha256": bin_sha,
        "capabilities_count": len(capabilities),
        "package_path": str(package_path) if package_path else "",
        "package_sha256": pkg_sha,
        "build_command": build_command,
        "ci_run_url": ci_run_url,
    }


# ---------------------------------------------------------------------------
# Test discovery, JUnit parsing & strict release gate evaluation
# ---------------------------------------------------------------------------


def discover_native_test_files(tests_dir: Path = TESTS_DIR) -> list[Path]:
    """Return all Chromium native & patch regression test modules in sorted order."""
    return sorted(
        p
        for p in tests_dir.glob("test_chromium_*.py")
        if p.is_file() and p.name != "test_chromium_rebase_upstream.py"
    )


def parse_junit_xml(xml_path: Path) -> dict[str, Any]:
    """Parse pytest JUnit XML into structured totals, per-module stats, failures & skips."""
    tree = ET.parse(xml_path)
    root = tree.getroot()
    suites = root.findall(".//testsuite") if root.tag == "testsuites" else [root]

    by_module: dict[str, dict[str, Any]] = {}
    total_tests = 0
    total_failures = 0
    total_errors = 0
    total_skipped = 0
    failed_cases: list[dict[str, str]] = []
    skipped_cases: list[dict[str, str]] = []

    for suite in suites:
        for case in suite.findall("testcase"):
            classname = case.attrib.get("classname", "unknown")
            module_name = classname.split(".")[-1] if "." in classname else classname
            if not module_name.startswith("test_"):
                parts = [p for p in classname.split(".") if p.startswith("test_")]
                module_name = parts[0] if parts else classname
            entry = by_module.setdefault(
                module_name,
                {"module": module_name, "passed": 0, "failed": 0, "skipped": 0, "duration": 0.0},
            )
            dur = float(case.attrib.get("time") or 0.0)
            entry["duration"] += dur
            total_tests += 1

            failure = case.find("failure")
            error = case.find("error")
            skipped = case.find("skipped")
            if failure is not None or error is not None:
                entry["failed"] += 1
                if failure is not None:
                    total_failures += 1
                else:
                    total_errors += 1
                node = failure if failure is not None else error
                failed_cases.append(
                    {
                        "module": module_name,
                        "name": case.attrib.get("name", ""),
                        "message": (node.attrib.get("message") or "").strip()[:240],
                    }
                )
            elif skipped is not None:
                entry["skipped"] += 1
                total_skipped += 1
                skipped_cases.append(
                    {
                        "module": module_name,
                        "name": case.attrib.get("name", ""),
                        "reason": (skipped.attrib.get("message") or (skipped.text or "")).strip()[:240],
                    }
                )
            else:
                entry["passed"] += 1

    total_failed = total_failures + total_errors
    total_passed = total_tests - total_failed - total_skipped
    modules_list = sorted(
        ({**v, "duration": round(v["duration"], 2)} for v in by_module.values()),
        key=lambda x: x["module"],
    )
    return {
        "total": total_tests,
        "passed": total_passed,
        "failed": total_failed,
        "skipped": total_skipped,
        "modules": modules_list,
        "failed_cases": failed_cases,
        "skipped_cases": skipped_cases,
    }


def evaluate_acceptance_gates(
    *,
    pytest_returncode: int,
    version_matches_pin: bool,
    capabilities_count: int,
    summary: dict[str, Any],
    min_capabilities: int = DEFAULT_MIN_CAPABILITIES,
    min_tests: int = 1,
    allow_skipped: bool = False,
) -> list[str]:
    """Return a list of gate failure reasons (empty list == strict PASS)."""
    failures: list[str] = []
    if not version_matches_pin:
        failures.append("Chromium binary version does not match chromium/upstream.json pin")
    if capabilities_count < min_capabilities:
        failures.append(f"Probed C++ capabilities ({capabilities_count}) below required minimum ({min_capabilities})")
    if pytest_returncode != 0:
        failures.append(f"pytest exited with non-zero status ({pytest_returncode})")
    if summary.get("failed", 0) > 0:
        failures.append(f"{summary['failed']} test(s) failed")
    if not allow_skipped and summary.get("skipped", 0) > 0:
        failures.append(f"{summary['skipped']} test(s) skipped (pass --allow-skipped only for partial local runs)")
    if summary.get("passed", 0) < min_tests:
        failures.append(f"Passed test count ({summary.get('passed', 0)}) below required minimum ({min_tests})")
    return failures


def render_markdown_report(report: dict[str, Any]) -> str:
    """Format the structured acceptance report as a clean GitHub-flavored Markdown summary."""
    status_badge = "PASS" if report["ok"] else "FAIL"
    manifest = report.get("manifest") or {}
    lines = [
        f"## Moltskin Native Chromium Acceptance Report — `{report['chromium_version']}` ({status_badge})",
        "",
        "### Provenance & Integrity",
        "",
        f"- **Generated (UTC)**: `{report['generated_at']}`",
        f"- **Moltskin Release / Commit**: `{manifest.get('moltskin_version', '')}` @ `{manifest.get('moltskin_commit', '')[:12]}` (dirty=`{manifest.get('repo_dirty', False)}`)",
        f"- **Chromium Binary Version**: `{report['chromium_version']}` (pinned: `{report['pinned_version']}` @ `{report['pinned_commit'][:12]}`, match=`{report['version_matches_pin']}`)",
        f"- **Patch Series (`{manifest.get('patch_count', 0)}` orthogonal patches) SHA-256**: `{manifest.get('patch_series_sha256', '')}`",
        f"- **`args.gn` SHA-256**: `{manifest.get('args_gn_sha256', '')}`",
        f"- **Tested Chromium Binary SHA-256**: `{manifest.get('chromium_binary_sha256', '')}`",
    ]
    if manifest.get("package_sha256"):
        lines.append(
            f"- **Installer Package SHA-256** (`{Path(manifest['package_path']).name}`): `{manifest['package_sha256']}`"
        )
    lines.extend(
        [
            f"- **Host**: `{report['host_os']} {report['host_arch']}` (`Python {report['python_version']}`)",
            f"- **Native C++ Capabilities Probed**: `{len(report['capabilities'])}`",
            f"- **Test Totals**: **`{report['summary']['passed']} passed`**, `{report['summary']['failed']} failed`, `{report['summary']['skipped']} skipped` ({report['elapsed_seconds']}s)",
        ]
    )
    if manifest.get("ci_run_url"):
        lines.append(f"- **Build / CI Record**: {manifest['ci_run_url']}")

    if report.get("gate_failures"):
        lines.extend(["", "### Release Gate Failures", ""])
        for reason in report["gate_failures"]:
            lines.append(f"- {reason}")

    lines.extend(
        [
            "",
            "### Per-Module Results",
            "",
            "| Test Module | Passed | Failed | Skipped | Duration |",
            "| :--- | ---: | ---: | ---: | ---: |",
        ]
    )
    for mod in report["summary"]["modules"]:
        lines.append(
            f"| `{mod['module']}` | {mod['passed']} | {mod['failed']} | {mod['skipped']} | {mod['duration']:.2f}s |"
        )

    if report["summary"].get("failed_cases"):
        lines.extend(["", "### Failures", ""])
        for fc in report["summary"]["failed_cases"]:
            lines.append(f"- `{fc['module']}::{fc['name']}` — {fc['message']}")

    if report["summary"].get("skipped_cases"):
        lines.extend(["", "### Skipped Tests", ""])
        for sc in report["summary"]["skipped_cases"]:
            lines.append(f"- `{sc['module']}::{sc['name']}` — {sc['reason']}")

    lines.extend(
        [
            "",
            "### Explicitly Not Verified",
            "",
            "- Long-term anti-fraud / account survival outcomes on third-party platforms (e.g. Cloudflare, social media, ad networks).",
            "- Other operating systems, CPU architectures, or GPU/audio hardware combinations outside this host.",
            "- General web compatibility outside the covered regression suite and independent third-party security audit.",
            "",
            "<details>",
            f"<summary>Probed Moltskin C++ Capabilities ({len(report['capabilities'])})</summary>",
            "",
            ", ".join(f"`{c}`" for c in report["capabilities"]),
            "",
            "</details>",
        ]
    )
    return "\n".join(lines) + "\n"


def run_acceptance(
    *,
    binary: Path,
    test_files: list[Path] | None = None,
    package_path: Path | None = None,
    evidence_dir: Path | None = None,
    min_capabilities: int = DEFAULT_MIN_CAPABILITIES,
    min_tests: int = 1,
    allow_skipped: bool = False,
    build_command: str = "",
    ci_run_url: str = "",
) -> dict[str, Any]:
    if not binary.exists():
        raise FileNotFoundError(f"Chromium binary not found: {binary}")

    pin = json.loads(UPSTREAM_JSON.read_text(encoding="utf-8"))
    resolved_bin, version, caps = chromium_native.probe_capabilities(binary)
    sorted_caps = sorted(caps)
    files = test_files if test_files is not None else discover_native_test_files()

    manifest = build_manifest(
        binary=resolved_bin,
        chromium_version=version,
        capabilities=sorted_caps,
        package_path=package_path,
        build_command=build_command,
        ci_run_url=ci_run_url,
    )

    t0 = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="moltskin-native-accept-") as tmpdir:
        junit_path = Path(tmpdir) / "junit.xml"
        env = os.environ.copy()
        env["MOLTSKIN_CHROMIUM_BINARY"] = str(resolved_bin)
        env["MOLTSKIN_TEST_NATIVE_BROWSERS"] = "1"
        cmd = [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            f"--junitxml={junit_path}",
            *[str(f) for f in files],
        ]
        proc = subprocess.run(cmd, cwd=str(REPO_ROOT), env=env, capture_output=True, text=True)
        elapsed = round(time.monotonic() - t0, 2)
        summary = (
            parse_junit_xml(junit_path)
            if junit_path.is_file()
            else {
                "total": 0,
                "passed": 0,
                "failed": 1,
                "skipped": 0,
                "modules": [],
                "failed_cases": [],
                "skipped_cases": [],
            }
        )

        version_matches = version == pin["version"]
        gate_failures = evaluate_acceptance_gates(
            pytest_returncode=proc.returncode,
            version_matches_pin=version_matches,
            capabilities_count=len(sorted_caps),
            summary=summary,
            min_capabilities=min_capabilities,
            min_tests=min_tests,
            allow_skipped=allow_skipped,
        )

        report: dict[str, Any] = {
            "generated_at": manifest["generated_at"],
            "host_os": manifest["host_os"],
            "host_arch": manifest["host_arch"],
            "python_version": manifest["python_version"],
            "binary": str(resolved_bin),
            "chromium_version": version,
            "pinned_version": pin["version"],
            "pinned_commit": pin["commit"],
            "version_matches_pin": version_matches,
            "capabilities": sorted_caps,
            "manifest": manifest,
            "elapsed_seconds": elapsed,
            "pytest_returncode": proc.returncode,
            "summary": summary,
            "gate_failures": gate_failures,
            "ok": len(gate_failures) == 0,
        }

        if evidence_dir is not None:
            evidence_dir.mkdir(parents=True, exist_ok=True)
            (evidence_dir / "build-manifest.json").write_text(
                json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
            )
            if junit_path.is_file():
                shutil.copy2(junit_path, evidence_dir / "junit.xml")
            (evidence_dir / "pytest.log").write_text(
                (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else ""),
                encoding="utf-8",
            )
            (evidence_dir / "acceptance-report.json").write_text(
                json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
            )
            (evidence_dir / "acceptance-report.md").write_text(
                render_markdown_report(report), encoding="utf-8"
            )

    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run native Moltskin Chromium acceptance suite & emit evidence bundle.")
    parser.add_argument(
        "--binary",
        type=Path,
        default=None,
        help="Path to Moltskin Chromium executable (defaults to MOLTSKIN_CHROMIUM_BINARY, default_binary(), or managed data/kernels/).",
    )
    parser.add_argument("--package", type=Path, default=None, help="Optional installer archive (.dmg/.zip/.exe) to hash into manifest.")
    parser.add_argument("--evidence-dir", type=Path, default=None, help="Directory to write full evidence bundle (manifest, junit.xml, pytest.log, reports).")
    parser.add_argument("--output-md", type=Path, default=None, help="Write Markdown acceptance report to this file.")
    parser.add_argument("--output-json", type=Path, default=None, help="Write JSON acceptance report to this file.")
    parser.add_argument("--min-capabilities", type=int, default=DEFAULT_MIN_CAPABILITIES)
    parser.add_argument("--min-tests", type=int, default=1)
    parser.add_argument("--allow-skipped", action="store_true")
    parser.add_argument("--build-command", default="")
    parser.add_argument("--ci-run-url", default="")
    parser.add_argument("tests", nargs="*", help="Optional subset of test files to run.")
    args = parser.parse_args(argv)

    binary = chromium_native.resolve_executable(args.binary)
    selected = [Path(t) for t in args.tests] if args.tests else None

    report = run_acceptance(
        binary=binary,
        test_files=selected,
        package_path=args.package,
        evidence_dir=args.evidence_dir,
        min_capabilities=args.min_capabilities,
        min_tests=args.min_tests,
        allow_skipped=args.allow_skipped,
        build_command=args.build_command,
        ci_run_url=args.ci_run_url,
    )
    md = render_markdown_report(report)

    if args.output_json:
        args.output_json.parent.mkdir(parents=True, exist_ok=True)
        args.output_json.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    if args.output_md:
        args.output_md.parent.mkdir(parents=True, exist_ok=True)
        args.output_md.write_text(md, encoding="utf-8")

    print(md)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
