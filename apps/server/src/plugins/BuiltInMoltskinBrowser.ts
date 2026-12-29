// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Plain async installer outside any Effect runtime: writes the bundled Moltskin Browser plugin files and stamps the app MCP store record.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  loadAppMcpStore,
  saveAppMcpStore,
  type T3AppMcpServerRecord,
} from "@t3tools/shared/appMcpServers";

export const BUILT_IN_MOLTSKIN_PLUGIN_ID = "moltskin-browser";
export const BUILT_IN_MOLTSKIN_MCP_ID = "app:moltskin-browser";

const MOLTSKIN_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none">
  <rect width="128" height="128" rx="28" fill="#0F141A"/>
  <circle cx="64" cy="64" r="40" stroke="#F59E0B" stroke-width="6"/>
  <ellipse cx="64" cy="64" rx="20" ry="40" stroke="#FBBF24" stroke-width="5"/>
  <line x1="24" y1="64" x2="104" y2="64" stroke="#F59E0B" stroke-width="5"/>
  <circle cx="94" cy="34" r="10" fill="#10B981"/>
</svg>
`;

const PLUGIN_MANIFEST = {
  name: BUILT_IN_MOLTSKIN_PLUGIN_ID,
  version: "1.0.20",
  description:
    "Okaab Anti-Detect Fingerprint Browser (Moltskin Chromium 159) - isolated profiles, coherent OS/Canvas/WebGL/WebRTC fingerprints, proxy bridge, vault, schedules, social suite, and 72+ MCP browser automation tools across all providers.",
  author: {
    name: "Okaab Code / Moltskin Browser",
  },
  homepage: "https://github.com/yushui2022/Moltskin-Browser",
  skills: "./skills/",
  mcpServers: "./.mcp.json",
  interface: {
    displayName: "Okaab Anti-Detect Browser (Moltskin)",
    shortDescription:
      "متصفح عُقاب المضاد للكشف - بروفايلات معزولة، بصمة حقيقية، بروكسيات، خزنة، وأكثر من 72 أداة MCP لكل المزودين.",
    longDescription:
      "Full Moltskin Anti-Detect Chromium 159 browser engine wired directly into Okaab Code as an embedded Arabic/English workspace and an App-level stdio MCP server accessible from every provider (Antigravity, Claude Code, Codex, ChatGPT Web, Gemini Web, Copilot Web, Cursor, OpenCode, ZCode, Kiro, Pi).",
    category: "Browser & Automation",
    developerName: "Okaab Code / Moltskin",
    brandColor: "#F59E0B",
    logo: "./assets/icon.svg",
    composerIcon: "./assets/icon.svg",
    websiteURL: "https://github.com/yushui2022/Moltskin-Browser",
    capabilities: [
      "Create, launch, stop, and isolate anti-detect Chromium 159 profiles with coherent fingerprints",
      "Assign HTTP/SOCKS5 proxies, verify exit IPs, manage cookies, extensions, vault, and TOTP",
      "Drive pages cleanly via CDP/Playwright tools: navigate, snapshot, click, fill, screenshot, network capture",
      "Run scheduled tasks, multi-window sync/broadcast, warmup, and social publishing workflows",
      "Available automatically across every configured Okaab Code provider via MCP",
    ],
    defaultPrompt: [
      "أنشئ بروفايل متصفح جديد مضاد للكشف ببصمة ويندوز وافتحه وصوّر الشاشة",
      "اعرض قائمة البروفايلات والبروكسيات النشطة في متصفح عُقاب",
      "شغّل اختبار كشف البصمة على البروفايل الحالي واعرض النتيجة",
    ],
  },
};

const LAUNCH_MOLTSKIN_MCP_SH = `#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
export MOLTSKIN_PORT="\${OKAAB_MOLTSKIN_PORT:-\${MOLTSKIN_PORT:-18765}}"
if [[ -z "\${MOLTSKIN_DATA_DIR:-}" ]]; then
  if [[ -d "$HOME/.local/opt/okaab-runtimes/moltskin-data/kernels" ]]; then
    export MOLTSKIN_DATA_DIR="$HOME/.local/opt/okaab-runtimes/moltskin-data"
  else
    export MOLTSKIN_DATA_DIR="$HOME/.t3/okaab/moltskin-data"
  fi
fi
export MOLTSKIN_MANAGER_URL="\${MOLTSKIN_MANAGER_URL:-http://127.0.0.1:\${MOLTSKIN_PORT}}"
export MOLTSKIN_AUTO_START=1

