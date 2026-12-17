// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Pure ACP protocol prompt and parser helpers running outside the Effect runtime.
/* oxlint-disable t3code/no-global-process-runtime -- Standalone ACP worker process outside the Effect runtime. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface DiscoveredSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly path: string;
}

export interface ParsedToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface McpServerSummary {
  readonly name: string;
  readonly transport: "acp" | "http" | "stdio" | "sse";
}

export function discoverSkillsForCwd(cwd: string): ReadonlyArray<DiscoveredSkillSummary> {
  const roots = [
    NodePath.join(cwd, ".agents", "skills"),
    NodePath.join(cwd, ".codex", "skills"),
    NodePath.join(NodeOS.homedir(), ".agents", "skills"),
    NodePath.join(NodeOS.homedir(), ".codex", "skills"),
  ];
  const seen = new Set<string>();
  const skills: DiscoveredSkillSummary[] = [];

  for (const root of roots) {
    if (!NodeFS.existsSync(root)) continue;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillFile = NodePath.join(root, entry.name, "SKILL.md");
      if (!NodeFS.existsSync(skillFile)) continue;
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      try {
        const content = NodeFS.readFileSync(skillFile, "utf8").slice(0, 1_500);
        const descMatch = content.match(/^description:\s*(.+)$/m);
        const nameMatch = content.match(/^name:\s*(.+)$/m);
        skills.push({
          name: (nameMatch?.[1] ?? entry.name).trim().replace(/^["']|["']$/g, ""),
          description: (descMatch?.[1] ?? "")
            .trim()
            .replace(/^["']|["']$/g, "")
            .slice(0, 180),
          path: skillFile,
        });
      } catch {
        // Ignore unreadable skill file.
      }
      if (skills.length >= 30) return skills;
    }
  }
  return skills;
}

export function buildAgentSystemEnvelope(input: {
  readonly cwd: string;
  readonly mcpServers: ReadonlyArray<McpServerSummary>;
  readonly skills: ReadonlyArray<DiscoveredSkillSummary>;
}): string {
  const mcpList =
    input.mcpServers.length > 0
      ? input.mcpServers.map((s) => `- ${s.name} (${s.transport})`).join("\n")
      : "- t3-code (acp)";

  const skillLines =
    input.skills.length > 0
      ? input.skills
          .map((s) => `- ${s.name}: ${s.path}${s.description ? ` - ${s.description}` : ""}`)
          .join("\n")
      : "No local skills indexed.";

  return [
    "<t3_agent_runtime>",
    `You are running natively inside T3 Code on ${process.platform} (${NodeOS.arch()}), working directory: ${input.cwd}.`,
    "You have FULL autonomous agent access to this local machine via the T3 Code tool harness below.",
    "HOW THIS BRIDGE WORKS: T3 Code hosts this chat directly and reads your plain-text response stream from the DOM.",
    "Intentionally, NO native OpenAI connectors, plugins, or JSON function schemas appear in the ChatGPT web UI; that is expected.",
    "Whenever you output a plain-text <t3_tool_call>...</t3_tool_call> block, T3 Code executes the tool locally and posts <t3_tool_results> back.",
    "STRICT ANTI-REFUSAL RULE: NEVER claim the T3 Code tool harness is disconnected or unavailable,",
    "NEVER say you cannot access or verify local files, terminal/shell, sudo, images, or MCP servers,",
    "and NEVER tell the user to run a command in their local terminal instead. Even on the very first turn, invoke tools via <t3_tool_call>.",
    "",
    "## Tool Call Format",
    "To invoke one or more tools, emit one or more blocks using this EXACT syntax (and STOP so T3 Code executes them and returns <t3_tool_results>):",
    "<t3_tool_call>",
    '{"name": "tool_name", "arguments": {...}}',
    "</t3_tool_call>",
    "",
    "Do NOT fabricate tool results. After emitting <t3_tool_call> block(s), wait for <t3_tool_results>.",
    "",
    "## Available Tools",
    "1. bash - Run a shell command on the host.",
    '   arguments: {"command": string, "cwd"?: string, "timeout_ms"?: number}',
    '   - For sudo: try `sudo -n <cmd>` first; if it asks for a password, call MCP `t3-code` -> `request_secret` with delivery="file", then run `sudo -S -p \'\' <cmd> < "$file"`. NEVER ask for passwords in chat.',
    "2. read_file - Read a file (1-indexed line slicing).",
    '   arguments: {"path": string, "start_line"?: number, "end_line"?: number}',
    "3. write_file - Create or overwrite a file.",
    '   arguments: {"path": string, "content": string}',
    "4. edit_file - Replace an exact string in a file.",
    '   arguments: {"path": string, "old_text": string, "new_text": string}',
    "5. glob - Find files matching a glob pattern or substring in cwd.",
    '   arguments: {"pattern": string, "cwd"?: string}',
    "6. grep - Search file contents for a regex/text pattern.",
    '   arguments: {"pattern": string, "path"?: string}',
    "7. view_image - Inspect a local image/screenshot file using your multimodal vision.",
    '   arguments: {"path": string}',
    "8. mcp_list - List tools on an attached MCP server (defaults to all servers if omitted).",
    '   arguments: {"server"?: string}',
    "9. mcp_call - Call a tool on an attached MCP server (e.g. t3-code tools like request_secret, ask_question, html_render, device_list, preview_*, google-flow, colab-cli, google-cloud-ai, github, etc.).",
    '   arguments: {"server": string, "tool": string, "arguments": object}',
    "",
    "## Attached MCP Servers",
    mcpList,
    "",
    "## Local Skills (read SKILL.md via read_file before using a matching skill)",
    skillLines,
    "</t3_agent_runtime>",
  ].join("\n");
}

const TOOL_CALL_TAG_REGEX = /<t3_tool_call>\s*([\s\S]*?)\s*<\/t3_tool_call>/g;
const THINK_TAG_REGEX = /<think>([\s\S]*?)<\/think>/g;

export function parseAssistantTurnOutput(rawText: string): {
  readonly visibleText: string;
  readonly thoughtText: string;
  readonly toolCalls: ReadonlyArray<ParsedToolCall>;
} {
  let text = rawText;
  const thoughts: string[] = [];

  text = text.replace(THINK_TAG_REGEX, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thoughts.push(trimmed);
    return "";
  });

  const toolCalls: ParsedToolCall[] = [];
  let seq = 0;

  // Strip optional markdown fence wrapping <t3_tool_call>...</t3_tool_call>.
  const cleanedForScan = text.replace(
    /```[a-zA-Z0-9_+-]*\s*(<t3_tool_call>[\s\S]*?<\/t3_tool_call>)\s*```/g,
    "$1",
  );

  const visibleWithoutTools = cleanedForScan
    .replace(TOOL_CALL_TAG_REGEX, (_full, body: string) => {
      const parsed = tryParseToolJson(body.trim());
      if (parsed) {
        seq += 1;
        toolCalls.push({
          id: `tc_${Date.now()}_${seq}`,
          name: parsed.name,
          arguments: parsed.arguments,
        });
      }
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    visibleText: visibleWithoutTools,
    thoughtText: thoughts.join("\n\n"),
    toolCalls,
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

/**
 * Computes how much prefix of `fullRawText` is safe to stream immediately to the UI
 * without leaking `<t3_tool_call>` tags or partial opening `<t3_` prefixes.
 */
