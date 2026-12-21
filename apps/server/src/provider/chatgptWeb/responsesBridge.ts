// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Standalone Responses API bridge process outside the Effect runtime.
/**
 * Local OpenAI Responses endpoint backed by the signed-in ChatGPT Web session. Codex treats it as a
 * custom model provider and keeps its whole agent loop; each request becomes one ChatGPT turn, and
 * only items not yet typed into the thread's ChatGPT conversation are sent. No Codex quota is used.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ChatGptAuthRequiredError,
  ChatGptTransientError,
  ChatGptTurnCancelledError,
  ChatGptWebBrowserEngine,
  CHATGPT_ORIGIN,
  readSessionState,
} from "./browserEngine.ts";
import { resolveChatGptWebModelTarget } from "./modelCatalog.ts";
import {
  extractStreamableProse,
  looksLikeInabilityRefusal,
  parseAssistantTurnOutput,
  type ParsedToolCall,
} from "./toolProtocol.ts";

type JsonObject = Record<string, unknown>;

export interface BridgeTool {
  /** Name the model uses. Bare tool name unless two namespaces collide. */
  readonly callName: string;
  readonly name: string;
  readonly namespace?: string;
  readonly kind: "function" | "custom";
  readonly description: string;
  readonly parameters?: unknown;
}

export interface BridgeSessionState {
  conversationUrl?: string;
  keys: string[];
  model: string;
  updatedAt: string;
}

const PROTOCOL_VERSION = 1;
const MAX_TOOL_OUTPUT_CHARS = 60_000;
const MAX_REPLAY_TOOL_OUTPUT_CHARS = 2_000;
const MAX_PROMPT_CHARS = 200_000;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function hash(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function newId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomBytes(12).toString("hex")}`;
}

/** Flattens Codex's function, custom and namespace tools. Hosted tools (web_search) are dropped. */
export function collectBridgeTools(rawTools: unknown): BridgeTool[] {
  const flat: Array<Omit<BridgeTool, "callName">> = [];
  const visit = (tool: unknown, namespace: string | undefined) => {
    if (!isObject(tool)) return;
    const type = str(tool.type);
    if (type === "namespace" && Array.isArray(tool.tools)) {
      for (const inner of tool.tools) visit(inner, str(tool.name) || namespace);
      return;
    }
    const name = str(tool.name);
    if (!name) return;
    if (type === "function") {
      flat.push({
        name,
        ...(namespace ? { namespace } : {}),
        kind: "function",
        description: str(tool.description),
        parameters: tool.parameters,
      });
    } else if (type === "custom") {
      flat.push({
        name,
        ...(namespace ? { namespace } : {}),
        kind: "custom",
        description: str(tool.description),
      });
    }
  };
  if (Array.isArray(rawTools)) for (const tool of rawTools) visit(tool, undefined);
  const counts = new Map<string, number>();
  for (const tool of flat) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
  return flat.map((tool) => ({
    ...tool,
    callName:
      (counts.get(tool.name) ?? 0) > 1 && tool.namespace
        ? `${tool.namespace}.${tool.name}`
        : tool.name,
  }));
}

function schemaType(schema: unknown): string {
  if (!isObject(schema)) return "any";
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  const type = schema.type;
  if (Array.isArray(type)) return type.join(" | ");
  if (type === "array") return `${schemaType(schema.items)}[]`;
  if (type === "object" && isObject(schema.properties)) {
    const inner = Object.entries(schema.properties)
      .map(([key, value]) => `${key}: ${schemaType(value)}`)
      .join(", ");
    return `{ ${inner} }`;
  }
  return typeof type === "string" ? type : "any";
}

function renderParameters(parameters: unknown): string {
  if (!isObject(parameters) || !isObject(parameters.properties)) return "    (no arguments)";
  const required = new Set(Array.isArray(parameters.required) ? parameters.required : []);
  const lines: string[] = [];
  for (const [key, value] of Object.entries(parameters.properties)) {
    const description = isObject(value) ? str(value.description).replace(/\s+/g, " ").trim() : "";
    const shortDescription =
      description.length > 260 ? `${description.slice(0, 257)}...` : description;
    lines.push(
      `    - ${key}${required.has(key) ? "" : "?"}: ${schemaType(value)}${shortDescription ? `: ${shortDescription}` : ""}`,
    );
  }
  return lines.join("\n") || "    (no arguments)";
}

/** Bridge-local tool: answered by the bridge itself, never sent to Codex. */
export const TOOL_SCHEMA_LOOKUP = "codex_tool_schema";
/** Namespaces whose full schemas exceed this many characters are listed by name only. */
const NAMESPACE_INLINE_BUDGET = 4_000;
/** ChatGPT account connectors (Notion, Figma, ...) are always deferred; they are rarely needed for coding. */
const ALWAYS_DEFERRED_NAMESPACE = /^mcp__codex_apps__/;

function renderTool(tool: BridgeTool): string {
  const description = tool.description.trim();
  const limit = tool.namespace?.startsWith("mcp__") ? 700 : 1_600;
  const shortDescription =
    description.length > limit ? `${description.slice(0, limit - 3)}...` : description;
  const args =
    tool.kind === "custom"
      ? "    - input: string: the raw tool input, exactly as described above (no JSON inside it)."
      : renderParameters(tool.parameters);
  return `### ${tool.callName}\n${shortDescription}\n  arguments:\n${args}`;
}

