"""Semi-automated Chromium upstream check, 3-way patch rebase, AI conflict fix & Draft PR export.

Design principles:
1. Pure Git first (0 token cost): try ``git apply`` -> ``git apply --3way``, 1 patch = 1 commit on
   an isolated temporary branch ``moltskin-rebase-<version>``.
2. AI only on actual conflicts (``--ai-fix``): strictly restricted to the conflicting files of the
   current patch (file-path whitelist + conflict-marker guard).
3. Safe concurrency & release boundary: non-blocking POSIX file lock prevents overlapping scheduled
   runs; ``export`` writes to ``chore/chromium-rebase-<version>`` and opens a Draft PR (never
   pushes directly to ``main``).
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Callable
from urllib.error import URLError
from urllib.request import Request, urlopen

try:  # POSIX
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]

try:  # Windows
    import msvcrt
except ImportError:  # pragma: no cover - POSIX
    msvcrt = None  # type: ignore[assignment]

# Byte-exact checkouts & patch application: never let the host's ``core.autocrlf`` rewrite the
# Chromium tree, otherwise LF patches from ``patches/*.patch`` stop applying on Windows
# checkouts that were materialised with CRLF line endings.
GIT_PORTABLE_CONFIG = (
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.eol=lf",
    "-c",
    "core.safecrlf=false",
)

REPO_ROOT = Path(__file__).resolve().parent.parent
CHROMIUM_DIR = Path(__file__).resolve().parent
UPSTREAM_JSON = CHROMIUM_DIR / "upstream.json"
PATCHES_DIR = CHROMIUM_DIR / "patches"
DEFAULT_LOCK_FILE = CHROMIUM_DIR / ".rebase.lock"

VERSION_RE = re.compile(r"^[0-9]+(?:\.[0-9]+){3}$")
COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
CONFLICT_MARKER_RE = re.compile(r"^(<{7}|={7}|>{7})(?:\s|$)", re.MULTILINE)

VERSION_HISTORY_URL = (
    "https://versionhistory.googleapis.com/v1/chrome/platforms/{platform}"
    "/channels/{channel}/versions?order_by=version%20desc&page_size=5"
)
GITILES_TAG_URL = "https://chromium.googlesource.com/chromium/src/+/refs/tags/{version}?format=JSON"


class RebaseError(RuntimeError):
    """Raised when a rebase pipeline step cannot proceed safely."""


@dataclass
class PatchResult:
    patch: str
    status: str  # clean | fuzz | ai_fixed | conflict
    conflict_files: list[str] = field(default_factory=list)
    message: str = ""
    ai_summary: str = ""


@dataclass
class RebaseReport:
    target_version: str
    target_commit: str
    branch: str
    total_patches: int
    clean_count: int = 0
    fuzz_count: int = 0
    ai_fixed_count: int = 0
    conflict_count: int = 0
    elapsed_seconds: float = 0.0
    results: list[PatchResult] = field(default_factory=list)
    ok: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            **asdict(self),
            "results": [asdict(r) for r in self.results],
        }


# ---------------------------------------------------------------------------
# Version & upstream resolution
# ---------------------------------------------------------------------------


def parse_version(version: str) -> tuple[int, int, int, int]:
    if not VERSION_RE.fullmatch(version.strip()):
        raise ValueError(f"Invalid Chromium version: {version!r}")
    parts = [int(p) for p in version.strip().split(".")]
    return (parts[0], parts[1], parts[2], parts[3])


def classify_upgrade(current_version: str, latest_version: str) -> str:
    cur = parse_version(current_version)
    lat = parse_version(latest_version)
    if lat <= cur:
        return "none"
    if lat[0] == cur[0]:
        return "security_minor"
    return "major_milestone"


def load_upstream_pin(path: Path = UPSTREAM_JSON) -> dict[str, str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    version = str(data.get("version") or "").strip()
    commit = str(data.get("commit") or "").strip()
    parse_version(version)
    if not COMMIT_RE.fullmatch(commit):
        raise ValueError(f"Invalid commit in {path}: {commit!r}")
    return {"version": version, "commit": commit}


def fetch_latest_chromium_version(
    *,
    channel: str = "extended",
    platform: str = "mac_arm64",
    timeout: int = 20,
) -> str:
    """Query Google's official Chrome VersionHistory API for the latest version."""
    url = VERSION_HISTORY_URL.format(platform=platform, channel=channel)
    req = Request(url, headers={"User-Agent": "Moltskin-Upstream-Rebase/1.0"})
    try:
        with urlopen(req, timeout=timeout) as resp:
            payload = json.load(resp)
    except (URLError, OSError, json.JSONDecodeError) as exc:
        raise RebaseError(f"Failed to query Chrome VersionHistory ({channel}/{platform}): {exc}") from exc

    versions = payload.get("versions") or []
    for item in versions:
        ver = str(item.get("version") or "").strip()
        if VERSION_RE.fullmatch(ver):
            return ver
    raise RebaseError(f"No valid Chromium version returned for {channel}/{platform}")


