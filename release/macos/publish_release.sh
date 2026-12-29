#!/usr/bin/env bash
# End-to-end macOS release pipeline:
#   clean-tree & lint check -> build/sign/notarize DMG -> run strict 101-test native acceptance
#   against the EXACT Chromium binary inside Moltskin.app -> archive raw evidence -> GitHub Release.
#
# Usage:
#   ./release/macos/publish_release.sh [--dry-run] [--skip-build] [--prerelease]
#
# Prerequisites:
#   1. Bump __version__ in moltskin/__init__.py, align README*.md / NOTICE, commit & push to main.
#   2. Ensure compiled Moltskin Chromium matching chromium/upstream.json exists in out/Moltskin.
#   3. Ensure gh CLI is authenticated and Keychain has Developer ID + notary profile.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

DRY_RUN=0
SKIP_BUILD=0
PRERELEASE_FLAG="--prerelease"

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --stable) PRERELEASE_FLAG="" ;;
    --prerelease) PRERELEASE_FLAG="--prerelease" ;;
    *)
      echo "Unknown flag: $arg" >&2
      exit 2
      ;;
  esac
done

VERSION="$(sed -n 's/^__version__ = "\(.*\)"/\1/p' "$ROOT/moltskin/__init__.py")"
TAG="v${VERSION}"
HOST_ARCH="$(uname -m)"
RAW_ARCH="${MOLTSKIN_ARCH:-$HOST_ARCH}"
if [[ "$RAW_ARCH" == "x64" ]]; then
  ARCH="x86_64"
else
  ARCH="$RAW_ARCH"
fi
if [[ "$ARCH" == "$HOST_ARCH" ]]; then
  APP_BUNDLE="$ROOT/dist/Moltskin.app"
else
  APP_BUNDLE="$ROOT/dist/Moltskin-${ARCH}.app"
fi
DMG_PATH="$ROOT/dist/Moltskin-${VERSION}-macOS-${ARCH}.dmg"
SHA_PATH="${DMG_PATH}.sha256"
APP_CHROMIUM="$APP_BUNDLE/Contents/Resources/Moltskin Browser.app/Contents/MacOS/Chromium"
EVIDENCE_DIR="$ROOT/data/evidence-${TAG}-macos-${ARCH}"
EVIDENCE_TAR="$ROOT/data/moltskin-evidence-${TAG}-macos-${ARCH}.tar.gz"

echo "==> [1/6] Checking clean git tree & offline lint gate for ${TAG}..."
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "ERROR: Tracked files have uncommitted changes. Commit & push before releasing." >&2
  git status --short
  exit 1
fi
uv tool run ruff check --select E9,F chromium moltskin tests
uv run python -m compileall -q chromium moltskin tests

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "==> [2/6] Building, signing & notarizing ${DMG_PATH}..."
  MOLTSKIN_ARCH="$ARCH" ./release/macos/build_dmg.sh
else
  echo "==> [2/6] Skipping build_dmg.sh (--skip-build); verifying existing artifacts..."
fi

if [[ ! -f "$DMG_PATH" || ! -f "$SHA_PATH" || ! -x "$APP_CHROMIUM" ]]; then
  echo "ERROR: Expected release artifacts missing ($DMG_PATH / $APP_CHROMIUM)." >&2
  exit 1
fi

echo "==> [3/6] Assessing macOS Gatekeeper signature..."
spctl --assess --type open --context context:primary-signature -v "$DMG_PATH"

echo "==> [4/6] Running strict native acceptance directly on packaged Chromium binary..."
rm -rf "$EVIDENCE_DIR" "$EVIDENCE_TAR"
uv run python chromium/run_native_acceptance.py \
  --binary "$APP_CHROMIUM" \
  --package "$DMG_PATH" \
  --evidence-dir "$EVIDENCE_DIR" \
  --min-capabilities 31 \
  --min-tests 100 \
  --build-command "gn gen out/Moltskin && autoninja -C out/Moltskin chrome && ./release/macos/build_dmg.sh"

echo "==> [5/6] Archiving raw evidence bundle..."
tar -czf "$EVIDENCE_TAR" -C "$ROOT/data" "evidence-${TAG}-macos-${ARCH}"
ls -lh "$DMG_PATH" "$SHA_PATH" "$EVIDENCE_TAR"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "==> [6/6] Dry-run complete. Artifacts & evidence ready; skipping GitHub Release publish."
  exit 0
fi

echo "==> [6/6] Publishing GitHub Release ${TAG}..."
CHROMIUM_VER="$(uv run python -c 'import json; print(json.load(open("chromium/upstream.json"))["version"])')"
NOTES_FILE="$(mktemp "${TMPDIR:-/tmp}/moltskin-release-notes.XXXXXX.md")"
trap 'rm -f "$NOTES_FILE"' EXIT
cat > "$NOTES_FILE" <<EOF
## Moltskin ${TAG} (Chromium ${CHROMIUM_VER})

- **macOS Apple Silicon (\`${ARCH}\`) Installer**: \`$(basename "$DMG_PATH")\` (Developer ID signed, Apple notarized & stapled, \`spctl --assess\` accepted)
- **SHA-256**: \`$(awk '{print $1}' "$SHA_PATH")\`
- **Attached Raw Evidence**: \`build-manifest.json\`, \`acceptance-report.md\`, \`$(basename "$EVIDENCE_TAR")\` (contains \`junit.xml\`, \`pytest.log\`, \`build-manifest.json\`, and JSON/Markdown reports)

---

$(cat "$EVIDENCE_DIR/acceptance-report.md")
EOF

if gh release view "$TAG" >/dev/null 2>&1; then
  gh release upload "$TAG" \
    "$DMG_PATH" "$SHA_PATH" "$EVIDENCE_TAR" \
    "$EVIDENCE_DIR/build-manifest.json" "$EVIDENCE_DIR/acceptance-report.md" \
    --clobber
  gh release edit "$TAG" --notes-file "$NOTES_FILE"
else
  # shellcheck disable=SC2086
  gh release create "$TAG" \
    "$DMG_PATH" "$SHA_PATH" "$EVIDENCE_TAR" \
    "$EVIDENCE_DIR/build-manifest.json" "$EVIDENCE_DIR/acceptance-report.md" \
    $PRERELEASE_FLAG \
    --target main \
    --title "Moltskin ${TAG} (Chromium ${CHROMIUM_VER})" \
    --notes-file "$NOTES_FILE"
fi

echo "==> Verifying public download URL returns HTTP 200..."
HTTP_CODE="$(curl -fsSLI -o /dev/null -w "%{http_code}" "https://github.com/yushui2022/Moltskin-Browser/releases/download/${TAG}/$(basename "$DMG_PATH")")"
if [[ "$HTTP_CODE" != "200" ]]; then
  echo "ERROR: Expected HTTP 200 for DMG download URL, got HTTP ${HTTP_CODE}" >&2
  exit 1
fi
echo "==> Verified HTTP ${HTTP_CODE}. Release ${TAG} published & verified!"