export function renderToolCatalog(
  tools: ReadonlyArray<BridgeTool>,
  options: {
    /** Collapse ChatGPT account connectors (mcp__codex_apps__*) to one line of counts. */
    readonly compactConnectors?: boolean;
  } = {},
): string {
  if (tools.length === 0) return "(Codex exposed no tools for this turn.)";
  const groups = new Map<string, BridgeTool[]>();
  for (const tool of tools) {
    const key = tool.namespace ?? "";
    groups.set(key, [...(groups.get(key) ?? []), tool]);
  }
  const inline: string[] = [];
  const deferred: string[] = [];
  const connectors: string[] = [];
  for (const [namespace, group] of groups) {
    if (options.compactConnectors && namespace && ALWAYS_DEFERRED_NAMESPACE.test(namespace)) {
      connectors.push(`${namespace.replace(ALWAYS_DEFERRED_NAMESPACE, "")} (${group.length})`);
      continue;
    }
    const rendered = group.map(renderTool);
    const size = rendered.reduce((sum, text) => sum + text.length, 0);
    if (
      !namespace ||
      (size <= NAMESPACE_INLINE_BUDGET && !ALWAYS_DEFERRED_NAMESPACE.test(namespace))
    ) {
      inline.push(...rendered);
      continue;
    }
    const names = group.map((tool) => tool.callName);
    const shown = names.slice(0, 25).join(", ");
    deferred.push(
      `- ${namespace} (${group.length} tools): ${shown}${names.length > 25 ? `, ... +${names.length - 25} more (list them with {"namespace": "${namespace}"})` : ""}`,
    );
  }
  if (connectors.length > 0) {
    deferred.push(
      `- ChatGPT connectors, each its own group named mcp__codex_apps__<name>: ${connectors.join(", ")}`,
    );
  }
  const sections = [inline.join("\n\n")];
  if (deferred.length > 0) {
    sections.push(
      [
        "### Deferred tool groups (names only)",
        `To use one of these, first call \`${TOOL_SCHEMA_LOOKUP}\` with {"names": ["tool_name", ...]} (or {"namespace": "group_name"} to list a whole group with descriptions). It returns the exact arguments; then call the tool itself.`,
        ...deferred,
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

/** Answers a `codex_tool_schema` lookup with full tool descriptions. */
export function answerToolSchemaLookup(
  args: Record<string, unknown>,
  tools: ReadonlyArray<BridgeTool>,
): string {
  const names = Array.isArray(args.names)
    ? args.names.map(String)
    : typeof args.name === "string"
      ? [args.name]
      : [];
  const namespace = typeof args.namespace === "string" ? args.namespace : "";
  if (namespace && names.length === 0) {
    const group = tools.filter((tool) => tool.namespace === namespace);
    if (group.length === 0) return `No tool group named "${namespace}".`;
    return group
      .map((tool) => `- ${tool.callName}: ${tool.description.replace(/\s+/g, " ").slice(0, 200)}`)
      .join("\n");
  }
  const found = names
    .map((name) => tools.find((tool) => tool.callName === name || tool.name === name))
    .filter((tool): tool is BridgeTool => Boolean(tool));
  const missing = names.filter(
    (name) => !found.some((tool) => tool.callName === name || tool.name === name),
  );
  return (
    [
      ...found.map(renderTool),
      ...(missing.length > 0 ? [`Unknown tool name(s): ${missing.join(", ")}.`] : []),
    ].join("\n\n") || 'Pass {"names": [...]} or {"namespace": "..."}.'
  );
}

interface RenderContext {
  readonly imagePaths: string[];
  readonly imageDir: string;
  readonly toolNamesByCallId: Map<string, string>;
}

function saveDataUrlImage(url: string, ctx: RenderContext): string | undefined {
  const match = /^data:([a-z0-9.+/-]+);base64,(.+)$/i.exec(url);
  if (!match) return undefined;
  const ext = match[1]!.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
  NodeFS.mkdirSync(ctx.imageDir, { recursive: true, mode: 0o700 });
  const file = NodePath.join(ctx.imageDir, `${hash(match[2]!)}.${ext}`);
  if (!NodeFS.existsSync(file)) NodeFS.writeFileSync(file, Buffer.from(match[2]!, "base64"));
  return file;
}

function contentText(content: unknown, ctx: RenderContext): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!isObject(part)) continue;
    const type = str(part.type);
    if (type === "input_text" || type === "output_text" || type === "text") {
      parts.push(str(part.text));
    } else if (type === "input_image") {
      const url = str(part.image_url);
      const saved = url ? saveDataUrlImage(url, ctx) : undefined;
      if (saved) {
        ctx.imagePaths.push(saved);
        parts.push(`[image attached: ${NodePath.basename(saved)}]`);
      } else if (url) {
        parts.push(`[image: ${url.slice(0, 200)}]`);
      }
    } else if (type === "input_file") {
      parts.push(`[file: ${str(part.filename) || "attachment"}]`);
    }
  }
  return parts.join("\n");
}

function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n\n[... ${text.length - max} characters omitted by the bridge ...]\n\n${text.slice(-tail)}`;
}

function toolOutputText(output: unknown, ctx: RenderContext): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return contentText(output, ctx);
  if (isObject(output)) {
    if (typeof output.content === "string") return output.content;
    if (Array.isArray(output.content)) return contentText(output.content, ctx);
  }
  return JSON.stringify(output ?? "");
}

/** One Codex input item rendered for ChatGPT. `replay` marks a transcript replay into a new chat. */
function renderItem(item: JsonObject, ctx: RenderContext, replay: boolean): string | undefined {
  const type = str(item.type) || (item.role ? "message" : "");
  switch (type) {
    case "message": {
      const role = str(item.role);
      const text = contentText(item.content, ctx).trim();
      if (!text) return undefined;
      if (role === "user") return `<user_message>\n${text}\n</user_message>`;
      if (role === "assistant")
        return replay ? `<your_previous_reply>\n${text}\n</your_previous_reply>` : undefined;
      return `<developer_message>\n${text}\n</developer_message>`;
    }
    case "function_call":
    case "custom_tool_call": {
      const callId = str(item.call_id);
      const name = str(item.name);
      if (callId) ctx.toolNamesByCallId.set(callId, name);
      if (!replay) return undefined;
      const args = type === "custom_tool_call" ? str(item.input) : str(item.arguments);
      return `<your_previous_tool_call name="${name}" call_id="${callId}">\n${truncateMiddle(args, MAX_REPLAY_TOOL_OUTPUT_CHARS)}\n</your_previous_tool_call>`;
    }
    case "function_call_output":
    case "custom_tool_call_output": {
      const callId = str(item.call_id);
      const name = ctx.toolNamesByCallId.get(callId) ?? "tool";
      const output = toolOutputText(item.output, ctx);
      const limit = replay ? MAX_REPLAY_TOOL_OUTPUT_CHARS : MAX_TOOL_OUTPUT_CHARS;
      return `<tool_result name="${name}" call_id="${callId}">\n${truncateMiddle(output, limit)}\n</tool_result>`;
    }
    case "reasoning":
      return undefined;
    case "compaction":
    case "compaction_summary": {
      const text =
        str(item.summary) || contentText(item.content, ctx) || str(item.encrypted_content);
      return text && !item.encrypted_content
        ? `<conversation_summary>\n${text}\n</conversation_summary>`
        : undefined;
    }
    default:
      return undefined;
  }
}

/** Stable identity of an input item; `null` for items ignored when aligning (reasoning). */
export function itemKey(item: unknown): string | null {
  if (!isObject(item)) return null;
  const type = str(item.type) || (item.role ? "message" : "");
  switch (type) {
    case "reasoning":
      return null;
    case "message": {
      const role = str(item.role);
      // Assistant messages are ours; Codex may normalize their text, so align by position.
      if (role === "assistant") return "m:assistant";
      return `m:${role}:${hash(JSON.stringify(item.content ?? ""))}`;
    }
    case "function_call":
      return `fc:${str(item.call_id)}`;
    case "custom_tool_call":
      return `cc:${str(item.call_id)}`;
    case "function_call_output":
      return `fo:${str(item.call_id)}`;
    case "custom_tool_call_output":
      return `co:${str(item.call_id)}`;
    default:
      return `x:${type}:${hash(JSON.stringify(item))}`;
  }
}

/** Index into `input` where unsent items start, or `undefined` when the history diverged. */
export function alignedDeltaStart(
  input: ReadonlyArray<unknown>,
  sentKeys: ReadonlyArray<string>,
): number | undefined {
  if (sentKeys.length === 0) return undefined;
  let matched = 0;
  for (let index = 0; index < input.length; index += 1) {
    const key = itemKey(input[index]);
    if (key === null) continue;
    if (matched === sentKeys.length) return index;
    if (key !== sentKeys[matched]) return undefined;
    matched += 1;
  }
  return matched === sentKeys.length ? input.length : undefined;
}

function protocolBlock(): string {
  return [
    "<codex_bridge_protocol>",
    "You are the model behind Codex, the coding agent, running on the user's own computer.",
    "Codex executes your tool calls locally on that machine (real files, real terminal, real MCP servers) and sends the results back to you in the next message. This is not a simulation.",
    "Do not use ChatGPT's own canvas, code interpreter, file downloads or connectors for the task: the user's workspace is only reachable through the Codex tools below. (You may use your own web search when the task needs fresh information from the internet.)",
    "",
    "HOW TO CALL A TOOL: put each call in its own fenced block, exactly like this:",
    "```t3_tool_call",
    '{"name": "exec_command", "arguments": {"cmd": "ls -la"}}',
    "```",
    "Rules:",
    '1. The block holds one JSON object with "name" (a tool name from <codex_tools>) and "arguments" (an object). For tools whose arguments list only `input: string`, pass {"input": "<raw text>"}.',
    "2. You may emit several blocks in one reply; they run in order. Write any short note to the user before the blocks.",
    "3. After your tool blocks, STOP. Never invent or predict tool results. Results come back as <tool_result> blocks.",
    "4. When the task is finished (or you need the user), reply with normal Markdown and NO tool block. That ends your turn.",
    "5. Follow <codex_instructions> as your system prompt. They come from Codex and override ChatGPT defaults.",
    "</codex_bridge_protocol>",
  ].join("\n");
}

