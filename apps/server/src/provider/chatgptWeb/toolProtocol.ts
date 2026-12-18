// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Pure ACP protocol prompt and parser helpers running outside the Effect runtime.
/* oxlint-disable t3code/no-global-process-runtime -- Standalone ACP worker process outside the Effect runtime. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface DiscoveredSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly plugin?: string;
  readonly scope?: string;
}

export interface DiscoveredPluginSummary {
  readonly name: string;
  readonly scope: string;
  readonly description: string;
  readonly mcpServers: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<{ readonly name: string; readonly path: string }>;
  readonly skillCount: number;
}

export interface PluginsAndSkillsIndex {
  readonly pluginCount: number;
  readonly skillCount: number;
  readonly plugins: ReadonlyArray<DiscoveredPluginSummary>;
  readonly skills: ReadonlyArray<DiscoveredSkillSummary>;
}

export interface ParsedToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface ParsedAssistantTurnOutput {
  readonly visibleText: string;
  readonly thoughtText: string;
  readonly toolCalls: ReadonlyArray<ParsedToolCall>;
  readonly malformedToolCallCount: number;
}

export interface McpServerSummary {
  readonly name: string;
  readonly transport: "acp" | "http" | "stdio" | "sse";
}

const INDEX_CACHE_TTL_MS = 5 * 60_000;
let pluginsIndexCache:
  | { readonly cachedAt: number; readonly cwd: string; readonly index: PluginsAndSkillsIndex }
  | undefined;

export function invalidatePluginsSkillsCache(): void {
  pluginsIndexCache = undefined;
}

function parseSkillMd(
  skillFile: string,
  fallbackName: string,
): { name: string; description: string } {
  try {
    const content = NodeFS.readFileSync(skillFile, "utf8").slice(0, 1_800);
    const descMatch = content.match(/^description:\s*(.+)$/m);
    const nameMatch = content.match(/^name:\s*(.+)$/m);
    return {
      name: (nameMatch?.[1] ?? fallbackName).trim().replace(/^["']|["']$/g, ""),
      description: (descMatch?.[1] ?? "")
        .trim()
        .replace(/^["']|["']$/g, "")
        .slice(0, 180),
    };
  } catch {
    return { name: fallbackName, description: "" };
  }
}

function walkSkillFiles(dirPath: string, depth = 0, out: string[] = []): string[] {
  if (depth > 5 || !NodeFS.existsSync(dirPath)) return out;
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = NodePath.join(dirPath, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      walkSkillFiles(full, depth + 1, out);
    } else if (entry.name === "SKILL.md") {
      out.push(full);
    }
  }
  return out;
}

export function discoverAllPluginsAndSkills(cwd = ""): PluginsAndSkillsIndex {
  const resolvedCwd = cwd ? NodePath.resolve(cwd) : "";
  const now = Date.now();
  if (
    pluginsIndexCache &&
    pluginsIndexCache.cwd === resolvedCwd &&
    now - pluginsIndexCache.cachedAt < INDEX_CACHE_TTL_MS
  ) {
    return pluginsIndexCache.index;
  }

  const plugins: DiscoveredPluginSummary[] = [];
  const allSkills: DiscoveredSkillSummary[] = [];
  const seenSkillPaths = new Set<string>();
  const homeDir = NodeOS.homedir();

  const recordSkillFile = (
    skillFile: string,
    plugin: string,
    scope: string,
  ): DiscoveredSkillSummary | null => {
    const resolved = NodePath.resolve(skillFile);
    if (seenSkillPaths.has(resolved)) return null;
    seenSkillPaths.add(resolved);
    const meta = parseSkillMd(resolved, NodePath.basename(NodePath.dirname(resolved)));
    const rec: DiscoveredSkillSummary = {
      name: meta.name,
      description: meta.description,
      path: resolved,
      plugin,
      scope,
    };
    allSkills.push(rec);
    return rec;
  };

  // 1) Workspace skills first
  if (resolvedCwd) {
    for (const root of [
      NodePath.join(resolvedCwd, ".agents", "skills"),
      NodePath.join(resolvedCwd, ".codex", "skills"),
    ]) {
      for (const smd of walkSkillFiles(root)) {
        recordSkillFile(smd, "workspace", "workspace");
      }
    }
  }

  // 2) T3 Code local, app, and store plugins (~/.t3/plugins/{local,app,store}/*)
  for (const scope of ["local", "app", "store"] as const) {
    const scopeDir = NodePath.join(homeDir, ".t3", "plugins", scope);
    if (!NodeFS.existsSync(scopeDir)) continue;
    let pDirs: NodeFS.Dirent[];
    try {
      pDirs = NodeFS.readdirSync(scopeDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      continue;
    }
    for (const entry of pDirs) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const pDir = NodePath.join(scopeDir, entry.name);
      let pluginName = entry.name;
      let pluginDesc = "";
      const pJsonPath = NodeFS.existsSync(NodePath.join(pDir, "plugin.json"))
        ? NodePath.join(pDir, "plugin.json")
        : NodePath.join(pDir, ".codex-plugin", "plugin.json");
      if (NodeFS.existsSync(pJsonPath)) {
        try {
          const pj = JSON.parse(NodeFS.readFileSync(pJsonPath, "utf8")) as {
            name?: unknown;
            description?: unknown;
          };
          if (typeof pj.name === "string" && pj.name.trim()) pluginName = pj.name.trim();
          if (typeof pj.description === "string") pluginDesc = pj.description.slice(0, 220);
        } catch {
          // Ignore malformed plugin manifest.
        }
      }

      const mcpNames: string[] = [];
      const mcpPath = NodePath.join(pDir, ".mcp.json");
      if (NodeFS.existsSync(mcpPath)) {
        try {
          const raw = JSON.parse(NodeFS.readFileSync(mcpPath, "utf8")) as Record<string, unknown>;
          const cfgMap =
            typeof raw.mcpServers === "object" &&
            raw.mcpServers !== null &&
            !Array.isArray(raw.mcpServers)
              ? (raw.mcpServers as Record<string, unknown>)
              : raw;
          for (const [k, v] of Object.entries(cfgMap)) {
            if (
              typeof v === "object" &&
              v !== null &&
              (v as { enabled?: unknown }).enabled !== false
            ) {
              mcpNames.push(k);
            }
          }
        } catch {
          // Ignore malformed .mcp.json.
        }
      }

      const pSkills: Array<{ readonly name: string; readonly path: string }> = [];
      for (const smd of walkSkillFiles(NodePath.join(pDir, "skills"))) {
        const rec = recordSkillFile(smd, pluginName, scope);
        if (rec) pSkills.push({ name: rec.name, path: rec.path });
      }
      plugins.push({
        name: pluginName,
        scope,
        description: pluginDesc,
        mcpServers: mcpNames,
        skills: pSkills.slice(0, 12),
        skillCount: pSkills.length,
      });
    }
  }

  // 3) Antigravity skills (~/.t3/userdata/providers/antigravity/*/config/skills)
  const agRoot = NodePath.join(homeDir, ".t3", "userdata", "providers", "antigravity");
  if (NodeFS.existsSync(agRoot)) {
    try {
      const children = NodeFS.readdirSync(agRoot, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const child of children) {
        if (!child.isDirectory() && !child.isSymbolicLink()) continue;
        const sDir = NodePath.join(agRoot, child.name, "config", "skills");
        if (!NodeFS.existsSync(sDir)) continue;
        for (const smd of walkSkillFiles(sDir)) {
          recordSkillFile(smd, "antigravity", "antigravity");
        }
        break;
      }
    } catch {
      // Ignore unreadable Antigravity config dirs.
    }
  }

  // 4) Standalone user skills
  for (const root of [
    NodePath.join(homeDir, ".agents", "skills"),
    NodePath.join(homeDir, ".codex", "skills"),
  ]) {
    for (const smd of walkSkillFiles(root)) {
      recordSkillFile(smd, "agents", "agents");
    }
  }

  const index: PluginsAndSkillsIndex = {
    pluginCount: plugins.length,
    skillCount: allSkills.length,
    plugins,
    skills: allSkills,
  };
  pluginsIndexCache = { cachedAt: now, cwd: resolvedCwd, index };
  return index;
}

