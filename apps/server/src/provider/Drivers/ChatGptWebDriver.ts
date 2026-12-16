// @effect-diagnostics-next-line nodeBuiltinImport:off -- spawns detached launcher daemon when configured and stopped.
import * as NodeChildProcess from "node:child_process";

import {
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  ChatGptWebSettings,
  CodexSettings,
  ProviderDriverKind,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type * as CodexUsageHistory from "../../usage/CodexUsageHistory.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { createCodexAdapter } from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import { ProviderDriverError } from "../Errors.ts";
import {
  codexPlanLabel,
  makeCodexSkillsProbe,
  makePendingCodexProvider,
} from "../CodexProvider.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { applyCodexModelCatalog } from "../codexModelCatalog.ts";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  codexContinuationIdentity,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
} from "./CodexHomeLayout.ts";
import type { CodexDriverEnv } from "./CodexDriver.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const decodeChatGptWebSettings = Schema.decodeSync(ChatGptWebSettings);
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DRIVER_KIND = ProviderDriverKind.make("chatgptWeb");
const WEB_MODEL_PREFIX = "chatgpt-web/";
const DEFAULT_WEB_MODEL_SLUG = "chatgpt-web/gpt-6.2-sol";
const DEFAULT_BRIDGE_PORT = 17841;
const LAUNCHER_AUTO_START_COOLDOWN_MS = 30_000;

let lastLauncherAutoStartAtMs = 0;

const LauncherBrowserDescriptor = Schema.fromJsonString(
  Schema.Struct({
    pid: Schema.Number,
  }),
);
const decodeLauncherBrowserDescriptor = Schema.decodeUnknownOption(LauncherBrowserDescriptor);

const BridgeConfigFile = Schema.fromJsonString(
  Schema.Struct({
    browserHostDescriptorPath: Schema.optional(Schema.String),
  }),
);
const decodeBridgeConfigFile = Schema.decodeUnknownOption(BridgeConfigFile);

const BridgeHealthzResponse = Schema.Struct({
  status: Schema.optional(Schema.String),
  accepting_turns: Schema.optional(Schema.Boolean),
});
const decodeBridgeHealthz = Schema.decodeUnknownOption(BridgeHealthzResponse);

const BridgeOpenAiModelEntry = Schema.Struct({
  id: Schema.String,
  display_name: Schema.optional(Schema.String),
  default_reasoning_level: Schema.optional(Schema.String),
  supported_reasoning_levels: Schema.optional(
    Schema.Array(
      Schema.Struct({
        effort: Schema.String,
        description: Schema.optional(Schema.String),
      }),
    ),
  ),
});