export interface BuiltPrompt {
  readonly text: string;
  readonly imagePaths: ReadonlyArray<string>;
  readonly newConversation: boolean;
}

export function buildPrompt(input: {
  readonly items: ReadonlyArray<unknown>;
  readonly deltaStart: number | undefined;
  readonly tools: ReadonlyArray<BridgeTool>;
  readonly imageDir: string;
}): BuiltPrompt {
  const ctx: RenderContext = {
    imagePaths: [],
    imageDir: input.imageDir,
    toolNamesByCallId: new Map(),
  };
  const items = input.items.filter(isObject);

  if (input.deltaStart !== undefined) {
    // Record tool names from earlier calls so results can be labelled.
    for (const item of input.items.slice(0, input.deltaStart)) {
      if (isObject(item) && (item.type === "function_call" || item.type === "custom_tool_call")) {
        ctx.toolNamesByCallId.set(str(item.call_id), str(item.name));
      }
    }
    const parts = input.items
      .slice(input.deltaStart)
      .filter(isObject)
      .map((item) => renderItem(item, ctx, false))
      .filter((part): part is string => Boolean(part));
    const text =
      parts.length > 0
        ? parts.join("\n\n")
        : "<developer_message>\nContinue.\n</developer_message>";
    return {
      text: truncateMiddle(text, MAX_PROMPT_CHARS),
      imagePaths: ctx.imagePaths,
      newConversation: false,
    };
  }

  // Fresh conversation: leading system/developer messages become the instructions.
  let firstConversational = items.findIndex(
    (item) =>
      !(
        str(item.type || "message") === "message" &&
        ["developer", "system"].includes(str(item.role))
      ),
  );
  if (firstConversational < 0) firstConversational = items.length;
  const instructions = items
    .slice(0, firstConversational)
    .map((item) => contentText(item.content, ctx).trim())
    .filter(Boolean)
    .join("\n\n");
  const rest = items.slice(firstConversational);

  // The latest user message and everything after it are the live request.
  let lastUser = -1;
  for (let index = rest.length - 1; index >= 0; index -= 1) {
    if (str(rest[index]!.type || "message") === "message" && str(rest[index]!.role) === "user") {
      lastUser = index;
      break;
    }
  }
  // Keep directly preceding user items (such as the environment context) with the live request.
  let liveStart = lastUser < 0 ? rest.length : lastUser;
  while (
    liveStart > 0 &&
    str(rest[liveStart - 1]!.type || "message") === "message" &&
    str(rest[liveStart - 1]!.role) === "user"
  ) {
    liveStart -= 1;
  }
  const history = rest
    .slice(0, liveStart)
    .map((item) => renderItem(item, ctx, true))
    .filter((part): part is string => Boolean(part));
  const live = rest
    .slice(liveStart)
    .map((item) => renderItem(item, ctx, false))
    .filter((part): part is string => Boolean(part));

  const sections = [
    protocolBlock(),
    `<codex_instructions>\n${instructions || "(none)"}\n</codex_instructions>`,
    `<codex_tools>\n${renderToolCatalog(input.tools)}\n</codex_tools>`,
    history.length > 0
      ? `<earlier_conversation note="Transcript of this Codex task so far. Continue from it.">\n${history.join("\n\n")}\n</earlier_conversation>`
      : "",
    live.join("\n\n") || "<developer_message>\nContinue.\n</developer_message>",
  ].filter(Boolean);
  return {
    text: truncateMiddle(sections.join("\n\n"), MAX_PROMPT_CHARS),
    imagePaths: ctx.imagePaths,
    newConversation: true,
  };
}

