// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/extends-native-error -- Standalone ACP stdio worker process outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import {
  CHATGPT_ORIGIN,
  ChatGptAuthRequiredError,
  ChatGptTransientError,
  ChatGptTurnCancelledError,
  ChatGptWebBrowserEngine,
  computeStreamDelta,
  expandHome,
  hasAuthenticatedStorageState,
  readSessionState,
} from "./browserEngine.ts";
import {
  BUILTIN_CHATGPT_WEB_MODELS,
  modelsForCapabilities,
  resolveChatGptWebModelTarget,
} from "./modelCatalog.ts";
import { ChatGptWebToolExecutor, type SessionMcpServerConfig } from "./toolExecutor.ts";
import {
  buildAgentSystemEnvelope,
  discoverAllPluginsAndSkills,
  discoverSkillsForCwd,
  extractT3PromptContext,
  looksLikeInabilityRefusal,
  parseAssistantTurnOutput,
} from "./toolProtocol.ts";

const AUTH_METHOD_SIGNIN = "chatgpt-browser-signin";
const AUTH_METHOD_FRESH = "chatgpt-browser-fresh";
const MAX_TOOL_ROUNDS = 80;
const AGENT_RUNTIME_PROMPT_VERSION = 4;
const PLAN_TOOLS = new Set([
  "read_file",
  "list_files",
  "glob",
  "grep",
  "view_image",
  "inspect_media",
  "search_web",
  "fetch_url",
  "search_plugins_skills",
  "mcp_list",
  "mcp_list_tools",
  "ask_question",
  "ask_user_question",
  "propose_plan",
  "exit_plan_mode",
  "update_plan",
]);

const CHATGPT_WEB_AVAILABLE_COMMANDS = [
  {
    name: "grill-me",
    description:
      "Relentless interactive interview to sharpen a plan or design (uses interactive questions)",
    input: { hint: "[topic or plan]" },
  },
  {
    name: "plan",
    description: "Switch to Plan mode (read-only investigation & structured plan) or plan a task",
    input: { hint: "[optional task]" },
  },
  {
    name: "auto",
    description: "Switch to Full Autonomous mode (files, terminal, sudo, MCPs, self-repair loop)",
  },
  {
    name: "ask",
    description: "Switch to Ask mode (confirm before major edits)",
  },
  {
    name: "chat",
    description: "Switch to Web Chat Only mode (no local tools)",
  },
  {
    name: "new",
    description: "Start a fresh ChatGPT Web conversation in this thread",
    input: { hint: "[optional prompt]" },
  },
  {
    name: "status",
    description: "Show ChatGPT Web session health, model, mode, MCPs, and browser state",
  },
] as const;

const LEGACY_CHATGPT_MODEL_ALIASES: Readonly<Record<string, string>> = {
  "chatgpt-web/gpt-6.2-sol-instant": "chatgpt-web/gpt-6.2-instant",
  "chatgpt-web/gpt-6-sol-instant": "chatgpt-web/gpt-6-instant",
  "chatgpt-web/gpt-5.6-sol-instant": "chatgpt-web/gpt-5.6-instant",
};

export function normalizeChatGptModelSlug(raw: string): string {
  const trimmed = raw.trim();
  return LEGACY_CHATGPT_MODEL_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

type AgentMode = "auto" | "ask" | "plan" | "chat";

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
  thoughtLevel: string;
  mode: AgentMode;
  lastModeAnnounced?: AgentMode;
  executor: ChatGptWebToolExecutor;
  hasStartedConversation: boolean;
  runtimePromptVersion: number | undefined;
  conversationUrl: string | undefined;
  checkpoint?: PersistedCheckpoint;
  activeAbort: AbortController | null;
  activePromise: Promise<void> | null;
}

interface PersistedCheckpoint {
  readonly round: number;
  readonly lastUpdatedAt: string;
  readonly completedToolCalls: number;
  readonly lastToolSummary?: string;
  readonly inFlightTool?: string;
  readonly recentTools?: ReadonlyArray<string>;
  readonly userGoal?: string;
  readonly pendingPromptText?: string;
  readonly conversationUrl?: string;
}

interface PersistedSessionRecord {
  readonly id: string;
  readonly cwd: string;
  readonly model: string;
  readonly thoughtLevel: string;
  readonly mode: AgentMode;
  readonly hasStartedConversation: boolean;
  readonly runtimePromptVersion?: number;
  readonly conversationUrl?: string;
  readonly checkpoint?: PersistedCheckpoint;
  readonly updatedAt: string;
}

function sessionStorageFile(profileDir: string, sessionId: string): string {
  const hash = NodeCrypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return NodePath.join(profileDir, "sessions", `${hash}.json`);
}

function readPersistedSession(
  profileDir: string,
  sessionId: string,
): PersistedSessionRecord | undefined {
  const filePath = sessionStorageFile(profileDir, sessionId);
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as PersistedSessionRecord;
    if (typeof parsed === "object" && parsed !== null && parsed.id === sessionId) {
      return parsed;
    }
  } catch {
    // Missing or unreadable session record.
  }
  return undefined;
}

