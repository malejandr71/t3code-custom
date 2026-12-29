"""Offline end-to-end tests for chromium/rebase_upstream.py using local temporary Git repos."""

from __future__ import annotations

import json
import os
import subprocess
import types
from pathlib import Path

import pytest

from chromium import rebase_upstream as ru


def _git(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        # Materialise a byte-exact LF checkout, matching the environment the rebase tool enforces
        # (and that docs/windows-156-kernel-and-app-rebuild-handoff.md asks Windows users to use).
        ["git", "-c", "core.autocrlf=false", "-c", "core.eol=lf", *args],
        cwd=str(repo),
        capture_output=True,
        text=True,
        check=True,
        env={
            "PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        },
    )
    return proc.stdout.strip()


def _init_fake_chromium_repo(tmp_path: Path) -> tuple[Path, str, str, Path]:
    """Create a tiny git repo with base commit, upstream commit, and a patch generated against base."""
    repo = tmp_path / "chromium_src"
    repo.mkdir()
    _git(repo, "init", "-b", "main")

    # Base commit (simulates pinned 158.0.8127.88)
    (repo / "canvas.cc").write_text("int noise() {\n  return 0;\n}\n", encoding="utf-8")
    (repo / "webgl.cc").write_text("const char* vendor() {\n  return \"Google\";\n}\n", encoding="utf-8")
    (repo / "args.gn").write_text("is_debug = false\n", encoding="utf-8")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "upstream base")
    base_sha = _git(repo, "rev-parse", "HEAD")

    # Generate two patches against base
    patches_dir = tmp_path / "patches"
    patches_dir.mkdir()

    # Patch 0001: modifies canvas.cc
    _git(repo, "checkout", "-b", "patch-gen", base_sha)
    (repo / "canvas.cc").write_text("int noise() {\n  return 42; // moltskin\n}\n", encoding="utf-8")
    _git(repo, "commit", "-am", "Moltskin canvas noise")
    p1 = _git(repo, "format-patch", "-1", "--stdout", "--no-signature", "--zero-commit", "HEAD") + "\n"
    (patches_dir / "0001-canvas-noise.patch").write_text(p1, encoding="utf-8")

    # Patch 0002: modifies webgl.cc
    (repo / "webgl.cc").write_text("const char* vendor() {\n  return \"MoltskinGPU\";\n}\n", encoding="utf-8")
    _git(repo, "commit", "-am", "Moltskin webgl vendor")
    p2 = _git(repo, "format-patch", "-1", "--stdout", "--no-signature", "--zero-commit", "HEAD") + "\n"
    (patches_dir / "0002-webgl-vendor.patch").write_text(p2, encoding="utf-8")

    # Advance main to simulate an upstream security minor (cleanly touches an unrelated file)
    _git(repo, "checkout", "main")
    (repo / "security_fix.cc").write_text("// CVE-2026-0001 fix\n", encoding="utf-8")
    _git(repo, "add", "security_fix.cc")
    _git(repo, "commit", "-m", "upstream CVE fix")
    upstream_sha = _git(repo, "rev-parse", "HEAD")
    _git(repo, "branch", "-D", "patch-gen")

    return repo, base_sha, upstream_sha, patches_dir


def test_version_parsing_and_upgrade_classification():
    assert ru.parse_version("158.0.8127.88") == (158, 0, 8127, 88)
    assert ru.classify_upgrade("158.0.8127.88", "158.0.8127.88") == "none"
    assert ru.classify_upgrade("158.0.8127.88", "158.0.8127.105") == "security_minor"
    assert ru.classify_upgrade("158.0.8127.88", "159.0.8200.12") == "major_milestone"
    with pytest.raises(ValueError):
        ru.parse_version("158.0")


def test_check_upstream_offline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    pin_file = tmp_path / "upstream.json"
    pin_file.write_text(
        json.dumps({"version": "158.0.8127.88", "commit": "a" * 40}),
        encoding="utf-8",
    )
    monkeypatch.setattr(ru, "fetch_latest_chromium_version", lambda **_: "158.0.8127.105")
    monkeypatch.setattr(ru, "resolve_tag_commit", lambda ver, **_: "b" * 40)

    info = ru.check_upstream(channel="extended", upstream_path=pin_file)
    assert info["needs_upgrade"] is True
    assert info["upgrade_kind"] == "security_minor"
    assert info["latest_commit"] == "b" * 40


def test_rebase_lock_prevents_concurrent_runs(tmp_path: Path):
    lock_file = tmp_path / ".rebase.lock"
    with ru.rebase_lock(lock_file):
        with pytest.raises(ru.RebaseError, match="holds lock"):
            with ru.rebase_lock(lock_file):
                pass
        # A failed acquisition must not unlock the outer holder.
        with pytest.raises(ru.RebaseError, match="holds lock"):
            with ru.rebase_lock(lock_file):
                pass


def test_rebase_lock_overwrites_stale_payload_in_place(tmp_path: Path):
    lock_file = tmp_path / ".rebase.lock"
    lock_file.write_text("pid=999999999 started_at=0000000000 trailing-stale-bytes\n", encoding="utf-8")
    for _ in range(3):
        with ru.rebase_lock(lock_file):
            pass
    lines = lock_file.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1
    assert lines[0].startswith(f"pid={os.getpid()} started_at=")