const SHELL_ALIASES = new Set([
  "bash",
  "shell",
  "sh",
  "run_command",
  "run",
  "terminal",
  "execute",
  "exec",
  "run_shell_command",
]);

function shellJoin(argv: ReadonlyArray<unknown>): string {
  return argv
    .map((arg) => {
      const value = String(arg);
      return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;
    })
    .join(" ");
}

export interface ResolvedCall {
  readonly tool: BridgeTool;
  readonly arguments: Record<string, unknown>;
}

/** Maps a parsed call onto a Codex tool, repairing the common argument mix-ups. */
export function resolveToolCall(
  call: Pick<ParsedToolCall, "name" | "arguments">,
  tools: ReadonlyArray<BridgeTool>,
): ResolvedCall | { readonly error: string } {
  const byName = (name: string) =>
    tools.find((tool) => tool.callName === name) ??
    tools.find((tool) => tool.name === name) ??
    tools.find((tool) => `${tool.namespace}.${tool.name}` === name);
  let tool = byName(call.name);
  let args: Record<string, unknown> = { ...call.arguments };
  if (!tool && SHELL_ALIASES.has(call.name.toLowerCase()))
    tool = byName("exec_command") ?? byName("shell");
  if (!tool) {
    return {
      error: `Unknown tool "${call.name}". Available tools: ${tools.map((t) => t.callName).join(", ")}.`,
    };
  }
  if (tool.name === "exec_command") {
    if (args.cmd === undefined) {
      const command = args.command ?? args.script ?? args.input;
      if (command !== undefined) {
        args.cmd = command;
        delete args.command;
        delete args.script;
        delete args.input;
      }
    }
    if (Array.isArray(args.cmd)) args.cmd = shellJoin(args.cmd);
    if (args.workdir === undefined && typeof args.cwd === "string") {
      args.workdir = args.cwd;
      delete args.cwd;
    }
  }
  if (tool.kind === "custom") {
    const raw = args.input ?? args.patch ?? args.text ?? args.content;
    args = { input: typeof raw === "string" ? raw : JSON.stringify(raw ?? "") };
  }
  return { tool, arguments: args };
}

export function toolCallItem(resolved: ResolvedCall): JsonObject {
  const callId = newId("call");
  if (resolved.tool.kind === "custom") {
    return {
      type: "custom_tool_call",
      id: newId("ctc"),
      call_id: callId,
      name: resolved.tool.name,
      input: str(resolved.arguments.input),
      status: "completed",
    };
  }
  return {
    type: "function_call",
    id: newId("fc"),
    call_id: callId,
    name: resolved.tool.name,
    ...(resolved.tool.namespace ? { namespace: resolved.tool.namespace } : {}),
    arguments: JSON.stringify(resolved.arguments),
    status: "completed",
  };
}

class SessionStore {
  private readonly file: string;
  private sessions: Record<string, BridgeSessionState> = {};

  constructor(profileDir: string) {
    this.file = NodePath.join(profileDir, "codex-bridge-sessions.json");
    try {
      const parsed: unknown = JSON.parse(NodeFS.readFileSync(this.file, "utf8"));
      if (isObject(parsed) && parsed.version === PROTOCOL_VERSION && isObject(parsed.sessions)) {
        this.sessions = parsed.sessions as Record<string, BridgeSessionState>;
      }
    } catch {
      // First run or unreadable state: start empty.
    }
  }

  get(key: string): BridgeSessionState | undefined {
    return this.sessions[key];
  }

  set(key: string, state: BridgeSessionState): void {
    this.sessions[key] = state;
    const entries = Object.entries(this.sessions).sort((a, b) =>
      b[1].updatedAt.localeCompare(a[1].updatedAt),
    );
    this.sessions = Object.fromEntries(entries.slice(0, 300));
    try {
      const tmp = `${this.file}.tmp-${process.pid}`;
      NodeFS.writeFileSync(
        tmp,
        JSON.stringify({ version: PROTOCOL_VERSION, sessions: this.sessions }),
        {
          mode: 0o600,
        },
      );
      NodeFS.renameSync(tmp, this.file);
    } catch {
      // Persistence is an optimization; a lost file only costs a transcript replay.
    }
  }
}

