// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/extends-native-error -- Standalone Playwright worker process outside the Effect runtime.
/* oxlint-disable t3code/no-global-process-runtime -- Standalone Playwright worker process outside the Effect runtime. */
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { BrowserContext, Locator, Page, Request, Response } from "playwright-core";

import type {
  ChatGptWebAccountCapabilities,
  ChatGptWebEffort,
  ChatGptWebModelTarget,
} from "./modelCatalog.ts";

const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

export const CHATGPT_ORIGIN = "https://chatgpt.com";
const CHATGPT_HOME_URL = `${CHATGPT_ORIGIN}/`;
const DEFAULT_IDLE_CLOSE_MS = 10 * 60 * 1_000;

const COMPOSER_SELECTOR = [
  '[data-testid="prompt-textarea"]',
  "#prompt-textarea",
  'form[data-chatgpt-composer] [contenteditable="true"]',
  '[contenteditable="true"][data-lexical-editor="true"]',
  '[contenteditable="true"][role="textbox"]',
].join(", ");

const EFFORT_CONTROL_SELECTOR = [
  'button[aria-haspopup="menu"][data-tone="neutral"]',
  'button[data-testid="model-switcher-dropdown-button"][aria-haspopup="menu"]',
  'button[data-codex-intelligence-trigger="true"][data-composer-navigation-target="reasoning"][aria-haspopup="menu"]',
  'button[data-composer-navigation-target="reasoning"][data-selected-reasoning-effort][aria-haspopup="menu"]',
  'button[aria-label*="Select ChatGPT model" i][aria-haspopup="menu"]',
].join(", ");

const EFFORT_MENU_SELECTOR = [
  '[data-testid="composer-intelligence-picker-content"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])',
  '[role="menu"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])',
  '[role="group"]:has([role="menuitemradio"], [data-model-reasoning-effort-slider])',
  '[role="menu"]:has([data-model-picker-power-slider])',
].join(", ");

const SLIDER_SELECTOR = "[data-model-reasoning-effort-slider], [data-model-picker-power-slider]";
const STOP_BUTTON_SELECTOR =
  'button[data-testid="stop-button"], button[aria-label*="Stop generating" i], button[aria-label*="Stop streaming" i]';
const SEND_BUTTON_SELECTOR =
  'button[data-testid="send-button"], button[aria-label*="Send prompt" i]';

export class ChatGptAuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatGptAuthRequiredError";
  }
}

export class ChatGptTurnCancelledError extends Error {
  constructor(message = "ChatGPT Web turn was cancelled.") {
    super(message);
    this.name = "ChatGptTurnCancelledError";
  }
}

export interface ChatGptSessionState {
  readonly logged_in: boolean;
  readonly email?: string | null;
  readonly label?: string | null;
  readonly capabilities?: ChatGptWebAccountCapabilities;
  readonly updatedAt?: string;
}

export interface ChatGptSendTurnOptions {
  readonly prompt: string;
  readonly model: ChatGptWebModelTarget;
  readonly imagePaths?: ReadonlyArray<string>;
  readonly useTemporaryChats?: boolean;
  readonly newConversation?: boolean;
  readonly conversationUrl?: string;
  readonly signal?: AbortSignal;
  readonly onDelta?: (delta: string) => void;
  readonly onThought?: (thoughtDelta: string) => void;
}

export interface ChatGptSendTurnResult {
  readonly text: string;
  readonly conversationUrl: string;
}

export function resolveBrowserExecutable(explicitPath?: string): string | undefined {
  const trimmed = explicitPath?.trim();
  if (trimmed) {
    const resolved = expandHome(trimmed);
    if (NodeFS.existsSync(resolved)) return resolved;
  }

  const systemCandidates =
    process.platform === "linux"
      ? [
          "/usr/bin/google-chrome",
          "/opt/google/chrome/chrome",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/usr/bin/brave-browser",
          "/opt/brave.com/brave/brave",
          "/usr/bin/microsoft-edge",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          ]
        : [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          ];

  for (const candidate of systemCandidates) {
    if (NodeFS.existsSync(candidate)) return candidate;
  }

  const msPlaywrightDir = NodePath.join(NodeOS.homedir(), ".cache", "ms-playwright");
  if (NodeFS.existsSync(msPlaywrightDir)) {
    try {
      const entries = NodeFS.readdirSync(msPlaywrightDir)
        .filter((name) => name.startsWith("chromium-") && !name.includes("headless_shell"))
        .sort()
        .reverse();
      for (const entry of entries) {
        for (const rel of [
          "chrome-linux64/chrome",
          "chrome-linux/chrome",
          "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
          "chrome-win/chrome.exe",
        ]) {
          const full = NodePath.join(msPlaywrightDir, entry, rel);
          if (NodeFS.existsSync(full)) return full;
        }
      }
    } catch {
      // Ignore Playwright cache discovery failure and fall back to default.
    }
  }

  try {
    const fallback = loadPlaywright().chromium.executablePath();
    if (fallback && NodeFS.existsSync(fallback)) return fallback;
  } catch {
    // Ignore.
  }

  return undefined;
}