def test_rebase_lock_windows_msvcrt_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    lock_file = tmp_path / ".rebase.lock"
    held_by: dict[str, int] = {}
    unlock_calls: list[int] = []

    def fake_locking(fileno: int, mode: int, nbytes: int) -> None:
        assert nbytes == 1
        if mode == 1:  # LK_NBLCK
            if os.fstat(fileno).st_size == 0:
                raise OSError("cannot lock empty file on Windows")
            if "owner" in held_by:
                raise OSError("already locked")
            held_by["owner"] = fileno
        elif mode == 0:  # LK_UNLCK
            unlock_calls.append(fileno)
            if held_by.get("owner") == fileno:
                held_by.pop("owner", None)

    fake_msvcrt = types.SimpleNamespace(LK_NBLCK=1, LK_UNLCK=0, locking=fake_locking)
    monkeypatch.setattr(ru, "fcntl", None)
    monkeypatch.setattr(ru, "msvcrt", fake_msvcrt)

    with ru.rebase_lock(lock_file):
        with pytest.raises(ru.RebaseError, match="holds lock"):
            with ru.rebase_lock(lock_file):
                pass
        # Failed second lock must not call LK_UNLCK and release the first holder.
        assert unlock_calls == []
        assert "owner" in held_by

    assert len(unlock_calls) == 1
    assert "owner" not in held_by
    text = lock_file.read_text(encoding="utf-8")
    assert text.startswith(f"pid={os.getpid()} started_at=")
    assert len(text.splitlines()) == 1


def test_rebase_clean_and_export(tmp_path: Path):
    repo, _base, upstream_sha, patches_dir = _init_fake_chromium_repo(tmp_path)
    upstream_json = tmp_path / "upstream.json"

    report = ru.rebase_patches(
        chromium_dir=repo,
        target_ref=upstream_sha,
        target_version="158.0.8127.105",
        patches_dir=patches_dir,
        lock_file=tmp_path / ".rebase.lock",
    )
    assert report.ok is True
    assert report.clean_count == 2
    assert report.conflict_count == 0
    assert report.branch == "moltskin-rebase-158.0.8127.105"

    exported = ru.export_rebased_patches(
        chromium_dir=repo,
        base_commit=upstream_sha,
        target_version="158.0.8127.105",
        patches_dir=patches_dir,
        upstream_path=upstream_json,
    )
    assert len(exported) == 2
    pin = json.loads(upstream_json.read_text(encoding="utf-8"))
    assert pin == {"version": "158.0.8127.105", "commit": upstream_sha}


def test_rebase_conflict_without_ai_fix_rolls_back(tmp_path: Path):
    repo, _base, _upstream, patches_dir = _init_fake_chromium_repo(tmp_path)
    # Create an upstream commit that conflicts directly with 0001-canvas-noise.patch
    (repo / "canvas.cc").write_text("int noise() {\n  return 999; // upstream refactor\n}\n", encoding="utf-8")
    _git(repo, "commit", "-am", "upstream conflicting canvas change")
    conflict_sha = _git(repo, "rev-parse", "HEAD")

    report = ru.rebase_patches(
        chromium_dir=repo,
        target_ref=conflict_sha,
        target_version="159.0.8200.10",
        patches_dir=patches_dir,
        ai_fix=False,
        rollback_on_failure=True,
        lock_file=tmp_path / ".rebase.lock",
    )
    assert report.ok is False
    assert report.conflict_count == 1
    assert report.results[0].status == "conflict"
    assert report.results[0].conflict_files == ["canvas.cc"]
    # Working tree is clean and rolled back to main
    assert _git(repo, "rev-parse", "--abbrev-ref", "HEAD") == "main"
    assert _git(repo, "status", "--porcelain") == ""


def test_rebase_conflict_ai_fix_success_and_whitelist_guard(tmp_path: Path):
    repo, _base, _upstream, patches_dir = _init_fake_chromium_repo(tmp_path)
    (repo / "canvas.cc").write_text("int noise() {\n  return 999; // upstream refactor\n}\n", encoding="utf-8")
    _git(repo, "commit", "-am", "upstream conflicting canvas change")
    conflict_sha = _git(repo, "rev-parse", "HEAD")

    # 1) Malicious/rogue AI trying to edit args.gn must be blocked by whitelist
    def rogue_resolver(patch_name, patch_text, conflicted):
        return (
            {
                "canvas.cc": "int noise() {\n  return 42;\n}\n",
                "args.gn": "is_debug = true\n",
            },
            "rogue edit",
        )

    blocked = ru.rebase_patches(
        chromium_dir=repo,
        target_ref=conflict_sha,
        target_version="159.0.8200.10",
        patches_dir=patches_dir,
        ai_fix=True,
        ai_resolver=rogue_resolver,
        rollback_on_failure=True,
        lock_file=tmp_path / ".rebase.lock",
    )
    assert blocked.ok is False
    assert "whitelist" in blocked.results[0].message.lower()
    assert (repo / "args.gn").read_text(encoding="utf-8") == "is_debug = false\n"

    # 2) Valid AI resolver touching only canvas.cc succeeds & continues to patch 0002
    def valid_resolver(patch_name, patch_text, conflicted):
        assert patch_name == "0001-canvas-noise.patch"
        assert "canvas.cc" in conflicted
        return (
            {"canvas.cc": "int noise() {\n  return 42; // merged with upstream\n}\n"},
            "Preserved Moltskin canvas noise on top of upstream refactor",
        )

    fixed = ru.rebase_patches(
        chromium_dir=repo,
        target_ref=conflict_sha,
        target_version="159.0.8200.10",
        patches_dir=patches_dir,
        ai_fix=True,
        ai_resolver=valid_resolver,
        lock_file=tmp_path / ".rebase.lock",
    )
    assert fixed.ok is True
    assert fixed.ai_fixed_count == 1
    assert fixed.clean_count == 1
    assert fixed.conflict_count == 0
    assert fixed.results[0].status == "ai_fixed"
    assert fixed.results[1].status == "clean"
