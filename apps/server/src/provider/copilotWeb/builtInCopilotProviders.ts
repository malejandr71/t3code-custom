// oxlint-disable effecttsgo/node-builtin-import -- Self-contained AppImage/fork bootstrapper for built-in Copilot Claude and Copilot GPT providers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as Settings from "../../serverSettings.ts";
import { expandHome } from "../chatgptWeb/browserEngine.ts";
import {
  buildCopilotClaudeCustomModels,
  buildCopilotCodexModelCatalog,
  buildWordClaudeCustomModels,
  buildWordCodexModelCatalog,
} from "./apiBridge.ts";

/**
 * Hydrates `customModels` (Opus 5.5 + Sonnet 5.5 with all verified effort options) for any
 * additional `Copilot · Claude` or `Word Copilot · Claude` account instance that points at
 * `claude-copilot-web` or `claude-word-copilot-web` without explicit customModels of its own.
 */
export function hydrateCopilotClaudeInstanceConfig(
  instance: ProviderInstanceConfig,
): ProviderInstanceConfig {
  if (instance.driver !== "claudeAgent") return instance;
  const cfg = (instance.config ?? {}) as Record<string, unknown>;
  const binaryPath = typeof cfg.binaryPath === "string" ? cfg.binaryPath.trim() : "";
  const isWord = /(?:^|[\\/])claude-word-copilot-web$/.test(binaryPath);
  const isPpt = /(?:^|[\\/])claude-copilot-web$/.test(binaryPath);
  if (!isWord && !isPpt) return instance;
  if (Array.isArray(cfg.customModels) && cfg.customModels.length > 0) return instance;
  const envList = Array.isArray(instance.environment) ? instance.environment : [];
  const homeEnv = envList.find(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      "name" in entry &&
      entry.name === "COPILOT_WEB_HOME" &&
      "value" in entry &&
      typeof entry.value === "string" &&
      entry.value.trim().length > 0,
  ) as { readonly value: string } | undefined;
  const profileDir = homeEnv
    ? NodePath.join(expandHome(homeEnv.value.trim()), "default")
    : undefined;
  return {
    ...instance,
    config: {
      ...cfg,
      customModels: isWord
        ? buildWordClaudeCustomModels()
        : buildCopilotClaudeCustomModels(profileDir),
    },
  };
}

export const COPILOT_CLAUDE_INSTANCE_ID = ProviderInstanceId.make("copilot_web_claude");
export const COPILOT_GPT_INSTANCE_ID = ProviderInstanceId.make("copilot_web_codex");
export const COPILOT_WORD_CLAUDE_INSTANCE_ID = ProviderInstanceId.make("copilot_web_word_claude");
export const COPILOT_WORD_GPT_INSTANCE_ID = ProviderInstanceId.make("copilot_web_word_codex");
const LEGACY_M365_INSTANCE_ID = ProviderInstanceId.make("m365_copilot_codex");

export const COPILOT_CLAUDE_DISPLAY_NAME = "Copilot · Claude";
export const COPILOT_GPT_DISPLAY_NAME = "Copilot · GPT";
export const COPILOT_WORD_CLAUDE_DISPLAY_NAME = "Word Copilot · Claude";
export const COPILOT_WORD_GPT_DISPLAY_NAME = "Word Copilot · GPT";

const WRAPPER_MARKER = "Managed by T3 Code Copilot Web";
const MIGRATION_MARKER_NAME = ".providers-v2-migrated";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Default PowerPoint/M365 Copilot bridge port; extra Microsoft accounts start at 18792. */
export const DEFAULT_COPILOT_BRIDGE_PORT = 18791;
export const FIRST_EXTRA_COPILOT_BRIDGE_PORT = 18792;

/**
 * Picks the next free bridge port for an additional Microsoft account so it never clobbers the
 * default 18791 account. Pair it with a dedicated `COPILOT_WEB_HOME` profile directory.
 */
export function allocateNextCopilotBridgePort(usedPorts: ReadonlySet<number>): number {
  let port = FIRST_EXTRA_COPILOT_BRIDGE_PORT;
  while (usedPorts.has(port) || port === DEFAULT_COPILOT_BRIDGE_PORT) port += 1;
  if (port > 65_535) throw new Error("No free Copilot bridge port is available.");
  return port;
}

