/// <reference lib="dom" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/extends-native-error, t3code/no-global-process-runtime -- Standalone Playwright + AugLoop WebSocket engine for Microsoft PowerPoint Copilot Web.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { BrowserContext, Frame, Page, WebSocket as PwWebSocket } from "playwright-core";

import { expandHome, resolveBrowserExecutable } from "../chatgptWeb/browserEngine.ts";
import { M365CopilotChatSession } from "./m365ChatEngine.ts";
import {
  COPILOT_WEB_MODELS,
  M365_COPILOT_CHAT_MODELS,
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
  readonly updatedAt: string;
}

export interface CopilotWebEngineOptions {
  readonly profileDir: string;
  readonly browserPath?: string;
  readonly deckUrl?: string;
  readonly idleCloseMs?: number;
  readonly log?: (line: string) => void;
}

/** An image the turn carries (a user attachment or a tool result such as `view_image`). */
export interface CopilotTurnImage {
  readonly mimeType: string;
  readonly data: Buffer;
}

export interface CopilotSendTurnOptions {
  readonly prompt: string;
  readonly model: CopilotWebModelSpec;
  /** Images to upload with this turn. Only the M365 Copilot Chat backend can attach them. */
  readonly images?: ReadonlyArray<CopilotTurnImage> | undefined;
  readonly newConversation?: boolean;
  readonly allowEditing?: boolean;
  readonly signal?: AbortSignal;
  readonly onDelta?: ((delta: string) => void) | undefined;
  readonly onThought?: ((thought: string) => void) | undefined;
}

export interface CopilotSendTurnResult {
  readonly text: string;
  readonly thought?: string;
  readonly deckUrl: string;
  readonly modelUsed: string;
}