def resolve_tag_commit(version: str, *, timeout: int = 20) -> str:
    """Resolve an official Chromium release tag to its 40-char Git commit hash via Gitiles."""
    parse_version(version)
    url = GITILES_TAG_URL.format(version=version)
    req = Request(url, headers={"User-Agent": "Moltskin-Upstream-Rebase/1.0"})
    try:
        with urlopen(req, timeout=timeout) as resp:
            prefix = resp.readline().rstrip()
            if prefix != b")]}'":
                raise RebaseError("Unexpected Gitiles XSSI prefix")
            commit = str(json.load(resp).get("commit") or "").strip()
    except (URLError, OSError, json.JSONDecodeError) as exc:
        raise RebaseError(f"Failed to resolve tag {version} via Gitiles: {exc}") from exc
    if not COMMIT_RE.fullmatch(commit):
        raise RebaseError(f"Gitiles returned invalid commit {commit!r} for tag {version}")
    return commit


def check_upstream(
    *,
    channel: str = "extended",
    platform: str = "mac_arm64",
    upstream_path: Path = UPSTREAM_JSON,
    resolve_commit: bool = True,
) -> dict[str, Any]:
    pin = load_upstream_pin(upstream_path)
    latest = fetch_latest_chromium_version(channel=channel, platform=platform)
    upgrade_kind = classify_upgrade(pin["version"], latest)
    latest_commit = ""
    if upgrade_kind != "none" and resolve_commit:
        latest_commit = resolve_tag_commit(latest)
    return {
        "channel": channel,
        "platform": platform,
        "current_version": pin["version"],
        "current_commit": pin["commit"],
        "latest_version": latest,
        "latest_commit": latest_commit,
        "upgrade_kind": upgrade_kind,
        "needs_upgrade": upgrade_kind != "none",
    }


# ---------------------------------------------------------------------------
# Cross-platform file lock & Git helpers
# ---------------------------------------------------------------------------