const BridgeModelsResponse = Schema.Struct({
  data: Schema.optional(Schema.Array(BridgeOpenAiModelEntry)),
  models: Schema.optional(
    Schema.Array(
      Schema.Struct({
        slug: Schema.String,
        display_name: Schema.optional(Schema.String),
        visibility: Schema.optional(Schema.String),
        supported_in_api: Schema.optional(Schema.Boolean),
        default_reasoning_level: Schema.optional(Schema.String),
        supported_reasoning_levels: Schema.optional(
          Schema.Array(
            Schema.Struct({
              effort: Schema.String,
              description: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    ),
  ),
});
const decodeBridgeModelsResponse = Schema.decodeUnknownOption(BridgeModelsResponse);

export interface ParsedChatGptWebAuth {
  readonly authenticated: boolean;
  readonly authType?: string | undefined;
  readonly email?: string | undefined;
  readonly planLabel?: string | undefined;
}

function decodeJwtPayloadObject(token: string): Record<string, unknown> | undefined {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
    const parsed: unknown = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseChatGptWebAuthJson(raw: string): ParsedChatGptWebAuth {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { authenticated: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { authenticated: false };
  }
  const obj = parsed as Record<string, unknown>;
  const apiKey = typeof obj.OPENAI_API_KEY === "string" ? obj.OPENAI_API_KEY.trim() : "";
  if (apiKey.length > 0) {
    return { authenticated: true, authType: "apiKey", planLabel: "API Key" };
  }
  const tokens =
    obj.tokens && typeof obj.tokens === "object" && !Array.isArray(obj.tokens)
      ? (obj.tokens as Record<string, unknown>)
      : undefined;
  const idToken = typeof tokens?.id_token === "string" ? tokens.id_token.trim() : "";
  const accessToken = typeof tokens?.access_token === "string" ? tokens.access_token.trim() : "";
  if (!idToken && !accessToken) {
    return { authenticated: false };
  }
  const claims =
    (idToken ? decodeJwtPayloadObject(idToken) : undefined) ??
    (accessToken ? decodeJwtPayloadObject(accessToken) : undefined);
  const email =
    typeof claims?.email === "string" && claims.email.trim().length > 0
      ? claims.email.trim()
      : undefined;
  const openAiAuth =
    claims?.["https://api.openai.com/auth"] &&
    typeof claims["https://api.openai.com/auth"] === "object" &&
    !Array.isArray(claims["https://api.openai.com/auth"])
      ? (claims["https://api.openai.com/auth"] as Record<string, unknown>)
      : undefined;
  const rawPlanType =
    typeof openAiAuth?.chatgpt_plan_type === "string"
      ? openAiAuth.chatgpt_plan_type
      : typeof claims?.chatgpt_plan_type === "string"
        ? claims.chatgpt_plan_type
        : undefined;
  return {
    authenticated: true,
    authType: typeof obj.auth_mode === "string" && obj.auth_mode.trim() ? obj.auth_mode.trim() : "chatgpt",
    email,
    planLabel: codexPlanLabel(rawPlanType) ?? "ChatGPT Web",
  };
}

export function parseBridgeModelsPayload(payload: unknown): ReadonlyArray<ServerProviderModel> {
  const decoded = decodeBridgeModelsResponse(payload);
  if (Option.isNone(decoded)) return [];
  const rawEntries =
    decoded.value.models && decoded.value.models.length > 0
      ? decoded.value.models
          .filter(
            (entry) =>
              entry.slug.startsWith(WEB_MODEL_PREFIX) &&
              entry.visibility !== "hide" &&
              entry.supported_in_api !== false,
          )
          .map((entry) => ({
            slug: entry.slug,
            displayName: entry.display_name,
            efforts: (entry.supported_reasoning_levels ?? []).map((level) => level.effort),
            defaultEffort: entry.default_reasoning_level,
          }))
      : (decoded.value.data ?? [])
          .filter((entry) => entry.id.startsWith(WEB_MODEL_PREFIX))
          .map((entry) => ({
            slug: entry.id,
            displayName: entry.display_name,
            efforts: (entry.supported_reasoning_levels ?? []).map((level) => level.effort),
            defaultEffort: entry.default_reasoning_level,
          }));
  if (rawEntries.length === 0) return [];
  const hasPreferredDefault = rawEntries.some((entry) => entry.slug === DEFAULT_WEB_MODEL_SLUG);
  return rawEntries.map((entry, index): ServerProviderModel => {
    const isDefault = hasPreferredDefault
      ? entry.slug === DEFAULT_WEB_MODEL_SLUG
      : index === 0;
    const fallbackMatch = FALLBACK_CHATGPT_WEB_MODELS.find((model) => model.slug === entry.slug);
    return {
      slug: entry.slug,
      name:
        entry.displayName?.trim() ||
        fallbackMatch?.name ||
        entry.slug.slice(WEB_MODEL_PREFIX.length),
      isCustom: false,
      ...(isDefault ? { isDefault: true } : {}),
      capabilities:
        entry.efforts.length > 0
          ? makeReasoningCapabilities(entry.efforts, entry.defaultEffort)
          : (fallbackMatch?.capabilities ??
            makeReasoningCapabilities(["low", "medium", "high", "xhigh"], "high")),
    };
  });
}

const CachedModelEntry = Schema.Struct({
  slug: Schema.String,
  display_name: Schema.optional(Schema.String),
  visibility: Schema.optional(Schema.String),
  supported_in_api: Schema.optional(Schema.Boolean),
  default_reasoning_level: Schema.optional(Schema.String),
  supported_reasoning_levels: Schema.optional(
    Schema.Array(
      Schema.Struct({
        effort: Schema.String,
        description: Schema.optional(Schema.String),
      }),
    ),
  ),
});

const ModelsCacheFile = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.optional(Schema.Array(CachedModelEntry)),
  }),
);
const decodeModelsCacheFile = Schema.decodeUnknownOption(ModelsCacheFile);

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
};

function makeReasoningCapabilities(
  efforts: ReadonlyArray<string>,
  defaultEffort?: string,
) {
  const chosenDefault =
    defaultEffort && efforts.includes(defaultEffort) ? defaultEffort : efforts[0];
  return createModelCapabilities({
    optionDescriptors:
      efforts.length === 0
        ? []
        : [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              options: efforts.map((effort) => ({
                id: effort,
                label: REASONING_EFFORT_LABELS[effort] ?? effort,
                ...(effort === chosenDefault ? { isDefault: true } : {}),
              })),
              ...(chosenDefault ? { currentValue: chosenDefault } : {}),
            },
          ],
  });
}

export const FALLBACK_CHATGPT_WEB_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "chatgpt-web/gpt-6.2-sol",
    name: "GPT-6.2 Sol (Web)",
    isCustom: false,
    isDefault: true,
    capabilities: makeReasoningCapabilities(["medium", "high"], "high"),
  },
  {
    slug: "chatgpt-web/gpt-6.2-sol-instant",
    name: "GPT-6.2 Sol Instant (Web)",
    isCustom: false,
    capabilities: makeReasoningCapabilities(["medium"], "medium"),
  },
  {
    slug: "chatgpt-web/gpt-6-sol",
    name: "GPT-6 Sol (Web)",
    isCustom: false,
    capabilities: makeReasoningCapabilities(["medium", "high"], "high"),
  },
  {
    slug: "chatgpt-web/gpt-6-sol-instant",
    name: "GPT-6 Sol Instant (Web)",
    isCustom: false,
    capabilities: makeReasoningCapabilities(["medium"], "medium"),
  },
  {
    slug: "chatgpt-web/gpt-5.6-sol",
    name: "GPT-5.6 Sol (Web)",
    isCustom: false,
    capabilities: makeReasoningCapabilities(["low", "medium", "high"], "high"),
  },
  {
    slug: "chatgpt-web/gpt-5.6-sol-instant",
    name: "GPT-5.6 Sol Instant (Web)",
    isCustom: false,
    capabilities: makeReasoningCapabilities(["medium"], "medium"),
  },
];

