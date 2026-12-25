#!/usr/bin/env bash
# t3code-doctor: checks every runtime the custom T3 Code providers need outside the AppImage
# (AGX gateways, gemini_webapi PR387, botguard, Playwright Chrome, provider launchers, systemd
# units) and, with --fix, restores what is missing from the fork repos and vendored snapshots.
# It never creates, copies or prints accounts, cookies, tokens or browser profiles.
set -uo pipefail

FIX=0
case "${1:-}" in
  --fix) FIX=1 ;;
  ""|--check) ;;
  -h|--help) echo "Usage: t3code-doctor [--check|--fix]"; exit 0 ;;
  *) echo "Unknown option: $1" >&2; exit 2 ;;
esac

export HOME="${T3CODE_REAL_HOME:-$HOME}"
export PATH="$HOME/.local/opt/node/bin:$HOME/.local/opt/gh/bin:$HOME/.local/bin:$PATH"
SELF_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
if [[ -n "${T3CODE_FORK_DIR:-}" ]]; then FORK="$T3CODE_FORK_DIR"
elif [[ -d "$SELF_DIR/copilot-web" ]]; then FORK="$SELF_DIR"
else FORK="$HOME/.local/opt/t3code-src/scripts/t3code-fork"; fi

FORK_REPO="${T3CODE_FORK_REPO:-malejandr71/t3code-custom}"
APPIMAGE="$HOME/.local/opt/t3code/T3-Code-x86_64.AppImage"
AGX="$HOME/.local/opt/agx"
AGX_REPO="https://github.com/malejandr71/agx.git"
AGX_UPSTREAM="https://github.com/xsser/agx"
AGX_BRANCH="custom"
UNITS="$HOME/.config/systemd/user"
PW_BROWSERS="$HOME/.cache/ms-playwright"
# playwright-core release that downloads botguard's Chrome (chromium-1260 = Chrome for Testing 161.0.8219.4).
BOTGUARD_PLAYWRIGHT_VERSION="${BOTGUARD_PLAYWRIGHT_VERSION:-1.66.1}"
PR387_SLOTS="${PR387_SLOTS:-6 7 8 9}"
PR387_CONF="$FORK/agx/systemd/agx-gateway@.service.d/pr387.conf"
MISSING=0; RESTORED=0; RELOAD=0

ok()      { printf '  OK       %s\n' "$*"; }
note()    { printf '  NOTE     %s\n' "$*"; }
section() { printf '\n== %s ==\n' "$*"; }

# check <label> <test command> [restore command]
check() {
  local label="$1" test="$2" fix="${3:-}"
  if eval "$test" >/dev/null 2>&1; then ok "$label"; return 0; fi
  printf '  MISSING  %s\n' "$label"
  if [[ -z "$fix" ]]; then
    printf '           no automatic restore (see notes below)\n'
  elif [[ "$FIX" == 1 ]]; then
    if eval "$fix" && eval "$test" >/dev/null 2>&1; then
      printf '  RESTORED %s\n' "$label"; RESTORED=$((RESTORED + 1)); return 0
    fi
    printf '  FAILED   %s\n' "$label"
  else
    printf '           run t3code-doctor --fix to restore\n'
  fi
  MISSING=$((MISSING + 1)); return 1
}

# drift <installed file> <repo copy>: report, never overwrite, a working file that differs from the repo.
drift() {
  if [[ -e "$1" && -e "$2" ]] && ! cmp -s "$1" "$2"; then note "differs from repo: $1  (diff -u '$2' '$1')"; fi
  return 0
}

restore_agx_repo() {
  if [[ -d "$AGX" ]]; then note "$AGX exists but is not a git checkout; leaving it alone"; return 1; fi
  git clone -q -b "$AGX_BRANCH" "$AGX_REPO" "$AGX" \
    && git -C "$AGX" remote rename origin fork \
    && git -C "$AGX" remote add origin "$AGX_UPSTREAM"
}

restore_pr387_venv() {
  local v="$AGX/webapi-venv-pr387" vend="$AGX/vendor/gemini-webapi-pr387" sp
  [[ -f "$vend/gemini_webapi-installed-snapshot.tgz" ]] || return 1
  [[ -x "$v/bin/python" ]] || python3 -m venv "$v" || return 1
  "$v/bin/pip" install -q -r "$vend/requirements.lock.txt" || return 1
  sp="$("$v/bin/python" -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')" || return 1
  rm -rf "$sp"/gemini_webapi "$sp"/gemini_webapi-*.dist-info
  tar -C "$sp" -xzf "$vend/gemini_webapi-installed-snapshot.tgz"
}