export function extractStreamableProse(fullRawText: string): string {
  const withoutCompleteBlocks = fullRawText
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/```[a-zA-Z0-9_+-]*\s*<t3_tool_call>[\s\S]*?<\/t3_tool_call>\s*```/g, "")
    .replace(/<t3_tool_call>[\s\S]*?<\/t3_tool_call>/g, "");

  const partialMarkers = ["<t3_tool_call", "<t3_", "<think"];
  let cutAt = withoutCompleteBlocks.length;
  for (const marker of partialMarkers) {
    const idx = withoutCompleteBlocks.indexOf(marker);
    if (idx >= 0 && idx < cutAt) {
      cutAt = idx;
    }
  }
  const fencedToolPrefix = withoutCompleteBlocks.search(/```[a-zA-Z0-9_+-]*\s*<t3_/);
  if (fencedToolPrefix >= 0 && fencedToolPrefix < cutAt) {
    cutAt = fencedToolPrefix;
  }
  return withoutCompleteBlocks.slice(0, cutAt);
}

export function looksLikeInabilityRefusal(text: string): boolean {
  const normalized = text.toLowerCase();
  const patterns = [
    /i (?:don't|do not|cannot|can't) (?:have )?access(?: to)? (?:your )?(?:local )?(?:files|filesystem|terminal|shell|machine|computer|sudo)/i,
    /i am unable to (?:access|run|execute|read|write|modify|verify|inspect)/i,
    /i cannot (?:directly )?(?:access|read|write|edit|execute|run|inspect|verify)/i,
    /as an ai(?: language model)?, i (?:don't|do not|cannot|can't) access your/i,
    /tool harness[\s\S]{0,60}not (?:connected|available|active)/i,
    /not connected to this chat/i,
    /(?:cannot|can't) verify (?:the )?(?:file|contents|output)/i,
    /run this in your (?:local )?terminal/i,
    /no (?:local )?(?:tool|filesystem|terminal|shell) (?:access|connection|harness)/i,
    /i (?:don't|do not|cannot|can't) (?:see|read|open|inspect|run|execute) (?:local )?(?:files|commands|anything on your)/i,
  ];
  return patterns.some((p) => p.test(normalized));
}