export interface ResponsesBridgeOptions {
  readonly host?: string;
  readonly port: number;
  readonly profileDir: string;
  readonly browserPath?: string;
  readonly useTemporaryChats?: boolean;
  readonly token?: string;
  /** Exit after this long without requests. 0 keeps running. */
  readonly idleExitMs?: number;
  readonly log?: (line: string) => void;
}

type TurnEngine = Pick<ChatGptWebBrowserEngine, "sendTurn" | "recoverPage" | "close">;

class SseWriter {
  private closed = false;
  private readonly res: NodeHttp.ServerResponse;
  constructor(res: NodeHttp.ServerResponse) {
    this.res = res;
  }
  event(type: string, payload: JsonObject): void {
    if (this.closed || this.res.writableEnded) return;
    this.res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
  }
  end(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.res.writableEnded) this.res.end();
  }
}

export function classifyFailure(error: unknown): { code: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ChatGptAuthRequiredError) {
    return {
      code: "chatgpt_web_signed_out",
      message: `ChatGPT Web is signed out. Run \`codex-chatgpt-web --signin\` (or sign in from T3 Code) and try again. ${message}`,
    };
  }
  // An oversized message is not a usage limit; reporting it as one makes Codex show
  // "Usage limit reached" and wait for a reset that never comes.
  if (isInputTooLarge(message)) {
    return {
      code: "context_length_exceeded",
      message: `The conversation is too long for one ChatGPT Web message, even after shortening it. Compact the thread (/compact) or start a new one. ${message}`,
    };
  }
  if (
    /rate.?limit|too many requests|usage limit|reached (?:your|the) (?:\w+ )?limit|HTTP 429/i.test(
      message,
    )
  ) {
    return { code: "rate_limit_exceeded", message };
  }
  return { code: "chatgpt_web_error", message };
}

export function isInputTooLarge(message: string): boolean {
  return /input size limit|HTTP 413|message (?:is )?too long/i.test(message);
}

function estimateTokens(chars: number): number {
  return Math.max(1, Math.ceil(chars / 4));
}