restore_appimage() {
  local tmp="$APPIMAGE.download.$$"
  mkdir -p "$(dirname "$APPIMAGE")" \
    && curl -fL --progress-bar -o "$tmp" "https://github.com/$FORK_REPO/releases/latest/download/T3-Code-x86_64.AppImage" \
    && chmod 0755 "$tmp" && mv -f "$tmp" "$APPIMAGE" || { rm -f "$tmp"; return 1; }
}

botguard_chrome() {
  local f="$UNITS/agx-gateway@${PR387_SLOTS%% *}.service.d/pr387.conf"
  [[ -f "$f" ]] || f="$PR387_CONF"
  sed -n 's/^Environment=GEMINI_BOTGUARD_CHROME=//p' "$f" 2>/dev/null | head -n 1
}

# unit <name> <repo copy>
unit() {
  check "systemd unit $1" "[[ -f '$UNITS/$1' ]]" "install -D -m 0644 '$2' '$UNITS/$1' && RELOAD=1"
  drift "$UNITS/$1" "$2"
}

MODE=check; [[ "$FIX" == 1 ]] && MODE=fix
echo "t3code-doctor ($MODE mode), fork tools: $FORK"
[[ -d "$FORK/copilot-web" ]] || { echo "Fork tools not found at $FORK (clone $FORK_REPO, branch custom)."; exit 1; }

section "T3 Code app"
check "AppImage $APPIMAGE" "[[ -x '$APPIMAGE' ]]" "restore_appimage"
if [[ -f "$(dirname "$APPIMAGE")/T3-Code-x86_64.AppImage.prev" ]]; then ok "rollback build T3-Code-x86_64.AppImage.prev"
else note "no rollback build yet (t3code-update keeps the previous build as .prev)"; fi

section "AGX (Gemini Web gateways)"
check "agx checkout $AGX" "[[ -d '$AGX/.git' ]]" "restore_agx_repo"
check "agx cli" "[[ -f '$AGX/src/agx_cli.py' ]]"
check "run_gateway_slot.py" "[[ -f '$AGX/google-provider/run_gateway_slot.py' ]]" "install -D -m 0755 '$FORK/agx/run_gateway_slot.py' '$AGX/google-provider/run_gateway_slot.py'"
drift "$AGX/google-provider/run_gateway_slot.py" "$FORK/agx/run_gateway_slot.py"
check "refresh_sessions.py" "[[ -f '$AGX/google-provider/refresh_sessions.py' ]]" "install -D -m 0755 '$FORK/agx/refresh_sessions.py' '$AGX/google-provider/refresh_sessions.py'"
check "agx_router.py" "[[ -f '$AGX/google-provider/agx_router.py' ]]"
check "accounts.json (your accounts; never restored)" "[[ -f '$AGX/google-provider/accounts.json' ]]"
check "webapi-venv (gemini_webapi 2.1.1)" "'$AGX/webapi-venv/bin/python' -c 'import gemini_webapi'" "bash '$AGX/scripts/install-webapi-backend.sh'"
check "webapi-venv-pr387 (gemini_webapi PR387 + local patches)" "'$AGX/webapi-venv-pr387/bin/python' -c 'import gemini_webapi'" "restore_pr387_venv"
check "botguard node_modules" "[[ -f '$AGX/botguard-node/node_modules/playwright-core/package.json' ]]" "(cd '$AGX/botguard-node' && npm ci --no-audit --no-fund --silent)"
CHROME="$(botguard_chrome)"
if [[ -n "$CHROME" ]]; then
  check "botguard Chrome $CHROME" "[[ -x '$CHROME' ]]" "PLAYWRIGHT_BROWSERS_PATH='$PW_BROWSERS' npx -y 'playwright-core@$BOTGUARD_PLAYWRIGHT_VERSION' install chromium"
else
  note "no GEMINI_BOTGUARD_CHROME found in pr387.conf"
fi
for s in $PR387_SLOTS; do
  check "gateway slot $s drop-in pr387.conf" "[[ -f '$UNITS/agx-gateway@$s.service.d/pr387.conf' ]]" "install -D -m 0644 '$PR387_CONF' '$UNITS/agx-gateway@$s.service.d/pr387.conf' && RELOAD=1"
  drift "$UNITS/agx-gateway@$s.service.d/pr387.conf" "$PR387_CONF"