function writePersistedSession(profileDir: string, session: AcpSessionState): void {
  const filePath = sessionStorageFile(profileDir, session.id);
  try {
    NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
    const payload: PersistedSessionRecord = {
      id: session.id,
      cwd: session.cwd,
      model: session.model,
      thoughtLevel: session.thoughtLevel,
      mode: session.mode,
      hasStartedConversation: session.hasStartedConversation,
      ...(typeof session.runtimePromptVersion === "number"
        ? { runtimePromptVersion: session.runtimePromptVersion }
        : {}),
      ...(session.conversationUrl ? { conversationUrl: session.conversationUrl } : {}),
      ...(session.checkpoint ? { checkpoint: session.checkpoint } : {}),
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    NodeFS.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    NodeFS.renameSync(tmp, filePath);
  } catch {
    // Best-effort persistence.
  }
}

function writePersistedCheckpoint(
  profileDir: string,
  session: AcpSessionState,
  checkpoint: PersistedCheckpoint | undefined,
): void {
  if (checkpoint) session.checkpoint = checkpoint;
  else delete session.checkpoint;
  writePersistedSession(profileDir, session);
}

function deletePersistedSession(profileDir: string, sessionId: string): void {
  try {
    NodeFS.rmSync(sessionStorageFile(profileDir, sessionId), { force: true });
  } catch {
    // Ignore missing session files.
  }
}

class RpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "RpcError";
    this.code = code;
  }
}