export async function startResponsesBridge(
  options: ResponsesBridgeOptions,
  createEngine: (opts: ConstructorParameters<typeof ChatGptWebBrowserEngine>[0]) => TurnEngine = (
    opts,
  ) => new ChatGptWebBrowserEngine(opts),
): Promise<{ readonly server: NodeHttp.Server; readonly close: () => Promise<void> }> {
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  NodeFS.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
  const engine = createEngine({
    profileDir: options.profileDir,
    ...(options.browserPath ? { browserPath: options.browserPath } : {}),
  });
  const store = new SessionStore(options.profileDir);
  const imageDir = NodePath.join(
    NodeOS.tmpdir(),
    `t3-chatgpt-web-bridge-${process.getuid?.() ?? "u"}`,
  );
  let activeRequests = 0;
  let lastActivity = Date.now();

  const runTurn = async (
    body: JsonObject,
    sessionKey: string,
    sse: SseWriter,
    signal: AbortSignal,
  ): Promise<void> => {
    const responseId = newId("resp");
    const model = str(body.model) || "gpt-6.2-sol-web";
    const effort = isObject(body.reasoning) ? str(body.reasoning.effort) : "";
    const target = resolveChatGptWebModelTarget(model.replace(/-web$/, ""), effort || undefined);
    const input = Array.isArray(body.input) ? body.input : [];
    const tools = collectBridgeTools(body.tools);
    const createdAt = Math.floor(Date.now() / 1000);
    sse.event("response.created", {
      response: {
        id: responseId,
        object: "response",
        created_at: createdAt,
        status: "in_progress",
        model,
        output: [],
      },
    });

    const previous = store.get(sessionKey);
    let deltaStart = previous ? alignedDeltaStart(input, previous.keys) : undefined;
    if (deltaStart !== undefined && !previous?.conversationUrl) deltaStart = undefined;
    const prompt = buildPrompt({ items: input, deltaStart, tools, imageDir });
    if (process.env.CHATGPT_WEB_BRIDGE_DEBUG === "1") {
      const debugDir = NodePath.join(options.profileDir, "bridge-debug");
      NodeFS.mkdirSync(debugDir, { recursive: true, mode: 0o700 });
      NodeFS.writeFileSync(
        NodePath.join(debugDir, "last-request.json"),
        JSON.stringify(body, null, 1),
        { mode: 0o600 },
      );
      NodeFS.writeFileSync(NodePath.join(debugDir, "last-prompt.txt"), prompt.text, {
        mode: 0o600,
      });
    }
    log(
      `[bridge] ${sessionKey.slice(0, 8)} model=${target.slug}/${effort || target.defaultEffort} ${prompt.newConversation ? "new-chat" : "continue"} prompt=${prompt.text.length}ch images=${prompt.imagePaths.length}`,
    );

    let outputIndex = 0;
    let reasoningItemId: string | undefined;
    let reasoningText = "";
    let messageItemId: string | undefined;
    let streamedProse = "";
    const ensureReasoning = () => {
      if (reasoningItemId) return reasoningItemId;
      reasoningItemId = newId("rs");
      sse.event("response.output_item.added", {
        output_index: outputIndex,
        item: { type: "reasoning", id: reasoningItemId, summary: [] },
      });
      sse.event("response.reasoning_summary_part.added", {
        item_id: reasoningItemId,
        output_index: outputIndex,
        summary_index: 0,
        part: { type: "summary_text", text: "" },
      });
      return reasoningItemId;
    };
    let reasoningIndex = -1;
    let messageIndex = -1;

    let conversationUrl = prompt.newConversation ? undefined : previous?.conversationUrl;
    let promptText = prompt.text;
    let imagePaths = prompt.imagePaths;
    let newConversation = prompt.newConversation;
    let parsed: ReturnType<typeof parseAssistantTurnOutput> | undefined;
    let rawText = "";
    let repairs = 0;
    let schemaLookups = 0;
    let transientRetries = 0;
    let sizeReductions = 0;

    for (;;) {
      if (signal.aborted) throw new ChatGptTurnCancelledError();
      let accumulated = "";
      let lastThought = "";
      try {
        const result = await engine.sendTurn({
          prompt: promptText,
          model: target,
          imagePaths,
          useTemporaryChats: options.useTemporaryChats ?? false,
          newConversation,
          ...(conversationUrl ? { conversationUrl } : {}),
          signal,
          onThought: (thought) => {
            if (!thought || thought === lastThought) return;
            const delta = thought.startsWith(lastThought)
              ? thought.slice(lastThought.length)
              : `\n${thought}`;
            lastThought = thought;
            if (!delta.trim()) return;
            const id = ensureReasoning();
            if (reasoningIndex < 0) {
              reasoningIndex = outputIndex;
              outputIndex += 1;
            }
            reasoningText += delta;
            sse.event("response.reasoning_summary_text.delta", {
              item_id: id,
              output_index: reasoningIndex,
              summary_index: 0,
              delta,
            });
          },
          onDelta: (delta) => {
            accumulated += delta;
            const prose = extractStreamableProse(accumulated);
            if (!prose.startsWith(streamedProse) || prose.length <= streamedProse.length) return;
            const next = prose.slice(streamedProse.length);
            if (!messageItemId) {
              messageItemId = newId("msg");
              messageIndex = outputIndex;
              outputIndex += 1;
              sse.event("response.output_item.added", {
                output_index: messageIndex,
                item: {
                  type: "message",
                  id: messageItemId,
                  role: "assistant",
                  status: "in_progress",
                  content: [],
                },
              });
              sse.event("response.content_part.added", {
                item_id: messageItemId,
                output_index: messageIndex,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
              });
            }
            streamedProse = prose;
            sse.event("response.output_text.delta", {
              item_id: messageItemId,
              output_index: messageIndex,
              content_index: 0,
              delta: next,
            });
          },
        });
        rawText = result.text;
        if (result.conversationUrl.startsWith(`${CHATGPT_ORIGIN}/c/`))
          conversationUrl = result.conversationUrl;
      } catch (error) {
        if (error instanceof ChatGptTurnCancelledError || signal.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const transient =
          error instanceof ChatGptTransientError ||
          /did not start a response|empty response|did not finish hydrating|page closed unexpectedly|has been closed|timeout/i.test(
            message,
          );
        // ChatGPT Web refuses messages over its input size (HTTP 413). Shorten the middle of the
        // prompt (older transcript), keeping the instructions at the start and the newest items.
        if (isInputTooLarge(message) && sizeReductions < 3 && !messageItemId) {
          sizeReductions += 1;
          const target = Math.max(20_000, Math.floor(promptText.length * 0.6));
          log(
            `[bridge] message too large for ChatGPT Web (${promptText.length}ch); retrying at ${target}ch`,
          );
          promptText = truncateMiddle(promptText, target);
          continue;
        }
        if (transient && transientRetries < 2 && !messageItemId) {
          transientRetries += 1;
          log(`[bridge] transient failure (${message}); retry ${transientRetries}`);
          if (transientRetries === 1) await engine.recoverPage().catch(() => {});
          else await engine.close().catch(() => {});
          continue;
        }
        throw error;
      }
      newConversation = false;
      imagePaths = [];
      parsed = parseAssistantTurnOutput(rawText);

      const lookups = parsed.toolCalls.filter((call) => call.name === TOOL_SCHEMA_LOOKUP);
      if (lookups.length > 0 && schemaLookups < 6) {
        schemaLookups += 1;
        const others = parsed.toolCalls.length - lookups.length;
        promptText = [
          ...lookups.map(
            (call) =>
              `<tool_result name="${TOOL_SCHEMA_LOOKUP}">\n${answerToolSchemaLookup(call.arguments, tools)}\n</tool_result>`,
          ),
          others > 0
            ? "<developer_message>\nYour other tool calls in that reply were not run. Send them again now that you have the schemas.\n</developer_message>"
            : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        log(`[bridge] answered ${lookups.length} tool schema lookup(s) locally`);
        continue;
      }

      const needsRepair = parsed.toolCalls.length === 0 && parsed.malformedToolCallCount > 0;
      const refused =
        parsed.toolCalls.length === 0 &&
        tools.length > 0 &&
        looksLikeInabilityRefusal(parsed.visibleText);
      if ((needsRepair || refused) && repairs < 2 && !messageItemId) {
        repairs += 1;
        promptText = needsRepair
          ? '<developer_message>\nYour last tool call block was not valid JSON, so nothing ran. Re-send the call(s) now: one ```t3_tool_call block per call, each holding a single JSON object {"name": ..., "arguments": {...}}. Escape newlines and quotes inside strings.\n</developer_message>'
          : "<developer_message>\nThe Codex tools are connected and run on the user's machine right now. Do the task by calling them with ```t3_tool_call blocks instead of declining.\n</developer_message>";
        log(
          `[bridge] ${needsRepair ? "malformed tool call" : "refusal"}; asking for a corrected reply`,
        );
        continue;
      }
      break;
    }

    // Build final items.
    const items: JsonObject[] = [];
    const outputKeys: string[] = [];
    if (reasoningItemId) {
      const item = {
        type: "reasoning",
        id: reasoningItemId,
        summary: [{ type: "summary_text", text: reasoningText }],
      };
      sse.event("response.reasoning_summary_text.done", {
        item_id: reasoningItemId,
        output_index: reasoningIndex,
        summary_index: 0,
        text: reasoningText,
      });
      sse.event("response.output_item.done", { output_index: reasoningIndex, item });
      items.push(item);
    }
    const visible = parsed?.visibleText ?? "";
    const resolvedCalls: ResolvedCall[] = [];
    const callErrors: string[] = [];
    for (const call of parsed?.toolCalls ?? []) {
      const resolved = resolveToolCall(call, tools);
      if ("error" in resolved) callErrors.push(resolved.error);
      else resolvedCalls.push(resolved);
    }
    let finalText = visible;
    if (resolvedCalls.length === 0 && callErrors.length > 0) {
      finalText = [visible, `_(The bridge could not run a tool call: ${callErrors.join(" ")})_`]
        .filter(Boolean)
        .join("\n\n");
    }
    if (finalText || messageItemId) {
      if (!messageItemId) {
        messageItemId = newId("msg");
        messageIndex = outputIndex;
        outputIndex += 1;
        sse.event("response.output_item.added", {
          output_index: messageIndex,
          item: {
            type: "message",
            id: messageItemId,
            role: "assistant",
            status: "in_progress",
            content: [],
          },
        });
      }
      const item = {
        type: "message",
        id: messageItemId,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: finalText, annotations: [] }],
      };
      sse.event("response.output_text.done", {
        item_id: messageItemId,
        output_index: messageIndex,
        content_index: 0,
        text: finalText,
      });
      sse.event("response.output_item.done", { output_index: messageIndex, item });
      items.push(item);
      outputKeys.push("m:assistant");
    }
    for (const resolved of resolvedCalls) {
      const item = toolCallItem(resolved);
      const index = outputIndex;
      outputIndex += 1;
      sse.event("response.output_item.added", { output_index: index, item });
      sse.event("response.output_item.done", { output_index: index, item });
      items.push(item);
      outputKeys.push(itemKey(item)!);
    }

    const inputChars = input.reduce<number>((sum, item) => sum + JSON.stringify(item).length, 0);
    const outputChars = rawText.length + reasoningText.length;
    sse.event("response.completed", {
      response: {
        id: responseId,
        object: "response",
        created_at: createdAt,
        status: "completed",
        model,
        output: items,
        usage: {
          input_tokens: estimateTokens(inputChars),
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: estimateTokens(outputChars),
          output_tokens_details: { reasoning_tokens: estimateTokens(reasoningText.length) },
          total_tokens: estimateTokens(inputChars + outputChars),
        },
      },
    });

    const inputKeys = input.map(itemKey).filter((key): key is string => key !== null);
    store.set(sessionKey, {
      ...(conversationUrl ? { conversationUrl } : {}),
      keys: [...inputKeys, ...outputKeys],
      model,
      updatedAt: new Date().toISOString(),
    });
    log(
      `[bridge] ${sessionKey.slice(0, 8)} done: ${resolvedCalls.length} tool call(s), ${finalText.length}ch text`,
    );
  };

  const server = NodeHttp.createServer((req, res) => {
    lastActivity = Date.now();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const authorized = !options.token || req.headers.authorization === `Bearer ${options.token}`;

    if (req.method === "GET" && url.pathname === "/health") {
      const state = readSessionState(options.profileDir);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          loggedIn: state?.logged_in ?? null,
          email: state?.email ?? null,
          activeRequests,
        }),
      );
      return;
    }
    if (!authorized) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: "Invalid bridge token.", type: "invalid_request_error" },
        }),
      );
      return;
    }
    if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: CHATGPT_WEB_CODEX_MODELS.map((m) => ({
            id: m.slug,
            object: "model",
            owned_by: "chatgpt-web",
          })),
        }),
      );
      return;
    }
    if (req.method !== "POST" || !/^\/(v1\/)?responses$/.test(url.pathname)) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ error: { message: `Unsupported route ${req.method} ${url.pathname}` } }),
      );
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let body: JsonObject;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Request body is not JSON." } }));
        return;
      }
      const sessionKey =
        (typeof req.headers["session-id"] === "string" && req.headers["session-id"]) ||
        str(body.prompt_cache_key) ||
        "default";
      const agentName = (() => {
        try {
          const meta = JSON.parse(
            String(req.headers["x-codex-turn-metadata"] ?? "{}"),
          ) as JsonObject;
          return str(meta.agent_name);
        } catch {
          return "";
        }
      })();
      const key = agentName && agentName !== "/root" ? `${sessionKey}:${agentName}` : sessionKey;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.flushHeaders();
      const sse = new SseWriter(res);
      const abort = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) abort.abort();
      });
      activeRequests += 1;
      runTurn(body, key, sse, abort.signal)
        .catch((error: unknown) => {
          if (error instanceof ChatGptTurnCancelledError || abort.signal.aborted) {
            log(`[bridge] ${key.slice(0, 8)} cancelled`);
            return;
          }
          const failure = classifyFailure(error);
          log(`[bridge] ${key.slice(0, 8)} failed: ${failure.message}`);
          sse.event("response.failed", {
            response: { id: newId("resp"), object: "response", status: "failed", error: failure },
          });
        })
        .finally(() => {
          activeRequests -= 1;
          lastActivity = Date.now();
          sse.end();
        });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "127.0.0.1", () => resolve());
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  log(
    `[bridge] ChatGPT Web Responses bridge listening on http://${options.host ?? "127.0.0.1"}:${options.port}/v1 (profile ${options.profileDir})`,
  );

  const close = async () => {
    clearInterval(idleTimer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await engine.close().catch(() => {});
  };
  const idleTimer = setInterval(() => {
    if (!options.idleExitMs || activeRequests > 0) return;
    if (Date.now() - lastActivity > options.idleExitMs) {
      log("[bridge] idle; exiting");
      void close().finally(() => process.exit(0));
    }
  }, 60_000);
  idleTimer.unref();
  return { server, close };
}

