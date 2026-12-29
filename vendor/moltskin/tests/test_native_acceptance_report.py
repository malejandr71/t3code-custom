"""Offline tests for chromium/run_native_acceptance.py manifest hashing, JUnit parsing & strict gates."""

from __future__ import annotations

from pathlib import Path

from chromium import run_native_acceptance as rna


def test_patch_series_hash_covers_all_committed_patches():
    digest, items = rna.compute_patch_series_hashes()
    assert len(digest) == 64
    assert len(items) == 10
    assert all(len(it["sha256"]) == 64 for it in items)
    # Deterministic across repeated calls
    digest2, _ = rna.compute_patch_series_hashes()
    assert digest == digest2


def test_parse_junit_xml_extracts_failures_and_skips(tmp_path: Path):
    xml = tmp_path / "junit.xml"
    xml.write_text(
        """<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" tests="3" failures="1" skipped="1">
    <testcase classname="tests.test_chromium_canvas_noise" name="test_ok" time="0.50"/>
    <testcase classname="tests.test_chromium_canvas_noise" name="test_fail" time="0.20">
      <failure message="AssertionError: expected noise">trace</failure>
    </testcase>
    <testcase classname="tests.test_chromium_webdriver" name="test_skip" time="0.01">
      <skipped message="binary missing"/>
    </testcase>
  </testsuite>
</testsuites>
""",
        encoding="utf-8",
    )
    summary = rna.parse_junit_xml(xml)
    assert summary["total"] == 3
    assert summary["passed"] == 1
    assert summary["failed"] == 1
    assert summary["skipped"] == 1
    assert summary["failed_cases"] == [
        {"module": "test_chromium_canvas_noise", "name": "test_fail", "message": "AssertionError: expected noise"}
    ]
    assert summary["skipped_cases"] == [
        {"module": "test_chromium_webdriver", "name": "test_skip", "reason": "binary missing"}
    ]


def test_strict_acceptance_gates_reject_mismatch_missing_caps_and_skips():
    clean_summary = {"total": 101, "passed": 101, "failed": 0, "skipped": 0}
    assert (
        rna.evaluate_acceptance_gates(
            pytest_returncode=0,
            version_matches_pin=True,
            capabilities_count=31,
            summary=clean_summary,
            min_capabilities=31,
            min_tests=100,
        )
        == []
    )

    failures = rna.evaluate_acceptance_gates(
        pytest_returncode=0,
        version_matches_pin=False,
        capabilities_count=28,
        summary={"total": 10, "passed": 8, "failed": 0, "skipped": 2},
        min_capabilities=31,
        min_tests=100,
        allow_skipped=False,
    )
    assert len(failures) == 4
    assert any("upstream.json" in f for f in failures)
    assert any("capabilities" in f for f in failures)
    assert any("skipped" in f for f in failures)
    assert any("below required minimum (100)" in f for f in failures)


def test_render_markdown_includes_provenance_and_explicitly_not_verified():
    report = {
        "generated_at": "2026-12-04T08:00:00Z",
        "host_os": "Darwin",
        "host_arch": "arm64",
        "python_version": "3.12.16",
        "chromium_version": "159.0.8154.59",
        "pinned_version": "159.0.8154.59",
        "pinned_commit": "feb46ee808abee961e9321277b70b55697d3f8ad",
        "version_matches_pin": True,
        "capabilities": ["moltskin-canvas-noise"],
        "elapsed_seconds": 12.3,
        "gate_failures": [],
        "ok": True,
        "manifest": {
            "moltskin_version": "0.12.0-beta",
            "moltskin_commit": "08cb6fc000000000000000000000000000000000",
            "repo_dirty": False,
            "patch_count": 10,
            "patch_series_sha256": "a" * 64,
            "args_gn_sha256": "b" * 64,
            "chromium_binary_sha256": "c" * 64,
            "package_path": "dist/Moltskin-0.12.0-beta-macOS-arm64.dmg",
            "package_sha256": "d" * 64,
        },
        "summary": {
            "total": 1,
            "passed": 1,
            "failed": 0,
            "skipped": 0,
            "modules": [{"module": "test_chromium_canvas_noise", "passed": 1, "failed": 0, "skipped": 0, "duration": 1.2}],
            "failed_cases": [],
            "skipped_cases": [],
        },
    }
    md = rna.render_markdown_report(report)
    assert "(PASS)" in md
    assert "### Provenance & Integrity" in md
    assert "### Explicitly Not Verified" in md
    assert "a" * 64 in md
    assert "d" * 64 in md
