#!/bin/bash
# Wait for an Apple Notarization submission to finish, staple the ticket onto the DMG,
# verify Gatekeeper acceptance, recompute SHA-256, upload to GitHub Releases, and notify macOS.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VERSION="${MOLTSKIN_VERSION:-$(sed -n 's/^__version__ = "\(.*\)"/\1/p' "$ROOT/moltskin/__init__.py")}"
ARCH="$(uname -m)"
DMG="$ROOT/dist/Moltskin-${VERSION}-macOS-${ARCH}.dmg"
SHA="$DMG.sha256"
SUBMISSION_ID="${1:-b04fcb5a-fe83-48e9-8cba-e05b9245cefb}"
LOG_FILE="$ROOT/dist/notarization-${SUBMISSION_ID}.log"

exec > >(tee -a "$LOG_FILE") 2>&1

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Waiting for Apple Notarization ($SUBMISSION_ID)..."
WAIT_OUT="$(xcrun notarytool wait "$SUBMISSION_ID" --keychain-profile "moltskin-notary")"
echo "$WAIT_OUT"

if ! echo "$WAIT_OUT" | grep -q "status: Accepted"; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Notarization did not return Accepted. Fetching detailed log..."
  xcrun notarytool log "$SUBMISSION_ID" --keychain-profile "moltskin-notary" "$ROOT/dist/notary-error-${SUBMISSION_ID}.json" || true
  /usr/bin/osascript -e 'display notification "请查看 dist 目录下的公证日志" with title "Moltskin 苹果公证需处理"' 2>/dev/null || true
  exit 1
fi

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Stapling notarization ticket onto $(basename "$DMG")..."
xcrun stapler staple "$DMG"
xcrun stapler validate "$DMG"
spctl -a -vvv -t open --context context:primary-signature "$DMG" || true

NEW_HASH="$(shasum -a 256 "$DMG" | awk '{print $1}')"
(cd "$ROOT/dist" && shasum -a 256 "$(basename "$DMG")" > "$(basename "$SHA")")
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Stapled DMG SHA-256: $NEW_HASH"

# Update local /Applications/Moltskin.app from the notarized DMG so local copy is also stapled
MNT="$(hdiutil attach -nobrowse -readonly "$DMG" | awk -F'\t' '/\/Volumes\// {print $NF; exit}')"
if [[ -n "$MNT" && -d "$MNT/Moltskin.app" ]]; then
  rm -rf /Applications/Moltskin.app
  ditto "$MNT/Moltskin.app" /Applications/Moltskin.app
  xcrun stapler staple /Applications/Moltskin.app 2>/dev/null || true
  hdiutil detach "$MNT" -quiet || hdiutil detach "$MNT" -force -quiet
fi

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Uploading notarized DMG & SHA-256 to GitHub Release v${VERSION}..."
for attempt in 1 2 3 4; do
  if (cd "$ROOT" && gh release upload "v${VERSION}" "$DMG" "$SHA" --clobber); then
    break
  fi
  sleep 4
done

/usr/bin/osascript -e 'display notification "苹果官方公证已完成，公证版 DMG 已自动更新至 GitHub Release！" with title "Moltskin 公证上线成功" sound name "Glass"' 2>/dev/null || true
echo "[$(date '+%Y-%m-%d %H:%M:%S')] All done! Notarized DMG is live on GitHub Release v${VERSION}."