export function renderCodexCopilotWrapper(selfInvocation: SelfInvocation): string {
  const selfCmd = shellQuote(selfInvocation.command);
  const selfEntry = selfInvocation.entrypoint ? shellQuote(selfInvocation.entrypoint) : "";
  return `#!/usr/bin/env bash
# ${WRAPPER_MARKER}: Codex CLI backed by Microsoft Copilot GPT models (M365 + PowerPoint).
# Zero Codex quota used. Completely separate from ChatGPT Web and subscription Codex.
set -euo pipefail

STATE_DIR="\${COPILOT_WEB_HOME:-$HOME/.t3/copilot-web}"
PORT="\${COPILOT_WEB_BRIDGE_PORT:-18791}"
CATALOG="$STATE_DIR/codex-models.json"
TOKEN_FILE="$STATE_DIR/bridge-token"
LOG_FILE="$STATE_DIR/bridge.log"
PID_FILE="$STATE_DIR/bridge.pid"
LOCK_FILE="$STATE_DIR/bridge.lock"

SELF_CMD=${selfCmd}
SELF_ENTRY=${selfEntry || "''"}
T3_CLI_SHIM="\${T3CODE_CLI_PATH:-$HOME/.t3/bin/t3}"
FORK_BRIDGE="\${T3CODE_FORK_DIR:-$HOME/t3code-fork}/apps/server/src/provider/copilotWeb/bridgeMain.ts"

find_node() {
  if [ -n "\${COPILOT_WEB_NODE:-}" ]; then echo "$COPILOT_WEB_NODE"; return; fi
  local candidate
  for candidate in "$(command -v node 2>/dev/null || true)" "$HOME/.local/bin/node" $(ls -d "$HOME"/.local/opt/node-v*/bin/node 2>/dev/null | sort -V -r); do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      if "$candidate" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>=24||(a===23&&b>=6)||(a===22&&b>=18)?0:1)' 2>/dev/null; then
        echo "$candidate"; return
      fi
    fi
  done
  return 1
}

run_bridge_cli() {
  if [ -x "$SELF_CMD" ]; then
    if [ -n "$SELF_ENTRY" ]; then
      if [ -f "$SELF_ENTRY" ] || [[ "$SELF_ENTRY" == *".asar/"* ]]; then
        ELECTRON_RUN_AS_NODE=1 "$SELF_CMD" "$SELF_ENTRY" __copilot-web-bridge "$@"
        return $?
      fi
    else
      ELECTRON_RUN_AS_NODE=1 "$SELF_CMD" __copilot-web-bridge "$@"
      return $?
    fi
  fi
  if [ -x "$T3_CLI_SHIM" ]; then
    "$T3_CLI_SHIM" __copilot-web-bridge "$@"
    return $?
  fi
  if [ -f "$FORK_BRIDGE" ]; then
    local node_bin
    node_bin="$(find_node)" || { echo "codex-copilot-web: Node.js 22.18+ required." >&2; exit 1; }
    "$node_bin" "$FORK_BRIDGE" "$@"
    return $?
  fi
  echo "codex-copilot-web: T3 Code Copilot bridge runtime not found. Open T3 Code once to refresh." >&2
  exit 1
}

systemd_user_available() {
  command -v systemd-run >/dev/null 2>&1 || return 1
  command -v systemctl >/dev/null 2>&1 || return 1
  local state
  state="$(systemctl --user is-system-running 2>/dev/null || true)"
  [ "$state" = "running" ] || [ "$state" = "degraded" ]
}

launch_detached_bridge() {
  local unit="copilot-web-bridge-\${PORT}.service"
  local use_electron="$1"
  shift
  if systemd_user_available; then
    systemctl --user reset-failed "$unit" 2>/dev/null || true
    local -a run_args=(
      --user
      --unit="$unit"
      --collect
      --property=KillMode=process
      --property=TimeoutStopSec=75s
      --working-directory="$STATE_DIR"
      --property="StandardOutput=append:$LOG_FILE"
      --property="StandardError=append:$LOG_FILE"
      --setenv="COPILOT_WEB_BRIDGE_TOKEN=$COPILOT_WEB_BRIDGE_TOKEN"
    )
    if [ -n "\${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
      run_args+=(--setenv="PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH")
    fi
    if [ "$use_electron" = "1" ]; then
      run_args+=(--setenv=ELECTRON_RUN_AS_NODE=1)
    fi
    if systemd-run "\${run_args[@]}" "$@" >/dev/null 2>&1; then
      BRIDGE_UNIT="$unit"
      BRIDGE_PID="$(systemctl --user show -p MainPID --value "$unit" 2>/dev/null || true)"
      return 0
    fi
  fi
  BRIDGE_UNIT=""
  if [ "$use_electron" = "1" ]; then
    ELECTRON_RUN_AS_NODE=1 setsid "$@" >> "$LOG_FILE" 2>&1 < /dev/null 9>&- &
  else
    setsid "$@" >> "$LOG_FILE" 2>&1 < /dev/null 9>&- &
  fi
  BRIDGE_PID=$!
  return 0
}

spawn_bridge_daemon() {
  if [ -x "$SELF_CMD" ]; then
    if [ -n "$SELF_ENTRY" ]; then
      if [ -f "$SELF_ENTRY" ] || [[ "$SELF_ENTRY" == *".asar/"* ]]; then
        launch_detached_bridge 1 "$SELF_CMD" "$SELF_ENTRY" __copilot-web-bridge serve --port "$PORT"
        return $?
      fi
    else
      launch_detached_bridge 1 "$SELF_CMD" __copilot-web-bridge serve --port "$PORT"
      return $?
    fi
  fi
  if [ -x "$T3_CLI_SHIM" ]; then
    launch_detached_bridge 0 "$T3_CLI_SHIM" __copilot-web-bridge serve --port "$PORT"
    return $?
  fi
  if [ -f "$FORK_BRIDGE" ]; then
    local node_bin
    node_bin="$(find_node)" || { echo "codex-copilot-web: Node.js 22.18+ required." >&2; exit 1; }
    launch_detached_bridge 0 "$node_bin" "$FORK_BRIDGE" serve --port "$PORT"
    return $?
  fi
  echo "codex-copilot-web: T3 Code Copilot bridge runtime not found." >&2
  return 1
}

find_codex() {
  if [ -n "\${COPILOT_WEB_CODEX:-}" ]; then echo "$COPILOT_WEB_CODEX"; return; fi
  local managed
  managed="$(ls -d "$HOME"/.t3/tools/codex/*/bin/codex 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$managed" ] && [ -x "$managed" ]; then echo "$managed"; return; fi
  if command -v codex >/dev/null 2>&1; then command -v codex; return; fi
  echo "codex-copilot-web: no Codex CLI found (set COPILOT_WEB_CODEX)." >&2
  exit 1
}

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
if [ ! -s "$TOKEN_FILE" ]; then
  (umask 077 && head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \\n' > "$TOKEN_FILE")
fi
COPILOT_WEB_BRIDGE_TOKEN="$(cat "$TOKEN_FILE")"
export COPILOT_WEB_BRIDGE_TOKEN

bridge_healthy() {
  curl -fsS -m 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1
}

start_bridge() {
  (
    exec 9>"$LOCK_FILE"
    flock -x 9
    bridge_healthy && exit 0
    cd "$STATE_DIR"
    BRIDGE_UNIT=""
    BRIDGE_PID=""
    spawn_bridge_daemon
    pid="$BRIDGE_PID"
    for _ in $(seq 1 80); do
      if bridge_healthy; then
        if [ -n "$BRIDGE_UNIT" ]; then
          pid="$(systemctl --user show -p MainPID --value "$BRIDGE_UNIT" 2>/dev/null || echo "$pid")"
        fi
        if [ -n "$pid" ] && [ "$pid" != "0" ] && kill -0 "$pid" 2>/dev/null; then
          echo "$pid" > "$PID_FILE"
        fi
        exit 0
      fi
      if [ -n "$BRIDGE_UNIT" ]; then
        unit_state="$(systemctl --user is-active "$BRIDGE_UNIT" 2>/dev/null || true)"
        [ "$unit_state" = "active" ] || [ "$unit_state" = "activating" ] || break
      else
        [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || break
      fi
      sleep 0.25
    done
    echo "codex-copilot-web: the bridge did not start; see $LOG_FILE" >&2
    tail -n 20 "$LOG_FILE" >&2 || true
    exit 1
  )
}

case "\${1:-}" in
  --signin)
    run_bridge_cli signin
    exit $?
    ;;
  --signin-fresh)
    run_bridge_cli signin --fresh
    exit $?
    ;;
  --logout)
    run_bridge_cli logout
    exit $?
    ;;
  --status)
    run_bridge_cli status
    exit $?
    ;;
  --bridge-start)
    bridge_healthy || start_bridge
    curl -fsS -m 3 "http://127.0.0.1:$PORT/health"; echo
    exit 0
    ;;
  --bridge-status)
    curl -fsS -m 3 "http://127.0.0.1:$PORT/health" && echo || { echo "bridge not running"; exit 1; }
    exit 0
    ;;
  --bridge-stop)
    active_reqs="$(curl -fsS -m 2 "http://127.0.0.1:$PORT/health" 2>/dev/null | sed -n 's/.*"activeRequests":\\([0-9]\\+\\).*/\\1/p' || true)"
    if [ -n "$active_reqs" ] && [ "$active_reqs" -gt 0 ] 2>/dev/null; then
      echo "codex-copilot-web: draining $active_reqs active request(s) cleanly before stopping bridge on port $PORT..." >&2
    fi
    if systemd_user_available; then
      systemctl --user stop "copilot-web-bridge-\${PORT}.service" 2>/dev/null || true
      systemctl --user reset-failed "copilot-web-bridge-\${PORT}.service" 2>/dev/null || true
    fi
    if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      kill -TERM "$(cat "$PID_FILE")" 2>/dev/null || true
    else
      listener_pid="$(ss -tlnp "sport = :$PORT" 2>/dev/null | sed -n 's/.*pid=\\([0-9]\\+\\).*/\\1/p' | head -n 1 || true)"
      if [ -n "$listener_pid" ] && ps -p "$listener_pid" -o args= 2>/dev/null | grep -Eq 'copilotWeb/bridgeMain\\.ts|__copilot-web-bridge'; then
        kill -TERM "$listener_pid" 2>/dev/null || true
      fi
    fi
    rm -f "$PID_FILE"
    exit 0
    ;;
esac

if [ ! -s "$CATALOG" ]; then
  run_bridge_cli catalog > "$CATALOG.tmp" && mv "$CATALOG.tmp" "$CATALOG"
fi

case "\${1:-}" in
  --version|-V|--help|-h|help|login|logout|completion) ;;
  *) bridge_healthy || start_bridge ;;
esac

CODEX_BIN="$(find_codex)"
exec "$CODEX_BIN" \\
  -c 'model_provider="copilot_gpt"' \\
  -c "model_providers.copilot_gpt={name=\\"Copilot GPT\\",base_url=\\"http://127.0.0.1:$PORT/v1\\",wire_api=\\"responses\\",requires_openai_auth=false,env_key=\\"COPILOT_WEB_BRIDGE_TOKEN\\",stream_idle_timeout_ms=3600000,request_max_retries=1,stream_max_retries=1}" \\
  -c "model_catalog_json=\\"$CATALOG\\"" \\
  -c 'model="m365-gpt-6.2-sol"' \\
  "$@"
`;
}