export async function runChatGptWebAcpServer(
  createBrowserEngine: (
    options: ConstructorParameters<typeof ChatGptWebBrowserEngine>[0],
  ) => Pick<
    ChatGptWebBrowserEngine,
    "sendTurn" | "recoverPage" | "close" | "signInInteractive" | "logout"
  > = (options) => new ChatGptWebBrowserEngine(options),
): Promise<void> {
  const defaultProfile = NodePath.join(NodeOS.homedir(), ".t3", "chatgpt-web", "default");
  const profileDir = expandHome(process.env.CHATGPT_WEB_PROFILE_DIR?.trim() || defaultProfile);
  const browserPath = process.env.CHATGPT_WEB_BROWSER_PATH?.trim() || undefined;
  const useTemporaryChats =
    process.env.CHATGPT_WEB_USE_TEMP_CHATS === "1" ||
    process.env.CHATGPT_WEB_USE_TEMP_CHATS === "true";
  const label = process.env.CHATGPT_WEB_LABEL?.trim() || "ChatGPT Web";

  const browserEngine = createBrowserEngine({
    profileDir,
    ...(browserPath ? { browserPath } : {}),
  });

  const sessions = new Map<string, AcpSessionState>();
  const pendingOutgoing = new Map<
    number,
    { readonly resolve: (val: unknown) => void; readonly reject: (err: Error) => void }
  >();
  let nextOutgoingId = 1;

  let clientCaps: {
    fsRead: boolean;
    fsWrite: boolean;
    terminal: boolean;
    elicitationForm: boolean;
  } = {
    fsRead: false,
    fsWrite: false,
    terminal: false,
    elicitationForm: false,
  };

  const writeMessage = (payload: Record<string, unknown>): void => {
    try {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    } catch {
      // Ignore closed stdout pipes during shutdown.
    }
  };

  const sendNotification = (method: string, params: Record<string, unknown>): void => {
    writeMessage({ method, params });
  };

  const rpcCallClient = (
    method: string,
    params: Record<string, unknown>,
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (opts?.signal?.aborted) {
        reject(new ChatGptTurnCancelledError());
        return;
      }
      const id = nextOutgoingId++;
      const timeoutMs = opts?.timeoutMs ?? 90_000;
      const cleanup = () => {
        clearTimeout(timer);
        if (onAbort) opts?.signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        pendingOutgoing.delete(id);
        cleanup();
        reject(new Error(`Client RPC timed out for ${method}.`));
      }, timeoutMs);
      const onAbort = opts?.signal
        ? () => {
            pendingOutgoing.delete(id);
            cleanup();
            reject(new ChatGptTurnCancelledError());
          }
        : undefined;
      if (onAbort) opts?.signal?.addEventListener("abort", onAbort, { once: true });
      pendingOutgoing.set(id, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      writeMessage({ id, method, params });
    });

  const emitSessionUpdate = (sessionId: string, update: Record<string, unknown>): void => {
    sendNotification("session/update", { sessionId, update });
  };

  const advertiseCommands = (sessionId: string): void => {
    emitSessionUpdate(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: CHATGPT_WEB_AVAILABLE_COMMANDS,
    });
  };

  const availableModels = () => {
    const state = readSessionState(profileDir);
    return modelsForCapabilities(state?.capabilities);
  };

  const buildConfigOptions = (session: AcpSessionState) => {
    const models = availableModels();
    const target = resolveChatGptWebModelTarget(session.model, session.thoughtLevel);
    const effortOptions = [
      { value: "low", name: "Instant" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra High" },
      { value: "max", name: "Pro" },
    ];
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: session.model,
        options: models.map((m) => ({ value: m.slug, name: m.name })),
      },
      ...(target.variant === "sol" || target.variant === "luna"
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
            description: "Full local file, terminal, sudo, vision, and MCP tool execution.",
          },
          {
            value: "ask",
            name: "Ask (Supervised)",
            description: "Request guidance or confirmation when needed before risky edits.",
          },
          {
            value: "plan",
            name: "Plan (Read-Only)",
            description: "Read-only investigation without mutating files or running commands.",
          },
          {
            value: "chat",
            name: "Web Chat Only",
            description: "Direct ChatGPT Web conversation without local machine tools.",
          },
        ],
      },
    ];
  };

  const buildSessionModels = (currentModelId: string) => {
    const models = availableModels();
    return {
      currentModelId,
      availableModels: models.map((m) => {
        const isSol = m.slug.endsWith("-sol");
        const efforts = isSol
          ? [
              { value: "low", label: "Instant" },
              { value: "medium", label: "Medium" },
              { value: "high", label: "High" },
              { value: "xhigh", label: "Extra High" },
            ]
          : [];
        return {
          modelId: m.slug,
          name: m.name,
          description: null,
          _meta: {
            supportsReasoningEffort: isSol || m.slug.includes("pro"),
            ...(isSol ? { reasoningEffort: "high", reasoningEfforts: efforts } : {}),
          },
        };
      }),
    };
  };

  const buildSessionModes = (mode: AgentMode) => ({
    currentModeId: mode,
    availableModes: [
      { id: "auto", name: "Auto", description: "Full autonomous execution" },
      { id: "ask", name: "Ask", description: "Supervised execution" },
      { id: "plan", name: "Plan", description: "Read-only exploration" },
      { id: "chat", name: "Chat", description: "Web chat only" },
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
        elicitation?: { form?: unknown };
      };
      clientCaps = {
        fsRead: caps.fs?.readTextFile === true,
        fsWrite: caps.fs?.writeTextFile === true,
        terminal: caps.terminal === true,
        elicitationForm: Boolean(caps.elicitation?.form),
      };
      return {
        protocolVersion: 1,
        agentInfo: {
          name: "t3-chatgpt-web",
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
          auth: { logout: {} },
          sessionCapabilities: {
            resume: {},
            delete: {},
          },
        },
        authMethods: [
          {
            id: AUTH_METHOD_SIGNIN,
            name: "Sign in with ChatGPT (Browser)",
            description: `Opens a Chromium window to sign in to chatgpt.com for ${label} and stores the session locally inside T3 Code.`,
            type: "agent",
          },
          {
            id: AUTH_METHOD_FRESH,
            name: "Switch ChatGPT account (fresh sign-in)",
            description: `Clears cached cookies for ${label} first, then opens a fresh ChatGPT sign-in window.`,
            type: "agent",
          },
        ],
      };
    }

    if (method === "authenticate" || method === "auth/login") {
      const methodId =
        typeof params.methodId === "string" && params.methodId
          ? params.methodId
          : AUTH_METHOD_SIGNIN;
      if (methodId !== AUTH_METHOD_SIGNIN && methodId !== AUTH_METHOD_FRESH) {
        throw new RpcError(-32602, `Unsupported authentication method: ${methodId}`);
      }
      await browserEngine.signInInteractive({ fresh: methodId === AUTH_METHOD_FRESH });
      return {};
    }

    if (method === "logout" || method === "auth/logout") {
      await browserEngine.logout();
      return {};
    }

    const ensureAuthenticated = (): void => {
      if (!hasAuthenticatedStorageState(profileDir)) {
        throw new RpcError(
          -32000,
          `Authentication required for ${label}. Click Sign in to connect your ChatGPT Web account.`,
        );
      }
    };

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
        supportsElicitationForm: clientCaps.elicitationForm,
        mcpServers,
        rpcCall: rpcCallClient,
        emitUpdate: (update) => emitSessionUpdate(sessionId, update),
      });

    if (method === "session/new") {
      ensureAuthenticated();

      const cwd =
        typeof params.cwd === "string" && params.cwd.trim()
          ? NodePath.resolve(params.cwd)
          : NodeOS.homedir();
      const mcpServers = Array.isArray(params.mcpServers)
        ? (params.mcpServers as SessionMcpServerConfig[])
        : [];
      const models = availableModels();
      const defaultModel =
        models.find((m) => m.isDefault)?.slug ??
        models[0]?.slug ??
        BUILTIN_CHATGPT_WEB_MODELS[0]!.slug;
      const sessionId = NodeCrypto.randomUUID();

      const session: AcpSessionState = {
        id: sessionId,
        cwd,
        model: defaultModel,
        thoughtLevel: "high",
        mode: "auto",
        executor: createExecutor(sessionId, cwd, mcpServers),
        hasStartedConversation: false,
        runtimePromptVersion: undefined,
        conversationUrl: undefined,
        activeAbort: null,
        activePromise: null,
      };
      sessions.set(sessionId, session);
      writePersistedSession(profileDir, session);
      setImmediate(() => advertiseCommands(sessionId));

      return {
        sessionId,
        models: buildSessionModels(defaultModel),
        configOptions: buildConfigOptions(session),
        modes: buildSessionModes("auto"),
      };
    }

    if (method === "session/load" || method === "session/resume") {
      ensureAuthenticated();

      const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      if (!sessionId) {
        throw new RpcError(-32602, "Missing sessionId.");
      }

      const models = availableModels();
      const defaultModel =
        models.find((m) => m.isDefault)?.slug ??
        models[0]?.slug ??
        BUILTIN_CHATGPT_WEB_MODELS[0]!.slug;
      const requestedCwd =
        typeof params.cwd === "string" && params.cwd.trim()
          ? NodePath.resolve(params.cwd)
          : undefined;
      const mcpServers = Array.isArray(params.mcpServers)
        ? (params.mcpServers as SessionMcpServerConfig[])
        : [];

      let session = sessions.get(sessionId);
      if (session) {
        if (requestedCwd) {
          session.cwd = requestedCwd;
        }
        if (mcpServers.length > 0 || requestedCwd) {
          session.executor.close();
          session.executor = createExecutor(sessionId, session.cwd, mcpServers);
        }
      } else {
        const persisted = readPersistedSession(profileDir, sessionId);
        const resolvedCwd = requestedCwd ?? persisted?.cwd ?? NodeOS.homedir();
        const normalizedPersistedModel = persisted
          ? normalizeChatGptModelSlug(persisted.model)
          : undefined;
        const resolvedModel =
          normalizedPersistedModel && models.some((m) => m.slug === normalizedPersistedModel)
            ? normalizedPersistedModel
            : defaultModel;
        const resolvedThought =
          persisted && ["low", "medium", "high", "xhigh", "max"].includes(persisted.thoughtLevel)
            ? persisted.thoughtLevel
            : "high";
        const resolvedMode: AgentMode =
          persisted && ["auto", "ask", "plan", "chat"].includes(persisted.mode)
            ? persisted.mode
            : "auto";
        const persistedUrl =
          persisted?.conversationUrl && persisted.conversationUrl.startsWith(`${CHATGPT_ORIGIN}/c/`)
            ? persisted.conversationUrl
            : undefined;

        session = {
          id: sessionId,
          cwd: resolvedCwd,
          model: resolvedModel,
          thoughtLevel: resolvedThought,
          mode: resolvedMode,
          executor: createExecutor(sessionId, resolvedCwd, mcpServers),
          hasStartedConversation: Boolean(persisted?.hasStartedConversation && persistedUrl),
          runtimePromptVersion:
            typeof persisted?.runtimePromptVersion === "number"
              ? persisted.runtimePromptVersion
              : undefined,
          conversationUrl: persistedUrl,
          ...(persisted?.checkpoint ? { checkpoint: persisted.checkpoint } : {}),
          activeAbort: null,
          activePromise: null,
        };
        sessions.set(sessionId, session);
      }

      writePersistedSession(profileDir, session);
      setImmediate(() => advertiseCommands(sessionId));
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
        deletePersistedSession(profileDir, id);
      }
      return {};
    }

    if (method === "session/set_model") {
      const session = requireSession(params.sessionId);
      if (session.activeAbort) {
        throw new RpcError(
          -32603,
          "Wait for the current ChatGPT Web response before changing models.",
        );
      }
      const modelId = normalizeChatGptModelSlug(String(params.modelId ?? params.model ?? ""));
      const valid = availableModels().some((m) => m.slug === modelId);
      if (!valid) {
        throw new RpcError(-32602, `Unknown ChatGPT Web model '${modelId}'.`);
      }
      session.model = modelId;
      writePersistedSession(profileDir, session);
      return {};
    }

    if (method === "session/set_mode") {
      const session = requireSession(params.sessionId);
      const modeId = String(params.modeId ?? "").trim() as AgentMode;
      if (!["auto", "ask", "plan", "chat"].includes(modeId)) {
        throw new RpcError(-32602, `Unknown session mode '${modeId}'.`);
      }
      session.mode = modeId;
      writePersistedSession(profileDir, session);
      emitSessionUpdate(session.id, {
        sessionUpdate: "current_mode_update",
        currentModeId: modeId,
      });
      return {};
    }

    if (method === "session/set_config_option") {
      const session = requireSession(params.sessionId);
      if (session.activeAbort) {
        throw new RpcError(
          -32603,
          "Wait for the current ChatGPT Web response before changing options.",
        );
      }
      const configId = String(params.configId ?? "");
      const value = String(params.value ?? "").trim();
      if (configId === "model") {
        const normalizedValue = normalizeChatGptModelSlug(value);
        const valid = availableModels().some((m) => m.slug === normalizedValue);
        if (!valid) throw new RpcError(-32602, `Unknown ChatGPT Web model '${value}'.`);
        session.model = normalizedValue;
      } else if (configId === "thought_level") {
        if (!["low", "medium", "high", "xhigh", "max"].includes(value)) {
          throw new RpcError(-32602, `Unknown reasoning effort '${value}'.`);
        }
        session.thoughtLevel = value;
      } else if (configId === "mode") {
        if (!["auto", "ask", "plan", "chat"].includes(value)) {
          throw new RpcError(-32602, `Unknown mode '${value}'.`);
        }
        session.mode = value as AgentMode;
      } else {
        throw new RpcError(-32602, `Unknown configId '${configId}'.`);
      }
      writePersistedSession(profileDir, session);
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

    if (session.activeAbort) {
      writeMessage({
        id: requestId,
        error: {
          code: -32603,
          message: "Another prompt turn is already in progress on this session.",
        },
      });
      return;
    }

    const abortController = new AbortController();
    session.activeAbort = abortController;
    const tempImagePaths: string[] = [];

    try {
      const { userText, initialImages } = extractPromptBlocks(
        params.prompt,
        profileDir,
        tempImagePaths,
      );

      if (!userText.trim() && initialImages.length === 0) {
        writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
        return;
      }

      const { userPrompt: cleanUserPrompt, contextBlock: t3ContextBlock } =
        extractT3PromptContext(userText);
      let effectiveUserPrompt = cleanUserPrompt;

      const setSessionMode = (nextMode: AgentMode): void => {
        session.mode = nextMode;
        writePersistedSession(profileDir, session);
        emitSessionUpdate(session.id, {
          sessionUpdate: "current_mode_update",
          currentModeId: nextMode,
        });
        emitSessionUpdate(session.id, {
          sessionUpdate: "config_option_update",
          configOptions: buildConfigOptions(session),
        });
      };

      const trimmedPrompt = cleanUserPrompt.trim();
      const slashMatch = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(trimmedPrompt);
      if (slashMatch && initialImages.length === 0) {
        const cmdName = slashMatch[1]!.toLowerCase();
        const cmdRest = (slashMatch[2] ?? "").trim();

        if (cmdName === "status") {
          const authState = readSessionState(profileDir);
          const t3ToolNames = await session.executor.listT3CodeToolNames().catch(() => []);
          const mcps = session.executor
            .listServerSummaries()
            .map((s) => `${s.name} (${s.transport})`);
          const cp = session.checkpoint;
          const statusReport = [
            "### ChatGPT Web Agent Status",
            `- **Account**: ${authState?.email ?? (authState?.logged_in ? "Signed in" : "Not signed in")}`,
            `- **Model / Effort**: \`${session.model}\` (\`${session.thoughtLevel}\`)`,
            `- **Mode**: \`${session.mode}\``,
            `- **Conversation**: ${session.conversationUrl ?? "New conversation (not started yet)"}`,
            `- **T3 Native Tools**: ${t3ToolNames.length > 0 ? `${t3ToolNames.length} tools connected` : "T3 tool discovery unavailable"}`,
            `- **Attached MCPs (${mcps.length})**: ${mcps.join(", ") || "none"}`,
            `- **Checkpoint**: ${cp ? `Round ${cp.round}, ${cp.completedToolCalls} tools (${cp.lastToolSummary ?? "active"})` : "None pending"}`,
          ].join("\n");
          emitSessionUpdate(session.id, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: statusReport },
          });
          writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
          return;
        }

        if (cmdName === "new") {
          session.hasStartedConversation = false;
          session.conversationUrl = undefined;
          session.runtimePromptVersion = undefined;
          delete session.lastModeAnnounced;
          delete session.checkpoint;
          writePersistedSession(profileDir, session);
          if (!cmdRest) {
            emitSessionUpdate(session.id, {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "Started a fresh ChatGPT Web conversation for this thread.",
              },
            });
            writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
            return;
          }
          effectiveUserPrompt = cmdRest;
        } else if (
          cmdName === "auto" ||
          cmdName === "ask" ||
          cmdName === "plan" ||
          cmdName === "chat"
        ) {
          const nextMode = cmdName as AgentMode;
          setSessionMode(nextMode);
          if (!cmdRest) {
            const desc: Record<AgentMode, string> = {
              auto: "Full autonomous execution (files, terminal, sudo, MCPs, self-repair loop).",
              ask: "Supervised execution (asks before major edits).",
              plan: "Read-only investigation & structured planning via `propose_plan`.",
              chat: "Direct ChatGPT Web chat without local tools.",
            };
            emitSessionUpdate(session.id, {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `Switched mode to **\`${nextMode}\`**. ${desc[nextMode]}`,
              },
            });
            writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
            return;
          }
          effectiveUserPrompt = cmdRest;
        } else if (cmdName === "mode") {
          const mArg = cmdRest.toLowerCase();
          if (mArg === "auto" || mArg === "ask" || mArg === "plan" || mArg === "chat") {
            setSessionMode(mArg);
            emitSessionUpdate(session.id, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `Switched mode to **\`${mArg}\`**.` },
            });
          } else {
            emitSessionUpdate(session.id, {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `Current mode: **\`${session.mode}\`**. Available: \`/auto\`, \`/plan\`, \`/ask\`, \`/chat\`, \`/grill-me\`, \`/new\`, \`/status\`.`,
              },
            });
          }
          writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
          return;
        } else if (cmdName === "grill-me") {
          const grillSkillPath = NodePath.join(
            NodeOS.homedir(),
            ".agents",
            "mattpocock-skills",
            "skills",
            "productivity",
            "grill-me",
            "SKILL.md",
          );
          let grillGuide =
            "Interview the user relentlessly about every aspect of this plan/design until reaching shared understanding, resolving each branch of the decision tree one question at a time. Inspect the codebase directly for anything answerable from code; use `ask_question` with your recommended answer listed first.";
          try {
            if (NodeFS.existsSync(grillSkillPath)) {
              grillGuide = NodeFS.readFileSync(grillSkillPath, "utf8").slice(0, 3_500);
            }
          } catch {
            // Use fallback grill-me guide.
          }
          effectiveUserPrompt = [
            '<t3_skill_command name="grill-me">',
            grillGuide,
            "Use `ask_question` for interactive questions (one focused decision branch at a time, recommended option first). First inspect relevant codebase/files yourself before asking anything discoverable in code.",
            "</t3_skill_command>",
            cmdRest
              ? `Topic / target to grill on:\n${cmdRest}`
              : "Start the grill-me interview on our current task / design in the workspace.",
          ].join("\n\n");
        }
      }

      const target = resolveChatGptWebModelTarget(session.model, session.thoughtLevel);
      const useTools = session.mode !== "chat";
      let systemHeader = "";
      let t3ToolNames: ReadonlyArray<string> = [];
      if (
        useTools &&
        (!session.hasStartedConversation ||
          session.runtimePromptVersion !== AGENT_RUNTIME_PROMPT_VERSION)
      ) {
        const index = discoverAllPluginsAndSkills(session.cwd);
        t3ToolNames = await session.executor.listT3CodeToolNames().catch(() => []);
        const upgradeBanner = session.hasStartedConversation
          ? "[T3 Code runtime upgraded: use these updated autonomous tools, interactive planning, and clean Markdown rules for this turn and all following turns.]\n"
          : "";
        systemHeader = `${upgradeBanner}${buildAgentSystemEnvelope({
          cwd: session.cwd,
          mcpServers: session.executor.listServerSummaries(),
          skills: discoverSkillsForCwd(session.cwd),
          pluginCount: index.pluginCount,
          skillCount: index.skillCount,
          t3CodeToolCount: t3ToolNames.length,
          t3CodeToolNames: t3ToolNames,
          mode: session.mode,
          supportsElicitation: clientCaps.elicitationForm,
        })}\n\n`;
      }

      const modeDirective =
        useTools &&
        (session.mode !== session.lastModeAnnounced ||
          session.mode === "plan" ||
          session.mode === "ask")
          ? session.mode === "plan"
            ? '<t3_mode mode="plan">\nYou are in READ-ONLY PLAN MODE. Only use read-only inspection tools (`read_file`, `list_files`, `glob`, `grep`, `search_web`, `fetch_url`, `search_plugins_skills`, `mcp_list`, `ask_question`) and publish your finished plan via `propose_plan`. Do NOT modify files or run mutating bash commands.\n</t3_mode>\n\n'
            : session.mode === "ask"
              ? '<t3_mode mode="ask">\nYou are in ASK (SUPERVISED) MODE. Use `ask_question` before destructive or major multi-file changes.\n</t3_mode>\n\n'
              : '<t3_mode mode="auto">\nYou are in AUTO (FULL AUTONOMOUS) MODE. Execute completely end-to-end and self-repair any errors.\n</t3_mode>\n\n'
          : "";
      const wrappedT3Context =
        useTools && t3ContextBlock
          ? `<t3_turn_context>\n${t3ContextBlock}\n</t3_turn_context>\n\n`
          : "";

      let nextPromptText = `${systemHeader}${modeDirective}${wrappedT3Context}${effectiveUserPrompt}`;
      let nextImages: ReadonlyArray<string> = initialImages;
      let sentRefusalRetry = false;
      let malformedRetryCount = 0;
      let transientTurnRetries = 0;
      const priorCheckpoint = session.checkpoint;
      let totalCompletedTools = priorCheckpoint?.completedToolCalls ?? 0;
      const recentTools = priorCheckpoint?.recentTools?.slice(-8) ?? [];
      const userGoal = effectiveUserPrompt.trim();
      if (useTools && priorCheckpoint?.pendingPromptText) {
        const recentNote = priorCheckpoint.recentTools?.length
          ? ` Recent tools: ${priorCheckpoint.recentTools.join(" -> ")}.`
          : "";
        const goalNote = priorCheckpoint.userGoal ? `\nGoal: ${priorCheckpoint.userGoal}` : "";
        const interruptedToolNote = priorCheckpoint.inFlightTool
          ? `The ${priorCheckpoint.inFlightTool} call may have performed work before interruption. Check its effects before running it again.`
          : "";
        nextPromptText = [
          nextPromptText,
          "<t3_resumed_checkpoint>",
          `Resuming after interruption at round ${priorCheckpoint.round} (${priorCheckpoint.completedToolCalls} tool calls completed; last: ${priorCheckpoint.lastToolSummary ?? "none"}).${recentNote}${goalNote}`,
          interruptedToolNote,
          priorCheckpoint.pendingPromptText ?? "",
          "</t3_resumed_checkpoint>",
        ].join("\n");
      } else if (useTools) {
        writePersistedCheckpoint(profileDir, session, {
          round: 0,
          lastUpdatedAt: new Date().toISOString(),
          completedToolCalls: 0,
          userGoal,
        });
      }

      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        if (abortController.signal.aborted) {
          writeMessage({ id: requestId, result: { stopReason: "cancelled" } });
          return;
        }

        let lastThought = "";
        let result;
        try {
          result = await browserEngine.sendTurn({
            prompt: nextPromptText,
            model: target,
            imagePaths: nextImages,
            useTemporaryChats,
            newConversation: !session.hasStartedConversation,
            ...(session.conversationUrl ? { conversationUrl: session.conversationUrl } : {}),
            signal: abortController.signal,
            onThought: (thoughtText) => {
              if (thoughtText && thoughtText !== lastThought) {
                const delta = computeStreamDelta(lastThought, thoughtText);
                lastThought = thoughtText;
                if (delta.trim()) {
                  emitSessionUpdate(session.id, {
                    sessionUpdate: "agent_thought_chunk",
                    content: { type: "text", text: delta },
                  });
                }
              }
            },
          });
        } catch (turnErr) {
          if (turnErr instanceof ChatGptTurnCancelledError || abortController.signal.aborted) {
            throw turnErr;
          }
          const msg = turnErr instanceof Error ? turnErr.message : String(turnErr);
          const isTransient =
            turnErr instanceof ChatGptTransientError ||
            /did not start a response|empty response|did not finish hydrating|page closed unexpectedly|Target page, context or browser has been closed|timeout/i.test(
              msg,
            );
          if (isTransient && transientTurnRetries < 3) {
            transientTurnRetries += 1;
            if (transientTurnRetries === 1) {
              await browserEngine.recoverPage().catch(() => {});
            } else {
              await browserEngine.close().catch(() => {});
            }
            round -= 1;
            continue;
          }
          throw turnErr;
        }
        transientTurnRetries = 0;
        if (abortController.signal.aborted) throw new ChatGptTurnCancelledError();

        // Mark conversation established and persist conversation URL for seamless resume across restarts.
        session.hasStartedConversation = true;
        if (useTools) {
          session.runtimePromptVersion = AGENT_RUNTIME_PROMPT_VERSION;
          session.lastModeAnnounced = session.mode;
        }
        if (result.conversationUrl.startsWith(`${CHATGPT_ORIGIN}/c/`)) {
          session.conversationUrl = result.conversationUrl;
        }
        writePersistedSession(profileDir, session);

        if (!useTools) {
          emitSessionUpdate(session.id, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: result.text },
          });
          writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
          return;
        }

        // ACP appends message chunks permanently. Decode a completed response before
        // publishing prose or dispatching calls from a ChatGPT code widget.
        const parsed = parseAssistantTurnOutput(result.text);

        if (
          parsed.toolCalls.length === 0 &&
          useTools &&
          !sentRefusalRetry &&
          looksLikeInabilityRefusal(parsed.visibleText)
        ) {
          sentRefusalRetry = true;
          nextPromptText = [
            "<t3_system_reminder>",
            "This automated follow-up proves the T3 Code API-level wire-stream bridge IS LIVE AND CONNECTED right now.",
            "You have full local machine access (bash, files, processes, MCP servers, T3 tools) AND full authority to build, install, register, test, and benchmark any missing integration, bridge, plugin, or skill yourself.",
            "Do NOT claim inability or tell the user to run local commands. Output ONLY the required fenced ```t3_tool_call block(s) with valid JSON now to receive <t3_tool_results>:",
            "```t3_tool_call",
            '{"name": "tool_name", "arguments": {...}}',
            "```",
            "</t3_system_reminder>",
          ].join("\n");
          nextImages = [];
          continue;
        }

        if (parsed.malformedToolCallCount > 0) {
          if (malformedRetryCount >= 2) {
            throw new Error(
              "ChatGPT Web returned an incomplete tool call after two attempts to repair it.",
            );
          }
          malformedRetryCount += 1;
          nextPromptText = [
            "<t3_system_reminder>",
            "Your previous tool batch was malformed or truncated. No tools from that response were executed.",
            "Re-emit the entire intended batch as valid fenced t3_tool_call blocks.",
            "</t3_system_reminder>",
          ].join("\n");
          nextImages = [];
          continue;
        }

        if (parsed.visibleText) {
          emitSessionUpdate(session.id, {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: round > 0 ? `\n\n${parsed.visibleText}` : parsed.visibleText,
            },
          });
        }

        if (parsed.thoughtText && parsed.thoughtText !== lastThought) {
          emitSessionUpdate(session.id, {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: parsed.thoughtText },
          });
        }

        if (parsed.toolCalls.length === 0) {
          writePersistedCheckpoint(profileDir, session, undefined);
          writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
          return;
        }

        malformedRetryCount = 0;

        // Execute tool batch sequentially to preserve deterministic ordering.
        const resultBlocks: string[] = [];
        const attachedImages: string[] = [];
        let hasToolError = false;

        const toolContinuation = () => {
          const repairNote = hasToolError
            ? " One or more tools returned an error. Inspect the result, fix the problem, and verify."
            : "";
          return `<t3_tool_results>\n${resultBlocks.join("\n\n")}\n</t3_tool_results>\nContinue the task.${repairNote} If more tools are needed, emit fenced \`\`\`t3_tool_call blocks; otherwise provide a verified answer in Markdown.`;
        };

        for (const call of parsed.toolCalls) {
          if (abortController.signal.aborted) {
            writeMessage({ id: requestId, result: { stopReason: "cancelled" } });
            return;
          }
          if (session.mode === "plan" && !PLAN_TOOLS.has(call.name)) {
            hasToolError = true;
            resultBlocks.push(
              `<tool_result name="${call.name}" status="error">\nSession is in Read-Only Plan mode. Use read-only tools or call propose_plan.\n</tool_result>`,
            );
            continue;
          }
          if (session.checkpoint) {
            writePersistedCheckpoint(profileDir, session, {
              ...session.checkpoint,
              lastUpdatedAt: new Date().toISOString(),
              inFlightTool: call.name,
            });
          }
          const outcome = await session.executor.execute(call, abortController.signal);
          if (abortController.signal.aborted && !outcome.ok) {
            throw new ChatGptTurnCancelledError();
          }
          if (!outcome.ok) hasToolError = true;
          recentTools.push(`${outcome.name}:${outcome.ok ? "ok" : "err"}`);
          if (recentTools.length > 8) recentTools.shift();
          resultBlocks.push(
            `<tool_result name="${outcome.name}" status="${outcome.ok ? "ok" : "error"}">\n${outcome.outputText}\n</tool_result>`,
          );
          if (outcome.imagePathsToAttach) {
            attachedImages.push(...outcome.imagePathsToAttach);
          }
          totalCompletedTools += 1;
          writePersistedCheckpoint(profileDir, session, {
            round: round + 1,
            lastUpdatedAt: new Date().toISOString(),
            completedToolCalls: totalCompletedTools,
            lastToolSummary: outcome.name,
            recentTools: [...recentTools],
            userGoal,
            pendingPromptText: toolContinuation(),
            ...(session.conversationUrl ? { conversationUrl: session.conversationUrl } : {}),
          });
        }

        nextPromptText = toolContinuation();
        nextImages = attachedImages;
      }

      emitSessionUpdate(session.id, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "\n\nReached maximum tool execution rounds for a single prompt.",
        },
      });
      writeMessage({ id: requestId, result: { stopReason: "end_turn" } });
    } catch (error) {
      if (error instanceof ChatGptTurnCancelledError || abortController.signal.aborted) {
        writeMessage({ id: requestId, result: { stopReason: "cancelled" } });
      } else if (error instanceof ChatGptAuthRequiredError) {
        writeMessage({ id: requestId, error: { code: -32000, message: error.message } });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        writeMessage({ id: requestId, error: { code: -32603, message } });
      }
    } finally {
      if (session.activeAbort === abortController) {
        session.activeAbort = null;
      }
      for (const tmpFile of tempImagePaths) {
        try {
          NodeFS.rmSync(tmpFile, { force: true });
        } catch {
          // Ignore temp cleanup failures.
        }
      }
    }
  };

  const cleanup = async () => {
    for (const session of sessions.values()) {
      session.activeAbort?.abort();
      session.executor.close();
    }
    sessions.clear();
    await browserEngine.close();
  };

  process.on("SIGINT", () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void cleanup().finally(() => process.exit(0));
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

    // Handle response to an outgoing agent -> client RPC call.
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
          writeMessage({ id: msg.id, error: { code: error.code, message: error.message } });
        } else {
          const message = error instanceof Error ? error.message : String(error);
          writeMessage({ id: msg.id, error: { code: -32603, message } });
        }
      }
    }
  }

  await cleanup();
}

function extractPromptBlocks(
  rawPrompt: unknown,
  profileDir: string,
  tempFilesOut: string[],
): { readonly userText: string; readonly initialImages: ReadonlyArray<string> } {
  if (!Array.isArray(rawPrompt)) {
    return { userText: "", initialImages: [] };
  }
  const textParts: string[] = [];
  const imagePaths: string[] = [];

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
      const ext = mimeType.includes("jpeg")
        ? "jpg"
        : mimeType.includes("webp")
          ? "webp"
          : mimeType.includes("gif")
            ? "gif"
            : "png";
      const dir = NodePath.join(profileDir, "tmp-attachments");
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const filePath = NodePath.join(
        dir,
        `img-${Date.now()}-${NodeCrypto.randomUUID().slice(0, 8)}.${ext}`,
      );
      NodeFS.writeFileSync(filePath, Buffer.from(item.data, "base64"));
      tempFilesOut.push(filePath);
      imagePaths.push(filePath);
    }
  }

  return { userText: textParts.join("\n\n"), initialImages: imagePaths };
}
