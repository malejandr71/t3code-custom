#!/usr/bin/env bash
set -euo pipefail

HOME_DIR="${T3CODE_REAL_HOME:-${HOME:-/home/okaab}}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUNTIME_ROOT="$HOME_DIR/.local/opt/okaab-runtimes"
MOLTSKIN_VENV="$RUNTIME_ROOT/moltskin-venv"
MOLTSKIN_DATA="$RUNTIME_ROOT/moltskin-data"

mkdir -p "$RUNTIME_ROOT" "$MOLTSKIN_DATA" "$HOME_DIR/.local/bin"

if [[ ! -x "$MOLTSKIN_VENV/bin/moltskin" ]]; then
  echo "==> Setting up Moltskin Browser Python runtime at $MOLTSKIN_VENV..."
  uv venv "$MOLTSKIN_VENV" --python 3.12
  uv pip install --python "$MOLTSKIN_VENV/bin/python" -r "$REPO_ROOT/vendor/moltskin/requirements.txt"
  uv pip install --python "$MOLTSKIN_VENV/bin/python" -e "$REPO_ROOT/vendor/moltskin" --no-deps
fi

ln -sf "$MOLTSKIN_VENV/bin/moltskin" "$HOME_DIR/.local/bin/moltskin"
ln -sf "$MOLTSKIN_VENV/bin/moltskin-browser" "$HOME_DIR/.local/bin/moltskin-browser"
ln -sf "$MOLTSKIN_VENV/bin/moltskin-mcp" "$HOME_DIR/.local/bin/moltskin-mcp"

if [[ ! -d "$MOLTSKIN_DATA/kernels" ]]; then
  echo "==> Installing Moltskin anti-detect Chromium 159 kernel into $MOLTSKIN_DATA..."
  MOLTSKIN_DATA_DIR="$MOLTSKIN_DATA" "$MOLTSKIN_VENV/bin/moltskin" install
fi

echo "Okaab Code runtimes are ready."