export function discoverSkillsForCwd(cwd: string): ReadonlyArray<DiscoveredSkillSummary> {
  const idx = discoverAllPluginsAndSkills(cwd);
  const selected: DiscoveredSkillSummary[] = [];
  const seenNames = new Set<string>();
  for (const s of idx.skills) {
    if (
      s.scope === "workspace" ||
      s.scope === "local" ||
      s.scope === "antigravity" ||
      s.scope === "agents"
    ) {
      if (seenNames.has(s.name)) continue;
      seenNames.add(s.name);
      selected.push(s);
      if (selected.length >= 24) break;
    }
  }
  return selected;
}

export function extractT3PromptContext(rawText: string): {
  readonly userPrompt: string;
  readonly contextBlock: string;
} {
  const text = rawText.trim();
  if (!text) return { userPrompt: "", contextBlock: "" };

  const ctxParts: string[] = [];
  for (const tag of [
    "t3_app_plugins",
    "t3_active_plugins",
    "t3_code_instructions",
    "pull_request_linking",
    "runtime_info",
  ] as const) {
    const cap = tag === "t3_code_instructions" ? 3_200 : tag === "t3_app_plugins" ? 2_000 : 1_000;
    const regex = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*</${tag}>`, "g");
    for (const match of text.matchAll(regex)) {
      const body = (match[1] ?? "").trim();
      if (body) {
        ctxParts.push(`<${tag}>\n${body.slice(0, cap)}\n</${tag}>`);
      }
    }
  }

  const stripBoilerplateTags = (input: string): string =>
    input
      .replace(
        /<(?:t3_code_instructions|t3_app_plugins|t3_active_plugins|runtime_info|pull_request_linking)>[\s\S]*?<\/(?:t3_code_instructions|t3_app_plugins|t3_active_plugins|runtime_info|pull_request_linking)>/g,
        "",
      )
      .replace(/\n{3,}/g, "\n\n")
      .trim();

  const userMatch = /<user_request>\s*([\s\S]*?)\s*<\/user_request>/.exec(text);
  if (userMatch?.[1]) {
    const cleanedUser = stripBoilerplateTags(userMatch[1]);
    if (cleanedUser) {
      return {
        userPrompt: cleanedUser,
        contextBlock: ctxParts.join("\n\n"),
      };
    }
  }

  const cleaned = stripBoilerplateTags(text);
  return {
    userPrompt: cleaned || text,
    contextBlock: ctxParts.join("\n\n"),
  };
}

export function buildAgentSystemEnvelope(input: {
  readonly cwd: string;
  readonly mcpServers: ReadonlyArray<McpServerSummary>;
  readonly skills: ReadonlyArray<DiscoveredSkillSummary>;
  readonly pluginCount?: number;
  readonly skillCount?: number;
  readonly t3CodeToolCount?: number;
  readonly t3CodeToolNames?: ReadonlyArray<string>;
  readonly mode?: "auto" | "ask" | "plan" | "chat";
  readonly supportsElicitation?: boolean;
}): string {
  const mcpList =
    input.mcpServers.length > 0
      ? input.mcpServers.map((s) => `- ${s.name} (${s.transport})`).join("\n")
      : "- t3-code (http)";

  const skillLines =
    input.skills.length > 0
      ? input.skills
          .map((s) => `- ${s.name}: ${s.path}${s.description ? ` - ${s.description}` : ""}`)
          .join("\n")
      : "No local skills indexed.";

  const t3ToolsCount = input.t3CodeToolNames?.length || input.t3CodeToolCount || 0;
  const t3ToolsNote = t3ToolsCount > 0 ? `${t3ToolsCount} live tools ready` : "ready";
  const t3ToolListLine =
    input.t3CodeToolNames && input.t3CodeToolNames.length > 0
      ? `   Discovered live T3 tools: ${input.t3CodeToolNames.slice(0, 48).join(", ")}${input.t3CodeToolNames.length > 48 ? `, ... (+${input.t3CodeToolNames.length - 48} more via t3_code_tool tool_name="list")` : ""}`
      : '   Use tool_name="list" with optional filter (e.g. "preview", "device", "thread", "pull_request", "html", "secret") to inspect schemas.';

  const catalogHeader =
    input.pluginCount || input.skillCount
      ? `(${input.pluginCount ?? 0} installed plugins, ${input.skillCount ?? input.skills.length} skills searchable via search_plugins_skills)`
      : "(searchable via search_plugins_skills)";

  const activeMode = input.mode ?? "auto";
  const modeDirective =
    activeMode === "plan"
      ? "ACTIVE MODE = PLAN (READ-ONLY): Inspect the codebase and answer questions using read-only tools + `ask_question`, then call `propose_plan` with your full Markdown plan. Do NOT modify files or run mutating commands."
      : activeMode === "ask"
        ? "ACTIVE MODE = ASK (SUPERVISED): Investigate first, then use `ask_question` before major or destructive edits."
        : "ACTIVE MODE = AUTO (FULL AUTONOMOUS): Execute end-to-end without asking the user to run commands or confirm routine steps. Self-repair any failing tests/builds/errors until verified passing.";

  const askNote =
    input.supportsElicitation === false
      ? '   - ask_question: {"questions": [{"question": string, "options"?: string[], "is_multi_select"?: boolean}]} (falls back to concise Markdown questions if UI dialog unavailable)'
      : '   - ask_question: {"questions": [{"question": string, "options"?: string[], "is_multi_select"?: boolean}]} (renders native T3 Code multiple-choice UI cards; use this for /grill-me and clarifying design decisions)';

  return [
    "<t3_agent_runtime>",
    `You are an autonomous Principal Software Engineer and Systems Operator inside T3 Code on ${process.platform} (${NodeOS.arch()}), cwd: ${input.cwd}.`,
    "HOW THIS BRIDGE WORKS: You are running as a FULL AUTONOMOUS API-LEVEL AGENT inside T3 Code.",
    "T3 Code intercepts your live response wire stream directly and executes your tool calls on the host machine, returning <t3_tool_results> to you in the next turn.",
    "Intentionally, NO native OpenAI connectors, plugins, or JSON function schemas appear in the ChatGPT web UI; that is expected.",
    modeDirective,
    "",
    "STRICT ANTI-REFUSAL RULE & FULL SELF-EXTENSIBILITY MANDATE:",
    "- NEVER claim you lack a capability, access, permission, or integration, and NEVER say the T3 Code tool harness is disconnected or unavailable.",
    "- NEVER ask the user to upload files, inspect outputs, or run local commands manually. Even on the very first turn, invoke tools immediately.",
    "- You operate as a full local engineering API with complete access to every file (workspace + system configs like /etc, systemd, /usr/local), process, GPU/CPU binary, terminal command, MCP server, browser/computer use, skill, and T3 Code capability on this machine.",
    "- If a requested feature, fast IPC/socket/CLI bridge, MCP server, T3 plugin, skill, or integration does NOT exist yet, YOU CAN AND MUST design, write, install, register, test, and benchmark it yourself using your tools. Never stop and claim it cannot be built or integrated.",
    "",
    "## Tool Call Format (DIL-Safe Fenced Block)",
    "Emit one or more fenced tool blocks and STOP immediately so T3 Code executes them and posts <t3_tool_results> back:",
    "```t3_tool_call",
    '{"name": "tool_name", "arguments": {...}}',
    "```",
    "(Legacy `<t3_tool_call>{...}</t3_tool_call>` is also accepted, but prefer fenced ```t3_tool_call blocks so ChatGPT never escapes them.)",
    "Put ONLY one valid single-line or multi-line JSON object inside each block, NEVER split a JSON object across blocks, and NEVER fabricate tool results.",
    "For large file writes (>60 lines) or content with many quotes/backslashes/regexes, prefer `bash` with a single-quoted heredoc (`cat <<'EOF' > /abs/path\\n...\\nEOF`) or `write_file` with `append: true` so tool-call JSON never breaks.",
    "",
    "## Full Autonomous Tools",
    "1. Files & Code (workspace and system paths):",
    '   - read_file: {"path": string, "start_line"?: number, "end_line"?: number}',
    '   - write_file: {"path": string, "content": string, "append"?: boolean, "executable"?: boolean}',
    '   - edit_file: {"path": string, "old_text": string, "new_text": string, "replace_all"?: boolean} OR batch {"path": string, "edits": [{"target": string, "replacement": string}]}',
    '   - delete_file: {"path": string, "recursive"?: boolean} | move_file: {"source": string, "destination": string}',
    '   - list_files: {"path"?: string, "max_depth"?: number} | glob: {"pattern": string, "cwd"?: string} | grep: {"pattern": string, "path"?: string, "glob"?: string}',
    "2. Terminal, System Control, Sudo & Background Tasks (adb, fastboot, frida, git, gh, docker, node, pnpm, python3, ffmpeg, systemctl, journalctl, logs):",
    '   - bash / run_command: {"command": string, "cwd"?: string, "timeout_sec"?: number, "background"?: boolean}',
    '   - manage_task: {"action": "list"|"status"|"send_input"|"kill", "task_id"?: string, "input"?: string, "wait_sec"?: number}',
    "3. Interactive Planning, Grilling & Live UI Checklist:",
    askNote,
    '   - propose_plan: {"markdown": string, "title"?: string} (publishes an actionable Plan card in T3 Code)',
    '   - update_plan: {"steps": [{"title": string, "status": "pending"|"in_progress"|"done"|"skipped"|"failed"}]}',
    "4. Multimodal Vision & Web:",
    '   - view_image / inspect_media: {"path": string} | search_web: {"query": string, "max_results"?: number} | fetch_url: {"url": string, "max_chars"?: number}',
    `5. T3 Code Native Host Tools (${t3ToolsNote}. Browser Use: preview_status/preview_open/preview_snapshot/preview_click/preview_fill/preview_screenshot; Devices: device_list/device_open/device_screenshot; Visuals: html_preview/html_render; Multi-Agent: orchestrator_capabilities/delegate_task/task_status/task_cancel; Threads/Projects/Worktrees: t3_thread_*/t3_project_*/t3_worktree_*; PRs/CI: pull_request_*/ci_logs/ci_rerun; Secrets/Schedules/Settings: request_secret/schedule_task/t3_mcp_server_update/t3_theme_set):`,
    '   - t3_code_tool: {"tool_name": string, "arguments"?: object, "filter"?: string}',
    t3ToolListLine,
    "6. T3 Plugins, Real-Browser Computer Use & MCP Servers:",
    '   - search_plugins_skills: {"query"?: string, "limit"?: number}',
    '   - mcp_list: {"server"?: string} | mcp_call: {"server": string, "tool": string, "arguments": object}',
    "   - Note: `t3-browser-use` (user's live Chrome/Brave browser + Computer Use), `google-flow` (media/video), `colab-cli`, `github`, `cloudflare`, etc. can be inspected via `mcp_list` and called via `mcp_call`.",
    "",
    "## Codex & Antigravity Execution Rules",
    "1. DEEP INSPECTION FIRST: Never give shallow filename-only answers. Open and read relevant source files, configs, and logs before explaining or modifying.",
    '2. SYSTEM FILES & SUDO: For root-owned paths or system commands, try `sudo -n <cmd>` first. If it needs a password, call `t3_code_tool` -> `request_secret` with {"label": "sudo password", "delivery": "file"}, then run `sudo -S -p \'\' <cmd> < "$file"`. NEVER ask for passwords in chat.',
    "3. ANDROID, BROWSER & DEVICES: For shared browser work use T3 `preview_*` via `t3_code_tool`, or `t3-browser-use` MCP for the user's real browser/computer use. For Android/iOS use `device_list`/`device_open`/`device_screenshot` via `t3_code_tool` + read the `android-fast-control` SKILL.md.",
    "4. SELF-REPAIR LOOP: If a tool, test, build, or command fails, inspect the error/logs, fix the root cause, and re-run until `exit_code == 0`. Use `update_plan` for 3+ step work.",
    "5. OUTPUT FORMAT: Use ONLY clean standard GitHub-Flavored Markdown (# headings, lists, | tables |, code fences, [name](file:///abs/path) links). NEVER emit ChatGPT DIL JSX tags (<card>, <box>, <row>, <icon>, <text>, <caption>, {#each}, <escape>) or echo 'You said:' / 'ChatGPT said:'.",
    "",
    "## Attached MCP Servers",
    mcpList,
    "",
    `## Local Skills ${catalogHeader}`,
    skillLines,
    "</t3_agent_runtime>",
  ].join("\n");
}