for bin in \
  "$HOME/.local/opt/okaab-runtimes/moltskin-venv/bin/moltskin-mcp" \
  "/run/media/okaab/Storage/Okaab Code/vendor/moltskin/.venv/bin/moltskin-mcp" \
  "$(command -v moltskin-mcp 2>/dev/null || true)"; do
  if [[ -n "$bin" && -x "$bin" ]]; then
    exec "$bin" "$@"
  fi
done

echo "moltskin-mcp binary not found. Run: uv venv ~/.local/opt/okaab-runtimes/moltskin-venv && uv pip install -e vendor/moltskin" >&2
exit 1
`;

const MOLTSKIN_SKILL_MD = `---
name: moltskin-browser
description: Control the built-in Okaab Anti-Detect Fingerprint Browser (Moltskin Chromium 159) - create/launch isolated profiles, manage proxies/cookies/vault/extensions/schedules, and automate web pages via 72+ MCP tools across all Okaab Code providers.
---

# Okaab Anti-Detect Browser (Moltskin)

Use the \`moltskin-browser\` MCP server tools whenever the user asks to automate websites with anti-detect fingerprint isolation, manage multi-account browser profiles, attach proxies, read/write cookies, fetch TOTP codes, capture network JSON, or run scheduled browser workflows.

## Key Tool Groups
- **Profiles**: \`list_profiles\`, \`create_profile\`, \`get_profile\`, \`update_profile\`, \`launch_profile\`, \`stop_profile\`, \`profile_status\`, \`reset_fingerprint\`, \`verify_profile\`, \`run_self_test\`
- **Pages & Automation**: \`list_pages\`, \`new_page\`, \`navigate_page\`, \`snapshot_page\`, \`click_page\`, \`fill_page\`, \`press_key\`, \`scroll_page\`, \`hover_page\`, \`wait_for_page\`, \`screenshot_page\`, \`evaluate_page\`, \`capture_network_json\`, \`run_browser_steps\`
- **Proxies, Cookies, Vault & Schedules**: \`list_proxies\`, \`create_proxy\`, \`check_proxy\`, \`assign_profile_proxy\`, \`get_cookies\`, \`set_cookies\`, \`copy_cookies\`, \`get_profile_totp\`, \`list_extensions\`, \`set_profile_extensions\`, \`list_schedules\`, \`create_schedule\`, \`run_schedule\`
- **Multi-Window & Social Suite**: \`arrange_windows\`, \`broadcast_windows\`, \`warmup_profile\`, \`schedule_social_post\`, \`fanout_social_post\`

## Rules
1. Always prefer \`snapshot_page\` before clicking/filling so element refs stay accurate.
2. Never claim a profile is running without confirming via \`launch_profile\` or \`profile_status\`.
3. Respect user privacy and never log vault secrets in plain chat unless requested.
`;

const ensuredByBaseDir = new Map<string, Promise<void>>();

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function writeIfChanged(filePath: string, content: string, mode?: number): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  let existing: string | null = null;
  try {
    existing = await NodeFSP.readFile(filePath, "utf8");
  } catch {
    existing = null;
  }
  if (existing !== content) {
    await NodeFSP.writeFile(filePath, content, "utf8");
  }
  if (mode !== undefined) {
    await NodeFSP.chmod(filePath, mode).catch(() => {});
  }
}

async function ensureMcpRegistered(
  baseDir: string,
  pluginRoot: string,
  launcherPath: string,
): Promise<void> {
  const store = await loadAppMcpStore(baseDir);
  const now = new Date().toISOString();
  const servers = [...store.servers];
  const existingIdx = servers.findIndex(
    (s) =>
      s.id === BUILT_IN_MOLTSKIN_MCP_ID || s.name.toLowerCase() === BUILT_IN_MOLTSKIN_PLUGIN_ID,
  );

  if (existingIdx === -1) {
    const newRecord: T3AppMcpServerRecord = {
      id: BUILT_IN_MOLTSKIN_MCP_ID,
      name: BUILT_IN_MOLTSKIN_PLUGIN_ID,
      transport: "stdio",
      authType: "none",
      command: launcherPath,
      args: [],
      cwd: pluginRoot,
      timeoutMs: 120_000,
      origin: "t3-custom",
      originDetail: "Built-in Okaab Anti-Detect Browser (Moltskin)",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };
    servers.push(newRecord);
    await saveAppMcpStore(baseDir, { ...store, version: 1, servers });
    return;
  }

  const existing = servers[existingIdx]!;
  if (!existing.command || !(await pathExists(existing.command))) {
    servers[existingIdx] = {
      ...existing,
      command: launcherPath,
      cwd: pluginRoot,
      updatedAt: now,
    };
    await saveAppMcpStore(baseDir, { ...store, version: 1, servers });
  }
}

