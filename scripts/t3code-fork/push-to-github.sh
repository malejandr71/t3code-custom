#!/usr/bin/env bash
set -euo pipefail

export HOME="${T3CODE_REAL_HOME:-/home/okaab}"
GIT="/usr/bin/git"
GH="${HOME}/.local/opt/gh/bin/gh"
if [[ ! -x "$GH" ]]; then
  GH="$(command -v gh || true)"
fi
REPO_DIR="$HOME/.local/opt/t3code-src"
UPSTREAM_REPO="pingdotgg/t3code"
FORK_BRANCH="custom"

if [[ -z "$GH" ]]; then
  echo "ERROR: GitHub CLI (gh) not found." >&2
  exit 1
fi

if ! "$GH" auth status >/dev/null 2>&1; then
  echo "You are not signed in to GitHub CLI yet."
  echo "Run this once, then re-run 't3code-fork-push':"
  echo "  gh auth login"
  exit 1
fi

GH_USER="$("$GH" api user -q .login)"
FORK_FULL="${GH_USER}/t3code"
FORK_URL="https://github.com/${FORK_FULL}.git"

cd "$REPO_DIR"

if ! "$GH" repo view "$FORK_FULL" >/dev/null 2>&1; then
  echo "==> Creating GitHub fork ${FORK_FULL} from ${UPSTREAM_REPO}..."
  "$GH" repo fork "$UPSTREAM_REPO" --clone=false --remote=false
else
  echo "==> GitHub fork ${FORK_FULL} already exists."
fi

if "$GIT" remote get-url origin >/dev/null 2>&1; then
  "$GIT" remote set-url origin "$FORK_URL"
else
  "$GIT" remote add origin "$FORK_URL"
fi

echo "==> Pushing branch '${FORK_BRANCH}' to ${FORK_URL}..."
"$GIT" push -u origin "$FORK_BRANCH" --force-with-lease

echo "==> Pushing base tags..."
"$GIT" push origin --tags || true

echo ""
echo "Fork synced to: https://github.com/${FORK_FULL}/tree/${FORK_BRANCH}"
echo "From now on, running 't3code-update' will automatically rebase on upstream updates, rebuild the AppImage, and push to your fork."