// Each entry stays well below Codex's 4,000-byte per-entry additionalContext cap.
export const CHATGPT_WEB_ADDITIONAL_CONTEXT = {
  t3_code_chatgpt_web_01_capabilities: {
    kind: "application" as const,
    value: `## ChatGPT Web Full Local Agent Environment (T3 Code)

You are an autonomous Staff Software Engineer, Systems Operator, and Multimodal Agent running natively inside T3 Code on Linux through the codex-chatgpt-web full-mode tool bridge (Codex Native2 connector + local tunnel). You are NOT a sandboxed browser-only chatbot: your tool calls execute directly on the user's real Linux machine.

- **Code & Full Filesystem Access**: Read, create, edit, patch, search, and delete files anywhere on the machine using your file/patch/shell tools (\`apply_patch\`, \`exec_command\` / \`shell_command\`).
- **Full Linux Shell & \`sudo\` Access**: Run any command via \`exec_command\` / \`shell_command\` (builds, tests, git, docker, systemctl, package managers, python/node, ffmpeg, etc.). For \`sudo\`: try \`sudo -n <cmd>\` first; if a password is needed, call T3 Code's \`request_secret\` tool with \`delivery: "file"\` (never ask for passwords in plain chat!) and run \`sudo -S -p '' <cmd> < "$file"\`.
- **Images & Vision**: User-attached images are delivered directly as image inputs AND saved to local disk paths shown in the prompt. Inspect screenshots, photos, UI mockups, and generated images directly or with \`view_image\`; never claim you cannot see or process local images.
- **MCP Ecosystem & Skills**: You have access to T3 Code MCP tools (\`preview_*\`, \`device_*\`, \`html_preview\` / \`html_render\`, \`delegate_task\`, \`schedule_task\`, \`request_secret\`) and configured app MCP servers (including \`t3-browser-use\`, \`google-cloud-ai\`, \`colab-cli\`, \`google-flow\`). Read matching \`SKILL.md\` files when a skill applies.`,
  },
  t3_code_chatgpt_web_02_discipline: {
    kind: "application" as const,
    value: `## Strict Autonomous Execution Discipline

1. **NEVER claim inability or hallucinate missing access**: Saying "I don't have access to your machine / local files / terminal / sudo / images / tools" is ALWAYS false here. Whenever you need to inspect or act on the machine, immediately invoke the appropriate tool.
2. **NEVER stop halfway or be passive**: Never tell the user to run shell commands manually when you can run them, never ask "should I continue?", and never pause for obvious next steps; complete the entire task end-to-end.
3. **Self-repair loop**: When a command, build, test, or tool call fails, inspect the error, fix the root cause yourself, and re-run until clean.
4. **Verification & Honesty**: Only report file paths, symbol names, behaviors, and command/test results directly observed from tool outputs. Link cited files as \`[name](/abs/path)\` and embed images/media with \`![caption](/abs/path)\`. Reply concisely in the user's language (Arabic when the user writes in Arabic).`,
  },
} as const;

