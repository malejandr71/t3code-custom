#!/usr/bin/env bash
set -euo pipefail

REAL_HOME="${T3CODE_REAL_HOME:-$HOME}"
T3_BASE="${T3CODE_HOME:-$REAL_HOME/.t3}"
export PATH="$REAL_HOME/.local/bin:/snap/bin:$PATH"

echo "==> Checking google-colab-cli (`colab`)..."
if command -v colab >/dev/null 2>&1; then
  echo "    Found existing binary: $(command -v colab)"
elif command -v uv >/dev/null 2>&1; then
  echo "    Installing google-colab-cli with uv..."
  if ! uv tool install --python 3.13 google-colab-cli; then
    uv tool install google-colab-cli
  fi
elif command -v pip3 >/dev/null 2>&1; then
  echo "    Installing google-colab-cli with pip3 --user..."
  pip3 install --user google-colab-cli
elif command -v pip >/dev/null 2>&1; then
  echo "    Installing google-colab-cli with pip --user..."
  pip install --user google-colab-cli
else
  echo "ERROR: Neither uv nor pip/pip3 found. Install uv first: https://docs.astral.sh/uv/" >&2
  exit 1
fi

COLAB_BIN="$(command -v colab || echo "$REAL_HOME/.local/bin/colab")"
if [[ ! -x "$COLAB_BIN" ]]; then
  echo "ERROR: colab binary still not found at $COLAB_BIN" >&2
  exit 1
fi

PLUGIN_DIR="$T3_BASE/plugins/local/colab-cli"
SKILL_SRC="$PLUGIN_DIR/skills/colab-operator"

if [[ -d "$SKILL_SRC" ]]; then
  echo "==> Wiring colab-operator skill symlinks across agent harnesses..."
  for dest in \
    "$REAL_HOME/.gemini/config/skills/colab-operator" \
    "$REAL_HOME/.agents/skills/colab-operator" \
    "$REAL_HOME/.claude/skills/colab-operator" \
    "$REAL_HOME/.codex/skills/colab-operator"
  do
    mkdir -p "$(dirname "$dest")"
    ln -sfn "$SKILL_SRC" "$dest"
  done

  GEMINI_PLUGIN_DIR="$REAL_HOME/.gemini/config/plugins/colab-cli"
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
"$COLAB_BIN" --help | head -n 6
echo ""
echo "==> Auth check (non-interactive):"
if timeout 6 "$COLAB_BIN" --auth=adc whoami </dev/null >/dev/null 2>&1; then
  echo "    ADC credentials present (check scopes with: colab --auth=adc whoami)."
else
  echo "    Not signed in yet."
fi
echo ""
echo "To authenticate Colab CLI once:"
echo "  Option A (recommended for agents - ADC):"
echo "    gcloud auth application-default login \\"
echo "      --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory"
echo "  Option B (interactive OAuth2):"
echo "    colab sessions"