done
unit agx-gateway@.service "$FORK/agx/systemd/agx-gateway@.service"
unit agx-google-gateways.service "$FORK/agx/systemd/agx-google-gateways.service"
unit agx-router.service "$FORK/agx/agx-router.service"
unit agx-session-refresh.service "$FORK/agx/systemd/agx-session-refresh.service"
unit agx-session-refresh.timer "$FORK/agx/systemd/agx-session-refresh.timer"

section "Copilot Web / ChatGPT Web launchers"
for f in claude-copilot-web codex-copilot-web claude-word-copilot-web codex-word-copilot-web; do
  check "copilot-web/bin/$f" "[[ -x '$HOME/.t3/copilot-web/bin/$f' ]]" "install -D -m 0755 '$FORK/copilot-web/$f' '$HOME/.t3/copilot-web/bin/$f'"
  drift "$HOME/.t3/copilot-web/bin/$f" "$FORK/copilot-web/$f"
done
check "copilot-web/bin/codex-m365-copilot" "[[ -x '$HOME/.t3/copilot-web/bin/codex-m365-copilot' ]]" "mkdir -p '$HOME/.t3/copilot-web/bin' && ln -sfn '$FORK/copilot-web/codex-m365-copilot' '$HOME/.t3/copilot-web/bin/codex-m365-copilot'"
check "chatgpt-web/bin/codex-chatgpt-web" "[[ -x '$HOME/.t3/chatgpt-web/bin/codex-chatgpt-web' ]]" "mkdir -p '$HOME/.t3/chatgpt-web/bin' && ln -sfn '$FORK/chatgpt-web/codex-chatgpt-web' '$HOME/.t3/chatgpt-web/bin/codex-chatgpt-web'"

section "Google Flow / Gemini Vision"
check "google-flow plugin (gflow_acp.py)" "[[ -f '$HOME/.t3/plugins/local/google-flow/scripts/gflow_acp.py' ]]"
drift "$HOME/.t3/plugins/local/google-flow/scripts/gflow_acp.py" "$FORK/gflow_acp.py"
check "gflow cli" "[[ -x '$HOME/.local/bin/gflow' ]]"
check "gflow-vision venv" "[[ -x '$HOME/.local/opt/gflow-vision/.venv/bin/python' ]]"
check "gflow-vision vision_gateway.py" "[[ -f '$HOME/.local/opt/gflow-vision/vision_gateway.py' ]]" "install -D -m 0644 '$FORK/gemini-vision/vision_gateway.py' '$HOME/.local/opt/gflow-vision/vision_gateway.py'"
drift "$HOME/.local/opt/gflow-vision/vision_gateway.py" "$FORK/gemini-vision/vision_gateway.py"
unit gemini-vision-gateway.service "$FORK/gemini-vision/gemini-vision-gateway.service"
unit gflow-serve.service "$FORK/systemd/gflow-serve.service"

section "ZCode / browser bridge / self-update"
check "t3-zcode-acp" "[[ -x '$HOME/.local/bin/t3-zcode-acp' ]]"
check "zcode runtime" "[[ -f '$HOME/.local/opt/zcode-runtime/node_modules/zcode-app-cli/vendor/zcode.cjs' ]]"
check "t3-browser-use bridge launcher" "[[ -x '$HOME/.t3/plugins/local/t3-browser-use/scripts/launch-browser-bridge' ]]"
unit t3-browser-bridge.service "$FORK/systemd/t3-browser-bridge.service"
unit t3code-fork-update.service "$FORK/systemd/t3code-fork-update.service"
unit t3code-fork-update.timer "$FORK/systemd/t3code-fork-update.timer"

if [[ "$RELOAD" == 1 ]]; then
  systemctl --user daemon-reload && note "restored units are installed but not enabled: systemctl --user enable --now <unit>"
fi

section "Summary"
echo "  missing: $MISSING, restored: $RESTORED"
if [[ "$MISSING" -gt 0 ]]; then
  cat <<'EOF'
  Notes for items without an automatic restore:
  - agx cli / agx_router.py: git -C ~/.local/opt/agx checkout custom -- .  (or re-clone malejandr71/agx, branch custom)
  - accounts.json: copy accounts.template.json, then sign in: python3 ~/.local/opt/agx/google-provider/agx_acp.py --sign-in
  - google-flow plugin: start T3 Code once (it re-provisions the plugin), or run install-google-flow.sh from the fork tools
  - gflow cli: reinstall gflow-cli with uv tool;  gflow-vision venv: recreate ~/.local/opt/gflow-vision/.venv
  - zcode: reinstall zcode-app-cli into ~/.local/opt/zcode-runtime
EOF
fi
echo "  Accounts, cookies and tokens are never restored here: sign in again in each provider."
[[ "$MISSING" -eq 0 ]]