export function renderClaudeCopilotWrapper(): string {
  return `#!/usr/bin/env bash
# ${WRAPPER_MARKER}: Claude Code CLI backed by Microsoft PowerPoint Copilot Claude models.
# Completely separate from subscription Claude Code.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
CODEX_WRAPPER="$SCRIPT_DIR/codex-copilot-web"
STATE_DIR="\${COPILOT_WEB_HOME:-$HOME/.t3/copilot-web}"
PORT="\${COPILOT_WEB_BRIDGE_PORT:-18791}"
TOKEN_FILE="$STATE_DIR/bridge-token"

case "\${1:-}" in
  --signin|--signin-fresh|--logout|--status|--bridge-start|--bridge-status|--bridge-stop)
    exec "$CODEX_WRAPPER" "$@"
    ;;
esac

case "\${1:-}" in
  --version|-v|--help|-h) ;;
  *) "$CODEX_WRAPPER" --bridge-start >/dev/null ;;
esac

CLAUDE_BIN="\${COPILOT_WEB_CLAUDE:-$(command -v claude 2>/dev/null || echo "$HOME/.local/bin/claude")}"
if [ ! -x "$CLAUDE_BIN" ]; then
  echo "claude-copilot-web: Claude Code CLI not found (set COPILOT_WEB_CLAUDE)." >&2
  exit 1
fi

TOKEN="$(cat "$TOKEN_FILE")"
export ANTHROPIC_BASE_URL="http://127.0.0.1:$PORT"
export ANTHROPIC_AUTH_TOKEN="$TOKEN"
export ANTHROPIC_API_KEY="$TOKEN"
export ANTHROPIC_MODEL="\${COPILOT_WEB_CLAUDE_MODEL:-claude-opus-5.5}"
export ANTHROPIC_DEFAULT_OPUS_MODEL="\${COPILOT_WEB_OPUS_MODEL:-claude-opus-5.5}"
export ANTHROPIC_DEFAULT_SONNET_MODEL="\${COPILOT_WEB_SONNET_MODEL:-claude-sonnet-5.5}"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="\${COPILOT_WEB_HAIKU_MODEL:-claude-sonnet-5.5}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
export MAX_MCP_OUTPUT_TOKENS="\${MAX_MCP_OUTPUT_TOKENS:-25000}"
export BASH_MAX_OUTPUT_LENGTH="\${BASH_MAX_OUTPUT_LENGTH:-30000}"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW="\${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-180000}"
# Opus 5.5 xhigh/max routinely think for 2-6.5 minutes before emitting output; raise Claude Code's
# stream/API timeout above that window and cap retries so a refused/timed-out turn never loops 10x.
export API_TIMEOUT_MS="\${API_TIMEOUT_MS:-900000}"
export CLAUDE_STREAM_IDLE_TIMEOUT_MS="\${CLAUDE_STREAM_IDLE_TIMEOUT_MS:-900000}"
export CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS="\${CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS:-900000}"
export CLAUDE_CODE_MAX_RETRIES="\${CLAUDE_CODE_MAX_RETRIES:-2}"

CLAUDE_HOME="\${CLAUDE_CONFIG_DIR:-}"
if [ -n "$CLAUDE_HOME" ] && [ "$CLAUDE_HOME" != "$HOME/.claude" ]; then
  mkdir -p "$CLAUDE_HOME/skills" "$CLAUDE_HOME/plugins" 2>/dev/null || true
  for entry in "$HOME"/.claude/skills/*; do
    [ -e "$entry" ] || continue
    base="$(basename "$entry")"
    case "$base" in .*) continue ;; esac
    link="$CLAUDE_HOME/skills/$base"
    if [ ! -e "$link" ] && [ ! -L "$link" ]; then
      ln -s "$entry" "$link" || true
    fi
  done
  node_bin="$(command -v node 2>/dev/null || echo "$HOME/.local/bin/node")"
  if [ -x "$node_bin" ]; then
    if [ ! -f "$CLAUDE_HOME/settings.json" ] && [ -f "$HOME/.claude/settings.json" ]; then
      "$node_bin" -e '
        const fs = require("fs");
        try {
          const src = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          const out = {};
          if (src.enabledPlugins) out.enabledPlugins = src.enabledPlugins;
          if (src.extraKnownMarketplaces) out.extraKnownMarketplaces = src.extraKnownMarketplaces;
          if (Object.keys(out).length > 0) fs.writeFileSync(process.argv[2], JSON.stringify(out, null, 2) + "\\n");
        } catch {}
      ' "$HOME/.claude/settings.json" "$CLAUDE_HOME/settings.json" 2>/dev/null || true
    fi
    if [ -f "$HOME/.claude.json" ]; then
      "$node_bin" -e '
        const fs = require("fs");
        const crypto = require("crypto");
        try {
          const src = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          const srcMcp = src && typeof src.mcpServers === "object" && !Array.isArray(src.mcpServers) && src.mcpServers ? src.mcpServers : null;
          if (!srcMcp || Object.keys(srcMcp).length === 0) process.exit(0);
          const dstPath = process.argv[2];
          let dst;
          try {
            const raw = fs.readFileSync(dstPath, "utf8");
            dst = JSON.parse(raw);
            if (!dst || typeof dst !== "object" || Array.isArray(dst)) process.exit(0);
          } catch (err) {
            if (!err || err.code !== "ENOENT") process.exit(0);
            dst = {};
          }
          if (dst.mcpServers !== undefined && (!dst.mcpServers || typeof dst.mcpServers !== "object" || Array.isArray(dst.mcpServers))) process.exit(0);
          const dstMcp = Object.create(null);
          if (dst.mcpServers) {
            for (const [k, v] of Object.entries(dst.mcpServers)) {
              Object.defineProperty(dstMcp, k, { value: v, enumerable: true, writable: true, configurable: true });
            }
          }
          let changed = false;
          for (const [k, v] of Object.entries(srcMcp)) {
            if (!Object.prototype.hasOwnProperty.call(dstMcp, k)) {
              Object.defineProperty(dstMcp, k, { value: v, enumerable: true, writable: true, configurable: true });
              changed = true;
            }
          }
          if (changed) {
            dst.mcpServers = dstMcp;
            const tmp = dstPath + ".tmp." + process.pid + "." + crypto.randomBytes(6).toString("hex");
            fs.writeFileSync(tmp, JSON.stringify(dst, null, 2) + "\\n", { mode: 0o600, flag: "wx" });
            fs.chmodSync(tmp, 0o600);
            fs.renameSync(tmp, dstPath);
          }
        } catch {}
      ' "$HOME/.claude.json" "$CLAUDE_HOME/.claude.json" 2>/dev/null || true
    fi
  fi
fi

exec "$CLAUDE_BIN" "$@"
`;
}