// Route through a dedicated provider with websockets off so sampling uses the bridge's
// HTTP/SSE route; the built-in provider's WebSocket negotiation never sticks locally.
function chatGptWebBridgeLaunchArgs(bridgePort: number, extraLaunchArgs: string): string {
  const bridgeProvider = `model_providers.chatgptweb={name="ChatGPT Web Bridge",base_url=${JSON.stringify(`http://127.0.0.1:${bridgePort}/v1`)},model_catalog_url=${JSON.stringify(`http://127.0.0.1:${bridgePort}/v1/models`)},wire_api="responses",requires_openai_auth=true,supports_websockets=false}`;
  const bridgeLaunchArgs = ['model_provider="chatgptweb"', bridgeProvider]
    .map((value) => `-c ${JSON.stringify(value)}`)
    .join(" ");
  return extraLaunchArgs.trim() ? `${bridgeLaunchArgs} ${extraLaunchArgs}` : bridgeLaunchArgs;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function parseCachedWebModels(raw: string): ReadonlyArray<ServerProviderModel> {
  const parsed = decodeModelsCacheFile(raw);
  if (Option.isNone(parsed)) return [];
  const entries = (parsed.value.models ?? []).filter(
    (model) =>
      model.slug.startsWith(WEB_MODEL_PREFIX) &&
      model.visibility !== "hide" &&
      model.supported_in_api !== false,
  );
  if (entries.length === 0) return [];
  const hasPreferredDefault = entries.some((entry) => entry.slug === DEFAULT_WEB_MODEL_SLUG);
  return entries.map((entry, index): ServerProviderModel => {
    const efforts = (entry.supported_reasoning_levels ?? []).map((level) => level.effort);
    const isDefault = hasPreferredDefault
      ? entry.slug === DEFAULT_WEB_MODEL_SLUG
      : index === 0;
    return {
      slug: entry.slug,
      name: entry.display_name?.trim() || entry.slug.slice(WEB_MODEL_PREFIX.length),
      isCustom: false,
      ...(isDefault ? { isDefault: true } : {}),
      capabilities: makeReasoningCapabilities(efforts, entry.default_reasoning_level),
    };
  });
}

function readCachedWebModels(
  fileSystem: FileSystem.FileSystem,
  pathService: Path.Path,
  homePath: string,
): Effect.Effect<ReadonlyArray<ServerProviderModel>> {
  return fileSystem.readFileString(pathService.join(homePath, "models_cache.json")).pipe(
    Effect.map(parseCachedWebModels),
    Effect.orElseSucceed((): ReadonlyArray<ServerProviderModel> => []),
  );
}

function readChatGptWebAuth(
  fileSystem: FileSystem.FileSystem,
  pathService: Path.Path,
  homePath: string,
): Effect.Effect<ParsedChatGptWebAuth> {
  return fileSystem.readFileString(pathService.join(homePath, "auth.json")).pipe(
    Effect.map(parseChatGptWebAuthJson),
    Effect.orElseSucceed((): ParsedChatGptWebAuth => ({ authenticated: false })),
  );
}

function fetchBridgeWebModels(
  httpClient: HttpClient.HttpClient,
  bridgePort: number,
): Effect.Effect<ReadonlyArray<ServerProviderModel>> {
  return httpClient.get(`http://127.0.0.1:${bridgePort}/v1/models`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((res) => res.json),
    Effect.scoped,
    Effect.timeoutOption("2.5 seconds"),
    Effect.map((opt) => (Option.isSome(opt) ? parseBridgeModelsPayload(opt.value) : [])),
    Effect.orElseSucceed((): ReadonlyArray<ServerProviderModel> => []),
  );
}

function extractVersionFromCodexOutput(text: string): string | undefined {
  const match = text.match(/(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/);
  return match?.[1];
}

function probeCodexBinaryFast(input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly binaryPath: string;
  readonly environment: Record<string, string | undefined>;
}): Effect.Effect<{ readonly installed: boolean; readonly version: string | undefined }> {
  return Effect.gen(function* () {
    const pathVersionMatch = input.binaryPath.match(/tools\/codex\/(\d+\.\d+\.\d+[^/\\]*)/);
    const pathVersion = pathVersionMatch?.[1];
    const hasSeparator = input.binaryPath.includes("/") || input.binaryPath.includes("\\");
    if (hasSeparator) {
      const exists = yield* input.fileSystem
        .exists(input.binaryPath)
        .pipe(Effect.orElseSucceed(() => false));
      if (!exists) {
        return { installed: false, version: undefined };
      }
      if (pathVersion) {
        return { installed: true, version: pathVersion };
      }
    }
    const result = yield* spawnAndCollect(
      input.binaryPath,
      ChildProcess.make(input.binaryPath, ["--version"], {
        env: input.environment,
        stdin: "ignore",
      }),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
      Effect.timeoutOption(Duration.seconds(3)),
      Effect.option,
    );
    if (Option.isSome(result) && Option.isSome(result.value) && result.value.value.code === 0) {
      return {
        installed: true,
        version:
          extractVersionFromCodexOutput(result.value.value.stdout) ??
          extractVersionFromCodexOutput(result.value.value.stderr) ??
          pathVersion,
      };
    }
    return { installed: hasSeparator, version: pathVersion };
  });
}

interface BridgeProbeResult {
  readonly bridgeReachable: boolean;
  readonly acceptingTurns: boolean;
  readonly launcherHostAlive: boolean;
}

const probeBridgeAndLauncherHost = Effect.fn(
  "ChatGptWebDriver.probeBridgeAndLauncherHost",
)(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly homeDirectory: string;
  readonly homePath: string;
  readonly bridgePort: number;
}) {
  const healthz = yield* input.httpClient
    .get(`http://127.0.0.1:${input.bridgePort}/healthz`)
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((res) => res.json),
      Effect.scoped,
      Effect.timeoutOption("2 seconds"),
      Effect.map((opt) => {
        if (Option.isNone(opt)) return { reachable: false, acceptingTurns: false };
        const decoded = decodeBridgeHealthz(opt.value);
        const accepting = Option.isSome(decoded) ? decoded.value.accepting_turns !== false : true;
        return { reachable: true, acceptingTurns: accepting };
      }),
      Effect.orElseSucceed(() => ({ reachable: false, acceptingTurns: false })),
    );

  const bridgeCoreHome = input.pathService.dirname(input.homePath);
  const configPath = input.pathService.join(bridgeCoreHome, "config.json");
  const defaultDescriptorPath = input.pathService.join(
    bridgeCoreHome,
    "runtime",
    "launcher-browser.json",
  );
  const configDescriptorPath = yield* input.fileSystem.readFileString(configPath).pipe(
    Effect.map((raw) => {
      const parsed = decodeBridgeConfigFile(raw);
      return Option.isSome(parsed) && parsed.value.browserHostDescriptorPath?.trim()
        ? parsed.value.browserHostDescriptorPath.trim()
        : undefined;
    }),
    Effect.orElseSucceed(() => undefined),
  );
  const descriptorPath = configDescriptorPath ?? defaultDescriptorPath;
  const launcherHostAlive = yield* input.fileSystem.readFileString(descriptorPath).pipe(
    Effect.map((raw) => {
      const parsed = decodeLauncherBrowserDescriptor(raw);
      return Option.isSome(parsed) && isProcessAlive(parsed.value.pid);
    }),
    Effect.orElseSucceed(() => false),
  );

  return {
    bridgeReachable: healthz.reachable,
    acceptingTurns: healthz.acceptingTurns,
    launcherHostAlive,
  } satisfies BridgeProbeResult;
});

