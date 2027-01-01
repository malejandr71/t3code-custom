#!/usr/bin/env bash
# Build self-contained Linux x86-64 desktop packages for Moltskin:
#   1. dist/Moltskin-<VERSION>-Linux-x64.deb     (Ubuntu 22.04/24.04 & Debian desktop installer)
#   2. dist/Moltskin-<VERSION>-Linux-x64.tar.gz  (portable zero-dependency bundle)
#   3. dist/SHA256SUMS-linux.txt                 (SHA-256 checksums)
#
# Usage:
#   ./release/linux/build_deb.sh [/path/to/chromium/out/MoltskinLocation]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VERSION="${MOLTSKIN_VERSION:-$(sed -n 's/^__version__ = "\(.*\)"/\1/p' "$ROOT/moltskin/__init__.py")}"
ARCH="$(uname -m)"
if [[ "$ARCH" != "x86_64" && "$ARCH" != "amd64" ]]; then
  echo "Unsupported Linux architecture: $ARCH (expected x86_64)" >&2
  exit 1
fi

# 1. Resolve compiled Chromium output directory
CHROMIUM_OUT="${1:-${MOLTSKIN_CHROMIUM_OUT:-}}"
if [[ -z "$CHROMIUM_OUT" ]]; then
  for cand in \
    "$HOME/moltskin-linux/checkout/src/out/MoltskinLocation" \
    "$HOME/moltskin-linux/checkout/src/out/Moltskin" \
    "$HOME/chromium-baseline/src/out/MoltskinLocation" \
    "$HOME/chromium-baseline/src/out/Moltskin"; do
    if [[ -x "$cand/chrome" ]]; then
      CHROMIUM_OUT="$cand"
      break
    fi
  done
fi
if [[ -z "$CHROMIUM_OUT" || ! -x "$CHROMIUM_OUT/chrome" ]]; then
  echo "Compiled Linux Chromium binary not found. Pass /path/to/out/MoltskinLocation as arg 1." >&2
  exit 1
fi
CHROMIUM_OUT="$(cd "$CHROMIUM_OUT" && pwd)"
echo "==> Using compiled Chromium output: $CHROMIUM_OUT"

# Probe version & capabilities before packaging
PROBE_OUT="$("$CHROMIUM_OUT/chrome" --version --moltskin-capabilities)"
CHROMIUM_VER="$(printf '%s\n' "$PROBE_OUT" | head -n 1 | grep -oE '[0-9]+(\.[0-9]+){3}' | head -n 1)"
CAPS_COUNT="$(printf '%s\n' "$PROBE_OUT" | tail -n +2 | grep -c '^moltskin-' || true)"
echo "==> Probed Chromium ${CHROMIUM_VER} with ${CAPS_COUNT} native Moltskin capabilities"
if [[ "$CAPS_COUNT" -lt 30 ]]; then
  echo "ERROR: Expected >= 30 Moltskin capabilities, got ${CAPS_COUNT}" >&2
  exit 1
fi

# 2. Ensure uv + standalone relocatable CPython 3.12 (zero system python conflict)
UV_BIN="${UV_BIN:-$(command -v uv || echo "$HOME/.local/bin/uv")}"
if [[ ! -x "$UV_BIN" ]]; then
  echo "==> Installing uv to ~/.local/bin..."
  curl -LsSf https://astral.sh/uv/install.sh | sh
  UV_BIN="$HOME/.local/bin/uv"
fi

STANDALONE_PY="${MOLTSKIN_STANDALONE_PYTHON_DIR:-}"
find_standalone_py() {
  for cand in "$HOME"/.local/share/uv/python/cpython-3.12*-linux-x86_64-*; do
    if [[ -x "$cand/bin/python3.12" ]]; then
      python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$cand"
      return 0
    fi
  done
  return 1
}
if [[ -z "$STANDALONE_PY" ]]; then
  STANDALONE_PY="$(find_standalone_py || true)"