interface WebModelSpec {
  readonly slug: string;
  readonly displayName: string;
  readonly description: string;
  readonly efforts: ReadonlyArray<string>;
  readonly defaultEffort: string;
  readonly contextWindow: number;
  readonly visibility: "list" | "hide";
}

const SOL_EFFORTS = ["low", "medium", "high", "xhigh"];

export const CHATGPT_WEB_CODEX_MODELS: ReadonlyArray<WebModelSpec> = [
  {
    slug: "gpt-6.2-sol-web",
    displayName: "GPT-6.2 Sol (Web)",
    description: "GPT-6.2 Sol through your ChatGPT Web plan.",
    efforts: SOL_EFFORTS,
    defaultEffort: "high",
    contextWindow: 200_000,
    visibility: "list",
  },
  {
    slug: "gpt-6-sol-web",
    displayName: "GPT-6 Sol (Web)",
    description: "GPT-6 Sol through your ChatGPT Web plan.",
    efforts: SOL_EFFORTS,
    defaultEffort: "high",
    contextWindow: 200_000,
    visibility: "list",
  },
  {
    slug: "gpt-5.6-sol-web",
    displayName: "GPT-5.6 Sol (Web)",
    description: "GPT-5.6 Sol through your ChatGPT Web plan.",
    efforts: SOL_EFFORTS,
    defaultEffort: "high",
    contextWindow: 200_000,
    visibility: "list",
  },
  {
    slug: "gpt-6.2-instant-web",
    displayName: "GPT-6.2 Instant (Web)",
    description: "Fast GPT-6.2 through your ChatGPT Web plan.",
    efforts: ["low"],
    defaultEffort: "low",
    contextWindow: 120_000,
    visibility: "list",
  },
  {
    slug: "gpt-6-pro-web",
    displayName: "GPT-6 Pro (Web)",
    description: "GPT-6 Pro through your ChatGPT Web plan. Slow; for the hardest problems.",
    efforts: ["xhigh"],
    defaultEffort: "xhigh",
    contextWindow: 200_000,
    visibility: "list",
  },
  {
    slug: "gpt-5.6-pro-web",
    displayName: "GPT-5.6 Pro (Web)",
    description: "GPT-5.6 Pro through your ChatGPT Web plan.",
    efforts: ["xhigh"],
    defaultEffort: "xhigh",
    contextWindow: 200_000,
    visibility: "list",
  },
];