export function renderCodexWordCopilotWrapper(selfInvocation: SelfInvocation): string {
  const selfCmd = shellQuote(selfInvocation.command);
  const selfEntry = selfInvocation.entrypoint ? shellQuote(selfInvocation.entrypoint) : "";
  return `#!/usr/bin/env bash
# ${WRAPPER_MARKER}: Codex CLI backed by Microsoft Word Copilot GPT models.
# Zero Codex quota used. Shares the local Copilot Web bridge on its isolated /word/v1 route.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
CODEX_WRAPPER="$SCRIPT_DIR/codex-copilot-web"
STATE_DIR="\${COPILOT_WEB_HOME:-$HOME/.t3/copilot-web}"
PORT="\${COPILOT_WEB_BRIDGE_PORT:-18791}"
CATALOG="$STATE_DIR/word-codex-models.json"
TOKEN_FILE="$STATE_DIR/bridge-token"

SELF_CMD=${selfCmd}
SELF_ENTRY=${selfEntry || "''"}
T3_CLI_SHIM="\${T3CODE_CLI_PATH:-$HOME/.t3/bin/t3}"
FORK_BRIDGE="\${T3CODE_FORK_DIR:-$HOME/t3code-fork}/apps/server/src/provider/copilotWeb/bridgeMain.ts"

find_node() {
  if [ -n "\${COPILOT_WEB_NODE:-}" ]; then echo "$COPILOT_WEB_NODE"; return; fi
  local candidate
  for candidate in "$(command -v node 2>/dev/null || true)" "$HOME/.local/bin/node" $(ls -d "$HOME"/.local/opt/node-v*/bin/node 2>/dev/null | sort -V -r); do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      if "$candidate" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>=24||(a===23&&b>=6)||(a===22&&b>=18)?0:1)' 2>/dev/null; then
        echo "$candidate"; return
      fi
    fi
  done
  return 1
}

run_bridge_cli() {
  if [ -x "$SELF_CMD" ]; then
    if [ -n "$SELF_ENTRY" ]; then
      if [ -f "$SELF_ENTRY" ] || [[ "$SELF_ENTRY" == *".asar/"* ]]; then
        ELECTRON_RUN_AS_NODE=1 "$SELF_CMD" "$SELF_ENTRY" __copilot-web-bridge "$@"
        return $?
      fi
    else
      ELECTRON_RUN_AS_NODE=1 "$SELF_CMD" __copilot-web-bridge "$@"
      return $?
    fi
  fi
  if [ -x "$T3_CLI_SHIM" ]; then
    "$T3_CLI_SHIM" __copilot-web-bridge "$@"
    return $?
  fi
  if [ -f "$FORK_BRIDGE" ]; then
    local node_bin
    node_bin="$(find_node)" || { echo "codex-word-copilot-web: Node.js 22.18+ required." >&2; exit 1; }
    "$node_bin" "$FORK_BRIDGE" "$@"
    return $?
  fi
  echo "codex-word-copilot-web: T3 Code Copilot bridge runtime not found. Open T3 Code once to refresh." >&2
  exit 1
}

find_codex() {
  if [ -n "\${COPILOT_WEB_CODEX:-}" ]; then echo "$COPILOT_WEB_CODEX"; return; fi
  local managed
  managed="$(ls -d "$HOME"/.t3/tools/codex/*/bin/codex 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$managed" ] && [ -x "$managed" ]; then echo "$managed"; return; fi
  if command -v codex >/dev/null 2>&1; then command -v codex; return; fi
  echo "codex-word-copilot-web: no Codex CLI found (set COPILOT_WEB_CODEX)." >&2
  exit 1
}

case "\${1:-}" in
  --signin|--signin-fresh|--logout|--status|--bridge-start|--bridge-status|--bridge-stop)
    exec "$CODEX_WRAPPER" "$@"
    ;;
esac

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
if [ ! -s "$CATALOG" ]; then
  run_bridge_cli word-catalog > "$CATALOG.tmp" && mv "$CATALOG.tmp" "$CATALOG"
fi

case "\${1:-}" in
  --version|-V|--help|-h|help|login|logout|completion) ;;
  *) "$CODEX_WRAPPER" --bridge-start >/dev/null ;;
esac

COPILOT_WEB_BRIDGE_TOKEN="$(cat "$TOKEN_FILE")"
export COPILOT_WEB_BRIDGE_TOKEN

CODEX_BIN="$(find_codex)"
exec "$CODEX_BIN" \\
  -c 'model_provider="word_copilot_gpt"' \\
  -c "model_providers.word_copilot_gpt={name=\\"Word Copilot GPT\\",base_url=\\"http://127.0.0.1:$PORT/word/v1\\",wire_api=\\"responses\\",requires_openai_auth=false,env_key=\\"COPILOT_WEB_BRIDGE_TOKEN\\",stream_idle_timeout_ms=3600000,request_max_retries=1,stream_max_retries=1}" \\
  -c "model_catalog_json=\\"$CATALOG\\"" \\
  -c 'model="word-gpt-6.2-sol"' \\
  "$@"
`;
}

