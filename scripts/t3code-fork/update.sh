#!/usr/bin/env bash
set -euo pipefail

export HOME="${T3CODE_REAL_HOME:-/home/okaab}"
GIT="/usr/bin/git"
REPO_DIR="$HOME/.local/opt/t3code-src"
OPT_DIR="$HOME/.local/opt/t3code"
APPIMAGE_LIVE="$OPT_DIR/T3-Code-x86_64.AppImage"
UPSTREAM_REPO="pingdotgg/t3code"
FORK_BRANCH="custom"

MODE="release"
TARGET_TAG=""
DO_PUSH=1
DO_RELEASE=1
FORK_REPO="${T3CODE_FORK_REPO:-malejandr71/t3code-custom}"
KEEP_RELEASES="${T3CODE_KEEP_RELEASES:-5}"
FORCE_INSTALL_DEPS=0
IF_NEEDED=0

usage() {
  cat <<'EOF'
Usage: t3code-update [options]

Keeps your custom T3 Code fork applied on top of upstream updates.

Options:
  --check          Check for newer upstream releases without modifying anything
  --if-needed      Only rebase, rebuild, and repack if a newer official release exists
  --tag <tag>      Rebase custom patches onto a specific upstream git tag (e.g. v0.1.14)
  --main           Rebase custom patches onto latest upstream/main
  --rebuild        Skip git fetch/rebase; just rebuild web+server and repack AppImage
  --continue       Resume after resolving a git rebase conflict, then build & install
  --install-deps   Force running dependency install before building
  --no-push        Do not push updated custom branch to origin remote
  --no-release     Do not publish the build as a GitHub release on the fork
  -h, --help       Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) MODE="check"; shift ;;
    --if-needed) IF_NEEDED=1; shift ;;
    --tag) MODE="tag"; TARGET_TAG="${2:-}"; shift 2 ;;
    --main) MODE="main"; shift ;;
    --rebuild) MODE="rebuild"; shift ;;
    --continue) MODE="continue"; shift ;;
    --install-deps) FORCE_INSTALL_DEPS=1; shift ;;
    --no-push) DO_PUSH=0; shift ;;
    --no-release) DO_RELEASE=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

cd "$REPO_DIR"

latest_release_info() {
  curl -fsSL --max-time 15 "https://api.github.com/repos/${UPSTREAM_REPO}/releases/latest" | node -e '
    const d = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const asset = (d.assets || []).find((a) => a.name === "T3-Code-x86_64.AppImage");
    console.log(JSON.stringify({
      tag: d.tag_name || "",
      version: (d.tag_name || "").replace(/^v/, ""),
      appimageUrl: asset ? asset.browser_download_url : "",
    }));
  '
}

release_info_for_tag() {
  local tag="$1"
  curl -fsSL --max-time 15 "https://api.github.com/repos/${UPSTREAM_REPO}/releases/tags/${tag}" 2>/dev/null | node -e '
    const raw = require("node:fs").readFileSync(0, "utf8");
    if (!raw.trim()) { console.log("{}"); process.exit(0); }
    const d = JSON.parse(raw);
    const asset = (d.assets || []).find((a) => a.name === "T3-Code-x86_64.AppImage");
    console.log(JSON.stringify({
      tag: d.tag_name || "",
      version: (d.tag_name || "").replace(/^v/, ""),
      appimageUrl: asset ? asset.browser_download_url : "",
    }));
  ' || echo "{}"
}

current_base_commit() {
  "$GIT" rev-parse --verify --quiet "refs/tags/base-upstream^{commit}" 2>/dev/null \
    || "$GIT" merge-base "$FORK_BRANCH" upstream/main 2>/dev/null \
    || true
}

current_base_tag() {
  local base_sha
  base_sha="$(current_base_commit)"
  if [[ -z "$base_sha" ]]; then
    return 0
  fi
  "$GIT" tag --points-at "$base_sha" 2>/dev/null | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1 || true
}