fi
if [[ -z "$STANDALONE_PY" || ! -x "$STANDALONE_PY/bin/python3.12" ]]; then
  echo "==> Installing relocatable standalone CPython 3.12 via uv..."
  "$UV_BIN" python install 3.12
  STANDALONE_PY="$(find_standalone_py)"
fi
echo "==> Using standalone CPython: $STANDALONE_PY"

# 3. Stage unified /opt/moltskin tree
DIST_DIR="$ROOT/dist"
mkdir -p "$DIST_DIR"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/moltskin-linux-pkg.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

PAYLOAD="$WORK_DIR/moltskin"
BROWSER_DIR="$PAYLOAD/browser"
APP_DIR="$PAYLOAD/app"
PY_DIR="$PAYLOAD/python"
mkdir -p "$BROWSER_DIR" "$APP_DIR" "$PY_DIR"

echo "==> Bundling relocatable Python 3.12 + runtime dependencies..."
cp -a "$STANDALONE_PY/." "$PY_DIR/"
chmod -R u+w "$PY_DIR"
rm -f "$PY_DIR/lib/python3.12/EXTERNALLY-MANAGED"
"$UV_BIN" pip install --python "$PY_DIR/bin/python3.12" --system --break-system-packages --no-compile -r "$ROOT/requirements.txt"
ln -sf python3.12 "$PY_DIR/bin/python3"
ln -sf python3.12 "$PY_DIR/bin/python"

# Trim non-runtime stdlib & static library bloat (~60 MB saved)
rm -rf \
  "$PY_DIR/include" \
  "$PY_DIR/share" \
  "$PY_DIR/lib/pkgconfig" \
  "$PY_DIR/lib/tcl"* \
  "$PY_DIR/lib/tk"* \
  "$PY_DIR/lib/itcl"* \
  "$PY_DIR/lib/thread"* \
  "$PY_DIR/lib/libtcl"* \
  "$PY_DIR/lib/libtk"* \
  "$PY_DIR/lib/python3.12/test" \
  "$PY_DIR/lib/python3.12/idlelib" \
  "$PY_DIR/lib/python3.12/tkinter" \
  "$PY_DIR/lib/python3.12/turtledemo" \
  "$PY_DIR/lib/python3.12/ensurepip" \
  "$PY_DIR/lib/python3.12/config-"* \
  "$PY_DIR/lib/python3.12/site-packages/pip"* \
  "$PY_DIR/lib/python3.12/site-packages/setuptools"*
find "$PY_DIR" -name '*.a' -delete
find "$PY_DIR" -name '__pycache__' -type d -prune -exec rm -rf {} +
find "$PY_DIR" -name '*.pyc' -delete

echo "==> Copying Moltskin application code..."
rsync -a --exclude '__pycache__' --exclude '*.pyc' "$ROOT/moltskin" "$APP_DIR/"
rsync -a --exclude '__pycache__' --exclude '*.pyc' --exclude 'patches' "$ROOT/chromium" "$APP_DIR/"
rsync -a --exclude '__pycache__' --exclude '*.pyc' "$ROOT/platforms" "$APP_DIR/"
rsync -a --exclude '__pycache__' --exclude '*.pyc' "$ROOT/skills" "$APP_DIR/"
[[ -f "$APP_DIR/skills/moltskin-browser/SKILL.md" ]] || { echo "ERROR: Missing skills/moltskin-browser/SKILL.md in deb staging" >&2; exit 1; }
rsync -a --exclude '__pycache__' --exclude '*.pyc' "$ROOT/web" "$APP_DIR/"
python3 "$ROOT/scripts/verify_panel_assets.py" "$APP_DIR/web"
cp "$ROOT/run.py" "$ROOT/LICENSE" "$ROOT/NOTICE" "$APP_DIR/"

echo "==> Staging Linux Chromium ${CHROMIUM_VER} runtime files..."
# Copy only runtime files needed by Chromium (excluding build obj/, gen/, thin archives)
for f in \
  chrome \
  chrome_crashpad_handler \
  chrome-wrapper \
  chrome_100_percent.pak \
  chrome_200_percent.pak \
  resources.pak \
  icudtl.dat \
  v8_context_snapshot.bin \
  snapshot_blob.bin \
  vk_swiftshader_icd.json \
  xdg-mime \
  xdg-settings; do
  if [[ -e "$CHROMIUM_OUT/$f" ]]; then
    cp -a "$CHROMIUM_OUT/$f" "$BROWSER_DIR/"
  fi
