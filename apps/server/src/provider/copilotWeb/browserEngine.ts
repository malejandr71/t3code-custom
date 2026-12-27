/// <reference lib="dom" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/extends-native-error, t3code/no-global-process-runtime -- Standalone Playwright + AugLoop WebSocket engine for Microsoft PowerPoint Copilot Web.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { BrowserContext, Frame, Page, WebSocket as PwWebSocket } from "playwright-core";

import { expandHome, resolveBrowserExecutable } from "../chatgptWeb/browserEngine.ts";
import {
  clearDirectSessionState,
  detectPowerPointOfficeMutation,
  DirectAugLoopEngine,
  navigatePageWithRetries,
  readDirectSessionState,
  type PptAgentTelemetry,
} from "./directAugLoopEngine.ts";
import {
  clearDirectM365State,
  DirectM365ChatEngine,
  readDirectM365State,
} from "./directM365ChatEngine.ts";
import { DirectWordAugLoopEngine } from "./directWordAugLoopEngine.ts";
import { hasStorageStateCookies } from "./oauthCookieAuth.ts";
import { M365CopilotChatSession } from "./m365ChatEngine.ts";
import {
  COPILOT_WEB_MODELS,
  POWERPOINT_ASTRA_63_MODEL,
  isPowerPointAstra63Request,
  M365_COPILOT_CHAT_MODELS,
  type CopilotWebBackend,
  type CopilotWebModelSpec,
  resolveCopilotWebModel,
} from "./modelCatalog.ts";

const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

export const POWERPOINT_ORIGIN = "https://powerpoint.cloud.microsoft";
export const POWERPOINT_HOME_URL = `${POWERPOINT_ORIGIN}/`;
export const DEFAULT_COPILOT_PROFILE_DIR = NodePath.join(
  NodeOS.homedir(),
  ".t3",
  "copilot-web",
  "default",
);
const DEFAULT_IDLE_CLOSE_MS = 15 * 60 * 1_000;

export class CopilotAuthRequiredError extends Error {
  constructor(message = "Microsoft Copilot Web is signed out.") {
    super(message);
    this.name = "CopilotAuthRequiredError";
  }
}

export class CopilotTurnCancelledError extends Error {
  constructor(message = "Copilot Web turn was cancelled.") {
    super(message);
    this.name = "CopilotTurnCancelledError";
  }
}

export class CopilotTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CopilotTransientError";
  }
}

/** Copilot could not switch to the requested model; answering with another one would mislead. */
export class CopilotModelUnavailableError extends CopilotTransientError {
  constructor(requested: string, current: string) {
    super(
      `Copilot Web could not switch to ${requested}${current ? ` (its model menu still shows "${current.replace(/^Selected model:\s*/i, "")}")` : ""}. Pick another model or retry.`,
    );
    this.name = "CopilotModelUnavailableError";
  }
}

/** Microsoft answered the turn with an error status; retrying gets the same answer. */
export class CopilotRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CopilotRefusedError";
  }
}

export class CopilotModelMismatchError extends CopilotRefusedError {
  constructor(modelUsed: string | undefined) {
    const safeModel = sanitizeUpstreamErrorCode(modelUsed) ?? "an unexpected model";
    super(
      `Microsoft PowerPoint Copilot reported ${safeModel} for a GPT-6.3 Astra (Gpt63) request.`,
    );
    this.name = "CopilotModelMismatchError";
  }
}

/**
 * Extracts a safe machine-readable status/error token from an upstream error field while NEVER
 * echoing arbitrary upstream prose, URLs, or Office/sandbox output into thrown errors.
 */
export function sanitizeUpstreamErrorCode(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  if (/sandbox/i.test(trimmed)) return undefined;
  return /^[A-Za-z0-9_.-]+$/.test(trimmed) ? trimmed : undefined;
}

const VALID_EFFORT_TOKENS = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "auto",
  "default",
  "minimal",
  "none",
]);

/**
 * Shared allowlist sanitizer for reasoning effort values across persisted session catalogs,
 * upstream telemetry, and HTTP/SSE headers. Never passes arbitrary upstream text or newlines.
 */
export function sanitizeEffortToken(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const token = sanitizeUpstreamErrorCode(raw)?.toLowerCase();
  return token && VALID_EFFORT_TOKENS.has(token) ? token : undefined;
}

export interface CopilotSessionState {
  readonly logged_in: boolean;
  readonly email?: string | null;
  readonly displayName?: string | null;
  readonly deckUrl?: string | null;
  readonly userAgent?: string;
  readonly discoveredModels?: ReadonlyArray<{
    readonly id?: string;
    readonly group?: string;
    readonly label: string;
  }>;
  /** Effort Microsoft last reported per model id (`resolvedModelConfig.effort`). */
  readonly modelEfforts?: Readonly<Record<string, string>>;
  readonly updatedAt: string;
}

export interface CopilotWebEngineOptions {
  readonly profileDir: string;
  readonly browserPath?: string;
  readonly deckUrl?: string;
  readonly idleCloseMs?: number;
  /** Parallel PowerPoint tabs (lanes); each costs ~1.5 GB RAM. Defaults to COPILOT_WEB_MAX_TABS or 2. */
  readonly maxPptTabs?: number;
  /** Extra tabs (lane > 0) idle this long are closed. Defaults to COPILOT_WEB_TAB_IDLE_MS or 10 min. */
  readonly tabIdleCloseMs?: number;
  readonly log?: (line: string) => void;
}

/** An image the turn carries (a user attachment or a tool result such as `view_image`). */
export interface CopilotTurnImage {
  readonly mimeType: string;
  readonly data: Buffer;
}

export interface CopilotOfficeMutationInfo {
  readonly detected: boolean;
  readonly tools: ReadonlyArray<string>;
  readonly reason: string;
}

export interface CopilotSendTurnOptions {
  readonly prompt: string;
  readonly model: CopilotWebModelSpec;
  /** Images to upload with this turn (supported by both M365 Copilot Chat and Direct AugLoop). */
  readonly images?: ReadonlyArray<CopilotTurnImage> | undefined;
  readonly newConversation?: boolean;
  readonly allowEditing?: boolean;
  /**
   * When true (default for coding turns that did not ask to edit Office files), engines block
   * native Office document/slide mutation invokes (e.g. Word `begin_edit_session` / `run_js_code`)
   * and report any upstream slide/document mutation structurally on `officeMutation`.
   */
  readonly blockOfficeMutation?: boolean;
  /** When true on PowerPoint AugLoop, sends `documentConfig.isReadOnly: true` for this turn. */
  readonly readOnlyOfficeDocument?: boolean;
  /** Independent M365 permission: true ONLY when the user explicitly authorized `/mnt/data/` sandbox output. */
  readonly allowM365Sandbox?: boolean;
  /** Independent M365 permission: true ONLY when the user explicitly authorized Loop/Copilot Page creation/editing. */
  readonly allowLoopPageMutation?: boolean;
  /** Independent M365 permission: true ONLY when the user explicitly authorized PowerPoint slide creation/editing. */
  readonly allowPowerPointMutation?: boolean;
  /** Independent M365 permission: true ONLY when the user explicitly authorized Word document creation/editing. */
  readonly allowWordMutation?: boolean;
  /** Optional reasoning effort override ("low" | "medium" | "high" | "max") for direct AugLoop API. */
  readonly effort?: string;
  /**
   * PowerPoint tab to run on (0-based). Each tab has its own Copilot chat, so different T3
   * threads on different lanes run in parallel without sharing a conversation.
   */
  readonly lane?: number;
  readonly signal?: AbortSignal;
  readonly onDelta?: ((delta: string) => void) | undefined;
  readonly onThought?: ((thought: string) => void) | undefined;
}

export interface CopilotSendTurnResult {
  readonly text: string;
  readonly thought?: string;
  readonly deckUrl: string;
  readonly modelUsed: string;
  /** Server-reported reasoning effort when the backend echoes it (e.g. PowerPoint AugLoop). */
  readonly effortUsed?: string | undefined;
  /**
   * Wire-level structural proof that Microsoft's backend actually executed or attempted a native
   * Office slide/document mutation (or M365 cloud-container sandbox artifact) on this turn.
   */
  readonly officeMutation?: CopilotOfficeMutationInfo | undefined;
}

interface ActiveWsTurn {
  queryId?: string;
  accumulated: string;
  thoughts: string;
  modelUsed?: string;
  effort?: string;
  officeMutation?: CopilotOfficeMutationInfo;
  done: boolean;
  finalText?: string;
  error?: string;
  /** Microsoft refused the turn itself (e.g. the model is not enabled for the account). */
  refused?: boolean;
  onDelta?: ((delta: string) => void) | undefined;
  onThought?: ((thought: string) => void) | undefined;
  resolveWait?: () => void;
}