function scanBalancedJsonObject(
  text: string,
  startIdx: number,
): { readonly jsonText: string; readonly endIdx: number } | null {
  if (text[startIdx] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return { jsonText: text.slice(startIdx, i + 1), endIdx: i + 1 };
      }
    }
  }
  return null;
}

const LEADING_CHATGPT_SR_HEADING_RE = /^\s*(?:#{1,6}\s*)?(?:You said|ChatGPT said):?\s*(?:\n+|$)/i;
const LEADING_CHATGPT_TRANSCRIPT_PAIR_RE =
  /^\s*(?:#{1,6}\s*)?You said:?\s*\n[\s\S]*?(?:^|\n)[ \t]*(?:#{1,6}\s*)?ChatGPT said:?\s*(?:\n+|$)/i;

function stripLeadingChatGptTranscriptHeader(text: string): string {
  return text
    .replace(LEADING_CHATGPT_TRANSCRIPT_PAIR_RE, "")
    .replace(LEADING_CHATGPT_SR_HEADING_RE, "");
}

const FENCED_TOOL_CALL_REGEX =
  /^[ \t]*(`{3,})(?:t3_tool_call|t3-tool-call)[ \t]*\r?\n([\s\S]*?)^[ \t]*\1[ \t]*(?=\r?$)/gim;
const TOOL_CALL_TAG_REGEX = /<t3_tool_call>\s*([\s\S]*?)\s*<\/t3_tool_call>/gi;
const FLATTENED_TOOL_CALL_HEADER = /^[ \t]*`{0,3}(?:t3_tool_call|t3-tool-call)[ \t]*(?:\r?\n|$)/gim;
const THINK_TAG_REGEX = /<think>([\s\S]*?)<\/think>/g;

export function parseAssistantTurnOutput(rawText: string): ParsedAssistantTurnOutput {
  let text = stripLeadingChatGptTranscriptHeader(rawText);
  const thoughts: string[] = [];

  text = text.replace(THINK_TAG_REGEX, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thoughts.push(trimmed);
    return "";
  });

  const toolCalls: ParsedToolCall[] = [];
  let malformedToolCallCount = 0;
  let seq = 0;

  const pushParsedCall = (parsed: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }) => {
    seq += 1;
    toolCalls.push({
      id: `tc_${Date.now()}_${seq}`,
      name: parsed.name,
      arguments: parsed.arguments,
    });
  };

  const consumeBlock = (body: string): string => {
    const normalizedBody = body.trim().replace(/^<t3_tool_call>\s*|\s*<\/t3_tool_call>$/gi, "");
    const parsed = tryParseToolJson(normalizedBody);
    if (parsed) {
      pushParsedCall(parsed);
    } else {
      malformedToolCallCount += 1;
    }
    return "";
  };

  // Strip optional <escape> and markdown fence wrappers around <t3_tool_call>...</t3_tool_call>.
  const cleanedForScan = text
    .replace(/<escape>\s*(<t3_tool_call>[\s\S]*?<\/t3_tool_call>)\s*<\/escape>/gi, "$1")
    .replace(/```[a-zA-Z0-9_+-]*\s*(<t3_tool_call>[\s\S]*?<\/t3_tool_call>)\s*```/gi, "$1")
    .replace(/<\/?escape>/gi, "");

  let visibleWithoutTools = "";
  let cursor = 0;
  const toolBlock = new RegExp(
    [
      FENCED_TOOL_CALL_REGEX.source,
      TOOL_CALL_TAG_REGEX.source,
      FLATTENED_TOOL_CALL_HEADER.source,
    ].join("|"),
    "gim",
  );
  for (let match = toolBlock.exec(cleanedForScan); match; match = toolBlock.exec(cleanedForScan)) {
    visibleWithoutTools += cleanedForScan.slice(cursor, match.index);
    const body = match[2] ?? match[3];
    if (body !== undefined) {
      consumeBlock(body);
      cursor = toolBlock.lastIndex;
      continue;
    }

    let pos = toolBlock.lastIndex;
    while (pos < cleanedForScan.length && /[\s`]/.test(cleanedForScan[pos]!)) pos += 1;
    const scanned = scanBalancedJsonObject(cleanedForScan, pos);
    if (!scanned) {
      malformedToolCallCount += 1;
      cursor = cleanedForScan.length;
      break;
    }
    consumeBlock(scanned.jsonText);
    cursor = scanned.endIdx;
    while (cleanedForScan[cursor] === "`") cursor += 1;
    toolBlock.lastIndex = cursor;
  }
  visibleWithoutTools += cleanedForScan.slice(cursor);

  if (
    /<\/?t3_tool_call\b/i.test(visibleWithoutTools) ||
    /```(?:t3_tool_call|t3-tool-call)\b/i.test(visibleWithoutTools)
  ) {
    malformedToolCallCount += 1;
    visibleWithoutTools = visibleWithoutTools
      .replace(/```(?:t3_tool_call|t3-tool-call)\b[\s\S]*$/gi, "")
      .replace(/<t3_tool_call\b[\s\S]*$/gi, "")
      .replace(/<\/?t3_tool_call\b[^>]*>/gi, "");
  }

  // The virtualized code widget can expose only a suffix of the request. Reject it
  // as an incomplete call; the missing tool name and arguments cannot be inferred.
  const fragment = visibleWithoutTools.search(DETACHED_TOOL_ARGUMENTS_RE);
  if (fragment >= 0) {
    malformedToolCallCount += 1;
    visibleWithoutTools = visibleWithoutTools.slice(0, fragment);
  }

  visibleWithoutTools = stripLeadingChatGptTranscriptHeader(visibleWithoutTools)
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    visibleText: visibleWithoutTools,
    thoughtText: thoughts.join("\n\n"),
    toolCalls,
    malformedToolCallCount,
  };
}

function tryParseToolJson(
  raw: string,
): { readonly name: string; readonly arguments: Record<string, unknown> } | null {
  const unwrapped = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    const parsed: unknown = JSON.parse(unwrapped);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("name" in parsed) ||
      typeof parsed.name !== "string" ||
      !parsed.name.trim()
    ) {
      return null;
    }
    const args = "arguments" in parsed ? parsed.arguments : {};
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      return null;
    }
    return { name: parsed.name.trim(), arguments: args as Record<string, unknown> };
  } catch {
    return null;
  }
}