export function renderClaudeWordCopilotWrapper(): string {
  return `#!/usr/bin/env bash
# ${WRAPPER_MARKER}: Claude Code CLI backed by Microsoft Word Copilot Claude models.
# Completely separate from subscription Claude Code and isolated on /word/v1.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
CODEX_WRAPPER="$SCRIPT_DIR/codex-copilot-web"
STATE_DIR="\${COPILOT_WEB_HOME:-$HOME/.t3/copilot-web}"
PORT="\${COPILOT_WEB_BRIDGE_PORT:-18791}"
TOKEN_FILE="$STATE_DIR/bridge-token"

case "\${1:-}" in
  --signin|--signin-fresh|--logout|--status|--bridge-start|--bridge-status|--bridge-stop)
    exec "$CODEX_WRAPPER" "$@"
    ;;
esac

case "\${1:-}" in
  --version|-v|--help|-h) ;;
  *) "$CODEX_WRAPPER" --bridge-start >/dev/null ;;
esac

CLAUDE_BIN="\${COPILOT_WEB_CLAUDE:-$(command -v claude 2>/dev/null || echo "$HOME/.local/bin/claude")}"
if [ ! -x "$CLAUDE_BIN" ]; then
  echo "claude-word-copilot-web: Claude Code CLI not found (set COPILOT_WEB_CLAUDE)." >&2
  exit 1
fi

TOKEN="$(cat "$TOKEN_FILE")"
export ANTHROPIC_BASE_URL="http://127.0.0.1:$PORT/word"
export ANTHROPIC_AUTH_TOKEN="$TOKEN"
export ANTHROPIC_API_KEY="$TOKEN"
export ANTHROPIC_MODEL="\${WORD_COPILOT_CLAUDE_MODEL:-claude-opus-5.5}"
export ANTHROPIC_DEFAULT_OPUS_MODEL="\${WORD_COPILOT_OPUS_MODEL:-claude-opus-5.5}"
export ANTHROPIC_DEFAULT_SONNET_MODEL="\${WORD_COPILOT_SONNET_MODEL:-claude-sonnet-5.5}"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="\${WORD_COPILOT_HAIKU_MODEL:-claude-sonnet-5.5}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
export MAX_MCP_OUTPUT_TOKENS="\${MAX_MCP_OUTPUT_TOKENS:-25000}"
export BASH_MAX_OUTPUT_LENGTH="\${BASH_MAX_OUTPUT_LENGTH:-30000}"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW="\${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-180000}"
export API_TIMEOUT_MS="\${API_TIMEOUT_MS:-900000}"
export CLAUDE_STREAM_IDLE_TIMEOUT_MS="\${CLAUDE_STREAM_IDLE_TIMEOUT_MS:-900000}"
export CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS="\${CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS:-900000}"
export CLAUDE_CODE_MAX_RETRIES="\${CLAUDE_CODE_MAX_RETRIES:-2}"

CLAUDE_HOME="\${CLAUDE_CONFIG_DIR:-}"
if [ -n "$CLAUDE_HOME" ] && [ "$CLAUDE_HOME" != "$HOME/.claude" ]; then
  mkdir -p "$CLAUDE_HOME/skills" "$CLAUDE_HOME/plugins" 2>/dev/null || true
  for entry in "$HOME"/.claude/skills/*; do
    [ -e "$entry" ] || continue
    base="$(basename "$entry")"
    case "$base" in .*) continue ;; esac
    link="$CLAUDE_HOME/skills/$base"
    if [ ! -e "$link" ] && [ ! -L "$link" ]; then
      ln -s "$entry" "$link" || true
    fi
  done
  node_bin="$(command -v node 2>/dev/null || echo "$HOME/.local/bin/node")"
  if [ -x "$node_bin" ]; then
    if [ ! -f "$CLAUDE_HOME/settings.json" ] && [ -f "$HOME/.claude/settings.json" ]; then
      "$node_bin" -e '
        const fs = require("fs");
        try {
          const src = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          const out = {};
          if (src.enabledPlugins) out.enabledPlugins = src.enabledPlugins;
          if (src.extraKnownMarketplaces) out.extraKnownMarketplaces = src.extraKnownMarketplaces;
          if (Object.keys(out).length > 0) fs.writeFileSync(process.argv[2], JSON.stringify(out, null, 2) + "\\n");
        } catch {}
      ' "$HOME/.claude/settings.json" "$CLAUDE_HOME/settings.json" 2>/dev/null || true
    fi
    if [ -f "$HOME/.claude.json" ]; then
      "$node_bin" -e '
        const fs = require("fs");
        const crypto = require("crypto");
        try {
          const src = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          const srcMcp = src && typeof src.mcpServers === "object" && !Array.isArray(src.mcpServers) && src.mcpServers ? src.mcpServers : null;
          if (!srcMcp || Object.keys(srcMcp).length === 0) process.exit(0);
          const dstPath = process.argv[2];
          let dst;
          try {
            const raw = fs.readFileSync(dstPath, "utf8");
            dst = JSON.parse(raw);
            if (!dst || typeof dst !== "object" || Array.isArray(dst)) process.exit(0);
          } catch (err) {
            if (!err || err.code !== "ENOENT") process.exit(0);
            dst = {};
          }
          if (dst.mcpServers !== undefined && (!dst.mcpServers || typeof dst.mcpServers !== "object" || Array.isArray(dst.mcpServers))) process.exit(0);
          const dstMcp = Object.create(null);
          if (dst.mcpServers) {
            for (const [k, v] of Object.entries(dst.mcpServers)) {
              Object.defineProperty(dstMcp, k, { value: v, enumerable: true, writable: true, configurable: true });
            }
          }
          let changed = false;
          for (const [k, v] of Object.entries(srcMcp)) {
            if (!Object.prototype.hasOwnProperty.call(dstMcp, k)) {
              Object.defineProperty(dstMcp, k, { value: v, enumerable: true, writable: true, configurable: true });
              changed = true;
            }
          }
          if (changed) {
            dst.mcpServers = dstMcp;
            const tmp = dstPath + ".tmp." + process.pid + "." + crypto.randomBytes(6).toString("hex");
            fs.writeFileSync(tmp, JSON.stringify(dst, null, 2) + "\\n", { mode: 0o600, flag: "wx" });
            fs.chmodSync(tmp, 0o600);
            fs.renameSync(tmp, dstPath);
          }
        } catch {}
      ' "$HOME/.claude.json" "$CLAUDE_HOME/.claude.json" 2>/dev/null || true
    fi
  fi
fi

exec "$CLAUDE_BIN" "$@"
`;
}