done
# Copy shared libraries (*.so, *.so.*)
for so in "$CHROMIUM_OUT"/lib*.so*; do
  if [[ -e "$so" ]]; then
    cp -a "$so" "$BROWSER_DIR/"
  fi
done
# Copy runtime subdirectories
for d in locales MEIPreload IwaKeyDistribution hyphen-data resources; do
  if [[ -d "$CHROMIUM_OUT/$d" ]]; then
    cp -a "$CHROMIUM_OUT/$d" "$BROWSER_DIR/"
  fi
done
# Strip unneeded symbols from large binaries if strip is installed
if command -v strip >/dev/null 2>&1; then
  strip --strip-unneeded "$BROWSER_DIR/chrome" 2>/dev/null || true
  [[ -f "$BROWSER_DIR/chrome_crashpad_handler" ]] && strip --strip-unneeded "$BROWSER_DIR/chrome_crashpad_handler" 2>/dev/null || true
fi
chmod 0755 "$BROWSER_DIR/chrome"

# Unified launcher entrypoint usable both in /opt/moltskin and in portable tarball
cat > "$PAYLOAD/moltskin" <<'LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail
SELF_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
export MOLTSKIN_CHROMIUM_BINARY="${MOLTSKIN_CHROMIUM_BINARY:-$SELF_DIR/browser/chrome}"
export MOLTSKIN_DATA_DIR="${MOLTSKIN_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/Moltskin}"
export PYTHONHOME="$SELF_DIR/python"
export LD_LIBRARY_PATH="$SELF_DIR/python/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$SELF_DIR/python/bin/python3" "$SELF_DIR/app/chromium/open_panel.py" "$@"
LAUNCHER
chmod 0755 "$PAYLOAD/moltskin"

# 4. Build Debian/Ubuntu desktop package (.deb)
echo "==> Assembling Debian/Ubuntu .deb package..."
DEB_ROOT="$WORK_DIR/deb-root"
mkdir -p \
  "$DEB_ROOT/DEBIAN" \
  "$DEB_ROOT/opt/moltskin" \
  "$DEB_ROOT/usr/bin" \
  "$DEB_ROOT/usr/share/applications" \
  "$DEB_ROOT/usr/share/icons/hicolor/256x256/apps" \
  "$DEB_ROOT/usr/share/icons/hicolor/512x512/apps" \
  "$DEB_ROOT/etc/apparmor.d"

cp -a "$PAYLOAD/." "$DEB_ROOT/opt/moltskin/"
ln -s /opt/moltskin/moltskin "$DEB_ROOT/usr/bin/moltskin"

# App icons (PNG from web/logo-panel.png)
ICON_SRC="$ROOT/web/logo-panel.png"
[[ -f "$ICON_SRC" ]] || ICON_SRC="$ROOT/web/logo.png"
cp "$ICON_SRC" "$DEB_ROOT/usr/share/icons/hicolor/512x512/apps/moltskin.png"
cp "$ICON_SRC" "$DEB_ROOT/usr/share/icons/hicolor/256x256/apps/moltskin.png"

cat > "$DEB_ROOT/usr/share/applications/moltskin.desktop" <<'DESKTOP'
[Desktop Entry]
Version=1.0
Type=Application
Name=Moltskin
GenericName=Anti-Detect Fingerprint Browser
Comment=Open-source isolated multi-account fingerprint browser & AI Agent workspace
Exec=/usr/bin/moltskin %U
Icon=moltskin
Terminal=false
Categories=Network;WebBrowser;Development;
StartupNotify=true
StartupWMClass=moltskin
DESKTOP