export function expandHome(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return NodeOS.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(NodeOS.homedir(), trimmed.slice(2));
  }
  return NodePath.resolve(trimmed);
}

export function readSessionState(profileDir: string): ChatGptSessionState | undefined {
  const path = NodePath.join(profileDir, "session_state.json");
  try {
    const raw = NodeFS.readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as ChatGptSessionState;
    if (typeof parsed === "object" && parsed !== null && typeof parsed.logged_in === "boolean") {
      return parsed;
    }
  } catch {
    // Absent or unreadable.
  }
  return undefined;
}

export function writeSessionState(profileDir: string, state: ChatGptSessionState): void {
  NodeFS.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const path = NodePath.join(profileDir, "session_state.json");
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, path);
}

export function seedLegacyStorageStateIfNeeded(
  profileDir: string,
  legacyStoragePath?: string,
): boolean {
  const targetStorage = NodePath.join(profileDir, "storage-state.json");
  if (NodeFS.existsSync(targetStorage)) return false;
  const legacyStorage =
    legacyStoragePath ??
    NodePath.join(NodeOS.homedir(), ".codex-chatgpt-web", "browser", "storage-state.json");
  if (!NodeFS.existsSync(legacyStorage)) return false;
  try {
    NodeFS.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const raw = NodeFS.readFileSync(legacyStorage, "utf8");
    JSON.parse(raw);
    NodeFS.writeFileSync(targetStorage, raw, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

const AUTH_COOKIE_NAMES = new Set([
  "_puid",
  "__Secure-next-auth.session-token",
  "__Secure-next-auth.session-token.0",
  "_account",
]);

export function hasAuthenticatedStorageState(
  profileDir: string,
  legacyStoragePath?: string,
): boolean {
  if (readSessionState(profileDir)?.logged_in === true) {
    return true;
  }
  seedLegacyStorageStateIfNeeded(profileDir, legacyStoragePath);
  const storagePath = NodePath.join(profileDir, "storage-state.json");
  if (!NodeFS.existsSync(storagePath)) return false;
  try {
    const raw = JSON.parse(NodeFS.readFileSync(storagePath, "utf8")) as {
      cookies?: Array<{ name?: unknown; domain?: unknown }>;
    };
    if (!Array.isArray(raw.cookies)) return false;
    return raw.cookies.some(
      (cookie) =>
        typeof cookie?.name === "string" &&
        AUTH_COOKIE_NAMES.has(cookie.name) &&
        typeof cookie?.domain === "string" &&
        (cookie.domain.includes("chatgpt.com") || cookie.domain.includes("openai.com")),
    );
  } catch {
    return false;
  }
}

function browserLaunchArgs(): string[] {
  return [
    "--disable-blink-features=AutomationControlled",
    "--no-default-browser-check",
    "--no-first-run",
    "--disable-features=TranslateUI",
  ];
}

function shouldUseHeadless(): boolean {
  if (process.env.CHATGPT_WEB_HEADLESS === "1") return true;
  if (process.env.CHATGPT_WEB_HEADLESS === "0") return false;
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return true;
  }
  return false;
}

function buildBrowserLaunchEnv(): Record<string, string> | undefined {
  // Chromium creates a Unix domain SingletonSocket inside TMPDIR; paths longer than
  // ~40 chars risk hitting Linux's 108-byte sun_path limit and aborting with SIGABRT.
  if (
    process.platform !== "win32" &&
    typeof process.env.TMPDIR === "string" &&
    process.env.TMPDIR.length > 40 &&
    NodeFS.existsSync("/tmp")
  ) {
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === "string") {
        clean[key] = value;
      }
    }
    clean.TMPDIR = "/tmp";
    return clean;
  }
  return undefined;
}

async function seedContextCookiesFromStorage(
  context: BrowserContext,
  storagePath: string,
): Promise<void> {
  if (!NodeFS.existsSync(storagePath)) return;
  try {
    const raw = JSON.parse(NodeFS.readFileSync(storagePath, "utf8")) as {
      cookies?: Parameters<BrowserContext["addCookies"]>[0];
    };
    if (!Array.isArray(raw.cookies) || raw.cookies.length === 0) return;
    try {
      await context.addCookies(raw.cookies);
    } catch {
      for (const cookie of raw.cookies) {
        await context.addCookies([cookie]).catch(() => {});
      }
    }
  } catch {
    // Ignore malformed storage state.
  }
}