function writeManagedWrapper(targetPath: string, content: string): void {
  const dir = NodePath.dirname(targetPath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let shouldWrite = true;
  try {
    const stat = NodeFS.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      // Replace legacy symlinks pointing into a local fork checkout with self-contained wrappers.
      NodeFS.unlinkSync(targetPath);
    } else if (stat.isFile()) {
      const existing = NodeFS.readFileSync(targetPath, "utf8");
      if (existing === content || !existing.includes(WRAPPER_MARKER)) {
        shouldWrite = false;
      }
    }
  } catch {
    // Missing: write fresh.
  }
  if (shouldWrite) {
    const tmp = `${targetPath}.tmp-${NodeCrypto.randomUUID()}`;
    NodeFS.writeFileSync(tmp, content, { mode: 0o755 });
    NodeFS.chmodSync(tmp, 0o755);
    NodeFS.renameSync(tmp, targetPath);
  }
}

function writeCatalogAtomically(catalogPath: string, payload: unknown): void {
  const next = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    if (NodeFS.readFileSync(catalogPath, "utf8") === next) return;
  } catch {
    // Missing or unreadable.
  }
  const tmp = `${catalogPath}.tmp-${NodeCrypto.randomUUID()}`;
  NodeFS.writeFileSync(tmp, next, { mode: 0o600 });
  NodeFS.renameSync(tmp, catalogPath);
}