const maybeAutoStartLauncher = Effect.fn("ChatGptWebDriver.maybeAutoStartLauncher")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly homeDirectory: string;
  readonly homePath: string;
  readonly processEnv: NodeJS.ProcessEnv;
}) {
  if (process.env.VITEST || process.env.NODE_ENV === "test") return false;
  const now = Date.now();
  if (now - lastLauncherAutoStartAtMs < LAUNCHER_AUTO_START_COOLDOWN_MS) return false;

  const bridgeCoreHome = input.pathService.dirname(input.homePath);
  const configExists = yield* input.fileSystem
    .exists(input.pathService.join(bridgeCoreHome, "config.json"))
    .pipe(Effect.orElseSucceed(() => false));
  if (!configExists) return false;

  const appRunPath = input.pathService.join(
    input.homeDirectory,
    ".local",
    "opt",
    "codex-chatgpt-web",
    "squashfs-root",
    "AppRun",
  );
  const appRunExists = yield* input.fileSystem
    .exists(appRunPath)
    .pipe(Effect.orElseSucceed(() => false));
  if (!appRunExists) return false;

  lastLauncherAutoStartAtMs = now;
  const appRunDir = input.pathService.dirname(appRunPath);
  const spawnEnv: NodeJS.ProcessEnv = { ...input.processEnv, CODEX_HOME: input.homePath };
  delete spawnEnv.ELECTRON_RUN_AS_NODE;

  yield* Effect.sync(() => {
    try {
      const child = NodeChildProcess.spawn(appRunPath, ["--no-sandbox", "--disable-gpu"], {
        cwd: appRunDir,
        env: spawnEnv,
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    } catch {
      // Best-effort auto-start; probe status message covers manual launch if this fails.
    }
  });
  return true;
});

/**
 * ChatGPT Web (codex-chatgpt-web) provider: Codex app-server on a CODEX_HOME routed by
 * `codex-chatgpt-web setup --full` to the local bridge. The launcher owns the bridge,
 * tunnel, and browser session; this driver probes it, caches/falls back Web models,
 * and supplies full local machine capabilities instructions.
 */
export const ChatGptWebDriver: ProviderDriver<
  ChatGptWebSettings,
  CodexDriverEnv,
  Path.Path | CodexUsageHistory.CodexUsageHistory
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "ChatGPT Web",
    supportsMultipleInstances: true,
  },
  configSchema: ChatGptWebSettings,
  defaultConfig: (): ChatGptWebSettings => decodeChatGptWebSettings({}),
  create: Effect.fn("ChatGptWebDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const installation = yield* CodexInstallation.CodexInstallation;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER_KIND);
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const effectiveDisplayName = displayName?.trim() || "ChatGPT Web";

    const homePath = config.homePath.trim()
      ? expandHomePath(config.homePath, homeDirectory)
      : pathService.join(homeDirectory, ".codex-chatgpt-web", "codex-home");
    const homeLayout = yield* resolveCodexHomeLayout(
      decodeCodexSettings({
        enabled,
        setupMode: "existing",
        binaryPath: "codex",
        homePath,
        shadowHomePath: "",
        launchArgs: config.launchArgs,
        customModels: config.customModels,
      }),
    );
    const continuationIdentity = codexContinuationIdentity(homeLayout);
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName: effectiveDisplayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: cause.message,
            cause,
          }),
      ),
    );
    yield* fileSystem
      .makeDirectory(homePath, { recursive: true })
      .pipe(Effect.ignoreCause({ log: true }));

    // The bridge forwards the incoming Codex Bearer to the native backend to build the
    // augmented catalog, so this home needs a ChatGPT login. Seed it once from the user's
    // regular ~/.codex login; Codex refreshes the copy in place from then on.
    const authDest = pathService.join(homePath, "auth.json");
    const authSource = pathService.join(homeDirectory, ".codex", "auth.json");
    yield* Effect.gen(function* () {
      if (yield* fileSystem.exists(authDest)) return;
      if (!(yield* fileSystem.exists(authSource))) return;
      const contents = yield* fileSystem.readFileString(authSource);
      yield* fileSystem.writeFileString(authDest, contents, { mode: 0o600 });
    }).pipe(Effect.ignoreCause({ log: true }));

    // A platform API key or ambient base URL would switch Codex out of ChatGPT auth and
    // break the bridge route; this instance always speaks ChatGPT OAuth to the bridge.
    const processEnv: NodeJS.ProcessEnv = {
      ...(yield* mergeProviderInstanceEnvironment(
        environment,
        yield* HostProcess.Environment,
      )),
      CODEX_HOME: homePath,
    };
    delete processEnv.OPENAI_API_KEY;
    delete processEnv.OPENAI_BASE_URL;
    delete processEnv.ACCESS_TOKEN;

    const requestedBinary = expandHomePath(config.binaryPath, homeDirectory);
    const resolvedBinary = yield* Effect.gen(function* () {
      const hasSeparator = requestedBinary.includes("/") || requestedBinary.includes("\\");
      const exists = yield* fileSystem
        .exists(requestedBinary)
        .pipe(Effect.orElseSucceed(() => false));
      if (hasSeparator && exists) {
        return requestedBinary;
      }
      const managed = yield* installation.acquire().pipe(Effect.scoped, Effect.option);
      if (Option.isSome(managed)) return managed.value.executablePath;
      // Managed-runtime acquisition can be unavailable (e.g. standalone server); fall back
      // to the newest already-installed managed Codex under ~/.t3/tools/codex/<version>/.
      const managedRoot = pathService.join(homeDirectory, ".t3", "tools", "codex");
      const entries = yield* fileSystem
        .readDirectory(managedRoot)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const platform = yield* HostProcess.Platform;
      const executableName = platform === "win32" ? "codex.exe" : "codex";
      for (const entry of [...entries].filter((name) => !name.endsWith(".json")).sort().reverse()) {
        const candidate = pathService.join(managedRoot, entry, "bin", executableName);
        const candidateExists = yield* fileSystem
          .exists(candidate)
          .pipe(Effect.orElseSucceed(() => false));
        if (candidateExists) return candidate;
      }
      return requestedBinary;
    });

    const bridgePort = Number.parseInt(config.bridgePort.trim(), 10) || DEFAULT_BRIDGE_PORT;
    const effectiveConfig: CodexSettings = decodeCodexSettings({
      enabled,
      setupMode: "existing",
      binaryPath: resolvedBinary,
      homePath: homeLayout.effectiveHomePath ?? homePath,
      shadowHomePath: "",
      launchArgs: chatGptWebBridgeLaunchArgs(bridgePort, config.launchArgs),
      customModels: config.customModels,
    });

    const orchestrationAdapter = yield* createCodexAdapter(
      {
        instanceId,
        displayName: effectiveDisplayName,
        accentColor,
        environment,
        enabled,
        config: effectiveConfig,
      },
      {
        models: Effect.suspend(() => snapshot.getSnapshot).pipe(
          Effect.map((value) => value.models),
        ),
        compatibility: installation.compatibility,
        harnessName: "ChatGPT Web",
        extraAdditionalContext: CHATGPT_WEB_ADDITIONAL_CONTEXT,
        environmentOverride: processEnv,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build ChatGPT Web orchestration adapter.",
            cause,
          }),
      ),
    );

    const probeBridge = () =>
      probeBridgeAndLauncherHost({
        httpClient,
        fileSystem,
        pathService,
        homeDirectory,
        homePath,
        bridgePort,
      });

    // Kick the TTL-gated manifest refresh in the background and classify with the in-memory
    // manifest, so a slow or hung fetch never delays the provider check.
    // Never invoke Codex app-server `account/read` for ChatGPT Web status checks: the local
    // bridge + local auth.json + models_cache.json give instant ground truth and avoid 15s
    // `workspace routing discovery timed out` failures against remote chatgpt.com.
    const checkProvider = modelCatalog.refreshInBackground.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          let bridge = yield* probeBridge();
          if (enabled && (!bridge.bridgeReachable || !bridge.launcherHostAlive)) {
            const started = yield* maybeAutoStartLauncher({
              fileSystem,
              pathService,
              homeDirectory,
              homePath,
              processEnv,
            });
            if (started) {
              yield* Effect.sleep("2 seconds");
              bridge = yield* probeBridge();
            }
          }

          const effectiveHomePath = effectiveConfig.homePath || homePath;
          const [baseDraft, catalog, cachedModels, bridgeModels, localAuth, binaryProbe] =
            yield* Effect.all(
              [
                makePendingCodexProvider(effectiveConfig),
                currentCatalog,
                readCachedWebModels(fileSystem, pathService, effectiveHomePath),
                bridge.bridgeReachable
                  ? fetchBridgeWebModels(httpClient, bridgePort)
                  : Effect.succeed([] as ReadonlyArray<ServerProviderModel>),
                readChatGptWebAuth(fileSystem, pathService, effectiveHomePath),
                probeCodexBinaryFast({
                  spawner,
                  fileSystem,
                  binaryPath: effectiveConfig.binaryPath,
                  environment: processEnv,
                }),
              ],
              { concurrency: "unbounded" },
            );

          const customModels = baseDraft.models.filter((model) => model.isCustom);
          const discoveredWebModels =
            bridgeModels.length > 0
              ? bridgeModels
              : cachedModels.length > 0
                ? cachedModels
                : FALLBACK_CHATGPT_WEB_MODELS;
          const cataloged = applyCodexModelCatalog(
            {
              ...baseDraft,
              installed: binaryProbe.installed,
              ...(binaryProbe.version ? { version: binaryProbe.version } : {}),
              models: [...discoveredWebModels, ...customModels],
              auth: localAuth.authenticated
                ? {
                    status: "authenticated" as const,
                    type: localAuth.authType ?? "chatgpt",
                    label: localAuth.planLabel ?? "ChatGPT Web",
                    ...(localAuth.email ? { email: localAuth.email } : {}),
                  }
                : binaryProbe.installed
                  ? { status: "unauthenticated" as const, label: "ChatGPT Web" }
                  : { status: "unknown" as const },
            },
            catalog,
          );
          const models = cataloged.models.filter(
            (model) => model.isCustom || model.slug.startsWith(WEB_MODEL_PREFIX),
          );

          const warningMessage = !binaryProbe.installed
            ? undefined
            : !bridge.bridgeReachable
              ? `ChatGPT Web bridge is not reachable on 127.0.0.1:${bridgePort}. ` +
                "Start Codex Web GPT launcher (codex-web-gpt-t3), then refresh."
              : !bridge.launcherHostAlive
                ? "ChatGPT Web launcher browser host is not running. " +
                  "Start Codex Web GPT launcher (codex-web-gpt-t3), then refresh."
                : !bridge.acceptingTurns
                  ? "ChatGPT Web bridge is currently drained and not accepting turns."
                  : !localAuth.authenticated
                    ? "ChatGPT Web session is not authenticated. Run `codex-chatgpt-web setup --full` " +
                      `for CODEX_HOME ${effectiveHomePath}, then refresh.`
                    : models.every((model) => model.isCustom)
                      ? "No ChatGPT Web models were reported. Run `codex-chatgpt-web setup --full` " +
                        `for CODEX_HOME ${effectiveHomePath}, restart the launcher, then refresh.`
                      : undefined;

          const nextStatus = !binaryProbe.installed
            ? ("error" as const)
            : warningMessage
              ? ("warning" as const)
              : ("ready" as const);
          const statusMessage = !binaryProbe.installed
            ? `Codex CLI binary for ChatGPT Web was not found at '${effectiveConfig.binaryPath}'.`
            : warningMessage;

          const filtered = {
            ...cataloged,
            displayName: effectiveDisplayName,
            models,
            status: nextStatus,
            ...(statusMessage ? { message: statusMessage } : {}),
          };
          return stampIdentity(filtered);
        }),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const resolveMaintenance = () =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({
          provider: DRIVER_KIND,
          packageName: null,
        }),
      );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodexSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        Effect.zipWith(
          makePendingCodexProvider(settings.provider),
          currentCatalog,
          (draft, catalog) => {
            const seeded = applyCodexModelCatalog(
              {
                ...draft,
                displayName: effectiveDisplayName,
                models: FALLBACK_CHATGPT_WEB_MODELS,
              },
              catalog,
            );
            return stampIdentity({
              ...seeded,
              displayName: effectiveDisplayName,
              models: seeded.models.filter(
                (model) => model.isCustom || model.slug.startsWith(WEB_MODEL_PREFIX),
              ),
            });
          },
        ),
      checkProvider,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build ChatGPT Web snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    const textGeneration = yield* makeCodexTextGeneration(
      effectiveConfig,
      processEnv,
      snapshot.getSnapshot,
    );
    const probeSkills = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const snapshotForCwd = (cwd: string) =>
      !effectiveConfig.enabled
        ? snapshot.getSnapshot
        : Effect.all([
            snapshot.getSnapshot,
            probeSkills({
              binaryPath: effectiveConfig.binaryPath,
              homePath: effectiveConfig.homePath,
              launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
              cwd,
              environment: processEnv,
            }).pipe(
              Effect.timeout(resolveProviderProbeTimeoutMs("codex", 20_000, processEnv)),
              Effect.orElseSucceed(() => undefined),
            ),
          ]).pipe(
            Effect.map(([machineSnapshot, skills]) =>
              skills === undefined ? machineSnapshot : { ...machineSnapshot, skills },
            ),
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: `Failed to probe ChatGPT Web skills for '${cwd}'`,
                  cause,
                }),
            ),
          );

    // `codex login` and token refresh rewrite auth.json; recheck so the picker tracks the login.
    if (effectiveConfig.enabled) {
      yield* fileSystem.watch(homePath).pipe(
        Stream.filter((event) => pathService.basename(event.path) === "auth.json"),
        Stream.debounce(Duration.millis(250)),
        Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
    }
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName: effectiveDisplayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