const EFFORT_DESCRIPTIONS: Record<string, string> = {
  low: "Instant: fastest replies",
  medium: "Balanced reasoning",
  high: "Deeper reasoning (default)",
  xhigh: "Extra high reasoning",
};

const FALLBACK_BASE_INSTRUCTIONS = [
  "You are Codex, a coding agent working in the user's workspace on their computer.",
  "Use the tools to inspect files, run commands and edit code; verify your changes by running the relevant checks.",
  "Persist until the user's request is fully handled, then give a short summary of what changed and how you verified it.",
  "Edit files with apply_patch. Prefer rg for searching. Never revert changes you did not make.",
].join("\n");

/**
 * Codex's own prompt messages for a model family without code mode, taken from the local
 * Codex model cache so the Web models get the same instructions as native Codex models.
 */
function inheritedModelMessages(): JsonObject | undefined {
  const codexHome = process.env.CODEX_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".codex");
  try {
    const cache: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(codexHome, "models_cache.json"), "utf8"),
    );
    const models =
      isObject(cache) && Array.isArray(cache.models) ? cache.models.filter(isObject) : [];
    const usable = (model: JsonObject) => {
      const messages = model.model_messages;
      if (!isObject(messages)) return false;
      const template = str(messages.instructions_template);
      return template.length > 0 && !/\bexec\b|tools\.|code mode|isolate/.test(template);
    };
    const preferred =
      models.find((model) => str(model.slug) === "gpt-5.6-luna" && usable(model)) ??
      models.find(usable);
    return preferred && isObject(preferred.model_messages) ? preferred.model_messages : undefined;
  } catch {
    return undefined;
  }
}

/** A `model_catalog_json` document: Web models with plain function tools, no code mode. */
export function buildCodexModelCatalog(): JsonObject {
  const modelMessages = inheritedModelMessages();
  return {
    models: CHATGPT_WEB_CODEX_MODELS.map((spec, index) => ({
      ...(modelMessages
        ? { model_messages: modelMessages }
        : { base_instructions: FALLBACK_BASE_INSTRUCTIONS }),
      slug: spec.slug,
      display_name: spec.displayName,
      description: spec.description,
      default_reasoning_level: spec.defaultEffort,
      supported_reasoning_levels: spec.efforts.map((effort) => ({
        effort,
        description: EFFORT_DESCRIPTIONS[effort] ?? effort,
      })),
      shell_type: "unified_exec",
      visibility: spec.visibility,
      supported_in_api: true,
      priority: index + 1,
      additional_speed_tiers: [],
      service_tiers: [],
      available_access_programs: {
        cyber: ["standard"],
        daybreak_availability: "unavailable_for_model",
      },
      availability_nux: null,
      upgrade: null,
      include_skills_usage_instructions: true,
      include_plugin_usage_instructions: true,
      include_apps_usage_instructions: false,
      default_reasoning_summary: "auto",
      support_verbosity: false,
      default_verbosity: "medium",
      apply_patch_tool_type: "freeform",
      web_search_tool_type: "text",
      truncation_policy: { mode: "tokens", limit: 10_000 },
      supports_image_detail_original: false,
      context_window: spec.contextWindow,
      max_context_window: spec.contextWindow,
      effective_context_window_percent: 90,
      experimental_supported_tools: [],
      input_modalities: ["text", "image"],
      supports_search_tool: false,
      supports_experimental_context: false,
      use_responses_lite: false,
      supports_reasoning_effort_updates: true,
      node_repl_auto_review_required: false,
      node_repl_disabled: true,
      tool_mode: "default",
      multi_agent_version: "v1",
      multi_agent_reasoning_effort: spec.defaultEffort,
    })),
  };
}