async function detectPageGate(page: Page): Promise<"ok" | "challenge" | "login" | "loading"> {
  const script = `((composerSel) => {
    const title = (document.title ?? "").trim();
    const url = window.location.href;
    const bodyText = (document.body?.innerText ?? "").slice(0, 1500);
    const hasChallengeDom = Boolean(
      document.querySelector('#challenge-form, iframe[src*="challenges.cloudflare.com"], .cf-turnstile')
    );
    if (
      title === "Just a moment..." ||
      title.includes("Attention Required") ||
      hasChallengeDom ||
      bodyText.includes("Verify you are human")
    ) {
      return "challenge";
    }
    const hasLoginUi = Boolean(
      document.querySelector('[data-testid="login-button"], [data-testid="signup-button"]')
    );
    if (url.includes("auth.openai.com") || url.includes("/auth/login") || hasLoginUi) {
      return "login";
    }
    const composers = Array.from(document.querySelectorAll(composerSel));
    const hasVisibleComposer = composers.some((el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    });
    return hasVisibleComposer ? "ok" : "loading";
  })(${JSON.stringify(COMPOSER_SELECTOR)})`;

  const state = await (
    page.evaluate(script) as Promise<"ok" | "challenge" | "login" | "loading">
  ).catch(() => "loading" as const);
  return state;
}

async function fetchAuthSessionFromPage(
  page: Page,
): Promise<{ loggedIn: boolean; email?: string }> {
  return await page
    .evaluate(async () => {
      try {
        const res = await fetch("/api/auth/session", { credentials: "include" });
        if (!res.ok) return { loggedIn: false };
        const data = (await res.json()) as {
          user?: { email?: string };
          accessToken?: string;
        };
        const email = typeof data?.user?.email === "string" ? data.user.email : undefined;
        const loggedIn = Boolean(data?.accessToken || email);
        return { loggedIn, ...(email ? { email } : {}) };
      } catch {
        return { loggedIn: false };
      }
    })
    .catch(() => ({ loggedIn: false }));
}

export class ChatGptWebBrowserEngine {
  private readonly options: {
    readonly profileDir: string;
    readonly browserPath?: string;
    readonly idleCloseMs?: number;
  };
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastUrl: string | undefined;
  private turnQueue: Promise<unknown> = Promise.resolve();

  constructor(options: {
    readonly profileDir: string;
    readonly browserPath?: string;
    readonly idleCloseMs?: number;
  }) {
    this.options = options;
  }

  private get chromeUserDataDir(): string {
    return NodePath.join(this.options.profileDir, "chrome-profile");
  }