@contextlib.contextmanager
def rebase_lock(lock_path: Path = DEFAULT_LOCK_FILE):
    """Acquire a non-blocking exclusive lock to prevent overlapping scheduled runs."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    # Open read/write without O_APPEND so seek(0) + write() + truncate() overwrites stale
    # payloads in place without truncating to 0 bytes while byte 0 is locked on Windows.
    raw_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o644)
    try:
        fd = os.fdopen(raw_fd, "r+", encoding="utf-8", newline="\n")
    except Exception:
        os.close(raw_fd)
        raise
    locked = False
    try:
        _lock_fd(fd, lock_path)
        locked = True
        payload = f"pid={os.getpid()} started_at={int(time.time())}\n"
        fd.seek(0)
        fd.write(payload)
        fd.flush()
        fd.truncate()
        yield lock_path
    finally:
        if locked:
            _unlock_fd(fd)
        fd.close()


def _lock_fd(fd, lock_path: Path) -> None:
    """Take an exclusive, non-blocking lock on ``fd`` (``flock`` on POSIX, ``msvcrt.locking`` on Windows)."""
    if fcntl is not None:
        try:
            fcntl.flock(fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RebaseError(f"Another rebase process holds lock {lock_path}") from exc
        return
    if msvcrt is None:  # pragma: no cover - neither POSIX nor Windows
        return
    # Windows rejects locking a zero-length region, so materialise the sentinel byte first.
    # Overwriting it afterwards through this same handle is allowed; other handles stay blocked.
    fd.seek(0, os.SEEK_END)
    if fd.tell() == 0:
        fd.write(" ")
        fd.flush()
    fd.seek(0)
    try:
        msvcrt.locking(fd.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError as exc:
        raise RebaseError(f"Another rebase process holds lock {lock_path}") from exc


def _unlock_fd(fd) -> None:
    if fcntl is not None:
        try:
            fcntl.flock(fd.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        return
    if msvcrt is None:  # pragma: no cover
        return
    try:
        fd.seek(0)
        msvcrt.locking(fd.fileno(), msvcrt.LK_UNLCK, 1)
    except OSError:
        pass


def _run_git(
    repo_dir: Path,
    args: list[str],
    *,
    check: bool = True,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    proc = subprocess.run(
        ["git", *GIT_PORTABLE_CONFIG, *args],
        cwd=str(repo_dir),
        capture_output=True,
        text=True,
        env=merged_env,
    )
    if check and proc.returncode != 0:
        raise RebaseError(f"git {' '.join(args)} failed ({proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}")
    return proc


def _extract_patch_subject(patch_path: Path) -> str:
    for line in patch_path.read_text(encoding="utf-8", errors="replace").splitlines()[:30]:
        if line.startswith("Subject:"):
            subject = line[len("Subject:") :].strip()
            subject = re.sub(r"^\[PATCH[^\]]*\]\s*", "", subject)
            if subject:
                return subject
    return f"Apply {patch_path.name}"


def _list_unmerged_files(repo_dir: Path) -> list[str]:
    proc = _run_git(repo_dir, ["diff", "--name-only", "--diff-filter=U"], check=False)
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def _has_conflict_markers(path: Path) -> bool:
    if not path.is_file():
        return False
    return bool(CONFLICT_MARKER_RE.search(path.read_text(encoding="utf-8", errors="replace")))


# ---------------------------------------------------------------------------
# AI Conflict Resolver (strictly scoped to conflict_files whitelist)
# ---------------------------------------------------------------------------

AIResolverFn = Callable[[str, str, dict[str, str]], tuple[dict[str, str], str]]


def _parse_ai_json_response(raw_text: str) -> dict[str, Any]:
    text = raw_text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end <= start:
        raise RebaseError("AI resolver did not return a valid JSON object")
    return json.loads(text[start : end + 1])


def openai_compatible_resolver(
    patch_name: str,
    patch_text: str,
    conflicted_contents: dict[str, str],
) -> tuple[dict[str, str], str]:
    """Call an OpenAI-compatible chat completions endpoint (DeepSeek / OpenAI / OpenRouter / Ollama)."""
    api_key = os.environ.get("MOLTSKIN_REBASE_API_KEY", "").strip()
    api_base = os.environ.get("MOLTSKIN_REBASE_API_BASE", "https://api.deepseek.com/v1").rstrip("/")
    model = os.environ.get("MOLTSKIN_REBASE_MODEL", "deepseek-chat").strip()
    if not api_key:
        raise RebaseError("MOLTSKIN_REBASE_API_KEY is not set; cannot invoke --ai-fix")

    system_prompt = (
        "You are a Chromium C++ patch rebase assistant for Moltskin Browser. "
        "Resolve ONLY the git 3-way merge conflict markers in the provided files while faithfully "
        "preserving the intent of the Moltskin patch and keeping all upstream Chromium security fixes intact. "
        "Return strict JSON: {\"summary\": \"...\", \"files\": {\"<relpath>\": \"<full resolved file content>\"}}. "
        "Do NOT modify files not listed in the input, and leave ZERO conflict markers."
    )
    user_payload = {
        "patch_name": patch_name,
        "patch_diff": patch_text[:24000],
        "conflicted_files": conflicted_contents,
    }
    body = json.dumps(
        {
            "model": model,
            "temperature": 0.1,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": json.dumps(user_payload, ensure_ascii=False)},
            ],
        }
    ).encode("utf-8")

    req = Request(
        f"{api_base}/chat/completions",
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
        method="POST",
    )
    try:
        with urlopen(req, timeout=120) as resp:
            data = json.load(resp)
    except (URLError, OSError, json.JSONDecodeError) as exc:
        raise RebaseError(f"AI conflict resolver HTTP call failed: {exc}") from exc

    content = str(data["choices"][0]["message"]["content"])
    parsed = _parse_ai_json_response(content)
    files = parsed.get("files")
    if not isinstance(files, dict):
        raise RebaseError("AI resolver response missing 'files' dict")
    summary = str(parsed.get("summary") or "AI resolved merge conflict").strip()
    return {str(k): str(v) for k, v in files.items()}, summary


def apply_whitelisted_ai_resolution(
    repo_dir: Path,
    conflict_files: list[str],
    resolved_files: dict[str, str],
) -> None:
    """Validate and write AI-resolved file contents strictly within conflict_files."""
    allowed = set(conflict_files)
    unknown = set(resolved_files.keys()) - allowed
    if unknown:
        raise RebaseError(
            f"AI resolver attempted to modify non-conflict files (blocked by whitelist): {sorted(unknown)}"
        )
    missing = allowed - set(resolved_files.keys())
    if missing:
        raise RebaseError(f"AI resolver omitted conflicted files: {sorted(missing)}")

    repo_resolved = repo_dir.resolve()
    for rel_path, new_content in resolved_files.items():
        if Path(rel_path).is_absolute() or ".." in Path(rel_path).parts:
            raise RebaseError(f"Unsafe path returned by AI resolver: {rel_path!r}")
        target = (repo_resolved / rel_path).resolve()
        if repo_resolved not in target.parents:
            raise RebaseError(f"Path escapes repository root: {rel_path!r}")
        if CONFLICT_MARKER_RE.search(new_content):
            raise RebaseError(f"AI resolution for {rel_path} still contains conflict markers")
        target.write_text(new_content, encoding="utf-8")
        _run_git(repo_dir, ["add", "--", rel_path])

    # Double-check git diff --check for leftover conflict markers
    check_proc = _run_git(repo_dir, ["diff", "--cached", "--check"], check=False)
    for line in (check_proc.stdout + "\n" + check_proc.stderr).splitlines():
        if "leftover conflict marker" in line.lower():
            raise RebaseError(f"git diff --cached --check rejected AI resolution: {line}")


# ---------------------------------------------------------------------------
# Core Rebase Pipeline
# ---------------------------------------------------------------------------


def list_patches(patches_dir: Path = PATCHES_DIR) -> list[Path]:
    return sorted(p for p in patches_dir.glob("*.patch") if p.is_file())


def rebase_patches(
    *,
    chromium_dir: Path,
    target_ref: str,
    target_version: str,
    patches_dir: Path = PATCHES_DIR,
    ai_fix: bool = False,
    ai_resolver: AIResolverFn | None = None,
    lock_file: Path = DEFAULT_LOCK_FILE,
    rollback_on_failure: bool = False,
    commit_author_name: str = "Moltskin Rebase Bot",
    commit_author_email: str = "rebase-bot@moltskin.local",
) -> RebaseReport:
    """Apply all Moltskin patches sequentially onto ``target_ref`` on an isolated branch."""
    t0 = time.monotonic()
    patches = list_patches(patches_dir)
    if not patches:
        raise RebaseError(f"No .patch files found in {patches_dir}")

    branch = f"moltskin-rebase-{target_version}"
    git_env = {
        "GIT_AUTHOR_NAME": commit_author_name,
        "GIT_AUTHOR_EMAIL": commit_author_email,
        "GIT_COMMITTER_NAME": commit_author_name,
        "GIT_COMMITTER_EMAIL": commit_author_email,
    }

    with rebase_lock(lock_file):
        orig_head = _run_git(chromium_dir, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()
        if orig_head == "HEAD":
            orig_head = _run_git(chromium_dir, ["rev-parse", "HEAD"]).stdout.strip()

        status = _run_git(chromium_dir, ["status", "--porcelain"]).stdout.strip()
        if status:
            raise RebaseError(f"Chromium working tree {chromium_dir} is dirty; commit or stash before rebasing")

        target_commit = _run_git(chromium_dir, ["rev-parse", f"{target_ref}^{{commit}}"]).stdout.strip()
        _run_git(chromium_dir, ["checkout", "-B", branch, target_commit])

        report = RebaseReport(
            target_version=target_version,
            target_commit=target_commit,
            branch=branch,
            total_patches=len(patches),
        )

        resolver = ai_resolver or openai_compatible_resolver
        failed = False

        for patch in patches:
            subject = _extract_patch_subject(patch)

            # 1) Try clean apply
            check_clean = _run_git(chromium_dir, ["apply", "--check", "--index", str(patch)], check=False)
            if check_clean.returncode == 0:
                _run_git(chromium_dir, ["apply", "--index", str(patch)])
                _run_git(chromium_dir, ["commit", "-m", subject], env=git_env)
                report.clean_count += 1
                report.results.append(PatchResult(patch=patch.name, status="clean"))
                continue

            # 2) Try 3-way merge
            three_way = _run_git(chromium_dir, ["apply", "--3way", "--index", str(patch)], check=False)
            unmerged = _list_unmerged_files(chromium_dir)
            if three_way.returncode == 0 and not unmerged:
                _run_git(chromium_dir, ["commit", "-m", subject], env=git_env)
                report.fuzz_count += 1
                report.results.append(PatchResult(patch=patch.name, status="fuzz", message="Merged via git --3way"))
                continue

            # 3) Conflict encountered
            conflict_files = unmerged
            if ai_fix and conflict_files:
                try:
                    patch_text = patch.read_text(encoding="utf-8", errors="replace")
                    conflicted_contents = {
                        rel: (chromium_dir / rel).read_text(encoding="utf-8", errors="replace")
                        for rel in conflict_files
                    }
                    resolved_files, summary = resolver(patch.name, patch_text, conflicted_contents)
                    apply_whitelisted_ai_resolution(chromium_dir, conflict_files, resolved_files)
                    _run_git(chromium_dir, ["commit", "-m", subject], env=git_env)
                    report.ai_fixed_count += 1
                    report.results.append(
                        PatchResult(
                            patch=patch.name,
                            status="ai_fixed",
                            conflict_files=conflict_files,
                            ai_summary=summary,
                        )
                    )
                    continue
                except Exception as exc:  # noqa: BLE001
                    _run_git(chromium_dir, ["reset", "--hard", "HEAD"], check=False)
                    report.conflict_count += 1
                    report.results.append(
                        PatchResult(
                            patch=patch.name,
                            status="conflict",
                            conflict_files=conflict_files,
                            message=f"AI fix failed: {exc}",
                        )
                    )
                    failed = True
                    break

            # Reset dirty conflict state before stopping
            err_msg = (three_way.stderr or check_clean.stderr).strip()
            _run_git(chromium_dir, ["reset", "--hard", "HEAD"], check=False)
            report.conflict_count += 1
            report.results.append(
                PatchResult(
                    patch=patch.name,
                    status="conflict",
                    conflict_files=conflict_files,
                    message=err_msg,
                )
            )
            failed = True
            break

        if failed and rollback_on_failure:
            _run_git(chromium_dir, ["checkout", orig_head], check=False)

        report.ok = not failed and report.conflict_count == 0
        report.elapsed_seconds = round(time.monotonic() - t0, 2)
        return report


# ---------------------------------------------------------------------------
# Export rebased patches & update upstream.json (never direct-push to main)
# ---------------------------------------------------------------------------


def export_rebased_patches(
    *,
    chromium_dir: Path,
    base_commit: str,
    target_version: str,
    patches_dir: Path = PATCHES_DIR,
    upstream_path: Path = UPSTREAM_JSON,
) -> list[Path]:
    """Export ``base_commit..HEAD`` from ``chromium_dir`` back to Moltskin's numbered patch files."""
    existing = list_patches(patches_dir)
    commits = _run_git(chromium_dir, ["rev-list", "--reverse", f"{base_commit}..HEAD"]).stdout.splitlines()
    commits = [c.strip() for c in commits if c.strip()]
    if len(commits) != len(existing):
        raise RebaseError(
            f"Commit count mismatch: {len(commits)} commits on rebased branch vs {len(existing)} patches in {patches_dir}"
        )

    exported: list[Path] = []
    tmp_dir = patches_dir.parent / ".exported_patches_tmp"
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    try:
        for commit_sha, target_patch in zip(commits, existing, strict=True):
            patch_out = _run_git(
                chromium_dir,
                ["format-patch", "-1", "--stdout", "--no-signature", "--zero-commit", commit_sha],
            ).stdout
            out_file = tmp_dir / target_patch.name
            out_file.write_text(patch_out, encoding="utf-8")
            exported.append(target_patch)

        for target_patch in existing:
            shutil.move(str(tmp_dir / target_patch.name), str(target_patch))
    finally:
        if tmp_dir.exists():
            shutil.rmtree(tmp_dir, ignore_errors=True)

    upstream_path.write_text(
        json.dumps({"version": target_version, "commit": base_commit}, indent=2) + "\n",
        encoding="utf-8",
    )
    return exported