if [[ "$MODE" == "check" ]]; then
  echo "Fetching upstream metadata..."
  "$GIT" -c http.version=HTTP/1.1 fetch --depth=1 upstream main --no-tags --quiet || true
  INFO="$(latest_release_info)"
  LATEST_TAG="$(echo "$INFO" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).tag)')"
  CUR_BASE="$(current_base_commit)"
  CUR_TAG="$(current_base_tag)"
  CUR_CUSTOM_COUNT="$("$GIT" rev-list --count "${CUR_BASE:-base-upstream}..${FORK_BRANCH}" 2>/dev/null || echo "?")"
  echo "Fork branch:     $FORK_BRANCH ($CUR_CUSTOM_COUNT custom commits)"
  echo "Current base:    ${CUR_TAG:-${CUR_BASE:0:9}}"
  echo "Latest release:  ${LATEST_TAG:-unknown}"
  echo "Upstream main:   $("$GIT" log -n 1 --oneline upstream/main 2>/dev/null || echo unknown)"
  if [[ -n "$LATEST_TAG" && "$LATEST_TAG" != "$CUR_TAG" ]]; then
    echo "-> New release available! Run 't3code-update' to update and reapply all custom patches."
  else
    echo "-> You are already on the latest stable release (${LATEST_TAG:-${CUR_BASE:0:9}})."
  fi
  exit 0
fi

BASE_APPIMAGE=""
LOCK_BEFORE="$("$GIT" rev-parse HEAD:pnpm-lock.yaml 2>/dev/null || true)"

if [[ "$MODE" == "continue" ]]; then
  if [[ -d .git/rebase-merge || -d .git/rebase-apply ]]; then
    echo "==> Continuing git rebase..."
    GIT_EDITOR=true "$GIT" rebase --continue
  else
    echo "No rebase in progress; proceeding directly to build & repack."
  fi
elif [[ "$MODE" != "rebuild" ]]; then
  CURRENT_BRANCH="$("$GIT" rev-parse --abbrev-ref HEAD)"
  if [[ "$CURRENT_BRANCH" != "$FORK_BRANCH" ]]; then
    echo "==> Switching to branch $FORK_BRANCH..."
    "$GIT" checkout "$FORK_BRANCH"
  fi

  TARGET_REF=""
  APPIMAGE_URL=""
  TARGET_VERSION=""

  if [[ "$MODE" == "release" ]]; then
    echo "==> Checking latest official release of ${UPSTREAM_REPO}..."
    INFO="$(latest_release_info)"
    TARGET_TAG="$(echo "$INFO" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).tag)')"
    TARGET_VERSION="$(echo "$INFO" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).version)')"
    APPIMAGE_URL="$(echo "$INFO" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).appimageUrl)')"
    if [[ -z "$TARGET_TAG" ]]; then
      echo "ERROR: Could not fetch latest release tag from GitHub." >&2
      exit 1
    fi
    if ! "$GIT" rev-parse --verify --quiet "refs/tags/${TARGET_TAG}^{commit}" >/dev/null; then
      echo "==> Fetching tag $TARGET_TAG from upstream..."
      "$GIT" -c http.version=HTTP/1.1 fetch --depth=1 upstream --no-tags "refs/tags/${TARGET_TAG}:refs/tags/${TARGET_TAG}" --force
    fi
    TARGET_REF="refs/tags/${TARGET_TAG}"
  elif [[ "$MODE" == "tag" ]]; then
    if [[ -z "$TARGET_TAG" ]]; then
      echo "ERROR: --tag requires a tag name (e.g. v0.1.14)." >&2
      exit 1
    fi
    if ! "$GIT" rev-parse --verify --quiet "refs/tags/${TARGET_TAG}^{commit}" >/dev/null; then
      echo "==> Fetching tag $TARGET_TAG from upstream..."
      "$GIT" -c http.version=HTTP/1.1 fetch --depth=1 upstream --no-tags "refs/tags/${TARGET_TAG}:refs/tags/${TARGET_TAG}" --force
    fi
    TARGET_REF="refs/tags/${TARGET_TAG}"
    INFO="$(release_info_for_tag "$TARGET_TAG")"
    TARGET_VERSION="$(echo "$INFO" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).version || "")')"
    APPIMAGE_URL="$(echo "$INFO" | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0,"utf8")).appimageUrl || "")')"
  elif [[ "$MODE" == "main" ]]; then
    echo "==> Fetching upstream/main..."
    "$GIT" -c http.version=HTTP/1.1 fetch --depth=1 upstream main --no-tags
    TARGET_REF="upstream/main"
  fi

  if [[ -n "$APPIMAGE_URL" && -n "$TARGET_VERSION" ]]; then
    CANDIDATE_BAK="$OPT_DIR/T3-Code-${TARGET_VERSION}-original.AppImage.bak"
    if [[ ! -f "$CANDIDATE_BAK" ]]; then
      echo "==> Downloading official base AppImage for ${TARGET_TAG}..."
      mkdir -p "$OPT_DIR"
      curl -fL --progress-bar "$APPIMAGE_URL" -o "${CANDIDATE_BAK}.tmp"
      chmod 0755 "${CANDIDATE_BAK}.tmp"
      mv -f "${CANDIDATE_BAK}.tmp" "$CANDIDATE_BAK"
    else
      echo "==> Official base AppImage already cached: $CANDIDATE_BAK"
    fi
    BASE_APPIMAGE="$CANDIDATE_BAK"
  fi

  TARGET_SHA="$("$GIT" rev-parse "${TARGET_REF}^{commit}")"
  OLD_BASE="$(current_base_commit)"
  MERGE_BASE="$("$GIT" merge-base "$FORK_BRANCH" "$TARGET_SHA" 2>/dev/null || true)"
  if [[ "$MERGE_BASE" == "$TARGET_SHA" || "$OLD_BASE" == "$TARGET_SHA" ]]; then
    echo "==> Branch '$FORK_BRANCH' is already rebased on top of $TARGET_REF ($TARGET_SHA)."
    if [[ "$IF_NEEDED" == "1" ]]; then
      echo "==> Already up to date; nothing to rebuild."
      exit 0
    fi
  else
    echo "==> Rebasing '$FORK_BRANCH' onto $TARGET_REF ($TARGET_SHA)..."
    REBASE_OK=0
    if [[ -n "$OLD_BASE" ]] && "$GIT" merge-base --is-ancestor "$OLD_BASE" "$FORK_BRANCH" 2>/dev/null; then
      if "$GIT" rebase --autostash --onto "$TARGET_SHA" "$OLD_BASE" "$FORK_BRANCH"; then
        REBASE_OK=1
      fi
    elif "$GIT" rebase --autostash "$TARGET_SHA"; then
      REBASE_OK=1
    fi
    if [[ "$REBASE_OK" != "1" ]]; then
      echo ""
      echo "!!! Rebase hit a conflict while applying your custom patches onto $TARGET_REF." >&2
      echo "Resolve the conflicted file(s), run 'git add <file>', then run:" >&2
      echo "  t3code-update --continue" >&2
      echo "Or cancel and go back to your previous state with:" >&2
      echo "  cd $REPO_DIR && git rebase --abort" >&2
      exit 2
    fi
    "$GIT" tag -f "base-upstream" "$TARGET_SHA" >/dev/null 2>&1 || true
    if [[ -n "$TARGET_TAG" ]]; then
      "$GIT" tag -f "base-${TARGET_TAG}" "$TARGET_SHA" >/dev/null 2>&1 || true
    fi
  fi
