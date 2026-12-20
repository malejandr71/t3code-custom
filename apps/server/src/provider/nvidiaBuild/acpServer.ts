// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/extends-native-error -- Standalone ACP stdio worker process outside the Effect runtime.
/* oxlint-disable t3code/no-global-process-runtime -- Standalone ACP worker process outside the Effect runtime. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { expandHome } from "../chatgptWeb/browserEngine.ts";
import { ChatGptWebToolExecutor, type SessionMcpServerConfig } from "../chatgptWeb/toolExecutor.ts";
import {
  buildAgentSystemEnvelope,
  discoverAllPluginsAndSkills,
  discoverSkillsForCwd,
  parseAssistantTurnOutput,
  type ParsedToolCall,
} from "../chatgptWeb/toolProtocol.ts";
import {
  FALLBACK_NVIDIA_BUILD_MODELS,
  fetchNvidiaBuildModels,
  isLikelyNonChatModel,
  normalizeNvidiaBaseUrl,
  type NvidiaBuildModelEntry,
} from "./modelCatalog.ts";
import {
  NvidiaAuthError,
  NvidiaCancelledError,
  NvidiaToolsUnsupportedError,
  streamNvidiaChatCompletion,
  type OpenAiChatMessage,
  type OpenAiContentPart,
  type OpenAiToolDefinition,
} from "./openaiClient.ts";

type AgentMode = "auto" | "ask" | "plan" | "chat";
type ThoughtLevel = "low" | "medium" | "high";

const MAX_TOOL_ROUNDS = 80;
const MAX_PERSISTED_MESSAGES = 120;

const MUTATING_TOOLS = new Set([
  "bash",
  "shell",
  "run_command",
  "write_file",
  "edit_file",
  "delete_file",
  "move_file",
]);

const OPENAI_TOOL_DEFINITIONS: ReadonlyArray<OpenAiToolDefinition> = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read contents of a local file, optionally specifying 1-based start_line and end_line.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute or cwd-relative file path." },
          start_line: { type: "number" },
          end_line: { type: "number" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite (or append to) a local file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
          append: { type: "boolean" },
          executable: { type: "boolean" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Apply exact text replacements in an existing file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                target: { type: "string" },
                replacement: { type: "string" },
              },
              required: ["target", "replacement"],
            },
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a file or directory.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "move_file",
      description: "Move or rename a file or directory.",
      parameters: {
        type: "object",
        properties: {
          source: { type: "string" },
          destination: { type: "string" },
        },
        required: ["source", "destination"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files and directories under a path.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          max_depth: { type: "number" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "glob",
      description: "Find files matching a glob pattern.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          cwd: { type: "string" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Search file contents with a regex or substring pattern.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
          glob: { type: "string" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run a shell command in the workspace.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          cwd: { type: "string" },
          timeout_sec: { type: "number" },
          background: { type: "boolean" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "manage_task",
      description: "Manage background tasks started with bash(background=true).",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "status", "send_input", "kill"] },
          task_id: { type: "string" },
          input: { type: "string" },
          wait_sec: { type: "number" },
        },
        required: ["action"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "view_image",
      description: "Inspect a local image file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_web",
      description: "Search the web for documentation or facts.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          max_results: { type: "number" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_url",
      description: "Fetch text content from a web URL.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string" },
          max_chars: { type: "number" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_plan",
      description: "Publish a live multi-step checklist in the UI.",
      parameters: {
        type: "object",
        properties: {
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "done", "skipped", "failed"],
                },
              },
              required: ["title", "status"],
            },
          },
        },
        required: ["steps"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "t3_code_tool",
      description: "Invoke T3 Code native host tools (use tool_name='list' to inspect schemas).",
      parameters: {
        type: "object",
        properties: {
          tool_name: { type: "string" },
          arguments: { type: "object" },
          filter: { type: "string" },
        },
        required: ["tool_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_plugins_skills",
      description: "Search installed T3 plugins and local skills.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "number" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "mcp_list",
      description: "List attached MCP servers or tools on a specific server.",
      parameters: {
        type: "object",
        properties: { server: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "mcp_call",
      description: "Call a tool on an attached MCP server.",
      parameters: {
        type: "object",
        properties: {
          server: { type: "string" },
          tool: { type: "string" },
          arguments: { type: "object" },
        },
        required: ["server", "tool"],
      },
    },
  },
];

interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string; readonly data?: unknown };
}

interface AcpSessionState {
  readonly id: string;
  cwd: string;
  model: string;
  thoughtLevel: ThoughtLevel;
  mode: AgentMode;
  executor: ChatGptWebToolExecutor;
  messages: OpenAiChatMessage[];
  activeAbort: AbortController | null;
  activePromise: Promise<void> | null;
}

interface PersistedSessionRecord {
  readonly id: string;
  readonly cwd: string;
  readonly model: string;
  readonly thoughtLevel: ThoughtLevel;
  readonly mode: AgentMode;
  readonly messages: OpenAiChatMessage[];
  readonly updatedAt: string;
}

class RpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

function sessionStorageFile(dataDir: string, sessionId: string): string {
  const hash = NodeCrypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return NodePath.join(dataDir, "sessions", `${hash}.json`);
}

function readPersistedSession(
  dataDir: string,
  sessionId: string,
): PersistedSessionRecord | undefined {
  try {
    const parsed = JSON.parse(
      NodeFS.readFileSync(sessionStorageFile(dataDir, sessionId), "utf8"),
    ) as PersistedSessionRecord;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      parsed.id === sessionId &&
      Array.isArray(parsed.messages)
    ) {
      return parsed;
    }
  } catch {
    // Missing or unreadable session record.
  }
  return undefined;
}

function sanitizeMessageHistory(messages: ReadonlyArray<OpenAiChatMessage>): OpenAiChatMessage[] {
  const sanitized: OpenAiChatMessage[] = [];
  let activeToolIds = new Set<string>();

  for (const msg of messages) {
    if (msg.role === "tool") {
      if (activeToolIds.has(msg.tool_call_id)) {
        sanitized.push(msg);
        activeToolIds.delete(msg.tool_call_id);
      }
      continue;
    }
    if (activeToolIds.size > 0) {
      // Close out an incomplete assistant(tool_calls) turn if tool results were truncated away.
      const prev = sanitized[sanitized.length - 1];
      if (prev?.role === "assistant" && prev.tool_calls && prev.tool_calls.length > 0) {
        const answered = prev.tool_calls.filter((tc) => !activeToolIds.has(tc.id));
        if (answered.length === 0) {
          if (prev.content) {
            const { tool_calls: _drop, ...withoutCalls } = prev;
            sanitized[sanitized.length - 1] = withoutCalls;
          } else {
            sanitized.pop();
          }
        } else {
          sanitized[sanitized.length - 1] = { ...prev, tool_calls: answered };
        }
      }
      activeToolIds = new Set<string>();
    }
    sanitized.push(msg);
    if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) {
      activeToolIds = new Set(msg.tool_calls.map((tc) => tc.id));
    }
  }

  // Drop trailing unresolved assistant(tool_calls) on load/persist.
  if (activeToolIds.size > 0) {
    const prev = sanitized[sanitized.length - 1];
    if (prev?.role === "assistant" && prev.tool_calls && prev.tool_calls.length > 0) {
      const answered = prev.tool_calls.filter((tc) => !activeToolIds.has(tc.id));
      if (answered.length === 0) {
        if (prev.content) {
          const { tool_calls: _drop, ...withoutCalls } = prev;
          sanitized[sanitized.length - 1] = withoutCalls;
        } else {
          sanitized.pop();
        }
      } else {
        sanitized[sanitized.length - 1] = { ...prev, tool_calls: answered };
      }
    }
  }

  return sanitized;
}

function trimMessagesAtTurnBoundary(
  messages: ReadonlyArray<OpenAiChatMessage>,
  maxCount: number,
): OpenAiChatMessage[] {
  const clean = sanitizeMessageHistory(messages);
  if (clean.length <= maxCount) return clean;
  let start = clean.length - maxCount;
  while (start < clean.length && clean[start]?.role !== "user") {
    start += 1;
  }
  return start < clean.length ? sanitizeMessageHistory(clean.slice(start)) : [];
}

function flattenMessagesWithoutNativeTools(
  messages: ReadonlyArray<OpenAiChatMessage>,
): OpenAiChatMessage[] {
  const flattened: OpenAiChatMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) {
      const callSummary = msg.tool_calls
        .map((tc) => `[Tool call: ${tc.function.name}(${tc.function.arguments})]`)
        .join("\n");
      flattened.push({
        role: "assistant",
        content: [msg.content ?? "", callSummary].filter(Boolean).join("\n"),
      });
      continue;
    }
    if (msg.role === "tool") {
      flattened.push({
        role: "user",
        content: `<tool_result id="${msg.tool_call_id}">\n${msg.content}\n</tool_result>`,
      });
      continue;
    }
    flattened.push(msg);
  }
  return flattened;
}

function writePersistedSession(dataDir: string, session: AcpSessionState): void {
  const filePath = sessionStorageFile(dataDir, session.id);
  try {
    NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
    const trimmedMessages = trimMessagesAtTurnBoundary(session.messages, MAX_PERSISTED_MESSAGES);
    const payload: PersistedSessionRecord = {
      id: session.id,
      cwd: session.cwd,
      model: session.model,
      thoughtLevel: session.thoughtLevel,
      mode: session.mode,
      messages: trimmedMessages,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    NodeFS.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    NodeFS.renameSync(tmp, filePath);
  } catch {
    // Best-effort persistence.
  }
}

function deletePersistedSession(dataDir: string, sessionId: string): void {
  try {
    NodeFS.rmSync(sessionStorageFile(dataDir, sessionId), { force: true });
  } catch {
    // Ignore missing session files.
  }
}

function parseToolArguments(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function buildNativeSystemPrompt(session: AcpSessionState): string {
  const index = discoverAllPluginsAndSkills(session.cwd);
  const skills = discoverSkillsForCwd(session.cwd);
  const mcpServers = session.executor.listServerSummaries();
  const mcpList =
    mcpServers.length > 0
      ? mcpServers.map((s) => `- ${s.name} (${s.transport})`).join("\n")
      : "None attached.";
  const skillList =
    skills.length > 0
      ? skills
          .map((s) => `- ${s.name}: ${s.path}${s.description ? ` - ${s.description}` : ""}`)
          .join("\n")
      : "No local skills indexed.";

  return [
    `You are an autonomous software engineering assistant running inside T3 Code on ${process.platform} (${NodeOS.arch()}), working directory: ${session.cwd}.`,
    `Current session mode: ${session.mode}.`,
    session.mode === "plan"
      ? "PLAN MODE (READ-ONLY): Do not modify files or execute mutating commands. Investigate using read-only tools and present a clear plan."
      : "Use the provided tools directly whenever inspecting files, editing code, running commands, or querying MCP servers. Verify changes before concluding.",
    "Format responses in clean GitHub-Flavored Markdown.",
    "",
    "## Attached MCP Servers",
    mcpList,
    "",
    `## Local Skills (${index.pluginCount} plugins, ${index.skillCount} skills searchable via search_plugins_skills)`,
    skillList,
  ].join("\n");
}

function extractPromptContent(rawPrompt: unknown): {
  readonly userText: string;
  readonly imageDataUrls: ReadonlyArray<string>;
} {
  if (!Array.isArray(rawPrompt)) {
    return { userText: "", imageDataUrls: [] };
  }
  const textParts: string[] = [];
  const imageDataUrls: string[] = [];

  for (const block of rawPrompt) {
    if (typeof block !== "object" || block === null) continue;
    const item = block as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") {
      textParts.push(item.text);
    } else if (
      item.type === "resource" &&
      typeof item.resource === "object" &&
      item.resource !== null
    ) {
      const res = item.resource as Record<string, unknown>;
      if (typeof res.text === "string") {
        const uri = typeof res.uri === "string" ? ` (${res.uri})` : "";
        textParts.push(`[Resource${uri}]\n${res.text}`);
      }
    } else if (item.type === "resource_link" && typeof item.uri === "string") {
      textParts.push(`[Resource: ${item.uri}]`);
    } else if (item.type === "image" && typeof item.data === "string") {
      const mimeType = typeof item.mimeType === "string" ? item.mimeType : "image/png";
      imageDataUrls.push(`data:${mimeType};base64,${item.data}`);
    }
  }

  return { userText: textParts.join("\n\n"), imageDataUrls };
}

export async function runNvidiaBuildAcpServer(): Promise<void> {
  const defaultDataDir = NodePath.join(NodeOS.homedir(), ".t3", "nvidia-build", "default");
  const dataDir = expandHome(process.env.NVIDIA_BUILD_DATA_DIR?.trim() || defaultDataDir);
  const modelsCacheFile = NodePath.join(dataDir, "models-cache.json");
  const baseUrl = normalizeNvidiaBaseUrl(process.env.NVIDIA_BASE_URL);
  const apiKey = process.env.NVIDIA_API_KEY?.trim() || "";
  const label = process.env.NVIDIA_BUILD_LABEL?.trim() || "Nvidia Build";

  let cachedCatalog: ReadonlyArray<NvidiaBuildModelEntry> = FALLBACK_NVIDIA_BUILD_MODELS;
  let cachedNonChatModels: ReadonlyArray<NvidiaBuildModelEntry> = [];
  let lastCatalogAuthRejected = false;
  let lastCatalogErrorMessage: string | undefined;

  const refreshCatalog = async (): Promise<ReadonlyArray<NvidiaBuildModelEntry>> => {
    const result = await fetchNvidiaBuildModels({
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      cacheFile: modelsCacheFile,
    });
    cachedCatalog = result.models;
    cachedNonChatModels = result.nonChatModels;
    lastCatalogAuthRejected = result.authRejected;
    lastCatalogErrorMessage = result.errorMessage;
    return result.models;
  };

  const findNonChatModel = (slug: string): NvidiaBuildModelEntry | undefined =>
    cachedNonChatModels.find((m) => m.slug === slug);

  const sessions = new Map<string, AcpSessionState>();
  const pendingOutgoing = new Map<
    number,
    { readonly resolve: (val: unknown) => void; readonly reject: (err: Error) => void }
  >();
  let nextOutgoingId = 1;

  let clientCaps = {
    fsRead: false,
    fsWrite: false,
    terminal: false,
  };

  const writeMessage = (payload: Record<string, unknown>): void => {
    try {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    } catch {
      // Ignore closed stdout pipes during shutdown.
    }
  };

  const writeError = (
    id: string | number,
    code: number,
    message: string,
    data?: Record<string, unknown>,
  ): void => {
    writeMessage({
      id,
      error: {
        code,
        message,
        data: { provider: "nvidiaBuild", ...data },
      },
    });
  };

  const sendNotification = (method: string, params: Record<string, unknown>): void => {
    writeMessage({ method, params });
  };

  const rpcCallClient = (method: string, params: Record<string, unknown>): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextOutgoingId++;
      const timer = setTimeout(() => {
        pendingOutgoing.delete(id);
        reject(new Error(`Client RPC timed out for ${method}.`));
      }, 90_000);
      pendingOutgoing.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      writeMessage({ id, method, params });
    });

  const emitSessionUpdate = (sessionId: string, update: Record<string, unknown>): void => {
    sendNotification("session/update", { sessionId, update });
  };

  const findModel = (slug: string): NvidiaBuildModelEntry | undefined =>
    cachedCatalog.find((m) => m.slug === slug);

  const buildConfigOptions = (session: AcpSessionState) => {
    const modelEntry = findModel(session.model);
    const effortOptions = [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ];
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: session.model,
        options: cachedCatalog.map((m) => ({ value: m.slug, name: m.name })),
      },
      ...(modelEntry?.supportsThinking !== false
        ? [
            {
              id: "thought_level",
              name: "Reasoning Effort",
              category: "thought_level",
              type: "select",
              currentValue: session.thoughtLevel,
              options: effortOptions,
            },
          ]
        : []),
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: session.mode,
        options: [
          {
            value: "auto",
            name: "Auto (Full Autonomous)",
            description: "Full local file, terminal, and MCP tool execution.",
          },
          {
            value: "ask",
            name: "Ask (Supervised)",
            description: "Supervised execution with confirmation when needed.",
          },
          {
            value: "plan",
            name: "Plan (Read-Only)",
            description: "Read-only investigation without modifying files or running commands.",
          },
          {
            value: "chat",
            name: "Chat Only",
            description: "Direct Nvidia Build API conversation without local machine tools.",
          },
        ],
      },
    ];
  };

  const buildSessionModels = (currentModelId: string) => {
    const efforts = [
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
    ];
    return {
      currentModelId,
      availableModels: cachedCatalog.map((m) => ({
        modelId: m.slug,
        name: m.name,
        description: null,
        _meta: {
          supportsReasoningEffort: m.supportsThinking,
          ...(m.supportsThinking ? { reasoningEffort: "medium", reasoningEfforts: efforts } : {}),
        },
      })),
    };
  };

  const buildSessionModes = (mode: AgentMode) => ({
    currentModeId: mode,
    availableModes: [
      { id: "auto", name: "Auto", description: "Full autonomous execution" },
      { id: "ask", name: "Ask", description: "Supervised execution" },
      { id: "plan", name: "Plan", description: "Read-only exploration" },
      { id: "chat", name: "Chat", description: "API chat only" },
    ],
  });

  const requireSession = (sessionId: unknown): AcpSessionState => {
    if (typeof sessionId !== "string" || !sessions.has(sessionId)) {
      throw new RpcError(-32602, `Unknown sessionId '${String(sessionId)}'.`);
    }
    return sessions.get(sessionId)!;
  };

  const handleRequest = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    if (method === "initialize") {
      const caps = (params.clientCapabilities ?? {}) as {
        fs?: { readTextFile?: boolean; writeTextFile?: boolean };
        terminal?: boolean;
      };
      clientCaps = {
        fsRead: caps.fs?.readTextFile === true,
        fsWrite: caps.fs?.writeTextFile === true,
        terminal: caps.terminal === true,
      };
      return {
        protocolVersion: 1,
        agentInfo: {
          name: "t3-nvidia-build",
          title: label,
          version: "1.0.0",
        },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: true,
            embeddedContext: true,
          },
          mcpCapabilities: {
            http: true,
            stdio: true,
          },
          sessionCapabilities: {
            resume: {},
            delete: {},
          },
        },
        authMethods: [],
      };
    }

    const createExecutor = (
      sessionId: string,
      cwd: string,
      mcpServers: ReadonlyArray<SessionMcpServerConfig>,
    ): ChatGptWebToolExecutor =>
      new ChatGptWebToolExecutor({
        sessionId,
        cwd,
        env: process.env,
        supportsClientFsRead: clientCaps.fsRead,
        supportsClientFsWrite: clientCaps.fsWrite,
        supportsClientTerminal: clientCaps.terminal,
        mcpServers,
        rpcCall: rpcCallClient,
        emitUpdate: (update) => emitSessionUpdate(sessionId, update),
      });

    if (method === "session/new") {
      const models = await refreshCatalog();
      const cwd =
        typeof params.cwd === "string" && params.cwd.trim()
          ? NodePath.resolve(params.cwd)
          : NodeOS.homedir();
      const mcpServers = Array.isArray(params.mcpServers)
        ? (params.mcpServers as SessionMcpServerConfig[])
        : [];
      const defaultModel =
        models.find((m) => m.isDefault)?.slug ??
        models[0]?.slug ??
        FALLBACK_NVIDIA_BUILD_MODELS[0]!.slug;
      const sessionId = NodeCrypto.randomUUID();

      const session: AcpSessionState = {
        id: sessionId,
        cwd,
        model: defaultModel,
        thoughtLevel: "medium",
        mode: "auto",
        executor: createExecutor(sessionId, cwd, mcpServers),
        messages: [],
        activeAbort: null,
        activePromise: null,
      };
      sessions.set(sessionId, session);
      writePersistedSession(dataDir, session);

      return {
        sessionId,
        models: buildSessionModels(defaultModel),
        configOptions: buildConfigOptions(session),
        modes: buildSessionModes("auto"),
      };
    }

    if (method === "session/load" || method === "session/resume") {
      const models = await refreshCatalog();
      const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      if (!sessionId) {
        throw new RpcError(-32602, "Missing sessionId.");
      }

      const defaultModel =
        models.find((m) => m.isDefault)?.slug ??
        models[0]?.slug ??
        FALLBACK_NVIDIA_BUILD_MODELS[0]!.slug;
      const requestedCwd =
        typeof params.cwd === "string" && params.cwd.trim()
          ? NodePath.resolve(params.cwd)
          : undefined;
      const mcpServers = Array.isArray(params.mcpServers)
        ? (params.mcpServers as SessionMcpServerConfig[])
        : [];

      let session = sessions.get(sessionId);
      if (session) {
        if (requestedCwd) session.cwd = requestedCwd;
        if (mcpServers.length > 0 || requestedCwd) {
          session.executor.close();
          session.executor = createExecutor(sessionId, session.cwd, mcpServers);
        }
      } else {
        const persisted = readPersistedSession(dataDir, sessionId);
        const resolvedCwd = requestedCwd ?? persisted?.cwd ?? NodeOS.homedir();
        const persistedIsNonChat =
          persisted?.model !== undefined &&
          (findNonChatModel(persisted.model) !== undefined ||
            isLikelyNonChatModel({ slug: persisted.model }));
        const resolvedModel =
          persisted?.model && !persistedIsNonChat ? persisted.model : defaultModel;
        const resolvedThought: ThoughtLevel =
          persisted && ["low", "medium", "high"].includes(persisted.thoughtLevel)
            ? persisted.thoughtLevel
            : "medium";
        const resolvedMode: AgentMode =
          persisted && ["auto", "ask", "plan", "chat"].includes(persisted.mode)
            ? persisted.mode
            : "auto";

        session = {
          id: sessionId,
          cwd: resolvedCwd,
          model: resolvedModel,
          thoughtLevel: resolvedThought,
          mode: resolvedMode,
          executor: createExecutor(sessionId, resolvedCwd, mcpServers),
          messages: persisted?.messages ? sanitizeMessageHistory(persisted.messages) : [],
          activeAbort: null,
          activePromise: null,
        };
        sessions.set(sessionId, session);
      }

      writePersistedSession(dataDir, session);
      return {
        configOptions: buildConfigOptions(session),
        modes: buildSessionModes(session.mode),
      };
    }

    if (method === "session/cancel") {
      const session = sessions.get(String(params.sessionId ?? ""));
      session?.activeAbort?.abort();
      return {};
    }

    if (method === "session/delete" || method === "session/close") {
      const id = String(params.sessionId ?? "");
      const session = sessions.get(id);
      if (session) {
        session.activeAbort?.abort();
        session.executor.close();
        sessions.delete(id);
      }
      if (method === "session/delete" && id) {
        deletePersistedSession(dataDir, id);
      }
      return {};
    }

    if (method === "session/set_model") {
      const session = requireSession(params.sessionId);
      if (session.activeAbort) {
        throw new RpcError(-32603, "Wait for the current response before changing models.");
      }
      const modelId = String(params.modelId ?? params.model ?? "").trim();
      if (!modelId) {
        throw new RpcError(-32602, "Model ID cannot be empty.");
      }
      const nonChat = findNonChatModel(modelId);
      if (nonChat || isLikelyNonChatModel({ slug: modelId })) {
        const endpoints = nonChat?.supportedEndpoints?.join(", ");
        const endpointNote = endpoints ? ` (supported endpoints: ${endpoints})` : "";
        throw new RpcError(
          -32602,
          `Model '${modelId}' is not a chat-completions model${endpointNote} and cannot be used in chat.`,
        );
      }
      session.model = modelId;
      writePersistedSession(dataDir, session);
      return {};
    }

    if (method === "session/set_mode") {
      const session = requireSession(params.sessionId);
      const modeId = String(params.modeId ?? "").trim() as AgentMode;
      if (!["auto", "ask", "plan", "chat"].includes(modeId)) {
        throw new RpcError(-32602, `Unknown session mode '${modeId}'.`);
      }
      session.mode = modeId;
      writePersistedSession(dataDir, session);
      emitSessionUpdate(session.id, {
        sessionUpdate: "current_mode_update",
        currentModeId: modeId,
      });
      return {};
    }

    if (method === "session/set_config_option") {
      const session = requireSession(params.sessionId);
      if (session.activeAbort) {
        throw new RpcError(-32603, "Wait for the current response before changing options.");
      }
      const configId = String(params.configId ?? "");
      const value = String(params.value ?? "").trim();
      if (configId === "model") {
        if (!value) throw new RpcError(-32602, "Model ID cannot be empty.");
        const nonChat = findNonChatModel(value);
        if (nonChat || isLikelyNonChatModel({ slug: value })) {
          const endpoints = nonChat?.supportedEndpoints?.join(", ");
          const endpointNote = endpoints ? ` (supported endpoints: ${endpoints})` : "";
          throw new RpcError(
            -32602,
            `Model '${value}' is not a chat-completions model${endpointNote} and cannot be used in chat.`,
          );
        }
        session.model = value;
      } else if (configId === "thought_level") {
        if (!["low", "medium", "high"].includes(value)) {
          throw new RpcError(-32602, `Unknown reasoning effort '${value}'.`);
        }
        session.thoughtLevel = value as ThoughtLevel;
      } else if (configId === "mode") {
        if (!["auto", "ask", "plan", "chat"].includes(value)) {
          throw new RpcError(-32602, `Unknown mode '${value}'.`);
        }
        session.mode = value as AgentMode;
      } else {
        throw new RpcError(-32602, `Unknown configId '${configId}'.`);
      }
      writePersistedSession(dataDir, session);
      const configOptions = buildConfigOptions(session);
      emitSessionUpdate(session.id, { sessionUpdate: "config_option_update", configOptions });
      return { configOptions };
    }

    throw new RpcError(-32601, `Method not found: ${method}`);
  };

  const runPromptTurn = async (
    requestId: string | number,
    params: Record<string, unknown>,
  ): Promise<void> => {
    let session: AcpSessionState;
    try {
      session = requireSession(params.sessionId);
    } catch (err) {
      const rpcErr = err instanceof RpcError ? err : new RpcError(-32602, String(err));
      writeMessage({ id: requestId, error: { code: rpcErr.code, message: rpcErr.message } });
      return;
    }

    if (!apiKey) {
      writeError(
        requestId,
        -32000,
        `Nvidia Build API key is required for ${label}. Add your nvapi-... key in Settings → Providers → ${label} → Config or NVIDIA_API_KEY.`,
      );
      return;
    }

    if (lastCatalogAuthRejected) {
      writeError(
        requestId,
        -32000,
        `Nvidia Build authentication failed (${lastCatalogErrorMessage ?? "rejected by server"}). Check your NVIDIA_API_KEY in Provider Settings.`,
      );
      return;
    }

    const nonChatEntry = findNonChatModel(session.model);
    if (nonChatEntry || isLikelyNonChatModel({ slug: session.model })) {
      const endpoints = nonChatEntry?.supportedEndpoints?.join(", ");
      const endpointNote = endpoints ? ` (supported endpoints: ${endpoints})` : "";
      writeError(
        requestId,
        -32602,
        `Model '${session.model}' is not a chat-completions model${endpointNote} and cannot be used in chat. Switch to a chat model such as nvidia/nemotron-3.5-super-vl-120b-a12b, nvidia/nemotron-3.5-lightning-30b-a3b, or qwen/qwen4-35b-a3b.`,
        { model: session.model },
      );
      return;
    }

    if (session.activeAbort) {
      writeError(requestId, -32603, "Another prompt turn is already in progress on this session.");
      return;
    }

    const abortController = new AbortController();
    session.activeAbort = abortController;
    const messagesBeforeTurn = session.messages.length;

    try {
      const { userText, imageDataUrls } = extractPromptContent(params.prompt);
      if (!userText.trim() && imageDataUrls.length === 0) {
        writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
        return;
      }

      const modelMeta = findModel(session.model);
      if (imageDataUrls.length > 0 && modelMeta?.supportsVision === false) {
        writeError(
          requestId,
          -32602,
          `Model '${session.model}' does not support image inputs. Switch to a vision model such as nvidia/nemotron-3.5-super-vl-120b-a12b or qwen/qwen4-35b-a3b.`,
          { model: session.model },
        );
        return;
      }
      const useTools = session.mode !== "chat";
      let useNativeTools = useTools && (modelMeta?.supportsTools ?? true);
      const reasoningEffort =
        modelMeta?.supportsThinking !== false ? session.thoughtLevel : undefined;

      const userContent: string | ReadonlyArray<OpenAiContentPart> =
        imageDataUrls.length > 0
          ? [
              ...(userText.trim() ? [{ type: "text" as const, text: userText }] : []),
              ...imageDataUrls.map((url) => ({
                type: "image_url" as const,
                image_url: { url },
              })),
            ]
          : userText;

      session.messages.push({ role: "user", content: userContent });

      const buildFallbackSystemPrompt = async (): Promise<string> => {
        const index = discoverAllPluginsAndSkills(session.cwd);
        const t3ToolNames = await session.executor.listT3CodeToolNames().catch(() => []);
        return buildAgentSystemEnvelope({
          cwd: session.cwd,
          mcpServers: session.executor.listServerSummaries(),
          skills: discoverSkillsForCwd(session.cwd),
          pluginCount: index.pluginCount,
          skillCount: index.skillCount,
          t3CodeToolCount: t3ToolNames.length,
        });
      };

      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        if (abortController.signal.aborted) {
          writeMessage({ id: requestId, result: { stopReason: "cancelled" } });
          return;
        }

        const systemContent = useTools
          ? useNativeTools
            ? buildNativeSystemPrompt(session)
            : await buildFallbackSystemPrompt()
          : `You are a helpful assistant running inside T3 Code via ${label}. Format answers cleanly in GitHub-Flavored Markdown.`;

        const historyMessages = useNativeTools
          ? sanitizeMessageHistory(session.messages)
          : flattenMessagesWithoutNativeTools(session.messages);
        const requestMessages: OpenAiChatMessage[] = [
          { role: "system", content: systemContent },
          ...historyMessages,
        ];

        let completionResult;
        try {
          completionResult = await streamNvidiaChatCompletion({
            baseUrl,
            apiKey,
            model: session.model,
            messages: requestMessages,
            ...(useNativeTools ? { tools: OPENAI_TOOL_DEFINITIONS } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            signal: abortController.signal,
            onThought: (thoughtDelta) => {
              emitSessionUpdate(session.id, {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: thoughtDelta },
              });
            },
            onDelta: (textDelta) => {
              // When in text-protocol fallback mode, hold back fenced t3_tool_call streaming cleanly at turn end if needed.
              if (useNativeTools || !useTools) {
                emitSessionUpdate(session.id, {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: textDelta },
                });
              }
            },
          });
        } catch (err) {
          if (err instanceof NvidiaToolsUnsupportedError && useNativeTools) {
            useNativeTools = false;
            round -= 1;
            continue;
          }
          throw err;
        }

        if (useNativeTools && completionResult.toolCalls.length > 0) {
          session.messages.push({
            role: "assistant",
            content: completionResult.content || null,
            ...(completionResult.reasoningContent
              ? { reasoning_content: completionResult.reasoningContent }
              : {}),
            tool_calls: completionResult.toolCalls,
          });

          for (const tc of completionResult.toolCalls) {
            if (abortController.signal.aborted) {
              writeMessage({ id: requestId, result: { stopReason: "cancelled" } });
              return;
            }
            const parsedCall: ParsedToolCall = {
              id: tc.id,
              name: tc.function.name,
              arguments: parseToolArguments(tc.function.arguments),
            };
            if (session.mode === "plan" && MUTATING_TOOLS.has(parsedCall.name)) {
              session.messages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: `Session is in Read-Only Plan mode; mutating tool '${parsedCall.name}' is disabled.`,
              });
              continue;
            }
            const outcome = await session.executor.execute(parsedCall, abortController.signal);
            session.messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: outcome.outputText,
            });
          }

          writePersistedSession(dataDir, session);
          continue;
        }

        if (!useNativeTools && useTools) {
          const parsed = parseAssistantTurnOutput(completionResult.content);
          if (parsed.visibleText) {
            emitSessionUpdate(session.id, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: parsed.visibleText },
            });
          }
          if (parsed.toolCalls.length > 0) {
            session.messages.push({ role: "assistant", content: completionResult.content });
            const blocks: string[] = [];
            for (const call of parsed.toolCalls) {
              if (abortController.signal.aborted) {
                writeMessage({ id: requestId, result: { stopReason: "cancelled" } });
                return;
              }
              if (session.mode === "plan" && MUTATING_TOOLS.has(call.name)) {
                blocks.push(
                  `<tool_result name="${call.name}" status="error">\nSession is in Read-Only Plan mode; mutating tool '${call.name}' is disabled.\n</tool_result>`,
                );
                continue;
              }
              const outcome = await session.executor.execute(call, abortController.signal);
              blocks.push(
                `<tool_result name="${outcome.name}" status="${outcome.ok ? "ok" : "error"}">\n${outcome.outputText}\n</tool_result>`,
              );
            }
            session.messages.push({
              role: "user",
              content: `<t3_tool_results>\n${blocks.join("\n\n")}\n</t3_tool_results>\nContinue the task.`,
            });
            writePersistedSession(dataDir, session);
            continue;
          }
        }

        session.messages.push({
          role: "assistant",
          content: completionResult.content,
        });
        writePersistedSession(dataDir, session);
        writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
        return;
      }

      emitSessionUpdate(session.id, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "\n\nReached maximum tool execution rounds for a single prompt.",
        },
      });
      writePersistedSession(dataDir, session);
      writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
    } catch (error) {
      if (session.messages.length > messagesBeforeTurn) {
        session.messages.splice(messagesBeforeTurn);
      }
      if (error instanceof NvidiaCancelledError || abortController.signal.aborted) {
        writeMessage({ id: requestId, result: { stopReason: "cancelled" } });
      } else if (error instanceof NvidiaAuthError) {
        writeError(requestId, -32000, error.message, { model: session.model });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        writeError(requestId, -32603, message, { model: session.model });
      }
    } finally {
      if (session.activeAbort === abortController) {
        session.activeAbort = null;
      }
    }
  };

  const cleanup = () => {
    for (const session of sessions.values()) {
      session.activeAbort?.abort();
      session.executor.close();
    }
    sessions.clear();
  };

  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  const rl = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      continue;
    }

    if (!msg.method && (typeof msg.id === "number" || typeof msg.id === "string")) {
      const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = pendingOutgoing.get(numericId);
      if (pending) {
        pendingOutgoing.delete(numericId);
        if (msg.error) {
          pending.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        } else {
          pending.resolve(msg.result);
        }
      }
      continue;
    }

    const method = msg.method;
    if (!method) continue;
    const params = msg.params ?? {};

    if (method === "session/prompt" && msg.id !== undefined && msg.id !== null) {
      const reqId = msg.id;
      const promise = runPromptTurn(reqId, params);
      const targetSession = sessions.get(String(params.sessionId ?? ""));
      if (targetSession) {
        targetSession.activePromise = promise;
      }
      continue;
    }

    try {
      const result = await handleRequest(method, params);
      if (msg.id !== undefined && msg.id !== null) {
        writeMessage({ id: msg.id, result });
      }
    } catch (error) {
      if (msg.id !== undefined && msg.id !== null) {
        if (error instanceof RpcError) {
          writeError(msg.id, error.code, error.message);
        } else {
          const message = error instanceof Error ? error.message : String(error);
          writeError(msg.id, -32603, message);
        }
      }
    }
  }

  cleanup();
}