# Ubuntu 24.04 AppArmor userns profile so Chromium sandbox works out of the box
cat > "$DEB_ROOT/etc/apparmor.d/moltskin" <<'APPARMOR'
# Allows Moltskin Chromium to create unprivileged user namespaces for its sandbox on Ubuntu 24.04+.
abi <abi/4.0>,
include <tunables/global>

profile moltskin /opt/moltskin/browser/chrome flags=(unconfined) {
  userns,

  include if exists <local/moltskin>
}
APPARMOR

INSTALLED_KB="$(du -sk "$DEB_ROOT/opt/moltskin" | awk '{print $1}')"
cat > "$DEB_ROOT/DEBIAN/control" <<CONTROL
Package: moltskin
Version: ${VERSION}
Section: web
Priority: optional
Architecture: amd64
Installed-Size: ${INSTALLED_KB}
Maintainer: Moltskin Team <maintainers@moltskin.org>
Homepage: https://github.com/yushui2022/Moltskin-Browser
Depends: libasound2t64 | libasound2, libatk-bridge2.0-0t64 | libatk-bridge2.0-0, libatk1.0-0t64 | libatk1.0-0, libatspi2.0-0t64 | libatspi2.0-0, libc6, libcairo2, libcups2t64 | libcups2, libdbus-1-3, libexpat1, libgbm1, libgcc-s1, libglib2.0-0t64 | libglib2.0-0, libnspr4, libnss3, libpango-1.0-0, libudev1, libx11-6, libxcb1, libxcomposite1, libxdamage1, libxext6, libxfixes3, libxkbcommon0, libxrandr2
Recommends: apparmor, libsecret-tools, xdg-utils, fonts-noto-cjk
Description: Moltskin anti-detect fingerprint browser (Chromium ${CHROMIUM_VER})
 Self-contained desktop workspace and patched Chromium ${CHROMIUM_VER} kernel for
 isolated multi-account browsing and AI Agent automation.
CONTROL

cat > "$DEB_ROOT/DEBIAN/conffiles" <<'CONFFILES'
/etc/apparmor.d/moltskin
CONFFILES

cat > "$DEB_ROOT/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -e
if command -v apparmor_parser >/dev/null 2>&1 && [ -f /etc/apparmor.d/moltskin ]; then
  apparmor_parser -r -T -W /etc/apparmor.d/moltskin >/dev/null 2>&1 || true
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi
exit 0
POSTINST
chmod 0755 "$DEB_ROOT/DEBIAN/postinst"

cat > "$DEB_ROOT/DEBIAN/postrm" <<'POSTRM'
#!/bin/sh
set -e
if [ "$1" = "purge" ] || [ "$1" = "remove" ]; then
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications >/dev/null 2>&1 || true
  fi
fi
exit 0
POSTRM
chmod 0755 "$DEB_ROOT/DEBIAN/postrm"

DEB_OUT="$DIST_DIR/Moltskin-${VERSION}-Linux-x64.deb"
rm -f "$DEB_OUT"
fakeroot dpkg-deb --build -Zxz "$DEB_ROOT" "$DEB_OUT"

# 5. Build portable tar.gz bundle
echo "==> Assembling portable .tar.gz bundle..."
PORTABLE_NAME="Moltskin-${VERSION}-Linux-x64"
TAR_STAGE="$WORK_DIR/tar-stage/$PORTABLE_NAME"
mkdir -p "$TAR_STAGE"
cp -a "$PAYLOAD/." "$TAR_STAGE/"
TAR_OUT="$DIST_DIR/${PORTABLE_NAME}.tar.gz"
rm -f "$TAR_OUT"
tar -C "$WORK_DIR/tar-stage" -czf "$TAR_OUT" "$PORTABLE_NAME"

# 6. Emit SHA-256 checksums
(
  cd "$DIST_DIR"
  sha256sum "$(basename "$DEB_OUT")" "$(basename "$TAR_OUT")" | tee SHA256SUMS-linux.txt
)
echo "==> Done!"
ls -lh "$DEB_OUT" "$TAR_OUT" "$DIST_DIR/SHA256SUMS-linux.txt"
