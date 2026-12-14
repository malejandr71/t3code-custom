#!/usr/bin/env bash
set -euo pipefail

REAL_HOME="${T3CODE_REAL_HOME:-$HOME}"
T3_BASE="${T3CODE_HOME:-$REAL_HOME/.t3}"
export PATH="$REAL_HOME/.local/bin:/snap/bin:$PATH"

echo "==> Checking Google Flow CLI (gflow)..."
if command -v gflow >/dev/null 2>&1; then
  echo "    Found existing binary: $(command -v gflow)"
elif command -v uv >/dev/null 2>&1; then
  echo "    Installing gflow-cli with uv..."
  uv tool install gflow-cli
elif command -v pip3 >/dev/null 2>&1; then
  echo "    Installing gflow-cli with pip3 --user..."
  pip3 install --user gflow-cli
elif command -v pip >/dev/null 2>&1; then
  echo "    Installing gflow-cli with pip --user..."
  pip install --user gflow-cli
else
  echo "ERROR: Neither uv nor pip/pip3 found. Install uv first: https://docs.astral.sh/uv/" >&2
  exit 1
fi

GFLOW_BIN="$(command -v gflow || echo "$REAL_HOME/.local/bin/gflow")"
if [[ ! -x "$GFLOW_BIN" ]]; then
  echo "ERROR: gflow binary still not found at $GFLOW_BIN" >&2
  exit 1
fi

"$GFLOW_BIN" telemetry off >/dev/null 2>&1 || true
"$GFLOW_BIN" config set GFLOW_CLI_BROWSER_VISIBILITY headless >/dev/null 2>&1 || true

echo "==> Ensuring Playwright Chromium browser is installed for gflow-cli..."
if command -v uv >/dev/null 2>&1; then
  uv tool run --from gflow-cli playwright install chromium || true
elif command -v playwright >/dev/null 2>&1; then
  playwright install chromium || true
fi

# On Ubuntu 24.04+ with apparmor_restrict_unprivileged_userns=1, Playwright's bundled Chromium
# needs an AppArmor userns profile so gflow's sandboxed browser launches cleanly.
if [[ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]] \
  && [[ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" == "1" ]] \
  && [[ ! -f /etc/apparmor.d/playwright-chromium ]]; then
  echo "==> Detected Ubuntu AppArmor userns restriction; configuring /etc/apparmor.d/playwright-chromium..."
  APPARMOR_TMP="$(mktemp)"
  cat >"$APPARMOR_TMP" <<'EOF'
# Lets Playwright's bundled Chromium (used by gflow-cli / Google Flow) use Chrome's sandbox on Ubuntu 24.04+.
abi <abi/4.0>,
include <tunables/global>

profile playwright-chromium /**/.cache/ms-playwright/**/{chrome,chrome-headless-shell} flags=(unconfined) {
  userns,

  include if exists <local/playwright-chromium>
}
EOF
  if [[ "$(id -u)" -eq 0 ]]; then
    install -m 0644 "$APPARMOR_TMP" /etc/apparmor.d/playwright-chromium && apparmor_parser -r /etc/apparmor.d/playwright-chromium || true
  elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    sudo install -m 0644 "$APPARMOR_TMP" /etc/apparmor.d/playwright-chromium && sudo apparmor_parser -r /etc/apparmor.d/playwright-chromium || true
  else
    echo "    Note: Run once with sudo to allow Playwright Chromium sandbox:"
    echo "      sudo install -m 0644 /dev/stdin /etc/apparmor.d/playwright-chromium <<'EOF' && sudo apparmor_parser -r /etc/apparmor.d/playwright-chromium"
  fi
  rm -f "$APPARMOR_TMP"
fi

PLUGIN_DIR="$T3_BASE/plugins/local/google-flow"
SKILL_SRC="$PLUGIN_DIR/skills/google-flow-director"

if [[ -d "$SKILL_SRC" ]]; then
  echo "==> Wiring google-flow-director skill symlinks across agent harnesses..."
  for dest in \
    "$REAL_HOME/.gemini/config/skills/google-flow-director" \
    "$REAL_HOME/.agents/skills/google-flow-director" \
    "$REAL_HOME/.claude/skills/google-flow-director" \
    "$REAL_HOME/.codex/skills/google-flow-director"
  do
    mkdir -p "$(dirname "$dest")"
    ln -sfn "$SKILL_SRC" "$dest"
  done

  GEMINI_PLUGIN_DIR="$REAL_HOME/.gemini/config/plugins/google-flow"
  mkdir -p "$GEMINI_PLUGIN_DIR"
  if [[ -f "$PLUGIN_DIR/plugin.json" && ! -f "$GEMINI_PLUGIN_DIR/plugin.json" ]]; then
    cp "$PLUGIN_DIR/plugin.json" "$GEMINI_PLUGIN_DIR/plugin.json"
  fi
  [[ -d "$PLUGIN_DIR/assets" ]] && ln -sfn "$PLUGIN_DIR/assets" "$GEMINI_PLUGIN_DIR/assets"
  [[ -d "$PLUGIN_DIR/skills" ]] && ln -sfn "$PLUGIN_DIR/skills" "$GEMINI_PLUGIN_DIR/skills"
else
  echo "==> Note: Start T3 Code once so it scaffolds $PLUGIN_DIR, then re-run this script to link skills."
fi

echo ""
echo "==> Verification:"
"$GFLOW_BIN" --version
echo ""
echo "==> Configured Google Flow profiles:"
"$GFLOW_BIN" auth list || true
echo ""
echo "To sign in a Google Flow account:"
echo "  gflow auth login --profile <name> --browser auto"
echo "Or click Sign in directly inside T3 Code → Settings → Providers → Google Flow."