def open_draft_pr(
    *,
    repo_root: Path,
    target_version: str,
    report_path: Path | None = None,
    push: bool = True,
) -> str:
    """Create ``chore/chromium-rebase-<version>`` branch, commit patches + upstream.json, and open a Draft PR."""
    pr_branch = f"chore/chromium-rebase-{target_version}"
    current_branch = _run_git(repo_root, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()
    if current_branch == "main":
        _run_git(repo_root, ["checkout", "-b", pr_branch])
    elif current_branch != pr_branch:
        _run_git(repo_root, ["checkout", "-B", pr_branch])

    _run_git(repo_root, ["add", "chromium/patches", "chromium/upstream.json"])
    _run_git(repo_root, ["commit", "-m", f"chore(chromium): rebase patches to {target_version}"])

    if not push:
        return pr_branch

    _run_git(repo_root, ["push", "-u", "origin", pr_branch])

    body_lines = [
        f"## Automated Chromium Upstream Rebase → `{target_version}`",
        "",
        "- Generated by `chromium/rebase_upstream.py`",
        "- **Draft PR**: requires human diff review & native build verification before merging to `main`.",
    ]
    if report_path and report_path.is_file():
        data = json.loads(report_path.read_text(encoding="utf-8"))
        body_lines.extend(
            [
                "",
                "### Rebase Summary",
                f"- Clean: `{data.get('clean_count', 0)}`",
                f"- 3-way merged (`fuzz`): `{data.get('fuzz_count', 0)}`",
                f"- AI-assisted fixes: `{data.get('ai_fixed_count', 0)}`",
                f"- Remaining conflicts: `{data.get('conflict_count', 0)}`",
            ]
        )

    gh = shutil.which("gh")
    if gh:
        proc = subprocess.run(
            [
                gh,
                "pr",
                "create",
                "--draft",
                "--base",
                "main",
                "--head",
                pr_branch,
                "--title",
                f"chore(chromium): rebase upstream to {target_version}",
                "--body",
                "\n".join(body_lines),
            ],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
        )
        if proc.returncode == 0:
            return proc.stdout.strip()
    return pr_branch


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="rebase_upstream.py",
        description="Check, rebase, AI-assist conflict fix, and export Moltskin Chromium patches.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_check = sub.add_parser("check", help="Compare chromium/upstream.json against official Chrome channel.")
    p_check.add_argument("--channel", default="extended", choices=["extended", "stable", "beta", "dev"])
    p_check.add_argument("--platform", default="mac_arm64")
    p_check.add_argument("--no-resolve-commit", action="store_true")
    p_check.add_argument("--json", action="store_true", dest="as_json")
    p_check.add_argument(
        "--exit-code",
        action="store_true",
        help="Exit 10 when an upgrade is available, 0 when up-to-date (useful for cron/launchd).",
    )

    p_rebase = sub.add_parser("rebase", help="Apply all patches onto a target Chromium commit on a temp branch.")
    p_rebase.add_argument("--chromium-dir", type=Path, required=True, help="Path to local Chromium src git repo.")
    p_rebase.add_argument("--target-version", required=True, help="Target Chromium version (e.g. 158.0.8127.105).")
    p_rebase.add_argument("--target-ref", default="", help="Git tag or commit in chromium-dir (defaults to target-version).")
    p_rebase.add_argument("--patches-dir", type=Path, default=PATCHES_DIR)
    p_rebase.add_argument("--ai-fix", action="store_true", help="Invoke AI resolver strictly on conflicted files.")
    p_rebase.add_argument("--rollback-on-failure", action="store_true")
    p_rebase.add_argument("--report", type=Path, default=None, help="Write JSON rebase report to this path.")

    p_export = sub.add_parser("export", help="Export rebased branch commits back to chromium/patches + upstream.json.")
    p_export.add_argument("--chromium-dir", type=Path, required=True)
    p_export.add_argument("--base-commit", required=True)
    p_export.add_argument("--target-version", required=True)
    p_export.add_argument("--patches-dir", type=Path, default=PATCHES_DIR)
    p_export.add_argument("--draft-pr", action="store_true", help="Commit on chore/chromium-rebase-<ver> & open Draft PR.")
    p_export.add_argument("--no-push", action="store_true")
    p_export.add_argument("--report", type=Path, default=None)

    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.command == "check":
            info = check_upstream(
                channel=args.channel,
                platform=args.platform,
                resolve_commit=not args.no_resolve_commit,
            )
            if args.as_json:
                print(json.dumps(info, indent=2, ensure_ascii=False))
            else:
                print(
                    f"Channel={info['channel']} current={info['current_version']} "
                    f"latest={info['latest_version']} upgrade={info['upgrade_kind']}"
                )
            if args.exit_code and info["needs_upgrade"]:
                return 10
            return 0

        if args.command == "rebase":
            report = rebase_patches(
                chromium_dir=args.chromium_dir,
                target_ref=args.target_ref or args.target_version,
                target_version=args.target_version,
                patches_dir=args.patches_dir,
                ai_fix=args.ai_fix,
                rollback_on_failure=args.rollback_on_failure,
            )
            payload = json.dumps(report.to_dict(), indent=2, ensure_ascii=False)
            if args.report:
                args.report.parent.mkdir(parents=True, exist_ok=True)
                args.report.write_text(payload + "\n", encoding="utf-8")
            print(payload)
            return 0 if report.ok else 2

        if args.command == "export":
            exported = export_rebased_patches(
                chromium_dir=args.chromium_dir,
                base_commit=args.base_commit,
                target_version=args.target_version,
                patches_dir=args.patches_dir,
            )
            print(f"Exported {len(exported)} patches and updated {UPSTREAM_JSON}")
            if args.draft_pr:
                pr_ref = open_draft_pr(
                    repo_root=REPO_ROOT,
                    target_version=args.target_version,
                    report_path=args.report,
                    push=not args.no_push,
                )
                print(f"Draft PR / branch ready: {pr_ref}")
            return 0
    except (RebaseError, ValueError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