async function ensurePluginsStateEnabled(baseDir: string): Promise<void> {
  const statePath = NodePath.join(baseDir, "userdata", "plugins-state.json");
  await NodeFSP.mkdir(NodePath.dirname(statePath), { recursive: true });
  let parsed: Record<string, unknown> = {};
  try {
    const raw = await NodeFSP.readFile(statePath, "utf8");
    const json = JSON.parse(raw);
    if (json && typeof json === "object" && !Array.isArray(json)) {
      parsed = json as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }

  const enabledById =
    parsed.enabledById &&
    typeof parsed.enabledById === "object" &&
    !Array.isArray(parsed.enabledById)
      ? { ...(parsed.enabledById as Record<string, unknown>) }
      : {};
  const mcpEnabledById =
    parsed.mcpEnabledById &&
    typeof parsed.mcpEnabledById === "object" &&
    !Array.isArray(parsed.mcpEnabledById)
      ? { ...(parsed.mcpEnabledById as Record<string, unknown>) }
      : {};

  let changed = false;
  if (enabledById[BUILT_IN_MOLTSKIN_PLUGIN_ID] === undefined) {
    enabledById[BUILT_IN_MOLTSKIN_PLUGIN_ID] = true;
    changed = true;
  }
  if (mcpEnabledById[BUILT_IN_MOLTSKIN_MCP_ID] === undefined) {
    mcpEnabledById[BUILT_IN_MOLTSKIN_MCP_ID] = true;
    changed = true;
  }
  if (!changed) return;

  await NodeFSP.writeFile(
    statePath,
    `${JSON.stringify(
      {
        ...parsed,
        enabledById,
        skillEnabledById:
          parsed.skillEnabledById && typeof parsed.skillEnabledById === "object"
            ? parsed.skillEnabledById
            : {},
        mcpEnabledById,
        customMcpServers: Array.isArray(parsed.customMcpServers) ? parsed.customMcpServers : [],
        customPaths: Array.isArray(parsed.customPaths) ? parsed.customPaths : [],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

async function installBuiltInMoltskinBrowser(baseDir: string): Promise<void> {
  const pluginRoot = NodePath.join(baseDir, "plugins", "local", BUILT_IN_MOLTSKIN_PLUGIN_ID);
  const launcherPath = NodePath.join(pluginRoot, "scripts", "launch-moltskin-mcp");
  const manifestText = `${JSON.stringify(PLUGIN_MANIFEST, null, 2)}\n`;
  const mcpJsonText = `${JSON.stringify(
    {
      mcpServers: {
        [BUILT_IN_MOLTSKIN_PLUGIN_ID]: {
          command: launcherPath,
          args: [],
        },
      },
    },
    null,
    2,
  )}\n`;

  await Promise.all([
    writeIfChanged(NodePath.join(pluginRoot, "plugin.json"), manifestText),
    writeIfChanged(NodePath.join(pluginRoot, ".codex-plugin", "plugin.json"), manifestText),
    writeIfChanged(NodePath.join(pluginRoot, ".mcp.json"), mcpJsonText),
    writeIfChanged(NodePath.join(pluginRoot, "assets", "icon.svg"), MOLTSKIN_ICON_SVG),
    writeIfChanged(
      NodePath.join(pluginRoot, "skills", "moltskin-browser", "SKILL.md"),
      MOLTSKIN_SKILL_MD,
    ),
    writeIfChanged(launcherPath, LAUNCH_MOLTSKIN_MCP_SH, 0o755),
  ]);

  await ensureMcpRegistered(baseDir, pluginRoot, launcherPath);
  await ensurePluginsStateEnabled(baseDir);
}

export function ensureBuiltInMoltskinBrowserInstalled(baseDir: string): Promise<void> {
  const existing = ensuredByBaseDir.get(baseDir);
  if (existing) return existing;

  const task = installBuiltInMoltskinBrowser(baseDir).catch((err) => {
    ensuredByBaseDir.delete(baseDir);
    throw err;
  });
  ensuredByBaseDir.set(baseDir, task);
  return task;
}
