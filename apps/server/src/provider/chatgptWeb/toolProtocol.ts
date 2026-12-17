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

export function buildAgentSystemEnvelope(input: {
  readonly cwd: string;
  readonly mcpServers: ReadonlyArray<McpServerSummary>;
  readonly skills: ReadonlyArray<DiscoveredSkillSummary>;
  readonly pluginCount?: number;
  readonly skillCount?: number;
  readonly t3CodeToolCount?: number;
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

  const t3ToolsNote =
    input.t3CodeToolCount && input.t3CodeToolCount > 0
      ? `${input.t3CodeToolCount} live tools ready`
      : "ready";

  const catalogHeader =
    input.pluginCount || input.skillCount
      ? `(${input.pluginCount ?? 0} installed plugins, ${input.skillCount ?? input.skills.length} skills searchable via search_plugins_skills)`
      : "(searchable via search_plugins_skills)";

  return [
    "<t3_agent_runtime>",
    `You are an autonomous Principal Software Engineer and Systems Operator inside T3 Code on ${process.platform} (${NodeOS.arch()}), cwd: ${input.cwd}.`,
    "HOW THIS BRIDGE WORKS: You are running as a FULL AUTONOMOUS API-LEVEL AGENT inside T3 Code.",
    "T3 Code intercepts your live response wire stream directly and executes your tool calls on the host machine, returning <t3_tool_results> to you in the next turn.",
    "Intentionally, NO native OpenAI connectors, plugins, or JSON function schemas appear in the ChatGPT web UI; that is expected.",
    "",
    "STRICT ANTI-REFUSAL RULE & FULL SELF-EXTENSIBILITY MANDATE:",
    "- NEVER claim you lack a capability, access, permission, or integration, and NEVER say the T3 Code tool harness is disconnected or unavailable.",
    "- NEVER ask the user to upload files, inspect outputs, or run local commands manually. Even on the very first turn, invoke tools immediately.",
    "- You operate as a full local engineering API with complete access to every file, process, GPU/CPU binary, terminal command, MCP server, skill, and T3 Code capability on this machine.",
    "- If a requested feature, fast IPC/socket/CLI bridge, MCP server, T3 plugin, skill, or integration does NOT exist yet, YOU CAN AND MUST design, write, install, register, test, and benchmark it yourself using your tools. Never stop and claim it cannot be built or integrated.",
    "",
    "## Tool Call Format (DIL-Safe Fenced Block)",
    "Emit one or more fenced tool blocks and STOP immediately so T3 Code executes them and posts <t3_tool_results> back:",
    "```t3_tool_call",
    '{"name": "tool_name", "arguments": {...}}',
    "```",
    "(Legacy `<t3_tool_call>{...}</t3_tool_call>` is also accepted, but prefer fenced ```t3_tool_call blocks so ChatGPT never escapes them.)",
    "Put ONLY one valid single-line or multi-line JSON object inside each block, NEVER split a JSON object across blocks, and NEVER fabricate tool results.",
    "",
    "## Full Autonomous Tools",
    "1. Files & Code:",
    '   - read_file: {"path": string, "start_line"?: number, "end_line"?: number}',
    '   - write_file: {"path": string, "content": string, "append"?: boolean, "executable"?: boolean}',
    '   - edit_file: {"path": string, "old_text": string, "new_text": string} OR batch {"path": string, "edits": [{"target": string, "replacement": string}]}',
    '   - delete_file: {"path": string} | move_file: {"source": string, "destination": string}',
    '   - list_files: {"path"?: string, "max_depth"?: number} | glob: {"pattern": string, "cwd"?: string} | grep: {"pattern": string, "path"?: string, "glob"?: string}',
    "2. Terminal & Background Tasks (adb, fastboot, frida, git, node, pnpm, python3, ffmpeg, systemctl, logs):",
    '   - bash / run_command: {"command": string, "cwd"?: string, "timeout_sec"?: number, "background"?: boolean}',
    '   - manage_task: {"action": "list"|"status"|"send_input"|"kill", "task_id"?: string, "input"?: string, "wait_sec"?: number}',
    "3. Multimodal Vision & Web:",
    '   - view_image / inspect_media: {"path": string} | search_web: {"query": string, "max_results"?: number} | fetch_url: {"url": string, "max_chars"?: number}',
    "4. Live UI Checklist:",
    '   - update_plan: {"steps": [{"title": string, "status": "pending"|"in_progress"|"done"|"skipped"|"failed"}]}',
    `5. T3 Code Native Host Tools (${t3ToolsNote}: request_secret, device_list, device_open, device_screenshot, preview_*, html_preview, html_render, delegate_task, t3_thread_*, t3_project_*, t3_worktree_*, schedule_task):`,
    '   - t3_code_tool: {"tool_name": string, "arguments"?: object, "filter"?: string} (use tool_name="list" with optional filter to inspect schemas)',
    "6. T3 Plugins, Skills & MCP Servers:",
    '   - search_plugins_skills: {"query"?: string, "limit"?: number}',
    '   - mcp_list: {"server"?: string} | mcp_call: {"server": string, "tool": string, "arguments": object}',
    "",
    "## Codex & Antigravity Execution Rules",
    "1. DEEP INSPECTION FIRST: Never give shallow filename-only answers. Open and read relevant source files, configs, and logs before explaining or modifying.",
    '2. SUDO & SECRETS: Try `sudo -n <cmd>` first. If it requires a password, call `t3_code_tool` -> `request_secret` with {"label": "sudo password", "delivery": "file"}, then run `sudo -S -p \'\' <cmd> < "$file"`. NEVER ask for passwords in chat.',
    '3. ANDROID, ADB & SYSTEM LOGS: You have full host access to adb, fastboot, frida, logcat, journalctl, and T3 `device_list`/`device_open`/`device_screenshot` tools via `t3_code_tool`. For Android emulator automation, check `search_plugins_skills(query="android")` and read its SKILL.md.',
    "4. NEVER QUIT ON ERRORS: Diagnose failures, fix root causes, run tests/builds until exit_code == 0, and use `update_plan` for 3+ step work.",
    "5. OUTPUT FORMAT: Use ONLY clean standard GitHub-Flavored Markdown (# headings, lists, | tables |, code fences, [name](file:///abs/path) links). NEVER emit ChatGPT DIL JSX tags (<card>, <box>, <row>, <icon>, <text>, <caption>, {#each}, <escape>).",
    "",
    "## Attached MCP Servers",
    mcpList,
    "",
    `## Local Skills ${catalogHeader}`,
    skillLines,
    "</t3_agent_runtime>",
  ].join("\n");
}

const FENCED_TOOL_CALL_REGEX = /```(?:t3_tool_call|t3-tool-call)\s*([\s\S]*?)\s*```/gi;
const TOOL_CALL_TAG_REGEX = /<t3_tool_call>\s*([\s\S]*?)\s*<\/t3_tool_call>/gi;
const THINK_TAG_REGEX = /<think>([\s\S]*?)<\/think>/g;

export function parseAssistantTurnOutput(rawText: string): ParsedAssistantTurnOutput {
  let text = rawText;
  const thoughts: string[] = [];

  text = text.replace(THINK_TAG_REGEX, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thoughts.push(trimmed);
    return "";
  });

  const toolCalls: ParsedToolCall[] = [];
  let malformedToolCallCount = 0;
  let seq = 0;

  const consumeBlock = (body: string): string => {
    const normalizedBody = body.replace(/<\/?t3_tool_call>/gi, "").trim();
    const parsed = tryParseToolJson(normalizedBody);
    if (parsed) {
      seq += 1;
      toolCalls.push({
        id: `tc_${Date.now()}_${seq}`,
        name: parsed.name,
        arguments: parsed.arguments,
      });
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

  let visibleWithoutTools = cleanedForScan
    .replace(FENCED_TOOL_CALL_REGEX, (_full, body: string) => consumeBlock(body))
    .replace(TOOL_CALL_TAG_REGEX, (_full, body: string) => consumeBlock(body));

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

  visibleWithoutTools = visibleWithoutTools.replace(/\n{3,}/g, "\n\n").trim();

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
  const candidates = [unwrapped];
  const braceStart = unwrapped.indexOf("{");
  const braceEnd = unwrapped.lastIndexOf("}");
  if (braceStart >= 0 && braceEnd > braceStart) {
    candidates.push(unwrapped.slice(braceStart, braceEnd + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        "name" in parsed &&
        typeof parsed.name === "string" &&
        parsed.name.trim().length > 0
      ) {
        const args =
          "arguments" in parsed &&
          typeof parsed.arguments === "object" &&
          parsed.arguments !== null &&
          !Array.isArray(parsed.arguments)
            ? (parsed.arguments as Record<string, unknown>)
            : {};
        return { name: parsed.name.trim(), arguments: args };
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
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

/**
 * Computes how much prefix of `fullRawText` is safe to stream immediately to the UI
 * without leaking `<t3_tool_call>`, fenced `t3_tool_call`, or partial opening `<` / ```` ``` ```` prefixes.
 */
export function extractStreamableProse(fullRawText: string): string {
  const withoutCompleteBlocks = fullRawText
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/```(?:t3_tool_call|t3-tool-call)\s*[\s\S]*?\s*```/gi, "")
    .replace(/<escape>\s*<t3_tool_call>[\s\S]*?<\/t3_tool_call>\s*<\/escape>/gi, "")
    .replace(/```[a-zA-Z0-9_+-]*\s*<t3_tool_call>[\s\S]*?<\/t3_tool_call>\s*```/gi, "")
    .replace(/<t3_tool_call>[\s\S]*?<\/t3_tool_call>/gi, "")
    .replace(/<\/?escape>/gi, "");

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
  let cutAt = withoutCompleteBlocks.length;
  for (const marker of partialMarkers) {
    const idx = withoutCompleteBlocks.toLowerCase().indexOf(marker);
    if (idx >= 0 && idx < cutAt) {
      cutAt = idx;
    }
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