  private get storageStatePath(): string {
    return NodePath.join(this.options.profileDir, "storage-state.json");
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const delay = this.options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    if (delay <= 0) return;
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, delay);
    this.idleTimer.unref?.();
  }

  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const ctx = this.context;
    this.context = undefined;
    this.page = undefined;
    if (ctx) {
      await ctx.storageState({ path: this.storageStatePath }).catch(() => {});
      await ctx.close().catch(() => {});
    }
  }

  private async ensurePage(opts: {
    readonly useTemporaryChats: boolean;
    readonly forceNewChat: boolean;
    readonly conversationUrl?: string;
  }): Promise<Page> {
    this.resetIdleTimer();
    const { chromium } = loadPlaywright();

    if (!this.context) {
      NodeFS.mkdirSync(this.options.profileDir, { recursive: true, mode: 0o700 });
      const seededFromLegacy = seedLegacyStorageStateIfNeeded(this.options.profileDir);
      const profileExisted = NodeFS.existsSync(this.chromeUserDataDir);
      const executablePath = resolveBrowserExecutable(this.options.browserPath);
      const launchEnv = buildBrowserLaunchEnv();

      this.context = await chromium.launchPersistentContext(this.chromeUserDataDir, {
        ...(executablePath ? { executablePath } : {}),
        ...(launchEnv ? { env: launchEnv } : {}),
        headless: shouldUseHeadless(),
        viewport: { width: 1120, height: 780 },
        args: browserLaunchArgs(),
      });

      if ((!profileExisted || seededFromLegacy) && NodeFS.existsSync(this.storageStatePath)) {
        await seedContextCookiesFromStorage(this.context, this.storageStatePath);
      }

      this.context.on("close", () => {
        this.context = undefined;
        this.page = undefined;
      });
    }

    if (!this.page || this.page.isClosed()) {
      const existing = this.context.pages().find((p) => !p.isClosed());
      this.page = existing ?? (await this.context.newPage());
    }

    const targetUrl = opts.useTemporaryChats
      ? `${CHATGPT_HOME_URL}?temporary-chat=true`
      : CHATGPT_HOME_URL;

    const currentUrl = this.page.url();
    const onChatGpt = currentUrl.startsWith(CHATGPT_ORIGIN);
    if (opts.forceNewChat) {
      await this.page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
      this.lastUrl = targetUrl;
    } else if (
      opts.conversationUrl &&
      opts.conversationUrl.startsWith(CHATGPT_ORIGIN) &&
      currentUrl !== opts.conversationUrl
    ) {
      await this.page.goto(opts.conversationUrl, {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });
      this.lastUrl = opts.conversationUrl;
    } else if (!onChatGpt) {
      await this.page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
      this.lastUrl = targetUrl;
    }

    return this.page;
  }

  async signInInteractive(opts: {
    readonly fresh?: boolean;
    readonly signal?: AbortSignal;
    readonly onProgress?: (message: string) => void;
  }): Promise<ChatGptSessionState> {
    await this.close();
    if (opts.fresh) {
      NodeFS.rmSync(this.chromeUserDataDir, { recursive: true, force: true });
      NodeFS.rmSync(this.storageStatePath, { force: true });
    } else {
      seedLegacyStorageStateIfNeeded(this.options.profileDir);
    }

    NodeFS.mkdirSync(this.options.profileDir, { recursive: true, mode: 0o700 });
    const executablePath = resolveBrowserExecutable(this.options.browserPath);
    const launchEnv = buildBrowserLaunchEnv();
    const { chromium } = loadPlaywright();

    const loginContext = await chromium.launchPersistentContext(this.chromeUserDataDir, {
      ...(executablePath ? { executablePath } : {}),
      ...(launchEnv ? { env: launchEnv } : {}),
      headless: false,
      viewport: { width: 1120, height: 820 },
      args: browserLaunchArgs(),
    });

    try {
      if (NodeFS.existsSync(this.storageStatePath)) {
        await seedContextCookiesFromStorage(loginContext, this.storageStatePath);
      }
      const page = loginContext.pages()[0] ?? (await loginContext.newPage());
      await page.goto(CHATGPT_HOME_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
      opts.onProgress?.("Waiting for ChatGPT sign-in in the browser window…");

      const deadline = Date.now() + 5 * 60_000;
      let authenticatedSession: { loggedIn: boolean; email?: string } = { loggedIn: false };

      while (Date.now() < deadline) {
        if (opts.signal?.aborted) {
          throw new ChatGptTurnCancelledError("Sign-in cancelled.");
        }
        const gate = await detectPageGate(page);
        if (gate === "ok") {
          const auth = await fetchAuthSessionFromPage(page);
          if (auth.loggedIn) {
            authenticatedSession = auth;
            break;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }

      if (!authenticatedSession.loggedIn) {
        throw new Error("Timed out waiting for ChatGPT Web sign-in in the browser window.");
      }

      await loginContext.storageState({ path: this.storageStatePath });
      const nextState: ChatGptSessionState = {
        logged_in: true,
        email: authenticatedSession.email ?? null,
        label: "ChatGPT Web",
        updatedAt: new Date().toISOString(),
      };
      writeSessionState(this.options.profileDir, nextState);
      return nextState;
    } finally {
      await loginContext.close().catch(() => {});
    }
  }

  async logout(): Promise<void> {
    await this.close();
    NodeFS.rmSync(this.chromeUserDataDir, { recursive: true, force: true });
    NodeFS.rmSync(this.storageStatePath, { force: true });
    writeSessionState(this.options.profileDir, {
      logged_in: false,
      email: null,
      updatedAt: new Date().toISOString(),
    });
  }

  async sendTurn(turn: ChatGptSendTurnOptions): Promise<ChatGptSendTurnResult> {
    const run = this.turnQueue.then(
      () => this.executeTurn(turn),
      () => this.executeTurn(turn),
    );
    this.turnQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  private async executeTurn(turn: ChatGptSendTurnOptions): Promise<ChatGptSendTurnResult> {
    if (turn.signal?.aborted) throw new ChatGptTurnCancelledError();

    const page = await this.ensurePage({
      useTemporaryChats: turn.useTemporaryChats === true,
      forceNewChat: turn.newConversation === true,
      ...(turn.conversationUrl ? { conversationUrl: turn.conversationUrl } : {}),
    });

    const onAbort = () => {
      void page
        .locator(STOP_BUTTON_SELECTOR)
        .first()
        .click({ timeout: 2_000 })
        .catch(() => {});
    };
    turn.signal?.addEventListener("abort", onAbort, { once: true });

    let httpFailure: Error | undefined;
    const activeStreams = new Set<Request>();
    let sawConversationPost = false;

    const onRequest = (req: Request) => {
      if (
        req.method() === "POST" &&
        req.url().startsWith(`${CHATGPT_ORIGIN}/backend-api/f/conversation`) &&
        req.frame() === page.mainFrame()
      ) {
        sawConversationPost = true;
        activeStreams.add(req);
      }
    };
    const onResponse = (res: Response) => {
      const req = res.request();
      if (!activeStreams.has(req)) return;
      const status = res.status();
      if (status === 403 && res.headers()["cf-mitigated"]?.toLowerCase() === "challenge") {
        httpFailure = new ChatGptAuthRequiredError(
          "ChatGPT blocked the request with a browser verification check. Click Sign in under Settings -> Providers -> ChatGPT Web and complete the check.",
        );
      } else if (status === 401) {
        httpFailure = new ChatGptAuthRequiredError(
          "ChatGPT session expired (HTTP 401). Click Sign in under Settings -> Providers -> ChatGPT Web.",
        );
      } else if (status === 413) {
        httpFailure = new Error("Message exceeded ChatGPT Web input size limit (HTTP 413).");
      } else if (status === 429) {
        httpFailure = new Error("ChatGPT Web rate limit reached (HTTP 429). Please retry shortly.");
      }
    };
    const onRequestDone = (req: Request) => {
      activeStreams.delete(req);
    };

    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("requestfinished", onRequestDone);
    page.on("requestfailed", onRequestDone);

    try {
      await waitForOperationalPage(page, turn.signal);

      // Persist confirmed authenticated session state opportunistically.
      const session = await fetchAuthSessionFromPage(page);
      if (session.loggedIn) {
        writeSessionState(this.options.profileDir, {
          logged_in: true,
          email: session.email ?? readSessionState(this.options.profileDir)?.email ?? null,
          label: "ChatGPT Web",
          updatedAt: new Date().toISOString(),
        });
      } else {
        throw new ChatGptAuthRequiredError(
          "Not signed in to ChatGPT Web. Open Settings -> Providers -> ChatGPT Web and click Sign in.",
        );
      }

      if (turn.newConversation !== false) {
        await selectModelAndEffort(page, turn.model, turn.signal);
      }

      const initialTurnCounts = await readTurnCounts(page);
      const existingStopVisible = await page
        .locator(STOP_BUTTON_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false);
      if (existingStopVisible) {
        await waitForStopGone(page, 25_000, turn.signal);
      }

      if (turn.imagePaths && turn.imagePaths.length > 0) {
        await attachImagesToComposer(page, turn.imagePaths, turn.signal);
      }

      await insertPromptIntoComposer(page, turn.prompt);
      await triggerSend(page);

      // Wait until turn starts generating or our request hits ChatGPT.
      const startDeadline = Date.now() + 20_000;
      while (Date.now() < startDeadline) {
        if (turn.signal?.aborted) throw new ChatGptTurnCancelledError();
        if (httpFailure) throw httpFailure;
        const counts = await readTurnCounts(page);
        const stopping = await page
          .locator(STOP_BUTTON_SELECTOR)
          .first()
          .isVisible()
          .catch(() => false);
        if (
          sawConversationPost ||
          stopping ||
          counts.assistant > initialTurnCounts.assistant ||
          counts.user > initialTurnCounts.user
        ) {
          break;
        }
        await checkInlineAlertError(page);
        await sleep(120);
      }

      let lastEmittedText = "";
      let lastObservedText = "";
      let stableTicks = 0;
      const streamDeadline = Date.now() + 10 * 60_000;

      while (Date.now() < streamDeadline) {
        if (turn.signal?.aborted) throw new ChatGptTurnCancelledError();
        if (httpFailure) throw httpFailure;

        await checkInlineAlertError(page);

        const state = await extractLatestAssistantState(page, initialTurnCounts.assistant);
        if (state.statusText && turn.onThought) {
          turn.onThought(state.statusText);
        }

        if (state.text.length > lastEmittedText.length && state.text.startsWith(lastEmittedText)) {
          const delta = state.text.slice(lastEmittedText.length);
          lastEmittedText = state.text;
          turn.onDelta?.(delta);
        } else if (
          state.text !== lastObservedText &&
          state.text.length > 0 &&
          lastEmittedText === ""
        ) {
          lastEmittedText = state.text;
          turn.onDelta?.(state.text);
        }

        const stopping = await page
          .locator(STOP_BUTTON_SELECTOR)
          .first()
          .isVisible()
          .catch(() => false);
        const streamBusy = activeStreams.size > 0;

        if (!stopping && !streamBusy && (state.hasAssistantTurn || state.text.length > 0)) {
          if (state.text === lastObservedText) {
            stableTicks += 1;
            if (stableTicks >= 3) break;
          } else {
            stableTicks = 0;
          }
        } else {
          stableTicks = 0;
        }

        lastObservedText = state.text;
        await sleep(180);
      }

      const finalState = await extractLatestAssistantState(page, initialTurnCounts.assistant);
      const finalText = finalState.text || lastObservedText || lastEmittedText;
      if (!finalText.trim()) {
        await checkInlineAlertError(page);
        throw new Error("ChatGPT Web returned an empty response.");
      }

      await this.context?.storageState({ path: this.storageStatePath }).catch(() => {});
      this.lastUrl = page.url();
      return {
        text: finalText,
        conversationUrl: this.lastUrl,
      };
    } finally {
      turn.signal?.removeEventListener("abort", onAbort);
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfinished", onRequestDone);
      page.off("requestfailed", onRequestDone);
      this.resetIdleTimer();
    }
  }
}

async function waitForOperationalPage(page: Page, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new ChatGptTurnCancelledError();
    const gate = await detectPageGate(page);
    if (gate === "ok") return;
    if (gate === "challenge") {
      throw new ChatGptAuthRequiredError(
        "ChatGPT is showing a browser security verification check. Open Settings -> Providers -> ChatGPT Web and click Sign in to verify once in the browser window.",
      );
    }
    if (gate === "login") {
      throw new ChatGptAuthRequiredError(
        "Not signed in to ChatGPT Web. Open Settings -> Providers -> ChatGPT Web and click Sign in.",
      );
    }
    await sleep(250);
  }
  throw new ChatGptAuthRequiredError(
    "ChatGPT composer did not become available within 30s. Try clicking Sign in under Settings -> Providers -> ChatGPT Web.",
  );
}

async function selectModelAndEffort(
  page: Page,
  target: ChatGptWebModelTarget,
  signal?: AbortSignal,
): Promise<void> {
  if (target.family === "luna") {
    return;
  }

  const form = page
    .locator(COMPOSER_SELECTOR)
    .filter({ visible: true })
    .first()
    .locator("xpath=ancestor::form[1]");
  const control = form.locator(EFFORT_CONTROL_SELECTOR).filter({ visible: true }).first();
  if ((await control.count()) === 0) {
    return;
  }

  const currentEffortAttr = await control
    .getAttribute("data-selected-reasoning-effort")
    .catch(() => null);
  const controlLabel = ((await control.textContent().catch(() => "")) ?? "").toLowerCase();
  const desiredEffort = target.fixedEffort ?? target.defaultEffort;
  const effortMatches =
    (desiredEffort === "low" &&
      (currentEffortAttr === "low" ||
        currentEffortAttr === "instant" ||
        controlLabel.includes("instant"))) ||
    (desiredEffort === "medium" && currentEffortAttr === "medium") ||
    (desiredEffort === "high" && currentEffortAttr === "high") ||
    (desiredEffort === "xhigh" &&
      (currentEffortAttr === "xhigh" || currentEffortAttr === "extra_high")) ||
    (desiredEffort === "max" && (currentEffortAttr === "max" || controlLabel.includes("pro")));

  const familyMatches =
    (target.family === "6.2" &&
      (controlLabel.includes("6.2") || controlLabel.includes("latest"))) ||
    (target.family === "6" &&
      controlLabel.includes("6") &&
      !controlLabel.includes("6.2") &&
      !controlLabel.includes("5.6")) ||
    (target.family === "5.6" && controlLabel.includes("5.6"));

  if (familyMatches && effortMatches) {
    return;
  }

  await openMenuResilient(page, control);

  try {
    const menu = page.locator(EFFORT_MENU_SELECTOR).filter({ visible: true }).first();
    await menu.waitFor({ state: "visible", timeout: 5_000 });

    // Select model row if visible or behind view toggle.
    await selectModelRowInMenu(menu, target);
    await setSliderEffortInMenu(page, menu, desiredEffort);
  } catch {
    // Non-fatal fallback: keep active ChatGPT model if UI selectors changed slightly.
  } finally {
    if (!signal?.aborted) {
      await page.keyboard.press("Escape").catch(() => {});
    }
  }
}

async function openMenuResilient(page: Page, control: Locator): Promise<void> {
  const expanded = await control.getAttribute("aria-expanded").catch(() => null);
  if (expanded === "true") return;

  await control.scrollIntoViewIfNeeded().catch(() => {});
  try {
    await control.click({ timeout: 1_500 });
    if (
      await page
        .locator(EFFORT_MENU_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      return;
    }
  } catch {
    // Fall through to pointerdown/DOM click for hidden/offscreen Chromium windows.
  }

  await control
    .dispatchEvent("pointerdown", {
      button: 0,
      buttons: 1,
      pointerType: "mouse",
      isPrimary: true,
    })
    .catch(() => {});
  await sleep(120);
  if (
    !(await page
      .locator(EFFORT_MENU_SELECTOR)
      .first()
      .isVisible()
      .catch(() => false))
  ) {
    await control.evaluate((el) => (el as unknown as { click(): void }).click()).catch(() => {});
  }
}

async function selectModelRowInMenu(menu: Locator, target: ChatGptWebModelTarget): Promise<void> {
  const powerToggle = menu
    .locator('[data-model-picker-view="simple"] [data-model-picker-view-toggle="true"]')
    .first();
  if ((await powerToggle.count()) > 0 && (await powerToggle.isVisible().catch(() => false))) {
    await powerToggle
      .evaluate((el) => (el as unknown as { click(): void }).click())
      .catch(() => {});
    await sleep(120);
  }

  const patterns =
    target.family === "6.2"
      ? [/6\.2/i, /^Latest$/i]
      : target.family === "6"
        ? target.variant === "astra"
          ? [/6\s+Astra/i, /^GPT[-\s]?6/i, /^6$/i]
          : [/6\s+Sol/i, /^GPT[-\s]?6(?!\.2)/i, /^6$/i]
        : [/5\.6/i];

  for (const pat of patterns) {
    const row = menu.getByRole("menuitemradio", { name: pat }).first();
    if ((await row.count()) > 0) {
      if ((await row.getAttribute("aria-checked")) === "true") return;
      await row
        .evaluate((el) => (el as unknown as { click(): void }).click())
        .catch(async () => {
          await row.click({ force: true, timeout: 3_000 }).catch(() => {});
        });
      await sleep(150);
      return;
    }
  }

  const olderToggle = menu.locator('[role="menuitem"][aria-expanded="false"]').first();
  if ((await olderToggle.count()) > 0) {
    await olderToggle
      .evaluate((el) => (el as unknown as { click(): void }).click())
      .catch(() => {});
    await sleep(150);
    for (const pat of patterns) {
      const row = menu.getByRole("menuitemradio", { name: pat }).first();
      if ((await row.count()) > 0) {
        await row.evaluate((el) => (el as unknown as { click(): void }).click()).catch(() => {});
        await sleep(150);
        return;
      }
    }
  }
}

async function setSliderEffortInMenu(
  page: Page,
  menu: Locator,
  effort: ChatGptWebEffort,
): Promise<void> {
  const slider = menu.locator(`${SLIDER_SELECTOR} [role="slider"], [role="slider"]`).first();
  if ((await slider.count()) === 0) return;
  const info = await slider
    .evaluate((el) => ({
      min: Number(el.getAttribute("aria-valuemin") ?? "0"),
      max: Number(el.getAttribute("aria-valuemax") ?? "3"),
      val: Number(el.getAttribute("aria-valuenow") ?? "1"),
    }))
    .catch(() => null);
  if (!info || !Number.isFinite(info.min) || !Number.isFinite(info.max)) return;

  const span = info.max - info.min + 1;
  let desiredIndex = info.val;
  if (span <= 4) {
    desiredIndex =
      effort === "low"
        ? info.min
        : effort === "medium"
          ? info.min + 1
          : effort === "high"
            ? Math.min(info.max, info.min + 2)
            : info.max;
  } else {
    // 5+ ticks: Instant(0), Medium(1), High(2), Extra High(3), Pro(4)
    desiredIndex =
      effort === "low"
        ? info.min
        : effort === "medium"
          ? info.min + 1
          : effort === "high"
            ? info.min + 2
            : effort === "xhigh"
              ? Math.min(info.max, info.min + 3)
              : info.max;
  }

  desiredIndex = Math.max(info.min, Math.min(info.max, desiredIndex));
  const delta = desiredIndex - info.val;
  if (delta === 0) return;

  await slider.focus().catch(() => {});
  const key = delta > 0 ? "ArrowRight" : "ArrowLeft";
  for (let step = 0; step < Math.abs(delta); step += 1) {
    await page.keyboard.press(key);
    await sleep(60);
  }
}

async function attachImagesToComposer(
  page: Page,
  imagePaths: ReadonlyArray<string>,
  signal?: AbortSignal,
): Promise<void> {
  const existing = imagePaths.filter((p) => NodeFS.existsSync(p));
  if (existing.length === 0) return;
  const fileInput = page.locator('form input[type="file"], input[type="file"]').first();
  await fileInput.waitFor({ state: "attached", timeout: 8_000 });
  await fileInput.setInputFiles([...existing]);

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new ChatGptTurnCancelledError();
    const sendBtn = page.locator(SEND_BUTTON_SELECTOR).first();
    const disabled = await sendBtn.isDisabled().catch(() => true);
    const thumbCount = await page
      .locator(
        '[data-testid="composer-image-thumbnail"], form img[src^="blob:"], form img[src^="https://"]',
      )
      .count()
      .catch(() => 0);
    if (thumbCount >= existing.length && !disabled) return;
    await sleep(200);
  }
}

async function insertPromptIntoComposer(page: Page, prompt: string): Promise<void> {
  const composer = page.locator(COMPOSER_SELECTOR).filter({ visible: true }).first();
  await composer.waitFor({ state: "visible", timeout: 10_000 });
  await composer.click({ force: true, timeout: 5_000 }).catch(() => {});

  const pasteScript = `((args) => {
    const candidates = Array.from(document.querySelectorAll(args.sel));
    const target = candidates.find((el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    });
    if (!target) return false;
    target.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(target);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const dt = new DataTransfer();
    dt.setData("text/plain", args.text);
    const evt = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    target.dispatchEvent(evt);
    return (target.textContent ?? "").trim().length > 0;
  })(${JSON.stringify({ sel: COMPOSER_SELECTOR, text: prompt })})`;

  const insertedViaPaste = await (page.evaluate(pasteScript) as Promise<boolean>).catch(
    () => false,
  );

  if (!insertedViaPaste) {
    await composer.fill(prompt).catch(async () => {
      await page.keyboard.insertText(prompt);
    });
  }
  await sleep(120);
}

async function triggerSend(page: Page): Promise<void> {
  const sendBtn = page.locator(SEND_BUTTON_SELECTOR).filter({ visible: true }).first();
  if ((await sendBtn.count()) > 0 && (await sendBtn.isEnabled().catch(() => false))) {
    await sendBtn.click({ force: true, timeout: 5_000 }).catch(async () => {
      await page.keyboard.press("Enter");
    });
    return;
  }
  await page.keyboard.press("Enter");
}

async function readTurnCounts(page: Page): Promise<{ user: number; assistant: number }> {
  const script = `(() => ({
    user: document.querySelectorAll('[data-message-author-role="user"], [data-conversation-role="user"]').length,
    assistant: document.querySelectorAll('[data-message-author-role="assistant"], [data-conversation-role="assistant"]').length,
  }))()`;
  return await (page.evaluate(script) as Promise<{ user: number; assistant: number }>).catch(
    () => ({
      user: 0,
      assistant: 0,
    }),
  );
}

async function waitForStopGone(page: Page, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new ChatGptTurnCancelledError();
    const visible = await page
      .locator(STOP_BUTTON_SELECTOR)
      .first()
      .isVisible()
      .catch(() => false);
    if (!visible) return;
    await sleep(200);
  }
}

async function checkInlineAlertError(page: Page): Promise<void> {
  const script = `(() => {
    const alerts = Array.from(document.querySelectorAll('[role="alert"], .text-token-text-error'));
    for (const el of alerts) {
      const text = (el.textContent ?? "").replace(/\\s+/g, " ").trim();
      if (
        text &&
        (/something went wrong/i.test(text) ||
          /too many requests/i.test(text) ||
          /rate limit/i.test(text) ||
          /conversation not found/i.test(text) ||
          /message you submitted was too long/i.test(text))
      ) {
        return text;
      }
    }
    return null;
  })()`;
  const msg = await (page.evaluate(script) as Promise<string | null>).catch(() => null);
  if (msg) {
    throw new Error(`ChatGPT Web error: ${msg}`);
  }
}

async function extractLatestAssistantState(
  page: Page,
  previousAssistantCount: number,
): Promise<{ hasAssistantTurn: boolean; text: string; statusText: string }> {
  const script = `((prevCount) => {
    const nodes = Array.from(
      document.querySelectorAll('[data-message-author-role="assistant"], [data-conversation-role="assistant"]')
    );
    if (nodes.length <= prevCount) {
      return { hasAssistantTurn: false, text: "", statusText: "" };
    }
    const latest = nodes[nodes.length - 1];
    const turnContainer = latest.closest('[data-testid^="conversation-turn-"]') ?? latest.parentElement ?? latest;
    const statusNode = turnContainer.querySelector('[data-testid*="reasoning"], .result-thinking');
    const statusText = (statusNode?.textContent ?? "").replace(/\\s+/g, " ").trim();
    const mdRoot = latest.querySelector(".markdown") ?? latest;

    const serializeNode = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return node.textContent ?? "";
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const el = node;
      const tag = el.tagName.toLowerCase();
      if (tag === "button" || tag === "svg" || el.getAttribute("aria-hidden") === "true") {
        return "";
      }
      if (tag === "pre") {
        const codeEl = el.querySelector("code");
        const rawCode = codeEl ? codeEl.textContent ?? "" : el.textContent ?? "";
        const langMatch = codeEl?.className?.match(/language-([a-zA-Z0-9_+-]+)/);
        const lang = langMatch?.[1] ?? "";
        return "\\n\`\`\`" + lang + "\\n" + rawCode.replace(/\\n$/, "") + "\\n\`\`\`\\n";
      }
      if (tag === "code") {
        return "\`" + (el.textContent ?? "") + "\`";
      }
      if (tag === "br") return "\\n";
      let inner = "";
      for (const child of el.childNodes) {
        inner += serializeNode(child);
      }
      if (tag === "p" || tag === "div" || tag === "li" || /^h[1-6]$/.test(tag)) {
        return inner + "\\n";
      }
      return inner;
    };

    const raw = serializeNode(mdRoot).replace(/\\n{3,}/g, "\\n\\n").trim();
    return {
      hasAssistantTurn: true,
      text: raw,
      statusText,
    };
  })(${JSON.stringify(previousAssistantCount)})`;

  return await (
    page.evaluate(script) as Promise<{
      hasAssistantTurn: boolean;
      text: string;
      statusText: string;
    }>
  ).catch(() => ({ hasAssistantTurn: false, text: "", statusText: "" }));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