/**
 * Ensures the two clean, built-in Microsoft Copilot providers (`Copilot · Claude` for PowerPoint
 * Claude models and `Copilot · GPT` for M365 + PowerPoint GPT models) and their self-contained
 * wrapper scripts exist out of the box when running the packaged AppImage or fork checkout.
 */
export const seedBuiltInCopilotProviders = Effect.fn(
  "BuiltInCopilotProviders.seedBuiltInCopilotProviders",
)(function* () {
  if ((yield* HostProcess.Platform) === "win32") return;
  const env = yield* HostProcess.Environment;
  if (env.VITEST !== undefined || env.NODE_ENV === "test") return;

  const home = yield* HostProcess.HomeDirectory;
  const selfInvocation = yield* resolveSelfInvocation();
  const stateDir = NodePath.join(home, ".t3", "copilot-web");
  const binDir = NodePath.join(stateDir, "bin");
  const profileDir = NodePath.join(stateDir, "default");

  NodeFS.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  writeManagedWrapper(
    NodePath.join(binDir, "codex-copilot-web"),
    renderCodexCopilotWrapper(selfInvocation),
  );
  writeManagedWrapper(NodePath.join(binDir, "claude-copilot-web"), renderClaudeCopilotWrapper());
  writeManagedWrapper(
    NodePath.join(binDir, "codex-word-copilot-web"),
    renderCodexWordCopilotWrapper(selfInvocation),
  );
  writeManagedWrapper(
    NodePath.join(binDir, "claude-word-copilot-web"),
    renderClaudeWordCopilotWrapper(),
  );

  // Keep the GPT-only Codex catalogs synced in-process on every startup.
  writeCatalogAtomically(
    NodePath.join(stateDir, "codex-models.json"),
    buildCopilotCodexModelCatalog(profileDir),
  );
  writeCatalogAtomically(
    NodePath.join(stateDir, "word-codex-models.json"),
    buildWordCodexModelCatalog(),
  );

  const serverSettings = yield* Settings.ServerSettingsService;
  const current = yield* serverSettings.getSettings;

  const claudeCustomModels = buildCopilotClaudeCustomModels(profileDir);
  const existingClaude = current.providerInstances[COPILOT_CLAUDE_INSTANCE_ID];
  const existingClaudeConfig = (existingClaude?.config ?? {}) as Record<string, unknown>;
  const claudeDisplayName =
    !existingClaude?.displayName || existingClaude.displayName === "Copilot Web · Claude"
      ? COPILOT_CLAUDE_DISPLAY_NAME
      : existingClaude.displayName;
  const nextClaudeInstance: ProviderInstanceConfig = {
    ...existingClaude,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: claudeDisplayName,
    accentColor: existingClaude?.accentColor ?? "#7B61FF",
    enabled: existingClaude?.enabled ?? true,
    usageAccess: existingClaude?.usageAccess ?? "allowed",
    config: {
      ...existingClaudeConfig,
      binaryPath: "~/.t3/copilot-web/bin/claude-copilot-web",
      homePath: "~/.t3/copilot-web/claude-home",
      customModels: claudeCustomModels,
    },
  };
  if (!NodeUtil.isDeepStrictEqual(existingClaude, nextClaudeInstance)) {
    yield* serverSettings.updateProviderInstance({
      operation: "upsert",
      instanceId: COPILOT_CLAUDE_INSTANCE_ID,
      instance: nextClaudeInstance,
    });
  }

  const existingGpt = current.providerInstances[COPILOT_GPT_INSTANCE_ID];
  const existingGptConfig = (existingGpt?.config ?? {}) as Record<string, unknown>;
  const gptDisplayName =
    !existingGpt?.displayName || existingGpt.displayName === "Copilot Web · Codex"
      ? COPILOT_GPT_DISPLAY_NAME
      : existingGpt.displayName;
  const nextGptInstance: ProviderInstanceConfig = {
    ...existingGpt,
    driver: ProviderDriverKind.make("codex"),
    displayName: gptDisplayName,
    accentColor: existingGpt?.accentColor ?? "#0078D4",
    enabled: existingGpt?.enabled ?? true,
    usageAccess: existingGpt?.usageAccess ?? "allowed",
    config: {
      ...existingGptConfig,
      setupMode: "existing",
      binaryPath: "~/.t3/copilot-web/bin/codex-copilot-web",
    },
  };
  if (!NodeUtil.isDeepStrictEqual(existingGpt, nextGptInstance)) {
    yield* serverSettings.updateProviderInstance({
      operation: "upsert",
      instanceId: COPILOT_GPT_INSTANCE_ID,
      instance: nextGptInstance,
    });
  }

  const wordClaudeCustomModels = buildWordClaudeCustomModels();
  const existingWordClaude = current.providerInstances[COPILOT_WORD_CLAUDE_INSTANCE_ID];
  const existingWordClaudeConfig = (existingWordClaude?.config ?? {}) as Record<string, unknown>;
  const nextWordClaudeInstance: ProviderInstanceConfig = {
    ...existingWordClaude,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: existingWordClaude?.displayName || COPILOT_WORD_CLAUDE_DISPLAY_NAME,
    accentColor: existingWordClaude?.accentColor ?? "#2B579A",
    enabled: existingWordClaude?.enabled ?? true,
    usageAccess: existingWordClaude?.usageAccess ?? "allowed",
    config: {
      ...existingWordClaudeConfig,
      binaryPath: "~/.t3/copilot-web/bin/claude-word-copilot-web",
      homePath: "~/.t3/copilot-web/word-claude-home",
      customModels: wordClaudeCustomModels,
    },
  };
  if (!NodeUtil.isDeepStrictEqual(existingWordClaude, nextWordClaudeInstance)) {
    yield* serverSettings.updateProviderInstance({
      operation: "upsert",
      instanceId: COPILOT_WORD_CLAUDE_INSTANCE_ID,
      instance: nextWordClaudeInstance,
    });
  }

  const existingWordGpt = current.providerInstances[COPILOT_WORD_GPT_INSTANCE_ID];
  const existingWordGptConfig = (existingWordGpt?.config ?? {}) as Record<string, unknown>;
  const nextWordGptInstance: ProviderInstanceConfig = {
    ...existingWordGpt,
    driver: ProviderDriverKind.make("codex"),
    displayName: existingWordGpt?.displayName || COPILOT_WORD_GPT_DISPLAY_NAME,
    accentColor: existingWordGpt?.accentColor ?? "#185ABD",
    enabled: existingWordGpt?.enabled ?? true,
    usageAccess: existingWordGpt?.usageAccess ?? "allowed",
    config: {
      ...existingWordGptConfig,
      setupMode: "existing",
      binaryPath: "~/.t3/copilot-web/bin/codex-word-copilot-web",
    },
  };
  if (!NodeUtil.isDeepStrictEqual(existingWordGpt, nextWordGptInstance)) {
    yield* serverSettings.updateProviderInstance({
      operation: "upsert",
      instanceId: COPILOT_WORD_GPT_INSTANCE_ID,
      instance: nextWordGptInstance,
    });
  }

  // Remove the redundant M365-only Codex duplicate (M365 GPT models now live inside Copilot · GPT).
  const legacyM365 = current.providerInstances[LEGACY_M365_INSTANCE_ID];
  const legacyBinary = String(
    (legacyM365?.config as Record<string, unknown> | undefined)?.binaryPath ?? "",
  );
  if (legacyM365 && legacyBinary.includes("codex-m365-copilot")) {
    yield* serverSettings.updateProviderInstance({
      operation: "remove",
      instanceId: LEGACY_M365_INSTANCE_ID,
    });
  }

  // One-time cleanup of stale hiddenModels lists from the old mixed Copilot provider setup.
  const migrationMarker = NodePath.join(stateDir, MIGRATION_MARKER_NAME);
  if (!NodeFS.existsSync(migrationMarker)) {
    const latest = yield* serverSettings.getSettings;
    const prefs = latest.providerModelPreferences ?? {};
    const hasLegacyPrefs =
      Boolean(prefs[COPILOT_CLAUDE_INSTANCE_ID]?.hiddenModels?.length) ||
      Boolean(prefs[COPILOT_GPT_INSTANCE_ID]?.hiddenModels?.length);
    if (hasLegacyPrefs) {
      yield* serverSettings.updateSettings({
        providerModelPreferences: {
          ...prefs,
          [COPILOT_CLAUDE_INSTANCE_ID]: { hiddenModels: [], modelOrder: [] },
          [COPILOT_GPT_INSTANCE_ID]: { hiddenModels: [], modelOrder: [] },
        },
      });
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    NodeFS.writeFileSync(migrationMarker, `${nowIso}\n`, { mode: 0o600 });
  }
});