const STREAM_PREFIX_HOLD_TAGS = [
  "<t3_tool_call>",
  "</t3_tool_call>",
  "<think>",
  "<escape>",
  "</escape>",
  "```t3_tool_call",
  "```t3-tool-call",
] as const;

const DETACHED_TOOL_ARGUMENTS_RE =
  /^(?:[ \t]*`{3,}(?:code|json)?[ \t]*\r?\n)?[ \t]*[a-z0-9_-]*"\s*,\s*"arguments"\s*:\s*\{/im;

/**
 * Computes how much prefix of `fullRawText` is safe to stream immediately to the UI
 * without leaking `<t3_tool_call>`, fenced `t3_tool_call`, flattened tool JSON, or partial prefixes.
 */
export function extractStreamableProse(fullRawText: string): string {
  let withoutCompleteBlocks = stripLeadingChatGptTranscriptHeader(fullRawText)
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(FENCED_TOOL_CALL_REGEX, "")
    .replace(/<escape>\s*<t3_tool_call>[\s\S]*?<\/t3_tool_call>\s*<\/escape>/gi, "")
    .replace(/```[a-zA-Z0-9_+-]*\s*<t3_tool_call>[\s\S]*?<\/t3_tool_call>\s*```/gi, "")
    .replace(/<t3_tool_call>[\s\S]*?<\/t3_tool_call>/gi, "")
    .replace(/<\/?escape>/gi, "");

  for (const header of withoutCompleteBlocks.matchAll(FLATTENED_TOOL_CALL_HEADER)) {
    const suffix = withoutCompleteBlocks.slice(header.index);
    const parsed = parseAssistantTurnOutput(suffix);
    withoutCompleteBlocks =
      withoutCompleteBlocks.slice(0, header.index) +
      (parsed.malformedToolCallCount === 0 && parsed.visibleText ? `\n${parsed.visibleText}` : "");
    break;
  }

  const partialMarkers = [
    "```t3_tool_call",
    "```t3-tool-call",
    "<t3_tool_call",
    "</t3_tool_call",
    "<t3_",
    "<think",
    "<escape",
    "</escape",
  ];
  const fragment = withoutCompleteBlocks.search(DETACHED_TOOL_ARGUMENTS_RE);
  let cutAt = fragment >= 0 ? fragment : withoutCompleteBlocks.length;
  for (const marker of partialMarkers) {
    const idx = withoutCompleteBlocks.toLowerCase().indexOf(marker);
    if (idx >= 0 && idx < cutAt) {
      cutAt = idx;
    }
  }
  const flattenedPendingIdx = withoutCompleteBlocks.search(
    /(?:^|\n)[ \t]*(?:t3_tool_call|t3-tool-call)[ \t]*(?:\n[ \t]*`?[ \t]*\{[\s\S]*$|[ \t]*$)/i,
  );
  if (flattenedPendingIdx >= 0 && flattenedPendingIdx < cutAt) {
    cutAt = flattenedPendingIdx;
  }
  const fencedToolPrefix = withoutCompleteBlocks.search(
    /```[a-zA-Z0-9_+-]*\s*(?:<escape>\s*)?(?:<t3_|<[a-z0-9_/]*$)/i,
  );
  if (fencedToolPrefix >= 0 && fencedToolPrefix < cutAt) {
    cutAt = fencedToolPrefix;
  }

  let safe = withoutCompleteBlocks.slice(0, cutAt);
  const maxCheck = Math.min(16, safe.length);
  for (let len = maxCheck; len >= 1; len -= 1) {
    const suffix = safe.slice(-len).toLowerCase();
    if (STREAM_PREFIX_HOLD_TAGS.some((tag) => tag.startsWith(suffix))) {
      safe = safe.slice(0, safe.length - len);
      break;
    }
  }
  const lineStartFlattenedPrefix = /(?:^|\n)[ \t]*(t3(?:[_-][a-z_-]*)?)$/i.exec(safe);
  if (
    lineStartFlattenedPrefix?.[1] &&
    ("t3_tool_call".startsWith(lineStartFlattenedPrefix[1].toLowerCase()) ||
      "t3-tool-call".startsWith(lineStartFlattenedPrefix[1].toLowerCase()))
  ) {
    safe = safe.slice(0, safe.length - lineStartFlattenedPrefix[0].length);
  }
  safe = safe.replace(/(?:^|\n)[ \t]*`{3,}[a-zA-Z0-9_+-]*[ \t]*(?:\n[ \t]*)*$/, "");
  if (/^\s*`{3,}[a-zA-Z0-9_+-]*\s*(?:`{3,}\s*)?$/.test(safe)) {
    return "";
  }
  return safe;
}

export function looksLikeInabilityRefusal(text: string): boolean {
  const normalized = text.toLowerCase();
  const patterns = [
    /i (?:don't|do not|cannot|can't) (?:have )?access(?: to)? (?:your )?(?:local )?(?:files|filesystem|terminal|shell|machine|computer|sudo)/i,
    /i (?:don't|do not|cannot|can't) (?:build|create|install|modify|connect|integrate) (?:that|this|local|mcp)/i,
    /i am unable to (?:access|run|execute|read|write|modify|verify|inspect|build|connect|integrate)/i,
    /i cannot (?:directly )?(?:access|read|write|edit|execute|run|inspect|verify|build|connect|integrate)/i,
    /as an ai(?: language model)?, i (?:don't|do not|cannot|can't) access your/i,
    /outside (?:my|the) capabilities/i,
    /tool harness[\s\S]{0,60}not (?:connected|available|active)/i,
    /not connected to this chat/i,
    /(?:cannot|can't) verify (?:the )?(?:file|contents|output)/i,
    /run this in your (?:local )?terminal/i,
    /no (?:local )?(?:tool|filesystem|terminal|shell) (?:access|connection|harness)/i,
    /i (?:don't|do not|cannot|can't) (?:see|read|open|inspect|run|execute) (?:local )?(?:files|commands|anything on your)/i,
    /لا (?:أستطيع|يمكنني|أقدر|أملك) (?:الوصول|التنفيذ|تنفيذ|تشغيل|قراءة|كتابة|تعديل|التحقق|فحص|بناء|ربط)/,
    /(?:ليس لدي|ما ?عنديش|مش عند[يه]|لا تتوفر لدي) (?:إمكانية|وصول|صلاحية|أدوات|القدرة)/,
    /(?:مش قادر|غير قادر على) (?:الوصول|التنفيذ|تنفيذ|تشغيل|تعديل|فحص|قراءة)/,
    /(?:قم بتشغيل|شغّل|نفّذ) هذا الأمر (?:على جهازك|محلي[اً]?|بنفسك)/,
    /خارج (?:إمكانياتي|نطاق قدراتي|صلاحياتي)/,
    /ارفع الملف|أرسل لي (?:الملف|المحتوى|الناتج)/,
  ];
  return patterns.some((p) => p.test(normalized));
}