fi

LOCK_AFTER="$("$GIT" rev-parse HEAD:pnpm-lock.yaml 2>/dev/null || true)"
if [[ "$FORCE_INSTALL_DEPS" == "1" || ( -n "$LOCK_BEFORE" && "$LOCK_BEFORE" != "$LOCK_AFTER" ) ]]; then
  echo "==> Lockfile changed; installing dependencies..."
  pnpm install --filter . --filter ./scripts --filter t3... --filter @t3tools/web... \
    --network-concurrency 2 --fetch-timeout 300000 --config.fetch-retries=15 --prefer-offline \
    || ./node_modules/.bin/vp install
fi

echo "==> Refreshing shared T3 commands..."
python3 "$REPO_DIR/scripts/t3code-fork/import-commands.py"

echo "==> Building @t3tools/web..."
./node_modules/.bin/vp run --filter @t3tools/web build

echo "==> Packing apps/server..."
(
  cd "$REPO_DIR/apps/server"
  ../../node_modules/.bin/vp pack
  rm -rf dist/client
  cp -a ../web/dist dist/client
)

echo "==> Repacking AppImage..."
REPACK_ARGS=(--out "${APPIMAGE_LIVE}.new")
if [[ -n "$BASE_APPIMAGE" ]]; then
  REPACK_ARGS+=(--base "$BASE_APPIMAGE")
fi
node "$REPO_DIR/scripts/t3code-fork/repack-appimage.mjs" "${REPACK_ARGS[@]}"

# Keep the build being replaced as a one-step rollback (hard link: no extra disk space).
if [[ -f "$APPIMAGE_LIVE" ]]; then
  ln -f "$APPIMAGE_LIVE" "$OPT_DIR/T3-Code-x86_64.AppImage.prev"
fi
mv -f "${APPIMAGE_LIVE}.new" "$APPIMAGE_LIVE"
echo "==> Installed updated custom T3 Code AppImage: $APPIMAGE_LIVE"

if [[ "$DO_PUSH" == "1" ]] && "$GIT" remote get-url origin >/dev/null 2>&1; then
  echo "==> Pushing updated '$FORK_BRANCH' branch and base-upstream tag to origin..."
  "$GIT" -c http.version=HTTP/1.1 push origin "$FORK_BRANCH" --force-with-lease || echo "Warning: push to origin failed (check 'gh auth status')."
  "$GIT" -c http.version=HTTP/1.1 push origin refs/tags/base-upstream --force || true