/** One PowerPoint tab with its own Copilot pane and conversation. */
interface PptSlot {
  readonly lane: number;
  page: Page | undefined;
  /** Changes whenever this tab's conversation is lost (new page, reload, browser closed). */
  epoch: number;
  busy: boolean;
  lastUsed: number;
  activeModelLabel: string | undefined;
  activeAllowEditing: boolean | undefined;
  activeWsTurn: ActiveWsTurn | undefined;
  readonly augLoopSockets: Set<PwWebSocket>;
  modelContractReady: boolean;
}

const DEFAULT_MAX_PPT_TABS = 2;
const DEFAULT_TAB_IDLE_CLOSE_MS = 10 * 60 * 1_000;

function envPositiveInt(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function readCopilotSessionState(profileDir: string): CopilotSessionState | undefined {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(profileDir, "session_state.json"), "utf8");
    const parsed = JSON.parse(raw) as CopilotSessionState;
    if (typeof parsed === "object" && parsed !== null && typeof parsed.logged_in === "boolean") {
      return parsed;
    }
  } catch {
    // Missing or unreadable.
  }
  return undefined;
}

export function writeCopilotSessionState(profileDir: string, state: CopilotSessionState): void {
  NodeFS.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const target = NodePath.join(profileDir, "session_state.json");
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, target);
}

function cleanStaleChromiumLocks(userDataDir: string): void {
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try {
      NodeFS.rmSync(NodePath.join(userDataDir, name), { force: true });
    } catch {
      // Ignore.
    }
  }
}

function buildBrowserLaunchEnv(): Record<string, string> | undefined {
  if (
    process.platform !== "win32" &&
    typeof process.env.TMPDIR === "string" &&
    process.env.TMPDIR.length > 40 &&
    NodeFS.existsSync("/tmp")
  ) {
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === "string") clean[key] = value;
    }
    clean.TMPDIR = "/tmp";
    return clean;
  }
  return undefined;
}

function browserLaunchArgs(headless: boolean): string[] {
  const args = [
    "--disable-quic",
    "--disable-blink-features=AutomationControlled",
    "--no-default-browser-check",
    "--no-first-run",
    "--disable-features=TranslateUI",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
  ];
  if (headless) {
    args.unshift("--headless=new");
    if (process.platform === "linux") {
      args.push("--no-sandbox", "--disable-dev-shm-usage");
    }
  }
  return args;
}

function shouldUseHeadless(): boolean {
  if (process.env.COPILOT_WEB_HEADLESS === "0" || process.env.COPILOT_WEB_SHOW_WINDOW === "1") {
    return false;
  }
  return true;
}

function isMicrosoftAuthHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host.includes("login.microsoftonline.com") ||
      host.includes("login.live.com") ||
      host.includes("account.live.com") ||
      host.includes("login.microsoft.com")
    );
  } catch {
    return false;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new CopilotTurnCancelledError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CopilotTurnCancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isPlaywrightUiError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "TimeoutError" ||
    /locator\.|page\.|Timeout \d+ms exceeded|intercepts pointer events|Target (page|closed)|Execution context was destroyed/i.test(
      err.message,
    )
  );
}

function normalizeUiText(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\u00a0/g, " ")
    .trim();
}

function cleanThoughtChunk(raw: string): string {
  return raw.replace(/<\|im_sep\|>/g, "").trim();
}

const COMPOSER_SELECTOR =
  '[aria-label="Type your message"][contenteditable="true"], [role="combobox"][contenteditable="true"], [role="textbox"][contenteditable="true"]';