interface ActiveWsTurn {
  queryId?: string;
  accumulated: string;
  thoughts: string;
  modelUsed?: string;
  done: boolean;
  finalText?: string;
  error?: string;
  /** Microsoft refused the turn itself (e.g. the model is not enabled for the account). */
  refused?: boolean;
  onDelta?: ((delta: string) => void) | undefined;
  onThought?: ((thought: string) => void) | undefined;
  resolveWait?: () => void;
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
  private page: Page | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private turnQueue: Promise<void> = Promise.resolve();
  private activeModelLabel: string | undefined;
  private activeAllowEditing: boolean | undefined;
  private activeWsTurn: ActiveWsTurn | undefined;
  private wsAttachedPages = new WeakSet<Page>();
  private activeAugLoopSockets = new Set<PwWebSocket>();
  private modelContractReady = false;
  private readonly m365Session: M365CopilotChatSession;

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
  }

  get profileDir(): string {
    return this.options.profileDir;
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
    this.page = undefined;
    this.activeModelLabel = undefined;
    this.activeAllowEditing = undefined;
    this.activeWsTurn = undefined;
    this.activeAugLoopSockets.clear();
    this.modelContractReady = false;
    this.m365Session.resetState();
    if (ctx) {
      await ctx.close().catch(() => {});
    }
  }

  async recoverPage(): Promise<void> {
    await this.m365Session.recoverPage().catch(() => {});
    const deckUrl = this.resolveDeckUrl();
    this.activeModelLabel = undefined;
    this.activeAllowEditing = undefined;
    this.activeAugLoopSockets.clear();
    this.modelContractReady = false;
    if (this.page && !this.page.isClosed()) {
      await this.page
        .goto(deckUrl, { waitUntil: "domcontentloaded", timeout: 60_000 })
        .catch(() => {});
      return;
    }
    await this.close();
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

  private attachAugLoopWebSocketTap(page: Page): void {
    if (this.wsAttachedPages.has(page)) return;
    this.wsAttachedPages.add(page);

    page.on("websocket", (ws: PwWebSocket) => {
      if (!ws.url().includes("augloop.office.com")) return;
      this.activeAugLoopSockets.add(ws);
      ws.on("close", () => {
        this.activeAugLoopSockets.delete(ws);
      });

      ws.on("framesent", (ev) => {
        if (typeof ev.payload !== "string") return;
        const turn = this.activeWsTurn;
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
                  agentTelemetry?: { agentModelTypeUsed?: string };
                  finalResponse?: {
                    assistantResponse?: string;
                    thoughts?: string;
                    agentTelemetry?: { agentModelTypeUsed?: string };
                  };
                };
              }>;
            }>;
          };

          if (
            msg.annotationType ===
            "AugLoop_PptAgentExperimental_PptAgentExperimentalGetModelContractAnnotation"
          ) {
            this.modelContractReady = true;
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

          const turn = this.activeWsTurn;
          if (!turn || turn.done) return;

          const body = msg.ops?.[0]?.items?.[0]?.body;
          if (!body) return;
          if (turn.queryId && body.queryId && body.queryId !== turn.queryId) return;

          const usedModel =
            body.finalResponse?.agentTelemetry?.agentModelTypeUsed ??
            body.agentTelemetry?.agentModelTypeUsed;
          if (usedModel) turn.modelUsed = usedModel;

          if (typeof body.chunkContent === "string" && body.chunkContent.length > 0) {
            if (body.chunkType === "response") {
              turn.accumulated += body.chunkContent;
              turn.onDelta?.(body.chunkContent);
            } else if (body.chunkType === "thoughts" || body.chunkType === "thoughts_hardcoded") {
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
            const status = typeof body.responseStatus === "string" ? body.responseStatus : "";
            if (!assistantResp && status.startsWith("error")) {
              turn.error = `Microsoft Copilot refused this turn for ${
                body.finalResponse.agentTelemetry?.agentModelTypeUsed ?? "the selected model"
              } (${status}). The model is listed but not usable on this account; pick another model.`;
              turn.refused = true;
            }
            if (assistantResp.length > 0 || body.responseStatus !== "partial") {
              turn.done = true;
              turn.resolveWait?.();
            }
            return;
          }

          if (body.responseStatus === "failed" || body.errorMessage || body.error?.message) {
            turn.error =
              body.errorMessage ??
              body.error?.message ??
              "Copilot Web returned a failed turn status.";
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

    if (!this.context) {
      NodeFS.mkdirSync(this.options.profileDir, { recursive: true, mode: 0o700 });
      cleanStaleChromiumLocks(this.chromeUserDataDir);
      const executablePath = resolveBrowserExecutable(this.options.browserPath);
      const launchEnv = buildBrowserLaunchEnv();
      const headless = shouldUseHeadless();
      const { chromium } = loadPlaywright();

      this.context = await chromium.launchPersistentContext(this.chromeUserDataDir, {
        ...(executablePath ? { executablePath } : {}),
        ...(launchEnv ? { env: launchEnv } : {}),
        headless,
        viewport: { width: 1440, height: 900 },
        ...(state?.userAgent ? { userAgent: state.userAgent } : {}),
        args: browserLaunchArgs(headless),
      });
      this.context.on("close", () => {
        this.context = undefined;
        this.page = undefined;
        this.activeModelLabel = undefined;
        this.activeAllowEditing = undefined;
        this.m365Session.resetState();
      });
    }

    return this.context;
  }

  private async ensurePage(signal?: AbortSignal): Promise<Page> {
    const context = await this.ensureContext(signal);

    if (!this.page || this.page.isClosed()) {
      const existing = context
        .pages()
        .find((p) => !p.isClosed() && !/copilot\.cloud\.microsoft\/chat/i.test(p.url()));
      this.page = existing ?? (await context.newPage());
    }

    this.attachAugLoopWebSocketTap(this.page);

    const deckUrl = this.resolveDeckUrl();
    const currentUrl = this.page.url();
    if (!currentUrl.startsWith(POWERPOINT_ORIGIN)) {
      await this.page.goto(deckUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    }

    if (isMicrosoftAuthHost(this.page.url())) {
      throw new CopilotAuthRequiredError(
        "Microsoft session expired and redirected to login. Run `codex-copilot-web --signin`.",
      );
    }

    if (!this.page.url().includes("/open/")) {
      const hasSignInCta = await this.page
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

      const blankBtn = this.page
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
          this.page = newTab;
          this.attachAugLoopWebSocketTap(this.page);
        }
        const openedUrl = this.page.url();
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
    return this.page;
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
    writeCopilotSessionState(this.options.profileDir, {
      logged_in: false,
      email: null,
      deckUrl: null,
      updatedAt: new Date().toISOString(),
    });
  }

  private async ensureCopilotFrameOpen(page: Page, signal?: AbortSignal): Promise<Frame> {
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
        while (!this.modelContractReady && Date.now() < contractWait) {
          await sleep(400, signal);
        }
        return cop!;
      }
      await sleep(1_000, signal);
    }

    throw new CopilotTransientError("PowerPoint Copilot composer did not become ready.");
  }

  private async ensureEditingMode(
    frame: Frame,
    allowEditing: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.activeAllowEditing === allowEditing) return;

    const modeBtn = frame.locator(MODE_BUTTON_SELECTOR).first();
    if (!(await modeBtn.isVisible().catch(() => false))) return;

    const currentText = normalizeUiText(
      (await modeBtn.textContent().catch(() => "")) ?? "",
    ).toLowerCase();
    const currentlyEditing = currentText.includes("allow editing");
    if (currentlyEditing === allowEditing) {
      this.activeAllowEditing = allowEditing;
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
      this.activeAllowEditing = allowEditing;
      this.log(`[copilot-web] Mode set to: ${allowEditing ? "Allow editing" : "Chat only"}`);
    } else {
      await frame
        .page()
        .keyboard.press("Escape")
        .catch(() => {});
    }
  }

  private async ensureModelSelected(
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
      this.activeModelLabel = target.uiLabel;
      return;
    }

    // Open menu (retry once if first click only focused the iframe).
    await trigger.click({ timeout: 5_000 });
    await sleep(600, signal);
    if (
      (await frame
        .locator('[role="menu"]')
        .count()
        .catch(() => 0)) === 0
    ) {
      await trigger.click({ timeout: 5_000 }).catch(() => {});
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
        this.activeModelLabel = undefined;
        throw new CopilotModelUnavailableError(target.uiLabel, updatedAria);
      }
      this.activeModelLabel = target.uiLabel;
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
      this.activeModelLabel = undefined;
      throw new CopilotModelUnavailableError(target.uiLabel, currentAria);
    }
  }

  private async startNewChatIfRequested(
    frame: Frame,
    newConversation: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!newConversation) return;
    const newChatBtn = frame.locator(NEW_CHAT_BUTTON_SELECTOR).first();
    if (await newChatBtn.isVisible().catch(() => false)) {
      await newChatBtn.click({ timeout: 4_000 }).catch(() => {});
      await sleep(900, signal);
      this.activeModelLabel = undefined;
      this.activeAllowEditing = undefined;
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
    let release!: () => void;
    const previous = this.turnQueue;
    this.turnQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (turn.model.backend === "m365-chat") {
        const res = await this.m365Session.sendTurn(turn);
        this.resetIdleTimer();
        return res;
      }
      return await this.executeTurn(turn);
    } finally {
      release();
    }
  }

  private async executeTurn(turn: CopilotSendTurnOptions): Promise<CopilotSendTurnResult> {
    if (turn.signal?.aborted) throw new CopilotTurnCancelledError();
    const page = await this.ensurePage(turn.signal);
    const frame = await this.ensureCopilotFrameOpen(page, turn.signal);

    await this.startNewChatIfRequested(frame, Boolean(turn.newConversation), turn.signal);
    await this.ensureEditingMode(frame, Boolean(turn.allowEditing), turn.signal);
    await this.ensureModelSelected(frame, turn.model, turn.signal);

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
    this.activeWsTurn = wsTurn;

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
        if (this.activeAugLoopSockets.size === 0 && !wsTurn.accumulated) {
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

      const resolvedModelUsed = wsTurn.modelUsed ?? turn.model.id;
      this.log(
        `[copilot-web] Turn complete: requested=${turn.model.id} serverModel=${resolvedModelUsed} chars=${finalText.length}`,
      );
      return {
        text: finalText,
        ...(wsTurn.thoughts ? { thought: wsTurn.thoughts } : {}),
        deckUrl: page.url(),
        modelUsed: resolvedModelUsed,
      };
    } finally {
      if (this.activeWsTurn === wsTurn) {
        this.activeWsTurn = undefined;
      }
    }
  }
}

export function resolveCopilotModelCatalog(profileDir: string): ReadonlyArray<CopilotWebModelSpec> {
  const saved = readCopilotSessionState(profileDir);
  const base = [...M365_COPILOT_CHAT_MODELS, ...COPILOT_WEB_MODELS];
  if (!saved?.discoveredModels || saved.discoveredModels.length === 0) {
    return base;
  }
  const merged = [...base];
  for (const item of saved.discoveredModels) {
    const existing = resolveCopilotWebModel(item.label, merged);
    if (
      existing.backend !== "m365-chat" &&
      existing.uiLabel.toLowerCase() === item.label.toLowerCase()
    ) {
      continue;
    }
    const id = item.label
      .toLowerCase()
      .replace(/[^a-z0-9.+-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!id || merged.some((m) => m.id === id)) continue;
    merged.push({
      id,
      slug: `copilot-${id}`,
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
      aliases: [id, `copilot-${id}`, ...(item.id ? [item.id.toLowerCase()] : [])],
    });
  }
  return merged;
}