fi

FORK_TOOLS="$REPO_DIR/scripts/t3code-fork"

echo "==> Installing t3code-doctor and syncing t3code-update."
for pair in "doctor.sh:t3code-doctor" "update.sh:t3code-update"; do
  src="$FORK_TOOLS/${pair%%:*}"; dst="$HOME/.local/bin/${pair##*:}"
  if [[ -f "$src" ]] && ! cmp -s "$src" "$dst"; then
    # Copy then rename: this script may be the file being replaced, and bash reads it lazily.
    cp "$src" "$dst.tmp.$$" && chmod 0755 "$dst.tmp.$$" && mv -f "$dst.tmp.$$" "$dst"
  fi
done

echo "==> Checking provider runtimes outside the AppImage (t3code-doctor --fix)."
bash "$FORK_TOOLS/doctor.sh" --fix || echo "Warning: some provider runtimes still need attention (see above)."

publish_release() {
  local ver sha tag tmp bundle notes remote_sha
  ver="$(node -p 'require("./apps/desktop/package.json").version')"
  sha="$("$GIT" rev-parse --short=10 HEAD)"
  tag="custom-v${ver}-${sha}"
  remote_sha="$("$GIT" -c http.version=HTTP/1.1 ls-remote origin "refs/heads/$FORK_BRANCH" 2>/dev/null | cut -f1)"
  if [[ "$remote_sha" != "$("$GIT" rev-parse HEAD)" ]]; then
    echo "Warning: origin/$FORK_BRANCH is not at HEAD; not publishing a release for unpushed code."
    return 0
  fi
  if [[ -n "$("$GIT" status --porcelain --untracked-files=no)" ]]; then
    echo "Warning: uncommitted changes are built into this AppImage but not into the release source; commit them first."
    return 0
  fi
  if gh release view "$tag" -R "$FORK_REPO" >/dev/null 2>&1; then
    echo "==> Release $tag already published."
    return 0
  fi
  tmp="$(mktemp -d)"
  bundle="$tmp/t3code-providers-${ver}-${sha}.tar.gz"
  "$GIT" archive --format=tar.gz --prefix=t3code-providers/ -o "$bundle" HEAD scripts/t3code-fork
  (cd "$tmp" && sha256sum "$APPIMAGE_LIVE" "$bundle" | sed "s#  .*/#  #" > SHA256SUMS)
  notes="Custom T3 Code ${ver} built from \`${sha}\` on branch \`${FORK_BRANCH}\` (upstream base: $(current_base_tag || true)).

Restore on a new or wiped machine:
1. \`mkdir -p ~/.local/opt/t3code && curl -fL -o ~/.local/opt/t3code/T3-Code-x86_64.AppImage https://github.com/${FORK_REPO}/releases/download/${tag}/T3-Code-x86_64.AppImage && chmod +x ~/.local/opt/t3code/T3-Code-x86_64.AppImage\`
2. \`git clone -b ${FORK_BRANCH} https://github.com/${FORK_REPO} ~/.local/opt/t3code-src\`
3. \`~/.local/opt/t3code-src/scripts/t3code-fork/doctor.sh --fix\` restores AGX, gemini_webapi PR387, botguard, Playwright Chrome, provider launchers and systemd units.

Accounts, cookies and tokens are not included: sign in again in each provider."
  echo "==> Publishing release $tag to $FORK_REPO."
  gh release create "$tag" -R "$FORK_REPO" --target "$("$GIT" rev-parse HEAD)" \
    --title "T3 Code custom ${ver} (${sha})" --notes "$notes" --latest \
    "$APPIMAGE_LIVE" "$bundle" "$tmp/SHA256SUMS" || { rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
  gh release list -R "$FORK_REPO" -L 100 --json tagName -q '.[].tagName' 2>/dev/null \
    | grep '^custom-v' | tail -n +"$((KEEP_RELEASES + 1))" \
    | while read -r old; do gh release delete "$old" -R "$FORK_REPO" --cleanup-tag -y >/dev/null && echo "    pruned old release $old"; done
}

if [[ "$DO_RELEASE" == "1" && "$DO_PUSH" == "1" ]] && command -v gh >/dev/null 2>&1; then
  publish_release || echo "Warning: publishing the release failed (check 'gh auth status')."
fi

echo ""
echo "All done! Restart T3 Code to run your updated custom build."