/** The vendor line each model group row shows under its label. */
const MODEL_GROUP_VENDORS: Record<string, string> = {
  Claude: "Anthropic",
  GPT: "OpenAI",
  "Image generation": "Image generation",
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MODEL_TRIGGER_SELECTOR = 'button[aria-label^="Selected model"]';
const NEW_CHAT_BUTTON_SELECTOR = 'button[aria-label="New chat"], button[aria-label*="New chat" i]';
const STOP_BUTTON_SELECTOR = 'button[aria-label*="Stop" i], button[title*="Stop" i]';
const MODE_BUTTON_SELECTOR = 'button:has-text("Allow editing"), button:has-text("Chat only")';

export class CopilotWebBrowserEngine {
  private readonly options: CopilotWebEngineOptions;
  private readonly chromeUserDataDir: string;
  private readonly storageStatePath: string;
  private readonly log: (line: string) => void;
  private context: BrowserContext | undefined;
  private contextLaunch: Promise<BrowserContext> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly tabSweepTimer: ReturnType<typeof setInterval>;
  /**
   * One queue per tab: M365 Copilot Chat has one page, PowerPoint has one page per lane. Turns
   * on different tabs run in parallel; turns on the same tab run one after another.
   */
  private readonly turnQueues = new Map<string, Promise<void>>();
  private activeTurns = 0;
  private readonly pptSlots = new Map<number, PptSlot>();
  private epochCounter = 0;
  private readonly maxPptTabs: number;
  private wsAttachedPages = new WeakSet<Page>();
  private readonly m365Session: M365CopilotChatSession;
  private readonly directEngine: DirectAugLoopEngine | undefined;
  private readonly directM365Engine: DirectM365ChatEngine | undefined;
  private readonly directWordEngine: DirectWordAugLoopEngine | undefined;

  constructor(options: CopilotWebEngineOptions) {
    this.options = {
      ...options,
      profileDir: expandHome(options.profileDir),
    };
    this.chromeUserDataDir = NodePath.join(this.options.profileDir, "chrome-profile");
    this.storageStatePath = NodePath.join(this.options.profileDir, "storage-state.json");
    this.log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
    this.m365Session = new M365CopilotChatSession({
      getContext: (signal) => this.ensureContext(signal),
      log: this.log,
    });
    this.maxPptTabs = Math.max(
      1,
      options.maxPptTabs ?? envPositiveInt("COPILOT_WEB_MAX_TABS", DEFAULT_MAX_PPT_TABS),
    );
    const directDisabled = ["0", "false"].includes(
      (process.env.COPILOT_WEB_DIRECT_API ?? "").trim().toLowerCase(),
    );
    const directM365Disabled =
      directDisabled ||
      ["0", "false"].includes((process.env.M365_COPILOT_DIRECT_API ?? "").trim().toLowerCase());
    const directWordDisabled =
      directDisabled ||
      ["0", "false"].includes((process.env.WORD_COPILOT_DIRECT_API ?? "").trim().toLowerCase());
    const directMaxLanes = Math.max(
      1,
      options.maxPptTabs ?? envPositiveInt("COPILOT_WEB_DIRECT_MAX_LANES", 16),
    );
    this.directEngine = directDisabled
      ? undefined
      : new DirectAugLoopEngine({
          profileDir: this.options.profileDir,
          ...(options.browserPath ? { browserPath: options.browserPath } : {}),
          ...(options.deckUrl ? { deckUrl: options.deckUrl } : {}),
          maxLanes: directMaxLanes,
          ...(options.idleCloseMs !== undefined ? { idleCloseMs: options.idleCloseMs } : {}),
          log: this.log,
        });
    this.directM365Engine = directM365Disabled
      ? undefined
      : new DirectM365ChatEngine({
          profileDir: this.options.profileDir,
          ...(options.browserPath ? { browserPath: options.browserPath } : {}),
          maxLanes: envPositiveInt("M365_COPILOT_MAX_LANES", 16),
          log: this.log,
        });
    this.directWordEngine = directWordDisabled
      ? undefined
      : new DirectWordAugLoopEngine({
          profileDir: this.options.profileDir,
          maxLanes: envPositiveInt("WORD_COPILOT_MAX_LANES", 16),
          ...(options.idleCloseMs !== undefined ? { idleCloseMs: options.idleCloseMs } : {}),
          log: this.log,
        });
    const tabIdleMs =
      options.tabIdleCloseMs ??
      envPositiveInt("COPILOT_WEB_TAB_IDLE_MS", DEFAULT_TAB_IDLE_CLOSE_MS);
    this.tabSweepTimer = setInterval(() => this.closeIdleExtraTabs(tabIdleMs), 60_000);
    this.tabSweepTimer.unref();
  }

  get profileDir(): string {
    return this.options.profileDir;
  }

  /** How many turns of this backend can run at once. */
  maxLanes(backend: CopilotWebBackend): number {
    if (backend === "m365-chat") return this.directM365Engine?.maxLanes() ?? 1;
    if (backend === "word") return this.directWordEngine?.maxLanes() ?? 1;
    return this.directEngine?.maxLanes() ?? this.maxPptTabs;
  }

  /** Whether this engine has credentials/runtime available for a sibling backend failover. */
  hasBackend(backend: CopilotWebBackend): boolean {
    if (backend === "word") return Boolean(this.directWordEngine?.hasCredentials());
    if (backend === "m365-chat") {
      return Boolean(this.directM365Engine || NodeFS.existsSync(this.storageStatePath));
    }
    return Boolean(this.directEngine?.hasValidSeed() || NodeFS.existsSync(this.storageStatePath));
  }

  /**
   * Proactively rotates AugLoop (PowerPoint + Word) and M365 Sydney OAuth2 tokens before expiry
   * (zero Chromium), keeping all three backends authenticated 24/7.
   */
  async ensureFreshTokens(): Promise<{
    readonly augLoopRefreshed: boolean;
    readonly m365Refreshed: boolean;
  }> {
    let augLoopRefreshed = false;
    let m365Refreshed = false;
    const augKeeper = this.directWordEngine ?? this.directEngine;
    if (augKeeper) {
      try {
        augLoopRefreshed = await augKeeper.ensureFreshTokens();
      } catch (err) {
        this.log(
          `[copilot-tokens] Proactive AugLoop token refresh skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (this.directM365Engine) {
      try {
        m365Refreshed = await this.directM365Engine.ensureFreshTokens();
      } catch (err) {
        this.log(
          `[copilot-tokens] Proactive M365 Sydney token refresh skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { augLoopRefreshed, m365Refreshed };
  }

  /** Live token TTL telemetry for `/health` and diagnostics (never exposes raw token strings). */
  getTokenHealth(): {
    readonly hasStorageCookies: boolean;
    readonly augLoop: {
      readonly accessMinsLeft: number | null;
      readonly refreshMinsLeft: number | null;
      readonly pptSeedMinsLeft: number | null;
    };
    readonly m365: {
      readonly ready: boolean;
      readonly accessMinsLeft: number | null;
      readonly refreshMinsLeft: number | null;
    };
  } {
    const now = Date.now();
    const minsLeft = (exp: number | undefined): number | null =>
      typeof exp === "number" && Number.isFinite(exp) ? Math.round((exp - now) / 60_000) : null;
    const direct = readDirectSessionState(this.options.profileDir);
    const m365 = readDirectM365State(this.options.profileDir);
    const seedExps = Object.values(direct?.lanes ?? {})
      .map((l) => l.anonymousTokenExpiresAt)
      .filter((n) => typeof n === "number" && Number.isFinite(n));
    const maxSeedExp = seedExps.length > 0 ? Math.max(...seedExps) : undefined;
    return {
      hasStorageCookies: hasStorageStateCookies(this.storageStatePath),
      augLoop: {
        accessMinsLeft: minsLeft(direct?.augTokenExpiresAt),
        refreshMinsLeft: minsLeft(direct?.refreshTokenExpiresAt),
        pptSeedMinsLeft: minsLeft(maxSeedExp),
      },
      m365: {
        ready: Boolean(m365?.chathubBasePath),
        accessMinsLeft: minsLeft(m365?.sydneyTokenExpiresAt),
        refreshMinsLeft: minsLeft(m365?.refreshTokenExpiresAt),
      },
    };
  }

  /**
   * Identifies the conversation currently held by a lane's tab. It changes whenever that
   * conversation is lost (tab closed or reloaded, browser restarted), so the bridge knows an
   * incremental (delta) prompt would land in an empty chat and sends the full history instead.
   */
  laneEpoch(backend: CopilotWebBackend, lane: number): number {
    if (backend === "m365-chat") {
      const directEpoch = this.directM365Engine?.laneEpoch(lane) ?? 0;
      return directEpoch * 100_000 + this.m365Session.generation;
    }
    if (backend === "word") {
      return this.directWordEngine?.laneEpoch(lane) ?? 0;
    }
    const directEpoch = this.directEngine?.laneEpoch(lane) ?? 0;
    return directEpoch * 100_000 + this.slot(lane).epoch;
  }

  private slot(lane: number): PptSlot {
    const key = Math.max(0, Math.min(this.maxPptTabs - 1, Math.trunc(lane)));
    let slot = this.pptSlots.get(key);
    if (!slot) {
      slot = {
        lane: key,
        page: undefined,
        epoch: (this.epochCounter += 1),
        busy: false,
        lastUsed: Date.now(),
        activeModelLabel: undefined,
        activeAllowEditing: undefined,
        activeWsTurn: undefined,
        augLoopSockets: new Set(),
        modelContractReady: false,
      };
      this.pptSlots.set(key, slot);
    }
    return slot;
  }

  /** Forgets a tab's page and conversation (the page itself is closed by the caller). */
  private resetSlot(slot: PptSlot): void {
    slot.page = undefined;
    slot.epoch = this.epochCounter += 1;
    slot.activeModelLabel = undefined;
    slot.activeAllowEditing = undefined;
    slot.activeWsTurn = undefined;
    slot.augLoopSockets.clear();
    slot.modelContractReady = false;
  }

  private closeIdleExtraTabs(idleMs: number): void {
    const now = Date.now();
    for (const slot of this.pptSlots.values()) {
      if (slot.lane === 0 || slot.busy || !slot.page || now - slot.lastUsed < idleMs) continue;
      const page = slot.page;
      this.resetSlot(slot);
      this.log(`[copilot-web] Closing idle PowerPoint tab (lane ${slot.lane}).`);
      if (!page.isClosed()) void page.close().catch(() => {});
    }
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const ms = this.options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    if (ms <= 0) return;
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, ms);
    this.idleTimer.unref();
  }

  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const ctx = this.context;
    this.context = undefined;
    this.contextLaunch = undefined;
    for (const slot of this.pptSlots.values()) this.resetSlot(slot);
    this.m365Session.resetState();
    if (ctx) {
      await ctx.close().catch(() => {});
    }
    await this.directEngine?.close().catch(() => {});
    await this.directM365Engine?.close().catch(() => {});
    await this.directWordEngine?.close().catch(() => {});
  }

  /**
   * Drops only a dead shared transport socket when safe (keeping PowerPoint's client-side lane
   * history warm so transient WS drops avoid cold full-history replays).
   */
  async reconnectSocket(backend?: CopilotWebBackend, lane?: number): Promise<void> {
    if (backend === "powerpoint" && this.directEngine) {
      await this.directEngine.reconnectSocket().catch(() => {});
      return;
    }
    await this.recoverPage(backend, lane);
  }

  /**
   * Recovers one tab in place. Without a backend every tab is recovered (legacy); with one, only
   * that backend's tab for `lane` (or all its tabs when no lane is given) — turns running on
   * other tabs for other threads are left alone.
   */
  async recoverPage(backend?: CopilotWebBackend, lane?: number): Promise<void> {
    if (backend === "word") {
      await this.directWordEngine?.recoverLane(lane).catch(() => {});
      return;
    }
    if (backend === undefined) {
      await this.directWordEngine?.recoverLane(lane).catch(() => {});
    }
    if (backend !== "powerpoint") {
      await this.directM365Engine?.recoverLane(lane).catch(() => {});
      await this.m365Session.recoverPage().catch(() => {});
      if (backend === "m365-chat") return;
    }
    await this.directEngine?.recoverLane(lane).catch(() => {});
    const deckUrl = this.resolveDeckUrl();
    const slots = lane === undefined ? [...this.pptSlots.values()] : [this.slot(lane)];
    for (const slot of slots) {
      // A recover-all never disturbs a tab another thread is using right now.
      if (lane === undefined && slot.busy) continue;
      const page = slot.page;
      this.resetSlot(slot);
      if (page && !page.isClosed()) {
        // Keep the page object (the WebSocket tap stays attached); reloading starts a new chat.
        slot.page = page;
        await page
          .goto(deckUrl, { waitUntil: "domcontentloaded", timeout: 60_000 })
          .catch(() => {});
      }
    }
  }

  /**
   * Last-resort reset: closes only this tab, so turns running on other tabs (other threads)
   * keep going.
   */
  async resetBackend(backend: CopilotWebBackend, lane?: number): Promise<void> {
    if (backend === "word") {
      await this.directWordEngine?.resetLane(lane).catch(() => {});
      return;
    }
    if (backend === "m365-chat") {
      await this.directM365Engine?.resetLane(lane).catch(() => {});
      await this.m365Session.closePage().catch(() => {});
      return;
    }
    await this.directEngine?.resetLane(lane).catch(() => {});
    const slots = lane === undefined ? [...this.pptSlots.values()] : [this.slot(lane)];
    for (const slot of slots) {
      const page = slot.page;
      this.resetSlot(slot);
      if (page && !page.isClosed()) await page.close().catch(() => {});
    }
  }

  private resolveDeckUrl(): string {
    const saved = readCopilotSessionState(this.options.profileDir);
    return (
      this.options.deckUrl?.trim() ||
      process.env.COPILOT_WEB_DECK_URL?.trim() ||
      saved?.deckUrl?.trim() ||
      POWERPOINT_HOME_URL
    );
  }

  private attachAugLoopWebSocketTap(slot: PptSlot, page: Page): void {
    if (this.wsAttachedPages.has(page)) return;
    this.wsAttachedPages.add(page);

    page.on("websocket", (ws: PwWebSocket) => {
      if (!/augloop\.(office\.com|svc\.cloud\.microsoft)/i.test(ws.url())) return;
      // Frames of this page belong to this tab's turn only — never to another tab's thread.
      if (slot.page !== page) return;
      slot.augLoopSockets.add(ws);
      ws.on("close", () => {
        slot.augLoopSockets.delete(ws);
      });

      ws.on("framesent", (ev) => {
        if (typeof ev.payload !== "string") return;
        if (slot.page !== page) return;
        const turn = slot.activeWsTurn;
        if (!turn || turn.done) return;
        if (!ev.payload.includes("PptAgentExperimentalSignal")) return;
        try {
          const msg = JSON.parse(ev.payload) as {
            ops?: Array<{
              items?: Array<{ body?: { queryId?: string; agentModelType?: string } }>;
            }>;
          };
          const body = msg.ops?.[0]?.items?.[0]?.body;
          if (body?.queryId) {
            turn.queryId = body.queryId;
          }
        } catch {
          // Ignore malformed frames.
        }
      });

      ws.on("framereceived", (ev) => {
        if (typeof ev.payload !== "string") return;
        try {
          const msg = JSON.parse(ev.payload) as {
            annotationType?: string;
            ops?: Array<{
              items?: Array<{
                body?: {
                  models?: Array<{
                    modelId?: string;
                    displayName?: string;
                    family?: string;
                    availabilityState?: string;
                  }>;
                  queryId?: string;
                  chunkType?: string;
                  chunkContent?: string;
                  responseStatus?: string;
                  error?: { message?: string };
                  errorMessage?: string;
                  agentTelemetry?: PptAgentTelemetry;
                  finalResponse?: {
                    assistantResponse?: string;
                    thoughts?: string;
                    agentTelemetry?: PptAgentTelemetry;
                  };
                };
              }>;
            }>;
          };

          if (
            msg.annotationType ===
            "AugLoop_PptAgentExperimental_PptAgentExperimentalGetModelContractAnnotation"
          ) {
            if (slot.page === page) slot.modelContractReady = true;
            const models = msg.ops?.[0]?.items?.[0]?.body?.models;
            if (Array.isArray(models) && models.length > 0) {
              const discovered = models
                .filter((m) => m.availabilityState === "available" && m.displayName)
                .map((m) => ({
                  ...(m.modelId ? { id: m.modelId } : {}),
                  ...(m.family ? { group: m.family } : {}),
                  label: m.displayName!,
                }));
              const prev = readCopilotSessionState(this.options.profileDir);
              if (prev) {
                writeCopilotSessionState(this.options.profileDir, {
                  ...prev,
                  discoveredModels: discovered,
                  updatedAt: new Date().toISOString(),
                });
              }
            }
            return;
          }

          if (
            msg.annotationType !==
            "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation"
          ) {
            return;
          }

          if (slot.page !== page) return;
          const turn = slot.activeWsTurn;
          if (!turn || turn.done) return;

          const bodies = (msg.ops ?? []).flatMap((op) =>
            (op?.items ?? [])
              .map((item) => item?.body)
              .filter((b): b is NonNullable<typeof b> => Boolean(b)),
          );
          if (bodies.length === 0) return;

          const matchingBodies = bodies.filter(
            (body) => !(turn.queryId && body.queryId && body.queryId !== turn.queryId),
          );
          if (matchingBodies.length === 0) return;

          // Pass 0: aggregate telemetry and detect ANY failure/canceled item across the entire
          // batch BEFORE emitting any chunk deltas or finalText so failed batches NEVER leak text.
          let shouldComplete = false;
          let batchFailed = false;
          for (const body of matchingBodies) {
            const usedModel =
              body.finalResponse?.agentTelemetry?.agentModelTypeUsed ??
              body.agentTelemetry?.agentModelTypeUsed;
            if (usedModel) turn.modelUsed = usedModel;
            const effort = body.finalResponse?.agentTelemetry?.resolvedModelConfig?.effort;
            if (typeof effort === "string" && effort) turn.effort = effort;

            const mutation = detectPowerPointOfficeMutation(
              body.agentTelemetry,
              body.finalResponse?.agentTelemetry,
            );
            if (mutation) {
              const mergedTools = [
                ...new Set([...(turn.officeMutation?.tools ?? []), ...mutation.tools]),
              ];
              turn.officeMutation = {
                detected: true,
                tools: mergedTools,
                reason: mutation.reason,
              };
            }

            const itemStatus = typeof body.responseStatus === "string" ? body.responseStatus : "";
            const itemStatusLower = itemStatus.trim().toLowerCase();
            if (
              itemStatusLower === "failed" ||
              itemStatusLower === "canceled" ||
              itemStatusLower === "cancelled" ||
              itemStatusLower === "aborted" ||
              itemStatusLower.startsWith("error") ||
              body.errorMessage ||
              body.error?.message
            ) {
              batchFailed = true;
              const safeStatus =
                sanitizeUpstreamErrorCode(itemStatus) ??
                sanitizeUpstreamErrorCode(body.errorMessage) ??
                sanitizeUpstreamErrorCode(body.error?.message) ??
                "failed";
              if (
                itemStatusLower.startsWith("error") &&
                itemStatusLower !== "error_query_canceled"
              ) {
                const safeModel = sanitizeUpstreamErrorCode(turn.modelUsed) ?? "the selected model";
                turn.error = `Microsoft Copilot refused this turn for ${safeModel} (${safeStatus}). The model is listed but not usable on this account; pick another model.`;
                turn.refused = true;
              } else {
                turn.error = `Copilot Web returned a failed turn status (${safeStatus}).`;
              }
              shouldComplete = true;
            }
          }

          if (!batchFailed) {
            for (const body of matchingBodies) {
              const itemStatus = typeof body.responseStatus === "string" ? body.responseStatus : "";
              const itemStatusLower = itemStatus.trim().toLowerCase();

              if (typeof body.chunkContent === "string" && body.chunkContent.length > 0) {
                if (body.chunkType === "response") {
                  turn.accumulated += body.chunkContent;
                  turn.onDelta?.(body.chunkContent);
                } else if (
                  body.chunkType === "thoughts" ||
                  body.chunkType === "thoughts_hardcoded"
                ) {
                  const cleaned = cleanThoughtChunk(body.chunkContent);
                  if (cleaned) {
                    turn.thoughts = turn.thoughts ? `${turn.thoughts}\n${cleaned}` : cleaned;
                    turn.onThought?.(turn.thoughts);
                  }
                }
              }

              if (body.finalResponse) {
                if (process.env.COPILOT_WEB_DEBUG_MENU === "1") {
                  NodeFS.writeFileSync(
                    NodePath.join(this.options.profileDir, "last-final.json"),
                    JSON.stringify(body, null, 1).slice(0, 20_000),
                  );
                }
                const assistantResp =
                  typeof body.finalResponse.assistantResponse === "string"
                    ? body.finalResponse.assistantResponse
                    : "";
                if (assistantResp.length > 0) {
                  if (
                    assistantResp.startsWith(turn.accumulated) &&
                    assistantResp.length > turn.accumulated.length
                  ) {
                    const tail = assistantResp.slice(turn.accumulated.length);
                    turn.accumulated = assistantResp;
                    turn.onDelta?.(tail);
                  }
                  turn.finalText = assistantResp;
                }
                if (typeof body.finalResponse.thoughts === "string") {
                  const cleaned = cleanThoughtChunk(body.finalResponse.thoughts);
                  if (cleaned) turn.thoughts = cleaned;
                }
                if (itemStatusLower !== "partial") {
                  shouldComplete = true;
                }
              }
            }
          }

          if (shouldComplete) {
            turn.done = true;
            turn.resolveWait?.();
          }
        } catch {
          // Ignore non-JSON frames.
        }
      });
    });
  }

  private async ensureContext(signal?: AbortSignal): Promise<BrowserContext> {
    if (signal?.aborted) throw new CopilotTurnCancelledError();
    const state = readCopilotSessionState(this.options.profileDir);
    if (!state?.logged_in && !NodeFS.existsSync(this.chromeUserDataDir)) {
      throw new CopilotAuthRequiredError(
        "No Microsoft Copilot Web session found. Run `codex-copilot-web --signin` first.",
      );
    }

    if (this.context) return this.context;
    // Several tabs can start at once: launch the browser only once.
    this.contextLaunch ??= (async () => {
      NodeFS.mkdirSync(this.options.profileDir, { recursive: true, mode: 0o700 });
      cleanStaleChromiumLocks(this.chromeUserDataDir);
      const executablePath = resolveBrowserExecutable(this.options.browserPath);
      const launchEnv = buildBrowserLaunchEnv();
      const headless = shouldUseHeadless();
      const { chromium } = loadPlaywright();

      const context = await chromium.launchPersistentContext(this.chromeUserDataDir, {
        ...(executablePath ? { executablePath } : {}),
        ...(launchEnv ? { env: launchEnv } : {}),
        headless,
        viewport: { width: 1440, height: 900 },
        ...(state?.userAgent ? { userAgent: state.userAgent } : {}),
        args: browserLaunchArgs(headless),
      });
      context.on("close", () => {
        if (this.context === context) this.context = undefined;
        this.contextLaunch = undefined;
        for (const slot of this.pptSlots.values()) this.resetSlot(slot);
        this.m365Session.resetState();
      });
      this.context = context;
      return context;
    })();
    try {
      return await this.contextLaunch;
    } catch (err) {
      this.contextLaunch = undefined;
      throw err;
    }
  }

  private async ensurePage(slot: PptSlot, signal?: AbortSignal): Promise<Page> {
    const context = await this.ensureContext(signal);

    if (!slot.page || slot.page.isClosed()) {
      // Lane 0 may adopt a PowerPoint tab left open in the profile; every other lane gets its own
      // new tab. A page is never shared by two lanes (or with the M365 chat page).
      const claimed = new Set([...this.pptSlots.values()].map((s) => s.page));
      const existing =
        slot.lane === 0
          ? context
              .pages()
              .find(
                (p) => !p.isClosed() && !claimed.has(p) && p.url().startsWith(POWERPOINT_ORIGIN),
              )
          : undefined;
      if (slot.page) this.resetSlot(slot);
      slot.page = existing ?? (await context.newPage());
      if (slot.lane > 0) this.log(`[copilot-web] Opened PowerPoint tab for lane ${slot.lane}.`);
    }
    const page = slot.page;

    this.attachAugLoopWebSocketTap(slot, page);

    const deckUrl = this.resolveDeckUrl();
    const currentUrl = page.url();
    if (!currentUrl.startsWith(POWERPOINT_ORIGIN)) {
      await navigatePageWithRetries(page, deckUrl, {
        maxAttempts: 5,
        timeoutMs: 30_000,
        signal,
        label: "PowerPoint page navigation failed",
        log: this.log,
      });
    }

    if (isMicrosoftAuthHost(page.url())) {
      throw new CopilotAuthRequiredError(
        "Microsoft session expired and redirected to login. Run `codex-copilot-web --signin`.",
      );
    }

    if (!page.url().includes("/open/")) {
      const hasSignInCta = await page
        .evaluate(() =>
          [...document.querySelectorAll("button, a")].some(
            (el) => (el.textContent ?? "").trim().toLowerCase() === "sign in",
          ),
        )
        .catch(() => false);
      if (hasSignInCta) {
        throw new CopilotAuthRequiredError(
          "Microsoft Copilot Web is signed out. Run `codex-copilot-web --signin`.",
        );
      }

      const blankBtn = page
        .locator(
          'button:has-text("Create blank presentation"), button:has-text("Blank presentation"), a:has-text("Blank presentation")',
        )
        .first();
      if (await blankBtn.isVisible().catch(() => false)) {
        const beforePages = new Set(this.context?.pages() ?? []);
        await blankBtn.click({ timeout: 5_000 }).catch(() => {});
        await sleep(8_000, signal);
        const newTab = (this.context?.pages() ?? []).find(
          (p) => !beforePages.has(p) && !p.isClosed(),
        );
        if (newTab) {
          // The deck opened in a new tab: this lane moves to it and the home tab is closed.
          slot.page = newTab;
          this.attachAugLoopWebSocketTap(slot, newTab);
          void page.close().catch(() => {});
        }
        const openedUrl = slot.page.url();
        if (openedUrl.includes("/open/")) {
          const prev = readCopilotSessionState(this.options.profileDir);
          writeCopilotSessionState(this.options.profileDir, {
            ...(prev ?? { logged_in: true }),
            logged_in: true,
            deckUrl: openedUrl,
            updatedAt: new Date().toISOString(),
          });
        }
      }
    }

    this.resetIdleTimer();
    return slot.page;
  }

  async signInInteractive(opts?: {
    readonly fresh?: boolean;
    readonly signal?: AbortSignal;
    readonly onProgress?: (msg: string) => void;
  }): Promise<CopilotSessionState> {
    await this.close();
    if (opts?.fresh) {
      NodeFS.rmSync(this.chromeUserDataDir, { recursive: true, force: true });
      NodeFS.rmSync(this.storageStatePath, { force: true });
      clearDirectSessionState(this.options.profileDir);
      clearDirectM365State(this.options.profileDir);
    }
    NodeFS.mkdirSync(this.options.profileDir, { recursive: true, mode: 0o700 });
    cleanStaleChromiumLocks(this.chromeUserDataDir);

    const executablePath = resolveBrowserExecutable(this.options.browserPath);
    const launchEnv = buildBrowserLaunchEnv();
    const { chromium } = loadPlaywright();

    const context = await chromium.launchPersistentContext(this.chromeUserDataDir, {
      ...(executablePath ? { executablePath } : {}),
      ...(launchEnv ? { env: launchEnv } : {}),
      headless: false,
      viewport: { width: 1360, height: 860 },
      args: browserLaunchArgs(false),
    });

    try {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(POWERPOINT_HOME_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await sleep(2_500, opts?.signal);

      const signInBtn = page.locator('button:has-text("Sign in"), a:has-text("Sign in")').first();
      if (await signInBtn.isVisible().catch(() => false)) {
        opts?.onProgress?.("Opening Microsoft sign-in screen...");
        await signInBtn.click({ timeout: 5_000 }).catch(() => {});
      }

      opts?.onProgress?.(
        "Complete Microsoft sign-in in the browser window. A blank bridge presentation will open automatically.",
      );

      const deadline = Date.now() + 300_000;
      let signedInPage: Page | undefined;
      let deckUrl: string | undefined;
      let clickedBlank = false;

      while (Date.now() < deadline) {
        if (opts?.signal?.aborted) throw new CopilotTurnCancelledError("Sign-in cancelled.");
        const openPages = context.pages().filter((p) => !p.isClosed());
        if (openPages.length === 0) {
          throw new Error("Browser sign-in window was closed before completing Microsoft sign-in.");
        }

        for (const p of openPages) {
          const u = p.url();
          if (u.includes("powerpoint.cloud.microsoft/open/")) {
            deckUrl = u;
            signedInPage = p;
            break;
          }
          if (u.startsWith(POWERPOINT_ORIGIN) && !isMicrosoftAuthHost(u)) {
            const isSignedInHome = await p
              .evaluate(() => {
                const txt = document.body?.innerText ?? "";
                const hasSignInBtn = [...document.querySelectorAll("button, a")].some(
                  (el) => (el.textContent ?? "").trim().toLowerCase() === "sign in",
                );
                const hasAppLauncher = Boolean(
                  document.querySelector(
                    '#mectrl_main_trigger, #O365_MainLink_Me, button[aria-label="App launcher"], button[aria-label*="Account manager" i]',
                  ),
                );
                return (
                  !hasSignInBtn && (hasAppLauncher || /My presentations|Jump back in/i.test(txt))
                );
              })
              .catch(() => false);
            if (isSignedInHome) {
              signedInPage = p;
            }
          }
        }

        if (deckUrl) break;

        if (signedInPage && !clickedBlank) {
          const blankBtn = signedInPage
            .locator(
              'button:has-text("Create blank presentation"), button:has-text("Blank presentation"), a:has-text("Blank presentation")',
            )
            .first();
          if (await blankBtn.isVisible().catch(() => false)) {
            clickedBlank = true;
            opts?.onProgress?.("Signed in! Creating dedicated blank PowerPoint presentation...");
            await blankBtn.click({ timeout: 5_000 }).catch(() => {});
            await sleep(8_000, opts?.signal);
            continue;
          }
        }

        await sleep(1_500, opts?.signal);
      }

      if (!signedInPage) {
        throw new Error("Timed out waiting for Microsoft PowerPoint sign-in.");
      }

      const email = await signedInPage
        .evaluate(() => {
          const trigger = document.querySelector(
            '#mectrl_main_trigger, #O365_MainLink_Me, button[aria-label*="Account manager" i]',
          );
          const aria = trigger?.getAttribute("aria-label") ?? "";
          const match = aria.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
          return match?.[0] ?? null;
        })
        .catch(() => null);

      const userAgent = await signedInPage
        .evaluate(() => navigator.userAgent)
        .then((ua) =>
          typeof ua === "string" ? ua.replace(/HeadlessChrome\//g, "Chrome/") : undefined,
        )
        .catch(() => undefined);

      await context.storageState({ path: this.storageStatePath });
      NodeFS.chmodSync(this.storageStatePath, 0o600);

      const nextState: CopilotSessionState = {
        logged_in: true,
        email,
        deckUrl: deckUrl ?? null,
        ...(userAgent ? { userAgent } : {}),
        updatedAt: new Date().toISOString(),
      };
      writeCopilotSessionState(this.options.profileDir, nextState);
      return nextState;
    } finally {
      await context.close().catch(() => {});
    }
  }

  async logout(): Promise<void> {
    await this.close();
    NodeFS.rmSync(this.chromeUserDataDir, { recursive: true, force: true });
    NodeFS.rmSync(this.storageStatePath, { force: true });
    clearDirectSessionState(this.options.profileDir);
    clearDirectM365State(this.options.profileDir);
    writeCopilotSessionState(this.options.profileDir, {
      logged_in: false,
      email: null,
      deckUrl: null,
      updatedAt: new Date().toISOString(),
    });
  }

  private async ensureCopilotFrameOpen(
    slot: PptSlot,
    page: Page,
    signal?: AbortSignal,
  ): Promise<Frame> {
    const getCopilotFrame = () =>
      page
        .frames()
        .find((f) => f.url().includes("fa000000129") || f.url().includes("taskpane.html"));

    const isCopilotReady = async (frame: Frame | undefined): Promise<boolean> => {
      if (!frame) return false;
      return frame
        .evaluate((sel) => {
          if (window.innerWidth < 180) return false;
          const el = document.querySelector(sel);
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 80 && r.height > 12;
        }, COMPOSER_SELECTOR)
        .catch(() => false);
    };

    if (await isCopilotReady(getCopilotFrame())) {
      return getCopilotFrame()!;
    }

    // Wait for WacFrame_PowerPoint_0 and enabled "Chat with Copilot" button.
    let wacFrame: Frame | undefined;
    const wacDeadline = Date.now() + 60_000;
    while (Date.now() < wacDeadline) {
      if (signal?.aborted) throw new CopilotTurnCancelledError();
      if (await isCopilotReady(getCopilotFrame())) return getCopilotFrame()!;
      wacFrame = page
        .frames()
        .find((f) => f.url().includes("powerpoint.officeapps.live.com/pods/ppt.aspx"));
      if (wacFrame) {
        const chatBtn = wacFrame.locator('button[aria-label="Chat with Copilot"]').first();
        if (
          (await chatBtn.isVisible().catch(() => false)) &&
          (await chatBtn.isEnabled().catch(() => false))
        ) {
          break;
        }
      }
      await sleep(1_200, signal);
    }

    if (!wacFrame) {
      throw new CopilotTransientError(
        "PowerPoint editor frame (WacFrame_PowerPoint_0) did not load.",
      );
    }

    // PowerPoint pre-warms the Copilot drawer at width=0 on first click, then slides open to 380px.
    const chatBtn = wacFrame.locator('button[aria-label="Chat with Copilot"]').first();
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      if (signal?.aborted) throw new CopilotTurnCancelledError();
      const width = await wacFrame
        .evaluate(() => {
          const ifr = [...document.querySelectorAll("iframe")].find((f) =>
            (f.src || "").includes("fa000000129"),
          );
          return ifr ? Math.round(ifr.getBoundingClientRect().width) : 0;
        })
        .catch(() => 0);

      if (width >= 200) break;

      this.log(`[copilot-web] Opening Copilot drawer (attempt ${attempt}, width=${width})...`);
      await chatBtn.click({ timeout: 5_000 }).catch(() => {});
      await sleep(attempt === 1 ? 7_000 : 3_500, signal);
    }

    const readyDeadline = Date.now() + 30_000;
    while (Date.now() < readyDeadline) {
      if (signal?.aborted) throw new CopilotTurnCancelledError();
      const cop = getCopilotFrame();
      if (await isCopilotReady(cop)) {
        // Focus the composer once so AugLoop connects (`XavierEnableALConnectionCheckOnChatPaneFocus`).
        await cop!
          .locator(COMPOSER_SELECTOR)
          .first()
          .click({ timeout: 4_000 })
          .catch(() => {});
        const contractWait = Date.now() + 8_000;
        while (!slot.modelContractReady && Date.now() < contractWait) {
          await sleep(400, signal);
        }
        return cop!;
      }
      await sleep(1_000, signal);
    }

    throw new CopilotTransientError("PowerPoint Copilot composer did not become ready.");
  }

  private async ensureEditingMode(
    slot: PptSlot,
    frame: Frame,
    allowEditing: boolean,
    signal?: AbortSignal,
    requireVerified = false,
  ): Promise<void> {
    if (!requireVerified && slot.activeAllowEditing === allowEditing) return;

    const modeBtn = frame.locator(MODE_BUTTON_SELECTOR).first();
    if (!(await modeBtn.isVisible().catch(() => false))) {
      if (requireVerified && !allowEditing) {
        throw new CopilotTransientError(
          "PowerPoint Playwright fallback could not verify Chat only mode (mode toggle unavailable).",
        );
      }
      return;
    }

    const readIsEditing = async (): Promise<{
      readonly known: boolean;
      readonly editing: boolean;
      readonly raw: string;
    }> => {
      const text = normalizeUiText(
        (await modeBtn.textContent().catch(() => "")) ?? "",
      ).toLowerCase();
      if (text.includes("allow editing")) return { known: true, editing: true, raw: text };
      if (text.includes("chat only")) return { known: true, editing: false, raw: text };
      return { known: false, editing: true, raw: text };
    };

    const before = await readIsEditing();
    if (before.known && before.editing === allowEditing) {
      slot.activeAllowEditing = allowEditing;
      return;
    }

    await modeBtn.click({ timeout: 4_000 }).catch(() => {});
    await sleep(500, signal);

    const targetOption = allowEditing
      ? frame.locator('[role="menuitemradio"]:has-text("Allow editing")').first()
      : frame.locator('[role="menuitemradio"]:has-text("Chat only")').first();

    if (await targetOption.isVisible().catch(() => false)) {
      await targetOption.click({ timeout: 4_000 }).catch(() => {});
      await sleep(400, signal);
      const after = await readIsEditing();
      if (requireVerified && !allowEditing && (!after.known || after.editing)) {
        slot.activeAllowEditing = undefined;
        throw new CopilotTransientError(
          `PowerPoint Playwright fallback failed to verify Chat only mode (toggle reads "${after.raw || "unknown"}").`,
        );
      }
      slot.activeAllowEditing = allowEditing;
      this.log(`[copilot-web] Mode set to: ${allowEditing ? "Allow editing" : "Chat only"}`);
    } else {
      await frame
        .page()
        .keyboard.press("Escape")
        .catch(() => {});
      if (requireVerified && !allowEditing) {
        slot.activeAllowEditing = undefined;
        throw new CopilotTransientError(
          "PowerPoint Playwright fallback could not switch to Chat only mode (option missing).",
        );
      }
    }
  }

  private async ensureModelSelected(
    slot: PptSlot,
    frame: Frame,
    target: CopilotWebModelSpec,
    signal?: AbortSignal,
  ): Promise<void> {
    const trigger = frame.locator(MODEL_TRIGGER_SELECTOR).first();
    if (!(await trigger.isVisible().catch(() => false))) {
      this.log("[copilot-web] Model selector trigger not visible; continuing with active model.");
      return;
    }

    const currentAria = (await trigger.getAttribute("aria-label").catch(() => "")) ?? "";
    if (currentAria.toLowerCase().includes(target.uiLabel.toLowerCase())) {
      slot.activeModelLabel = target.uiLabel;
      return;
    }

    // Open menu (press Escape and retry once if a tooltip/overlay intercepted or first click only focused the iframe).
    const openMenuClick = async () => {
      try {
        await trigger.click({ timeout: 5_000 });
      } catch (err) {
        if (!isPlaywrightUiError(err)) throw err;
        await frame
          .page()
          .keyboard.press("Escape")
          .catch(() => {});
        await sleep(400, signal);
        await trigger.click({ timeout: 5_000, force: true });
      }
    };
    await openMenuClick();
    await sleep(600, signal);
    if (
      (await frame
        .locator('[role="menu"]')
        .count()
        .catch(() => 0)) === 0
    ) {
      await openMenuClick().catch(() => {});
      await sleep(600, signal);
    }

    // The menu loads availability after it opens ("Checking model availability").
    for (let i = 0; i < 10; i += 1) {
      const checking = await frame
        .locator('[role="menu"] [role="status"]:has-text("Checking model availability")')
        .count()
        .catch(() => 0);
      if (checking === 0) break;
      await sleep(300, signal);
    }

    if (target.uiGroup) {
      const targetAlreadyVisible = await frame
        .locator(`[role="menu"] [role="menuitemradio"]:has-text("${target.uiLabel}")`)
        .first()
        .isVisible()
        .catch(() => false);
      if (!targetAlreadyVisible) {
        // A group row shows the group's selected model instead of its name ("Opus 5.5", not
        // "Claude"), so it is found by its vendor line too.
        const vendor = MODEL_GROUP_VENDORS[target.uiGroup] ?? target.uiGroup;
        const groupRow = frame
          .locator('[role="menu"] [role="menuitem"][aria-haspopup="menu"]')
          .filter({
            hasText: new RegExp(`${escapeRegExp(target.uiGroup)}|${escapeRegExp(vendor)}`),
          })
          .first();
        if (await groupRow.isVisible().catch(() => false)) {
          await groupRow.click({ timeout: 3_500 }).catch(() => {});
          await sleep(500, signal);
          const nowVisible = await frame
            .locator(`[role="menu"] [role="menuitemradio"]:has-text("${target.uiLabel}")`)
            .first()
            .isVisible()
            .catch(() => false);
          if (!nowVisible) {
            await groupRow.click({ timeout: 3_500 }).catch(() => {});
            await sleep(500, signal);
          }
        }
      }
    }

    const item = frame
      .locator(
        `[role="menu"] [role="menuitemradio"]:has-text("${target.uiLabel}"), [role="menu"] [role="menuitem"]:has-text("${target.uiLabel}")`,
      )
      .first();
    if (await item.isVisible().catch(() => false)) {
      await item.click({ timeout: 4_000 });
      await sleep(500, signal);
      const updatedAria = (await trigger.getAttribute("aria-label").catch(() => "")) ?? "";
      if (!updatedAria.toLowerCase().includes(target.uiLabel.toLowerCase())) {
        slot.activeModelLabel = undefined;
        throw new CopilotModelUnavailableError(target.uiLabel, updatedAria);
      }
      slot.activeModelLabel = target.uiLabel;
      this.log(`[copilot-web] Selected model: ${target.uiLabel} (${updatedAria})`);
    } else {
      if (process.env.COPILOT_WEB_DEBUG_MENU === "1") {
        const html = await frame
          .locator('[role="menu"]')
          .evaluateAll((menus) => menus.map((m) => m.outerHTML).join("\n<!-- menu -->\n"))
          .catch((err: unknown) => `evaluate failed: ${String(err)}`);
        NodeFS.writeFileSync(
          NodePath.join(
            this.options.profileDir,
            `menu-${target.uiLabel.replace(/\W+/g, "_")}.html`,
          ),
          html,
        );
      }
      await frame
        .page()
        .keyboard.press("Escape")
        .catch(() => {});
      this.log(
        `[copilot-web] Model "${target.uiLabel}" not found in menu (still "${currentAria}").`,
      );
      // Never answer with a different model than the one asked for.
      slot.activeModelLabel = undefined;
      throw new CopilotModelUnavailableError(target.uiLabel, currentAria);
    }
  }

  private rememberModelEffort(modelId: string, effort: string): void {
    const safeEffort = sanitizeEffortToken(effort);
    const safeModelId = sanitizeUpstreamErrorCode(modelId);
    if (!safeEffort || !safeModelId) return;
    const prev = readCopilotSessionState(this.options.profileDir);
    if (!prev || prev.modelEfforts?.[safeModelId] === safeEffort) return;
    writeCopilotSessionState(this.options.profileDir, {
      ...prev,
      modelEfforts: { ...prev.modelEfforts, [safeModelId]: safeEffort },
    });
  }

  private async startNewChatIfRequested(
    slot: PptSlot,
    frame: Frame,
    newConversation: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!newConversation) return;
    const newChatBtn = frame.locator(NEW_CHAT_BUTTON_SELECTOR).first();
    if (await newChatBtn.isVisible().catch(() => false)) {
      await newChatBtn.click({ timeout: 4_000 }).catch(() => {});
      await sleep(900, signal);
      slot.activeModelLabel = undefined;
      slot.activeAllowEditing = undefined;
    }
    // The pane is shared by every T3 thread. If the old conversation is still on screen, this
    // prompt would be appended to ANOTHER thread's chat and the model would answer from that
    // thread's context. Never send in that state: fail transiently so the page is recovered.
    const deadline = Date.now() + 4_000;
    for (;;) {
      const { count } = await this.readLatestDomAssistantText(frame);
      if (count === 0) return;
      if (Date.now() >= deadline) {
        throw new CopilotTransientError(
          `Could not start a new Copilot chat (${count} earlier message(s) still in the pane); refusing to send into another conversation.`,
        );
      }
      await sleep(250, signal);
    }
  }

  private async readLatestDomAssistantText(frame: Frame): Promise<{
    count: number;
    text: string;
    hasStop: boolean;
  }> {
    return frame
      .evaluate((stopSel) => {
        const articles = [...document.querySelectorAll('.fai-CopilotMessage[role="article"]')];
        const last = articles.at(-1);
        let text = "";
        if (last) {
          const content = last.querySelector(".fai-CopilotMessage__content") ?? last;
          const clone = content.cloneNode(true) as HTMLElement;
          for (const el of clone.querySelectorAll(
            'button, [aria-label*="Reasoned" i], [data-testid*="reasoning" i]',
          )) {
            el.remove();
          }
          // Preserve fenced code blocks (including ```t3_tool_call) when reading DOM fallback.
          for (const pre of clone.querySelectorAll("pre")) {
            const code = pre.querySelector("code");
            const langMatch = (code?.className ?? "").match(/language-([a-z0-9_-]+)/i);
            const rawCode = (code?.textContent ?? pre.textContent ?? "").trim();
            const isToolJson =
              rawCode.startsWith("{") &&
              rawCode.includes('"name"') &&
              rawCode.includes('"arguments"');
            const lang = langMatch?.[1] ?? (isToolJson ? "t3_tool_call" : "");
            const fenced = document.createTextNode(`\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n`);
            pre.replaceWith(fenced);
          }
          text = (clone.innerText ?? clone.textContent ?? "")
            .replace(/^Reasoned in \d+ steps?\s*/i, "")
            .trim();
        }
        const hasStop = [...document.querySelectorAll(stopSel)].some(
          (b) => b.getBoundingClientRect().width > 0,
        );
        return { count: articles.length, text, hasStop };
      }, STOP_BUTTON_SELECTOR)
      .catch(() => ({ count: 0, text: "", hasStop: false }));
  }

  async sendTurn(turn: CopilotSendTurnOptions): Promise<CopilotSendTurnResult> {
    if (turn.model.backend === "word") {
      if (!this.directWordEngine) {
        throw new CopilotTransientError(
          "Direct Word Copilot API is disabled (WORD_COPILOT_DIRECT_API=0 or COPILOT_WEB_DIRECT_API=0).",
        );
      }
      return await this.directWordEngine.sendTurn(turn);
    }
    const isM365 = turn.model.backend === "m365-chat";
    // Prefer the direct zero-Chromium SignalR + OAuth2 + UploadFile engine for M365 Copilot Chat.
    if (isM365 && this.directM365Engine) {
      if (NodeFS.existsSync(this.storageStatePath) || this.directM365Engine.hasValidCredentials()) {
        return await this.directM365Engine.sendTurn(turn);
      }
    }
    // Prefer the direct zero-Chromium AugLoop WebSocket + OAuth2 token engine for PowerPoint.
    if (!isM365 && this.directEngine && !turn.model.supportsImageGen) {
      if (
        NodeFS.existsSync(this.storageStatePath) ||
        this.directEngine.hasValidSeed(turn.lane ?? 0)
      ) {
        return await this.directEngine.sendTurn(turn);
      }
    }
    const slot = isM365 ? undefined : this.slot(turn.lane ?? 0);
    const queueKey = slot ? `powerpoint:${slot.lane}` : "m365-chat";
    let release!: () => void;
    const previous = this.turnQueues.get(queueKey) ?? Promise.resolve();
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.turnQueues.set(queueKey, mine);
    await previous;
    this.activeTurns += 1;
    // Never let the idle timer close the shared browser while a turn is running: that resets
    // both sessions mid-turn (M365 failed with "Cannot read properties of undefined (reading 'url')").
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (slot) slot.busy = true;
    try {
      if (!slot) {
        return await this.m365Session.sendTurn(turn);
      }
      return await this.executeTurn(turn, slot);
    } finally {
      if (slot) {
        slot.busy = false;
        slot.lastUsed = Date.now();
      }
      this.activeTurns -= 1;
      // Only start the idle countdown once no backend has a turn running.
      if (this.context && this.activeTurns === 0) this.resetIdleTimer();
      if (this.turnQueues.get(queueKey) === mine) this.turnQueues.delete(queueKey);
      release();
    }
  }

  private async executeTurn(
    turn: CopilotSendTurnOptions,
    slot: PptSlot,
  ): Promise<CopilotSendTurnResult> {
    if (turn.signal?.aborted) throw new CopilotTurnCancelledError();
    let page: Page;
    let frame: Frame;
    const protectedTurn = Boolean(turn.blockOfficeMutation || turn.readOnlyOfficeDocument);
    const effectiveAllowEditing = Boolean(turn.allowEditing) && !protectedTurn;
    try {
      page = await this.ensurePage(slot, turn.signal);
      frame = await this.ensureCopilotFrameOpen(slot, page, turn.signal);

      await this.startNewChatIfRequested(slot, frame, Boolean(turn.newConversation), turn.signal);
      await this.ensureEditingMode(slot, frame, effectiveAllowEditing, turn.signal, protectedTurn);
      await this.ensureModelSelected(slot, frame, turn.model, turn.signal);
    } catch (err) {
      if (isPlaywrightUiError(err)) {
        throw new CopilotTransientError(err instanceof Error ? err.message : String(err));
      }
      throw err;
    }

    const beforeDom = await this.readLatestDomAssistantText(frame);

    let resolveWsDone!: () => void;
    const wsDonePromise = new Promise<void>((resolve) => {
      resolveWsDone = resolve;
    });
    const wsTurn: ActiveWsTurn = {
      accumulated: "",
      thoughts: "",
      done: false,
      onDelta: turn.onDelta,
      onThought: turn.onThought,
      resolveWait: resolveWsDone,
    };
    slot.activeWsTurn = wsTurn;

    try {
      const composer = frame.locator(COMPOSER_SELECTOR).first();
      await composer.click({ timeout: 5_000 });
      await page.keyboard.press("Control+A").catch(() => {});
      await page.keyboard.press("Backspace").catch(() => {});
      await page.keyboard.insertText(turn.prompt);
      await sleep(300, turn.signal);
      await page.keyboard.press("Enter");

      const deadline = Date.now() + 240_000;
      let domStreamed = "";
      let domStableTicks = 0;

      while (Date.now() < deadline && !wsTurn.done) {
        if (turn.signal?.aborted) {
          const stopBtn = frame.locator(STOP_BUTTON_SELECTOR).first();
          if (await stopBtn.isVisible().catch(() => false)) {
            await stopBtn.click({ timeout: 2_000 }).catch(() => {});
          }
          throw new CopilotTurnCancelledError();
        }

        await Promise.race([wsDonePromise, sleep(750, turn.signal)]);
        if (wsTurn.done) break;

        // DOM fallback ONLY if no AugLoop WebSocket is currently open.
        if (slot.augLoopSockets.size === 0 && !wsTurn.accumulated) {
          const snap = await this.readLatestDomAssistantText(frame);
          const isSpinnerText =
            /^(Thinking it through|Generating response|Working on it|Gathering information|Analyzing your request|Mapping it out|Exploring approaches|Evaluating the request|Weighing the options|Pulling things together|Making progress|Looking at the details)\.?$/i.test(
              snap.text,
            );
          if (snap.count > beforeDom.count && snap.text && !isSpinnerText) {
            if (snap.text.startsWith(domStreamed) && snap.text.length > domStreamed.length) {
              const delta = snap.text.slice(domStreamed.length);
              domStreamed = snap.text;
              domStableTicks = 0;
              turn.onDelta?.(delta);
            } else if (snap.text !== domStreamed) {
              domStreamed = snap.text;
              domStableTicks = 0;
            } else if (!snap.hasStop) {
              domStableTicks += 1;
              if (domStableTicks >= 6) {
                wsTurn.finalText = domStreamed;
                wsTurn.done = true;
                break;
              }
            }
          }
        }
      }

      if (wsTurn.error) {
        if (wsTurn.refused) throw new CopilotRefusedError(wsTurn.error);
        throw new CopilotTransientError(wsTurn.error);
      }

      // Never return an unverified partial reply after deadline timeout without a terminal
      // completion frame (whose telemetry carries mutation evidence).
      if (!wsTurn.done) {
        throw new CopilotTransientError(
          "Copilot Web Playwright fallback timed out before receiving a terminal completion frame.",
        );
      }

      let finalText = (wsTurn.finalText ?? wsTurn.accumulated).trim();
      if (!finalText) {
        const snap = await this.readLatestDomAssistantText(frame);
        const isSpinnerText =
          /^(Thinking it through|Generating response|Working on it|Gathering information|Analyzing your request|Mapping it out|Exploring approaches|Evaluating the request|Weighing the options|Pulling things together|Making progress|Looking at the details)\.?$/i.test(
            snap.text,
          );
        if (snap.count > beforeDom.count && snap.text && !isSpinnerText) {
          finalText = snap.text;
        }
      }

      this.resetIdleTimer();
      if (!finalText) {
        if (process.env.COPILOT_WEB_DEBUG_MENU === "1") {
          const bodyText = await frame
            .locator("body")
            .innerText({ timeout: 3_000 })
            .catch((err: unknown) => `innerText failed: ${String(err)}`);
          NodeFS.writeFileSync(
            NodePath.join(this.options.profileDir, `empty-${turn.model.id}.txt`),
            `${JSON.stringify({ wsError: wsTurn.error, modelUsed: wsTurn.modelUsed, accumulated: wsTurn.accumulated.slice(-2000) })}\n\n${bodyText.slice(-6000)}`,
          );
        }
        throw new CopilotTransientError("Copilot Web returned an empty response or timed out.");
      }

      const resolvedModelUsed =
        wsTurn.modelUsed ?? (turn.model.xavierModelId === "Gpt63" ? "" : turn.model.id);
      if (wsTurn.modelUsed && wsTurn.effort) {
        this.rememberModelEffort(wsTurn.modelUsed, wsTurn.effort);
      }
      this.log(
        `[copilot-web] Turn complete: requested=${turn.model.id} serverModel=${resolvedModelUsed} effort=${wsTurn.effort ?? "?"} chars=${finalText.length}${wsTurn.officeMutation ? ` officeMutation=${wsTurn.officeMutation.reason}` : ""}`,
      );
      return {
        text: finalText,
        ...(wsTurn.thoughts ? { thought: wsTurn.thoughts } : {}),
        deckUrl: page.url(),
        modelUsed: resolvedModelUsed,
        ...(wsTurn.effort ? { effortUsed: wsTurn.effort } : {}),
        ...(wsTurn.officeMutation ? { officeMutation: wsTurn.officeMutation } : {}),
      };
    } catch (err) {
      if (isPlaywrightUiError(err)) {
        throw new CopilotTransientError(err instanceof Error ? err.message : String(err));
      }
      throw err;
    } finally {
      if (slot.activeWsTurn === wsTurn) {
        slot.activeWsTurn = undefined;
      }
    }
  }
}

export function resolveCopilotModelCatalog(profileDir: string): ReadonlyArray<CopilotWebModelSpec> {
  const saved = readCopilotSessionState(profileDir);
  const withEffort = (spec: CopilotWebModelSpec): CopilotWebModelSpec => {
    const rawEffort = spec.xavierModelId ? saved?.modelEfforts?.[spec.xavierModelId] : undefined;
    const effort = sanitizeEffortToken(rawEffort);
    return effort ? { ...spec, effort } : spec;
  };
  const merged = [...M365_COPILOT_CHAT_MODELS, ...COPILOT_WEB_MODELS.map(withEffort)];
  if (
    saved?.discoveredModels?.some(
      (item) =>
        item.id?.toLowerCase() === "gpt63" || (!item.id && isPowerPointAstra63Request(item.label)),
    )
  ) {
    merged.push(withEffort(POWERPOINT_ASTRA_63_MODEL));
  }
  if (!saved?.discoveredModels || saved.discoveredModels.length === 0) {
    return merged;
  }
  for (const item of saved.discoveredModels) {
    const existing = resolveCopilotWebModel(item.label, merged);
    if (
      existing.backend !== "m365-chat" &&
      existing.uiLabel.toLowerCase() === item.label.toLowerCase()
    ) {
      continue;
    }
    const name = item.label
      .toLowerCase()
      .replace(/[^a-z0-9.+-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!name) continue;
    // Claude Code's gateway model discovery only lists ids that start with "claude".
    const id = item.group === "Claude" && !name.startsWith("claude") ? `claude-${name}` : name;
    if (merged.some((m) => m.id === id)) continue;
    const spec: CopilotWebModelSpec = {
      id,
      slug: `copilot-${name}`,
      ...(item.id ? { xavierModelId: item.id } : {}),
      displayName: `${item.label} (Copilot Web)`,
      ...(item.group === "Claude" || item.group === "GPT" || item.group === "Image generation"
        ? { uiGroup: item.group }
        : {}),
      uiLabel: item.label,
      description: `${item.label} via Microsoft PowerPoint Copilot.`,
      contextWindow: 200_000,
      supportsTools: item.group !== "Image generation",
      supportsVision: true,
      ...(item.group === "Image generation" ? { supportsImageGen: true } : {}),
      aliases: [
        name,
        id.replaceAll(".", "-"),
        `copilot-${name}`,
        ...(item.id ? [item.id.toLowerCase()] : []),
      ],
    };
    merged.push(withEffort(spec));
  }
  return merged;
}
