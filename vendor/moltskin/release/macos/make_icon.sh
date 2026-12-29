#!/bin/bash
# Brand a macOS Chromium-derived .app bundle with custom icon, display name, and bundle ID.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APP="${1:?usage: make_icon.sh /path/to/App.app [icon.png] [App Name] [bundle.id]}"
LOGO="${2:-$ROOT/web/logo-browser.png}"
APP_NAME="${3:-Moltskin Browser}"
BUNDLE_ID="${4:-org.moltskin.browser}"

if [[ ! -f "$LOGO" ]]; then
  LOGO="$ROOT/web/logo.png"
fi

python3 - "$ROOT" "$APP" "$LOGO" "$APP_NAME" "$BUNDLE_ID" <<'PY'
import sys
from pathlib import Path

root, app, logo, app_name, bundle_id = sys.argv[1:6]
sys.path.insert(0, root)
from chromium.macos_bundle import brand_app_bundle

brand_app_bundle(
    Path(app),
    app_name=app_name,
    bundle_id=bundle_id,
    icon_png=Path(logo),
)
print(f"Branded bundle: {app} ({app_name} · {bundle_id})")
PY
