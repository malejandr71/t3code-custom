// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/extends-native-error -- Standalone Playwright worker process outside the Effect runtime.
/* oxlint-disable t3code/no-global-process-runtime -- Standalone Playwright worker process outside the Effect runtime. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Browser, BrowserContext, Locator, Page, Request, Response } from "playwright-core";

import type {
  ChatGptWebAccountCapabilities,
  ChatGptWebEffort,
  ChatGptWebModelTarget,
} from "./modelCatalog.ts";
import { parseAssistantTurnOutput } from "./toolProtocol.ts";

const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

export const CHATGPT_ORIGIN =
  process.env.CHATGPT_WEB_ORIGIN?.trim().replace(/\/+$/, "") || "https://chatgpt.com";
const CHATGPT_HOME_URL = `${CHATGPT_ORIGIN}/`;
const DEFAULT_IDLE_CLOSE_MS = 5 * 60 * 1_000;

const COMPOSER_SELECTOR = [
  'form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]',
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
const PRIMARY_STOP_ICON_PATH =
  "M4.5 5.75C4.5 5.05964 5.05964 4.5 5.75 4.5H14.25C14.9404 4.5 15.5 5.05964 15.5 5.75V14.25C15.5 14.9404 14.9404 15.5 14.25 15.5H5.75C5.05964 15.5 4.5 14.9404 4.5 14.25V5.75Z";
const STOP_BUTTON_SELECTOR = [
  'button[data-testid="stop-button"]',
  `form[data-chatgpt-composer] button[type="button"].size-token-button-composer:has(svg.icon-primary-action > path[d="${PRIMARY_STOP_ICON_PATH}"])`,
  'button[aria-label*="Stop generating" i]',
  'button[aria-label*="Stop streaming" i]',
].join(", ");
const SEND_BUTTON_SELECTOR = [
  'form[data-chatgpt-composer] button[type="submit"]',
  'button[type="submit"][data-testid="send-button"]',
  'button[data-testid="send-button"]',
  'button[aria-label*="Send prompt" i]',
].join(", ");

const ASSISTANT_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="assistant"]:not([data-turn-key] *)',
  '[data-testid^="conversation-turn-"][data-message-author-role="assistant"]:not([data-turn-key] *)',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="assistant"]):not([data-turn-key] *)',
  '[data-turn-key]:has([data-conversation-role="assistant"], [data-message-author-role="assistant"], [data-chatgpt-agent-turn-start])',
].join(", ");

const USER_TURN_SELECTOR = [
  '[data-testid^="conversation-turn-"][data-turn="user"]:not([data-turn-key] *)',
  '[data-testid^="conversation-turn-"][data-message-author-role="user"]:not([data-turn-key] *)',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="user"]):not([data-turn-key] *)',
  '[data-turn-key]:has([data-user-message-bubble], [data-conversation-role="user"], [data-message-author-role="user"])',
].join(", ");

const ANSWER_ROOT_SELECTOR =
  '.markdown, .puik-root.not-markdown > [class*="_DilResponseRoot"], [class*="_DilResponseRoot"], [data-markdown-text-style="assistant-message"]';
const COMPLETION_CONTROL_SELECTOR = [
  'button[data-testid="copy-turn-action-button"]',
  ".turn-action-controls button",
  'button[aria-label="Feedback"]',
  'button[aria-label="Read aloud"]',
  'button[aria-label="Good response" i]',
  'button[aria-label="Bad response" i]',
].join(", ");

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
  readonly userAgent?: string;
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

export interface TurnDomSnapshot {
  readonly userCount: number;
  readonly assistantCount: number;
  readonly userIds: ReadonlyArray<string>;
  readonly assistantIds: ReadonlyArray<string>;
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
  if (!legacyStoragePath) return false;
  const targetStorage = NodePath.join(profileDir, "storage-state.json");
  if (NodeFS.existsSync(targetStorage)) return false;
  if (!NodeFS.existsSync(legacyStoragePath)) return false;
  try {
    NodeFS.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const raw = NodeFS.readFileSync(legacyStoragePath, "utf8");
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
  const sessionState = readSessionState(profileDir);
  if (sessionState?.logged_in === true) {
    return true;
  }
  if (sessionState?.logged_in === false) {
    return false;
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

const browserMajorVersionCache = new Map<string, string>();

function detectBrowserMajorVersion(executablePath: string | undefined): string {
  const key = executablePath?.trim() || "default";
  const cached = browserMajorVersionCache.get(key);
  if (cached) return cached;
  let major = "159";
  if (executablePath && NodeFS.existsSync(executablePath)) {
    try {
      const out = NodeChildProcess.execFileSync(executablePath, ["--version"], {
        encoding: "utf8",
        timeout: 3_000,
      });
      const match = out.match(/(\d+)\.\d+\.\d+\.\d+/);
      if (match?.[1]) {
        major = match[1];
      }
    } catch {
      // Fall back to default major version if --version fails.
    }
  }
  browserMajorVersionCache.set(key, major);
  return major;
}

export function resolveDesktopUserAgent(
  executablePath: string | undefined,
  profileDir: string,
): string {
  const savedUa = readSessionState(profileDir)?.userAgent?.trim();
  if (savedUa) {
    return savedUa.replace(/HeadlessChrome\//g, "Chrome/");
  }
  const major = detectBrowserMajorVersion(executablePath);
  if (process.platform === "darwin") {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  if (process.platform === "win32") {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function browserLaunchArgs(opts?: {
  readonly interactive?: boolean;
  readonly headless?: boolean;
}): string[] {
  const args = [
    "--disable-blink-features=AutomationControlled",
    "--no-default-browser-check",
    "--no-first-run",
    "--disable-features=TranslateUI",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
  ];
  if (opts?.headless) {
    args.unshift("--headless=new");
  } else if (!opts?.interactive && process.env.CHATGPT_WEB_SHOW_WINDOW !== "1") {
    args.push("--window-position=-32000,-32000");
  }
  return args;
}

export function shouldUseHeadless(): boolean {
  if (process.env.CHATGPT_WEB_HEADLESS === "0" || process.env.CHATGPT_WEB_SHOW_WINDOW === "1") {
    return false;
  }
  return true;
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
    if (hasVisibleComposer) return "ok";
    if (document.querySelector("#pending-home-input")) return "loading";
    return "loading";
  })(${JSON.stringify(COMPOSER_SELECTOR)})`;

  const state = await (
    page.evaluate(script) as Promise<"ok" | "challenge" | "login" | "loading">
  ).catch(() => "loading" as const);
  return state;
}

async function fetchAuthSessionFromPage(
  page: Page,
): Promise<{ loggedIn: boolean; email?: string; expired?: boolean }> {
  return await page
    .evaluate(async () => {
      try {
        const res = await fetch("/api/auth/session", { credentials: "include" });
        if (!res.ok) return { loggedIn: false };
        const data = (await res.json()) as {
          user?: { email?: string };
          accessToken?: string;
        };
        const sessionEmail = typeof data?.user?.email === "string" ? data.user.email : undefined;
        const hasSessionCreds = Boolean(data?.accessToken || sessionEmail);
        if (!hasSessionCreds) return { loggedIn: false };

        try {
          const meRes = await fetch("/backend-api/me", {
            credentials: "include",
            headers: data?.accessToken ? { authorization: `Bearer ${data.accessToken}` } : {},
          });
          if (meRes.status === 401 || meRes.status === 403) {
            return { loggedIn: false, expired: true };
          }
          if (meRes.ok) {
            const meJson = (await meRes.json().catch(() => null)) as { email?: string } | null;
            const resolvedEmail =
              typeof meJson?.email === "string" && meJson.email ? meJson.email : sessionEmail;
            return { loggedIn: true, ...(resolvedEmail ? { email: resolvedEmail } : {}) };
          }
        } catch {
          // Ignore transient network errors when verifying /backend-api/me.
        }

        return { loggedIn: true, ...(sessionEmail ? { email: sessionEmail } : {}) };
      } catch {
        return { loggedIn: false };
      }
    })
    .catch(() => ({ loggedIn: false }));
}

function getFileMtimeMs(filePath: string): number {
  try {
    return NodeFS.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

export function cleanStaleChromiumLocks(userDataDir: string): boolean {
  const lockPath = NodePath.join(userDataDir, "SingletonLock");
  let target: string;
  try {
    const stat = NodeFS.lstatSync(lockPath);
    if (!stat.isSymbolicLink()) return false;
    target = NodeFS.readlinkSync(lockPath);
  } catch {
    return false;
  }
  const match = /^(.*)-(\d+)$/.exec(target);
  if (!match) return false;
  const lockHost = match[1];
  const lockPid = Number.parseInt(match[2] ?? "", 10);
  if (lockHost !== NodeOS.hostname() || isPidAlive(lockPid)) {
    return false;
  }
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try {
      NodeFS.unlinkSync(NodePath.join(userDataDir, name));
    } catch {
      // Ignore already-removed singleton files.
    }
  }
  return true;
}

function hasValidStorageStateFile(storagePath: string): boolean {
  if (!NodeFS.existsSync(storagePath)) return false;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(storagePath, "utf8")) as { cookies?: unknown };
    return typeof parsed === "object" && parsed !== null && Array.isArray(parsed.cookies);
  } catch {
    return false;
  }
}

function storageFileHasAuthCookies(storagePath: string): boolean {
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

let tmpStorageSeq = 0;

async function persistStorageStateAtomic(
  context: BrowserContext,
  storagePath: string,
): Promise<number | undefined> {
  NodeFS.mkdirSync(NodePath.dirname(storagePath), { recursive: true, mode: 0o700 });
  tmpStorageSeq += 1;
  const tmpPath = `${storagePath}.tmp-${process.pid}-${Date.now()}-${tmpStorageSeq}`;
  try {
    await context.storageState({ path: tmpPath });
    if (!storageFileHasAuthCookies(tmpPath) && storageFileHasAuthCookies(storagePath)) {
      return undefined;
    }
    try {
      NodeFS.chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod failures on non-POSIX filesystems.
    }
    NodeFS.renameSync(tmpPath, storagePath);
    return getFileMtimeMs(storagePath);
  } finally {
    try {
      NodeFS.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp file cleanup failures.
    }
  }
}

function isProcessSingletonError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /ProcessSingleton|SingletonLock|already in use by another instance/i.test(msg);
}

export interface ChatGptWireStreamState {
  readonly turnSeq: number;
  readonly sawFetch: boolean;
  readonly active: boolean;
  readonly streamDone: boolean;
  readonly conversationId: string;
  readonly finalMsgId: string;
  readonly finalText: string;
  readonly finalStatus: string;
  readonly finalEndTurn: boolean;
  readonly finalIsComplete: boolean;
  readonly finalComplete: boolean;
  readonly lastTokenMsgId: string;
  readonly thoughtText: string;
  readonly errorMessage: string;
  readonly eventCount: number;
  readonly streamCount: number;
  readonly candidateCount: number;
  readonly hasParagen: boolean;
}

export interface ChatGptWireParser {
  reset(turnSeq: number): void;
  markFetchStarted(turnSeq: number): boolean;
  openStream(turnSeq: number): number;
  feedChunk(text: string, expectedTurnSeq?: number, streamId?: number): void;
  flush(expectedTurnSeq?: number, streamId?: number): void;
  snapshot(): ChatGptWireStreamState;
}

const WIRE_PARSER_FACTORY_SOURCE = [
  "(function createT3ChatGptWireParser() {",
  "  function emptyState(seq) {",
  "    return {",
  "      turnSeq: seq || 0,",
  "      sawFetch: false,",
  "      active: false,",
  "      streamDone: false,",
  '      conversationId: "",',
  '      finalMsgId: "",',
  '      finalText: "",',
  '      finalStatus: "",',
  "      finalEndTurn: false,",
  "      finalIsComplete: false,",
  "      finalComplete: false,",
  '      lastTokenMsgId: "",',
  '      thoughtText: "",',
  '      errorMessage: "",',
  "      eventCount: 0,",
  "      streamCount: 0,",
  "      candidateCount: 0,",
  "      hasParagen: false",
  "    };",
  "  }",
  "  var currentTurnSeq = 0;",
  "  var streams = Object.create(null);",
  "  var streamOrder = [];",
  "  var nextStreamId = 0;",
  "  var defaultStreamId = 0;",
  "  var thoughtChunks = Object.create(null);",
  "  var thoughtKeys = [];",
  '  var thoughtText = "";',
  "  function createStream(id) {",
  "    return {",
  "      id: id,",
  '      lineBuf: "",',
  "      messagesById: Object.create(null),",
  "      messagesBySlot: Object.create(null),",
  "      activeMsg: null,",
  "      lastEventMsg: null,",
  '      lastContentPatchPath: "/message/content/parts/0",',
  '      lastContentPatchOp: "append",',
  "      finalCandidates: Object.create(null),",
  "      finalCandidateOrder: [],",
  "      commentaryFallback: null,",
  '      finalMsgId: "",',
  '      finalText: "",',
  '      finalStatus: "",',
  "      finalEndTurn: false,",
  "      finalIsComplete: false,",
  "      finalComplete: false,",
  '      lastTokenMsgId: "",',
  "      active: true,",
  "      streamDone: false,",
  "      hasParagen: false,",
  "      eventCount: 0,",
  '      errorMessage: "",',
  '      conversationId: ""',
  "    };",
  "  }",
  "  function buildThoughtSummary() {",
  "    var parts = [];",
  "    for (var i = 0; i < thoughtKeys.length; i += 1) {",
  '      var val = String(thoughtChunks[thoughtKeys[i]] || "").replace(/\\s+/g, " ").trim();',
  "      if (val) parts.push(val);",
  "    }",
  '    return parts.slice(-3).join(" | ");',
  "  }",
  "  function recordThought(key, opName, val) {",
  '    if (typeof val !== "string") return;',
  "    if (!Object.prototype.hasOwnProperty.call(thoughtChunks, key)) {",
  '      thoughtChunks[key] = "";',
  "      thoughtKeys.push(key);",
  "    }",
  '    if (opName === "replace" || opName === "add") {',
  "      thoughtChunks[key] = val;",
  "    } else {",
  "      thoughtChunks[key] += val;",
  "    }",
  "    thoughtText = buildThoughtSummary();",
  "  }",
  "  function hasToolCallLikeText(str) {",
  "    return /<t3_tool_call>|```(?:t3_tool_call|t3-tool-call)\\b/i.test(str);",
  "  }",
  "  function isCandidateMessage(rec) {",
  '    if (!rec || rec.role !== "assistant" || rec.hidden) return false;',
  '    if (rec.recipient && rec.recipient !== "all") return false;',
  '    if (rec.channel === "analysis") return false;',
  '    return rec.contentType === "text" || rec.contentType === "multimodal_text";',
  "  }",
  "  function isRecComplete(stream, rec) {",
  "    if (!rec) return false;",
  '    var joined = rec.parts.join("\\n");',
  "    if (!joined.trim()) return false;",
  '    if (rec.status === "finished_successfully" && (rec.endTurn || rec.isComplete)) return true;',
  "    return Boolean(stream.lastTokenMsgId && stream.lastTokenMsgId === rec.id);",
  "  }",
  "  function selectBestCandidate(stream) {",
  "    var chosen = null;",
  "    var i;",
  "    for (i = stream.finalCandidateOrder.length - 1; i >= 0; i -= 1) {",
  "      var cTool = stream.finalCandidates[stream.finalCandidateOrder[i]];",
  '      if (cTool && isRecComplete(stream, cTool) && hasToolCallLikeText(cTool.parts.join("\\n"))) {',
  "        chosen = cTool;",
  "        break;",
  "      }",
  "    }",
  "    if (!chosen) {",
  "      for (i = stream.finalCandidateOrder.length - 1; i >= 0; i -= 1) {",
  "        var cDone = stream.finalCandidates[stream.finalCandidateOrder[i]];",
  "        if (cDone && isRecComplete(stream, cDone)) {",
  "          chosen = cDone;",
  "          break;",
  "        }",
  "      }",
  "    }",
  "    if (!chosen) {",
  "      for (i = stream.finalCandidateOrder.length - 1; i >= 0; i -= 1) {",
  "        var cNonEmpty = stream.finalCandidates[stream.finalCandidateOrder[i]];",
  '        if (cNonEmpty && cNonEmpty.parts.join("\\n").trim().length > 0) {',
  "          chosen = cNonEmpty;",
  "          break;",
  "        }",
  "      }",
  "    }",
  "    if (!chosen && stream.finalCandidateOrder.length > 0) {",
  "      chosen = stream.finalCandidates[stream.finalCandidateOrder[stream.finalCandidateOrder.length - 1]] || null;",
  "    }",
  "    if (!chosen && stream.finalCandidateOrder.length === 0 && stream.commentaryFallback) {",
  "      chosen = stream.commentaryFallback;",
  "    }",
  "    if (!chosen) {",
  '      stream.finalMsgId = "";',
  '      stream.finalText = "";',
  '      stream.finalStatus = "";',
  "      stream.finalEndTurn = false;",
  "      stream.finalIsComplete = false;",
  "      stream.finalComplete = false;",
  "      return;",
  "    }",
  '    var joined = chosen.parts.join("\\n");',
  "    stream.finalMsgId = chosen.id;",
  "    stream.finalText = joined;",
  '    stream.finalStatus = chosen.status || "";',
  "    stream.finalEndTurn = Boolean(chosen.endTurn);",
  "    stream.finalIsComplete = Boolean(chosen.isComplete);",
  "    stream.finalComplete = isRecComplete(stream, chosen);",
  "  }",
  "  function refreshFromCandidate(stream, rec) {",
  "    if (rec && rec.hidden) {",
  "      if (Object.prototype.hasOwnProperty.call(stream.finalCandidates, rec.id)) {",
  "        delete stream.finalCandidates[rec.id];",
  "      }",
  "      if (stream.commentaryFallback && stream.commentaryFallback.id === rec.id) {",
  "        stream.commentaryFallback = null;",
  "      }",
  "      selectBestCandidate(stream);",
  "      return;",
  "    }",
  "    if (!isCandidateMessage(rec)) return;",
  '    if (rec.channel === "commentary") {',
  "      stream.commentaryFallback = rec;",
  "    } else {",
  "      if (!Object.prototype.hasOwnProperty.call(stream.finalCandidates, rec.id)) {",
  "        stream.finalCandidateOrder.push(rec.id);",
  "      }",
  "      stream.finalCandidates[rec.id] = rec;",
  "      if (stream.finalCandidateOrder.length > 1) {",
  "        stream.hasParagen = true;",
  "      }",
  "    }",
  "    selectBestCandidate(stream);",
  "  }",
  "  function upsertMessagePacket(stream, msg, slotIdx) {",
  '    if (!msg || typeof msg !== "object" || !msg.id) return;',
  "    var id = String(msg.id);",
  '    var role = msg.author && msg.author.role ? String(msg.author.role) : "";',
  '    var content = msg.content && typeof msg.content === "object" ? msg.content : {};',
  '    var contentType = typeof content.content_type === "string" ? content.content_type : "text";',
  '    var meta = msg.metadata && typeof msg.metadata === "object" ? msg.metadata : {};',
  "    if (meta.paragen_ui_treatment) stream.hasParagen = true;",
  "    var isThinkingPreamble = Boolean(meta.is_thinking_preamble_message);",
  "    var rawParts = Array.isArray(content.parts) ? content.parts : [];",
  "    var parts = [];",
  "    for (var i = 0; i < rawParts.length; i += 1) {",
  '      parts.push(typeof rawParts[i] === "string" ? rawParts[i] : "");',
  "    }",
  "    var rec = {",
  "      id: id,",
  "      role: role,",
  '      recipient: typeof msg.recipient === "string" ? msg.recipient : "all",',
  '      channel: typeof msg.channel === "string" ? msg.channel : null,',
  "      contentType: contentType,",
  "      hidden: Boolean(meta.is_visually_hidden_from_conversation) || isThinkingPreamble,",
  "      parts: parts,",
  '      status: typeof msg.status === "string" ? msg.status : "",',
  "      endTurn: Boolean(msg.end_turn),",
  "      isComplete: Boolean(meta.is_complete)",
  "    };",
  "    stream.messagesById[id] = rec;",
  "    if (slotIdx !== undefined && slotIdx !== null) {",
  "      stream.messagesBySlot[slotIdx] = rec;",
  "    }",
  "    stream.lastEventMsg = rec;",
  "    if (isThinkingPreamble) {",
  '      var preambleText = parts.join(" ").trim();',
  "      if (preambleText) {",
  '        recordThought("preamble:" + id, "replace", preambleText);',
  "      }",
  "    }",
  '    if ((contentType === "thoughts" || contentType === "reasoning_recap") && role === "assistant") {',
  "      if (Array.isArray(content.thoughts)) {",
  "        for (var ti = 0; ti < content.thoughts.length; ti += 1) {",
  "          var item = content.thoughts[ti];",
  '          if (item && typeof item.summary === "string" && item.summary.trim()) {',
  '            recordThought("summary:" + ti, "replace", item.summary);',
  "          }",
  "        }",
  "      }",
  '      if (typeof content.content === "string" && content.content.trim()) {',
  '        recordThought("recap:" + id, "replace", content.content);',
  "      }",
  "    }",
  "    if (isCandidateMessage(rec)) {",
  "      stream.activeMsg = rec;",
  '      stream.lastContentPatchPath = "/message/content/parts/0";',
  '      stream.lastContentPatchOp = "append";',
  '    } else if (role !== "user" && (!stream.activeMsg || !isCandidateMessage(stream.activeMsg))) {',
  "      stream.activeMsg = rec;",
  "    }",
  "    refreshFromCandidate(stream, rec);",
  "  }",
  "  function applyPatchOp(stream, op) {",
  '    if (!op || typeof op !== "object") return;',
  '    var rawPath = typeof op.p === "string" ? op.p : "";',
  '    var opName = typeof op.o === "string" ? op.o : "append";',
  "    var targetMsg = stream.activeMsg;",
  "    var path = rawPath;",
  "    var slotMatch = /^\\/messages\\/(\\d+)(\\/.*)?$/.exec(rawPath);",
  "    if (slotMatch) {",
  "      var slotIdx = Number(slotMatch[1]);",
  '      var restPath = slotMatch[2] || "";',
  '      if (!restPath && op.v && typeof op.v === "object") {',
  "        upsertMessagePacket(stream, op.v.message ? op.v.message : op.v, slotIdx);",
  "        return;",
  "      }",
  '      path = "/message" + restPath;',
  "      if (stream.messagesBySlot[slotIdx]) {",
  "        targetMsg = stream.messagesBySlot[slotIdx];",
  "      }",
  "    }",
  '    if (op.v && typeof op.v === "object" && !Array.isArray(op.v)) {',
  '      if (op.v.message && typeof op.v.message === "object") {',
  "        upsertMessagePacket(stream, op.v.message, slotMatch ? Number(slotMatch[1]) : undefined);",
  "        return;",
  "      }",
  '      if ((path === "/message" || path === "") && op.v.id && op.v.author) {',
  "        upsertMessagePacket(stream, op.v, slotMatch ? Number(slotMatch[1]) : undefined);",
  "        return;",
  "      }",
  "    }",
  "    var val = op.v;",
  "    var thoughtTarget = stream.lastEventMsg || targetMsg;",
  "    var thMatch = /^\\/message\\/content\\/thoughts\\/(\\d+)\\/(summary|content)$/.exec(path);",
  '    if (thMatch && typeof val === "string") {',
  '      recordThought(thMatch[2] + ":" + thMatch[1], opName, val);',
  "      return;",
  "    }",
  '    if (path === "/message/content/content" && typeof val === "string" && thoughtTarget) {',
  '      recordThought("content:" + thoughtTarget.id, opName, val);',
  "      return;",
  "    }",
  "    if (!targetMsg) return;",
  "    var partMatch = /^\\/message\\/content\\/parts\\/(\\d+)$/.exec(path);",
  "    if (partMatch) {",
  "      stream.lastContentPatchPath = path;",
  '      stream.lastContentPatchOp = "append";',
  "      var idx = Number(partMatch[1]);",
  '      while (targetMsg.parts.length <= idx) targetMsg.parts.push("");',
  '      var sVal = typeof val === "string" ? val : "";',
  '      if (opName === "replace" || opName === "add") {',
  "        targetMsg.parts[idx] = sVal;",
  "      } else {",
  '        targetMsg.parts[idx] = (targetMsg.parts[idx] || "") + sVal;',
  "      }",
  "      refreshFromCandidate(stream, targetMsg);",
  "      return;",
  "    }",
  '    if (path === "/message/content/parts" && Array.isArray(val)) {',
  '      if (opName === "replace" || opName === "add") {',
  '        targetMsg.parts = val.map(function (item) { return typeof item === "string" ? item : ""; });',
  "      } else {",
  "        for (var pi = 0; pi < val.length; pi += 1) {",
  '          targetMsg.parts.push(typeof val[pi] === "string" ? val[pi] : "");',
  "        }",
  "      }",
  "      refreshFromCandidate(stream, targetMsg);",
  "      return;",
  "    }",
  '    if (path === "/message/status" && typeof val === "string") {',
  "      targetMsg.status = val;",
  "      refreshFromCandidate(stream, targetMsg);",
  "      return;",
  "    }",
  '    if (path === "/message/end_turn") {',
  "      targetMsg.endTurn = Boolean(val);",
  "      refreshFromCandidate(stream, targetMsg);",
  "      return;",
  "    }",
  '    if (path === "/message/channel") {',
  '      targetMsg.channel = typeof val === "string" ? val : null;',
  "      refreshFromCandidate(stream, targetMsg);",
  "      return;",
  "    }",
  '    if (path === "/message/recipient") {',
  '      targetMsg.recipient = typeof val === "string" ? val : "all";',
  "      refreshFromCandidate(stream, targetMsg);",
  "      return;",
  "    }",
  '    if (path === "/message/metadata" && val && typeof val === "object") {',
  "      if (val.is_complete === true) targetMsg.isComplete = true;",
  "      if (val.paragen_ui_treatment) stream.hasParagen = true;",
  "      if (val.is_visually_hidden_from_conversation === true || val.is_thinking_preamble_message === true) {",
  "        targetMsg.hidden = true;",
  "      }",
  "      refreshFromCandidate(stream, targetMsg);",
  "      return;",
  "    }",
  '    if (path === "/message/metadata/is_complete") {',
  "      targetMsg.isComplete = Boolean(val);",
  "      refreshFromCandidate(stream, targetMsg);",
  "      return;",
  "    }",
  '    if (path === "/message/metadata/is_visually_hidden_from_conversation") {',
  "      targetMsg.hidden = Boolean(val);",
  "      refreshFromCandidate(stream, targetMsg);",
  "    }",
  "  }",
  "  function handleJson(stream, payload) {",
  '    if (!payload || typeof payload !== "object") return;',
  "    stream.eventCount += 1;",
  '    if (typeof payload.conversation_id === "string" && payload.conversation_id) {',
  "      stream.conversationId = payload.conversation_id;",
  "    }",
  '    if (payload.type === "resume_conversation_token") return;',
  '    if (payload.type === "message_stream_complete") {',
  "      stream.streamDone = true;",
  "      stream.active = false;",
  "      return;",
  "    }",
  '    if (payload.type === "message_marker") {',
  "      if (",
  '        payload.marker === "last_token" &&',
  '        payload.event === "last" &&',
  '        typeof payload.message_id === "string"',
  "      ) {",
  "        stream.lastTokenMsgId = payload.message_id;",
  "        selectBestCandidate(stream);",
  "      }",
  "      return;",
  "    }",
  "    if (payload.error) {",
  '      stream.errorMessage = typeof payload.error === "string" ? payload.error : String((payload.error && payload.error.message) || "ChatGPT Web stream error");',
  "      return;",
  "    }",
  '    if (payload.type === "error" && typeof payload.message === "string") {',
  "      stream.errorMessage = payload.message;",
  "      return;",
  "    }",
  '    if (payload.message && typeof payload.message === "object") {',
  "      upsertMessagePacket(stream, payload.message);",
  "      return;",
  "    }",
  "    if (",
  '      payload.v && typeof payload.v === "object" && !Array.isArray(payload.v) &&',
  '      payload.v.message && typeof payload.v.message === "object"',
  "    ) {",
  "      upsertMessagePacket(stream, payload.v.message);",
  "      return;",
  "    }",
  "    if (Array.isArray(payload.v)) {",
  "      for (var i = 0; i < payload.v.length; i += 1) {",
  "        applyPatchOp(stream, payload.v[i]);",
  "      }",
  "      return;",
  "    }",
  '    if (typeof payload.p === "string") {',
  "      applyPatchOp(stream, { p: payload.p, o: payload.o, v: payload.v });",
  "      return;",
  "    }",
  '    if (typeof payload.v === "string" && stream.activeMsg) {',
  "      applyPatchOp(stream, { p: stream.lastContentPatchPath, o: stream.lastContentPatchOp, v: payload.v });",
  "    }",
  "  }",
  "  function processLine(stream, rawLine) {",
  "    var trimmed = rawLine.trim();",
  '    if (!trimmed || !trimmed.startsWith("data:")) return;',
  "    var data = trimmed.slice(5).trim();",
  "    if (!data) return;",
  '    if (data === "[DONE]") {',
  "      stream.streamDone = true;",
  "      stream.active = false;",
  "      return;",
  "    }",
  "    try {",
  "      handleJson(stream, JSON.parse(data));",
  "    } catch (e) {",
  "      void e;",
  "    }",
  "  }",
  "  function resolveStream(expectedTurnSeq, streamId) {",
  "    if (expectedTurnSeq !== undefined && expectedTurnSeq !== currentTurnSeq) return null;",
  "    var sid = streamId || defaultStreamId;",
  "    if (!sid || !streams[sid]) return null;",
  "    return streams[sid];",
  "  }",
  "  function openStreamInternal(turnSeq) {",
  "    if (turnSeq && currentTurnSeq && turnSeq !== currentTurnSeq) return 0;",
  "    if (!currentTurnSeq && turnSeq) currentTurnSeq = turnSeq;",
  "    nextStreamId += 1;",
  "    var sid = nextStreamId;",
  "    streams[sid] = createStream(sid);",
  "    streamOrder.push(sid);",
  "    if (!defaultStreamId) defaultStreamId = sid;",
  "    return sid;",
  "  }",
  "  return {",
  "    reset: function (turnSeq) {",
  "      currentTurnSeq = turnSeq || 0;",
  "      streams = Object.create(null);",
  "      streamOrder = [];",
  "      nextStreamId = 0;",
  "      defaultStreamId = 0;",
  "      thoughtChunks = Object.create(null);",
  "      thoughtKeys = [];",
  '      thoughtText = "";',
  "    },",
  "    openStream: function (turnSeq) {",
  "      return openStreamInternal(turnSeq);",
  "    },",
  "    markFetchStarted: function (turnSeq) {",
  "      if (turnSeq && currentTurnSeq && turnSeq !== currentTurnSeq) return false;",
  "      if (defaultStreamId && streams[defaultStreamId]) {",
  "        streams[defaultStreamId].active = true;",
  "        streams[defaultStreamId].streamDone = false;",
  "        return true;",
  "      }",
  "      return openStreamInternal(turnSeq) > 0;",
  "    },",
  "    feedChunk: function (text, expectedTurnSeq, streamId) {",
  "      var stream = resolveStream(expectedTurnSeq, streamId);",
  "      if (!stream || !text) return;",
  "      stream.lineBuf += text;",
  "      var nlIdx;",
  '      while ((nlIdx = stream.lineBuf.indexOf("\\n")) !== -1) {',
  "        var line = stream.lineBuf.slice(0, nlIdx);",
  "        stream.lineBuf = stream.lineBuf.slice(nlIdx + 1);",
  "        processLine(stream, line);",
  "      }",
  "    },",
  "    flush: function (expectedTurnSeq, streamId) {",
  "      var stream = resolveStream(expectedTurnSeq, streamId);",
  "      if (!stream) return;",
  "      if (stream.lineBuf.trim()) processLine(stream, stream.lineBuf);",
  '      stream.lineBuf = "";',
  "      stream.streamDone = true;",
  "      stream.active = false;",
  "    },",
  "    snapshot: function () {",
  "      var best = null;",
  "      var anyActive = false;",
  "      var allDone = streamOrder.length > 0;",
  "      var maxCandidates = 0;",
  "      var anyParagen = false;",
  "      var totalEvents = 0;",
  '      var lastErr = "";',
  '      var convId = "";',
  "      for (var i = 0; i < streamOrder.length; i += 1) {",
  "        var st = streams[streamOrder[i]];",
  "        if (!st) continue;",
  "        if (st.active) anyActive = true;",
  "        if (!st.streamDone) allDone = false;",
  "        if (st.finalCandidateOrder.length > maxCandidates) maxCandidates = st.finalCandidateOrder.length;",
  "        if (st.hasParagen) anyParagen = true;",
  "        totalEvents += st.eventCount;",
  "        if (st.errorMessage) lastErr = st.errorMessage;",
  "        if (st.conversationId) convId = st.conversationId;",
  "        if (st.finalComplete && st.finalText.trim().length > 0) {",
  "          best = st;",
  "        } else if (st.finalText.trim().length > 0 && (!best || !best.finalComplete)) {",
  "          best = st;",
  "        } else if (!best) {",
  "          best = st;",
  "        }",
  "      }",
  "      if (!best) {",
  "        var empty = emptyState(currentTurnSeq);",
  "        empty.thoughtText = thoughtText;",
  "        return empty;",
  "      }",
  "      return {",
  "        turnSeq: currentTurnSeq,",
  "        sawFetch: streamOrder.length > 0,",
  "        active: anyActive,",
  "        streamDone: allDone,",
  "        conversationId: best.conversationId || convId,",
  "        finalMsgId: best.finalMsgId,",
  "        finalText: best.finalText,",
  "        finalStatus: best.finalStatus,",
  "        finalEndTurn: best.finalEndTurn,",
  "        finalIsComplete: best.finalIsComplete,",
  "        finalComplete: best.finalComplete,",
  "        lastTokenMsgId: best.lastTokenMsgId,",
  "        thoughtText: thoughtText,",
  "        errorMessage: best.errorMessage || lastErr,",
  "        eventCount: totalEvents,",
  "        streamCount: streamOrder.length,",
  "        candidateCount: maxCandidates,",
  "        hasParagen: anyParagen",
  "      };",
  "    }",
  "  };",
  "})",
].join("\n");

export function createChatGptWireParser(): ChatGptWireParser {
  const factory = new Function(
    `return ${WIRE_PARSER_FACTORY_SOURCE}`,
  ) as () => () => ChatGptWireParser;
  return factory()();
}

export function buildConversationStreamTapScript(): string {
  return [
    "(() => {",
    "  if (window.__t3ConvStream && window.__t3ConvStream.installed) return;",
    `  var parser = (${WIRE_PARSER_FACTORY_SOURCE})();`,
    "  var tap = {",
    "    installed: true,",
    "    reset: function (turnSeq) { parser.reset(turnSeq); },",
    "    snapshot: function () { return parser.snapshot(); }",
    "  };",
    "  window.__t3ConvStream = tap;",
    '  var origFetch = typeof window.fetch === "function" ? window.fetch.bind(window) : null;',
    "  if (!origFetch) return;",
    "  function isTargetConversationPost(url, method) {",
    '    if (String(method || "GET").toUpperCase() !== "POST") return false;',
    '    if (url.indexOf("/backend-api/f/conversation") === -1 && url.indexOf("/backend-api/conversation") === -1) return false;',
    '    if (url.indexOf("/prepare") !== -1 || url.indexOf("/init") !== -1 || url.indexOf("/gen_title") !== -1 || url.indexOf("/textdocs") !== -1) return false;',
    "    return true;",
    "  }",
    "  window.fetch = async function () {",
    "    var input = arguments[0];",
    "    var init = arguments[1];",
    '    var url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : "");',
    '    var method = (init && init.method) || (input && typeof input.method === "string" ? input.method : "GET");',
    "    var res = await origFetch.apply(this, arguments);",
    "    try {",
    "      if (res && res.ok && isTargetConversationPost(url, method)) {",
    '        var ct = (res.headers && typeof res.headers.get === "function" ? res.headers.get("content-type") : "") || "";',
    '        if (ct.toLowerCase().indexOf("text/event-stream") !== -1 && res.body) {',
    "          var streamSeq = parser.snapshot().turnSeq;",
    "          var sid = parser.openStream(streamSeq);",
    "          if (sid > 0) {",
    "            var origBody = res.body;",
    '            if (typeof origBody.pipeThrough === "function" && typeof TransformStream === "function") {',
    "              var dec = new TextDecoder();",
    "              var cachedBody = null;",
    "              var makeTappedBody = function () {",
    "                if (cachedBody) return cachedBody;",
    "                var ts = new TransformStream({",
    "                  transform: function (chunk, controller) {",
    "                    try {",
    '                      var text = typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });',
    "                      parser.feedChunk(text, streamSeq, sid);",
    "                    } catch (e) {",
    "                      void e;",
    "                    }",
    "                    controller.enqueue(chunk);",
    "                  },",
    "                  flush: function () {",
    "                    try {",
    "                      var rem = dec.decode();",
    "                      if (rem) parser.feedChunk(rem, streamSeq, sid);",
    "                      parser.flush(streamSeq, sid);",
    "                    } catch (e) {",
    "                      void e;",
    "                    }",
    "                  }",
    "                });",
    "                cachedBody = origBody.pipeThrough(ts);",
    "                return cachedBody;",
    "              };",
    "              var defined = false;",
    "              try {",
    '                Object.defineProperty(res, "body", {',
    "                  configurable: true,",
    "                  enumerable: true,",
    "                  get: makeTappedBody",
    "                });",
    "                defined = true;",
    "              } catch (e) {",
    "                void e;",
    "              }",
    '              if (!defined && typeof origBody.getReader === "function") {',
    "                var origGetReader = origBody.getReader.bind(origBody);",
    "                var readerDec = new TextDecoder();",
    "                origBody.getReader = function () {",
    "                  var reader = origGetReader.apply(origBody, arguments);",
    "                  var origRead = reader.read.bind(reader);",
    "                  reader.read = async function () {",
    "                    var step = await origRead();",
    "                    try {",
    "                      if (step && step.done) {",
    "                        var tail = readerDec.decode();",
    "                        if (tail) parser.feedChunk(tail, streamSeq, sid);",
    "                        parser.flush(streamSeq, sid);",
    "                      } else if (step && step.value) {",
    '                        var chunkText = typeof step.value === "string" ? step.value : readerDec.decode(step.value, { stream: true });',
    "                        parser.feedChunk(chunkText, streamSeq, sid);",
    "                      }",
    "                    } catch (e) {",
    "                      void e;",
    "                    }",
    "                    return step;",
    "                  };",
    "                  return reader;",
    "                };",
    "              }",
    "            }",
    "          }",
    "        }",
    "      }",
    "    } catch (e) {",
    "      void e;",
    "    }",
    "    return res;",
    "  };",
    "})();",
  ].join("\n");
}

function emptyWireStreamState(turnSeq = 0): ChatGptWireStreamState {
  return {
    turnSeq,
    sawFetch: false,
    active: false,
    streamDone: false,
    conversationId: "",
    finalMsgId: "",
    finalText: "",
    finalStatus: "",
    finalEndTurn: false,
    finalIsComplete: false,
    finalComplete: false,
    lastTokenMsgId: "",
    thoughtText: "",
    errorMessage: "",
    eventCount: 0,
    streamCount: 0,
    candidateCount: 0,
    hasParagen: false,
  };
}

async function ensureConversationStreamTapInstalled(page: Page): Promise<void> {
  const script = buildConversationStreamTapScript();
  await page.evaluate(script).catch(() => {});
}

async function resetWireStreamTurn(page: Page, turnSeq: number): Promise<void> {
  const script = `((cfg) => {
    ${buildConversationStreamTapScript()}
    if (window.__t3ConvStream && typeof window.__t3ConvStream.reset === "function") {
      window.__t3ConvStream.reset(cfg.turnSeq);
    }
  })(${JSON.stringify({ turnSeq })})`;
  await page.evaluate(script).catch(() => {});
}

async function readWireStreamState(page: Page, turnSeq: number): Promise<ChatGptWireStreamState> {
  const snap = await (
    page.evaluate(
      `(() => (window.__t3ConvStream && typeof window.__t3ConvStream.snapshot === "function" ? window.__t3ConvStream.snapshot() : null))()`,
    ) as Promise<ChatGptWireStreamState | null>
  ).catch(() => null);
  if (!snap || snap.turnSeq !== turnSeq) {
    return emptyWireStreamState(turnSeq);
  }
  return snap;
}

export function hasToolCallMarkup(text: string): boolean {
  return /<t3_tool_call>|```(?:t3_tool_call|t3-tool-call)\b/i.test(text);
}

export function hasDilMarkup(text: string): boolean {
  return /<(?:card|box|row|icon|text|caption)\b|\{#each\b/i.test(text);
}

export function stripDilMarkupToMarkdown(text: string): string {
  return text
    .replace(/<escape>([\s\S]*?)<\/escape>/gi, "$1")
    .replace(/<\/?(?:card|box|row|icon|text|caption)(?:\s[^>]*)?>/gi, "")
    .replace(/\{#each[\s\S]*?\}/g, "")
    .replace(/\{\/each\}/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export class ChatGptWebBrowserEngine {
  private readonly options: {
    readonly profileDir: string;
    readonly browserPath?: string;
    readonly idleCloseMs?: number;
  };
  private browser: Browser | undefined;
  private context: BrowserContext | undefined;
  private page: Page | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastUrl: string | undefined;
  private turnQueue: Promise<unknown> = Promise.resolve();
  private hasConfirmedAuth = false;
  private activeTurnCount = 0;
  private loadedStorageMtimeMs = 0;
  private turnSeq = 0;
  private serverApiRateLimitedUntil = 0;
  private readonly lastMsgIdByUrl = new Map<string, string>();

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

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (this.activeTurnCount > 0) return;
    const delay = this.options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    if (delay <= 0) return;
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, delay);
    this.idleTimer.unref?.();
  }

  async close(): Promise<void> {
    this.clearIdleTimer();
    const ctx = this.context;
    const browser = this.browser;
    const persistStorage = this.hasConfirmedAuth;
    this.context = undefined;
    this.browser = undefined;
    this.page = undefined;
    this.loadedStorageMtimeMs = 0;
    if (ctx) {
      if (persistStorage) {
        await persistStorageStateAtomic(ctx, this.storageStatePath).catch(() => {});
      }
      await ctx.close().catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
  }

  private async ensurePage(opts: {
    readonly useTemporaryChats: boolean;
    readonly forceNewChat: boolean;
    readonly conversationUrl?: string;
  }): Promise<Page> {
    this.resetIdleTimer();
    const { chromium } = loadPlaywright();

    if (this.context) {
      const diskMtime = getFileMtimeMs(this.storageStatePath);
      if (diskMtime > this.loadedStorageMtimeMs + 10) {
        await seedContextCookiesFromStorage(this.context, this.storageStatePath);
        this.loadedStorageMtimeMs = diskMtime;
      }
    }

    if (!this.context) {
      NodeFS.mkdirSync(this.options.profileDir, { recursive: true, mode: 0o700 });
      seedLegacyStorageStateIfNeeded(this.options.profileDir);
      const executablePath = resolveBrowserExecutable(this.options.browserPath);
      const launchEnv = buildBrowserLaunchEnv();
      const headless = shouldUseHeadless();
      const userAgent = headless
        ? resolveDesktopUserAgent(executablePath, this.options.profileDir)
        : undefined;
      const hasValidStorage = hasValidStorageStateFile(this.storageStatePath);
      const profileExisted = NodeFS.existsSync(this.chromeUserDataDir);

      const launchIsolatedContext = async (): Promise<BrowserContext> => {
        const storageExists = hasValidStorageStateFile(this.storageStatePath);
        const browser = await chromium.launch({
          ...(executablePath ? { executablePath } : {}),
          ...(launchEnv ? { env: launchEnv } : {}),
          headless,
          args: browserLaunchArgs({ interactive: false, headless }),
        });
        let context: BrowserContext;
        try {
          context = await browser.newContext({
            ...(storageExists ? { storageState: this.storageStatePath } : {}),
            ...(userAgent ? { userAgent } : {}),
            viewport: { width: 1120, height: 780 },
          });
          await context.addInitScript(buildConversationStreamTapScript());
          this.browser = browser;
          this.context = context;
          this.loadedStorageMtimeMs = storageExists ? getFileMtimeMs(this.storageStatePath) : 0;
        } catch (err) {
          await browser.close().catch(() => {});
          throw err;
        }
        browser.on("disconnected", () => {
          if (this.browser === browser) {
            this.browser = undefined;
            this.context = undefined;
            this.page = undefined;
            this.loadedStorageMtimeMs = 0;
          }
        });
        context.on("close", () => {
          if (this.context === context) {
            this.context = undefined;
            this.page = undefined;
          }
        });
        return context;
      };

      // Use isolated ephemeral browser contexts whenever storage-state.json exists (or no legacy
      // chrome-profile exists) so multiple T3 Code threads can run concurrently without hitting
      // Chromium's ProcessSingleton / SingletonLock error.
      if (hasValidStorage || !profileExisted) {
        this.context = await launchIsolatedContext();
      } else {
        cleanStaleChromiumLocks(this.chromeUserDataDir);
        try {
          const persistent = await chromium.launchPersistentContext(this.chromeUserDataDir, {
            ...(executablePath ? { executablePath } : {}),
            ...(launchEnv ? { env: launchEnv } : {}),
            headless,
            ...(userAgent ? { userAgent } : {}),
            viewport: { width: 1120, height: 780 },
            args: browserLaunchArgs({ interactive: false, headless }),
          });
          this.context = persistent;
          await persistent.addInitScript(buildConversationStreamTapScript());
          this.loadedStorageMtimeMs = getFileMtimeMs(this.storageStatePath);
          persistent.on("close", () => {
            if (this.context === persistent) {
              this.context = undefined;
              this.page = undefined;
            }
          });
        } catch (err) {
          if (!isProcessSingletonError(err)) throw err;
          this.context = await launchIsolatedContext();
        }
      }
    }

    const activeContext = this.context;
    if (!this.page || this.page.isClosed()) {
      const existing = activeContext.pages().find((p) => !p.isClosed());
      this.page = existing ?? (await activeContext.newPage());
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
      normalizeConversationUrl(currentUrl) !== normalizeConversationUrl(opts.conversationUrl)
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

    await ensureConversationStreamTapInstalled(this.page);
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
    }

    NodeFS.mkdirSync(this.options.profileDir, { recursive: true, mode: 0o700 });
    cleanStaleChromiumLocks(this.chromeUserDataDir);
    const executablePath = resolveBrowserExecutable(this.options.browserPath);
    const launchEnv = buildBrowserLaunchEnv();
    const { chromium } = loadPlaywright();

    let loginContext: BrowserContext;
    try {
      loginContext = await chromium.launchPersistentContext(this.chromeUserDataDir, {
        ...(executablePath ? { executablePath } : {}),
        ...(launchEnv ? { env: launchEnv } : {}),
        headless: false,
        viewport: { width: 1120, height: 820 },
        args: browserLaunchArgs({ interactive: true, headless: false }),
      });
    } catch (err) {
      if (isProcessSingletonError(err)) {
        throw new Error(
          "Another ChatGPT Web sign-in window is already open for this profile. Complete or close that window, then retry Sign in.",
          { cause: err },
        );
      }
      throw err;
    }

    try {
      if (NodeFS.existsSync(this.storageStatePath)) {
        await seedContextCookiesFromStorage(loginContext, this.storageStatePath);
      }
      const page = loginContext.pages()[0] ?? (await loginContext.newPage());
      await page.goto(CHATGPT_HOME_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
      opts.onProgress?.("Waiting for ChatGPT sign-in in the browser window…");

      const deadline = Date.now() + 285_000;
      let authenticatedSession: { loggedIn: boolean; email?: string } = { loggedIn: false };

      while (Date.now() < deadline) {
        if (opts.signal?.aborted) {
          throw new ChatGptTurnCancelledError("Sign-in cancelled.");
        }
        if (page.isClosed() || loginContext.pages().length === 0) {
          throw new Error("Browser sign-in window was closed before completing ChatGPT login.");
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

      this.hasConfirmedAuth = true;
      await persistStorageStateAtomic(loginContext, this.storageStatePath);
      const capturedUa = await page
        .evaluate(() => navigator.userAgent)
        .then((ua) =>
          typeof ua === "string" ? ua.replace(/HeadlessChrome\//g, "Chrome/").trim() : undefined,
        )
        .catch(() => undefined);
      const nextState: ChatGptSessionState = {
        logged_in: true,
        email: authenticatedSession.email ?? null,
        label: "ChatGPT Web",
        ...(capturedUa ? { userAgent: capturedUa } : {}),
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

    this.activeTurnCount += 1;
    this.clearIdleTimer();

    try {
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
      let streamFinishedAt: number | null = null;

      const onRequest = (req: Request) => {
        const reqUrl = req.url();
        const isConversationEndpoint =
          (reqUrl.startsWith(`${CHATGPT_ORIGIN}/backend-api/f/conversation`) ||
            reqUrl.startsWith(`${CHATGPT_ORIGIN}/backend-api/conversation`)) &&
          !reqUrl.includes("/prepare") &&
          !reqUrl.includes("/init") &&
          !reqUrl.includes("/gen_title") &&
          !reqUrl.includes("/textdocs");
        if (req.method() === "POST" && isConversationEndpoint && req.frame() === page.mainFrame()) {
          sawConversationPost = true;
          streamFinishedAt = null;
          activeStreams.add(req);
        }
      };
      const onResponse = (res: Response) => {
        const req = res.request();
        const resUrl = res.url();
        const status = res.status();
        if (
          (resUrl.startsWith(`${CHATGPT_ORIGIN}/backend-api/`) && status === 401) ||
          (resUrl.startsWith(`${CHATGPT_ORIGIN}/api/auth/session`) &&
            resUrl.includes("reason=expired_session_request_error"))
        ) {
          this.hasConfirmedAuth = false;
          httpFailure = new ChatGptAuthRequiredError(
            "ChatGPT session expired (HTTP 401). Open Settings -> Providers -> ChatGPT Web and click Sign in.",
          );
          return;
        }
        if (!activeStreams.has(req)) return;
        if (status === 403 && res.headers()["cf-mitigated"]?.toLowerCase() === "challenge") {
          httpFailure = new ChatGptAuthRequiredError(
            "ChatGPT blocked the request with a browser verification check. Click Sign in under Settings -> Providers -> ChatGPT Web and complete the check.",
          );
        } else if (status === 401) {
          this.hasConfirmedAuth = false;
          httpFailure = new ChatGptAuthRequiredError(
            "ChatGPT session expired (HTTP 401). Open Settings -> Providers -> ChatGPT Web and click Sign in.",
          );
        } else if (status === 413) {
          httpFailure = new Error("Message exceeded ChatGPT Web input size limit (HTTP 413).");
        } else if (status === 429) {
          httpFailure = new Error(
            "ChatGPT Web rate limit reached (HTTP 429). Please retry shortly.",
          );
        }
      };
      const onRequestDone = (req: Request) => {
        if (activeStreams.delete(req) && sawConversationPost && activeStreams.size === 0) {
          streamFinishedAt = Date.now();
        }
      };

      page.on("request", onRequest);
      page.on("response", onResponse);
      page.on("requestfinished", onRequestDone);
      page.on("requestfailed", onRequestDone);

      try {
        await waitForOperationalPage(page, turn.signal);
        if (httpFailure) throw httpFailure;

        // Persist confirmed authenticated session state opportunistically.
        const session = await fetchAuthSessionFromPage(page);
        if (session.loggedIn) {
          this.hasConfirmedAuth = true;
          const existingState = readSessionState(this.options.profileDir);
          const pageUa = await page
            .evaluate(() => navigator.userAgent)
            .then((ua) =>
              typeof ua === "string"
                ? ua.replace(/HeadlessChrome\//g, "Chrome/").trim()
                : undefined,
            )
            .catch(() => undefined);
          const resolvedUa = existingState?.userAgent?.trim() || pageUa;
          writeSessionState(this.options.profileDir, {
            logged_in: true,
            email: session.email ?? existingState?.email ?? null,
            label: "ChatGPT Web",
            ...(resolvedUa ? { userAgent: resolvedUa } : {}),
            updatedAt: new Date().toISOString(),
          });
        } else {
          this.hasConfirmedAuth = false;
          writeSessionState(this.options.profileDir, {
            logged_in: false,
            email: null,
            updatedAt: new Date().toISOString(),
          });
          throw new ChatGptAuthRequiredError(
            session.expired
              ? "ChatGPT session expired (HTTP 401). Open Settings -> Providers -> ChatGPT Web and click Sign in."
              : "Not signed in to ChatGPT Web. Open Settings -> Providers -> ChatGPT Web and click Sign in.",
          );
        }

        if (turn.newConversation !== false) {
          await selectModelAndEffort(page, turn.model, turn.signal);
        }

        const normalizedCurrentUrl = normalizeConversationUrl(page.url());
        const prevServerMsgId = this.lastMsgIdByUrl.get(normalizedCurrentUrl) ?? null;

        if (turn.newConversation === false && page.url().includes("/c/")) {
          await waitForConversationHydrated(page, true, turn.signal);
        }

        const existingStopVisible = await page
          .locator(STOP_BUTTON_SELECTOR)
          .first()
          .isVisible()
          .catch(() => false);
        if (existingStopVisible) {
          await waitForStopGone(page, 25_000, turn.signal);
        }

        const initialSnapshot = await readTurnSnapshot(page);

        if (turn.newConversation === false) {
          await dismissParagenChooserIfPresent(page);
        }
        if (turn.imagePaths && turn.imagePaths.length > 0) {
          await attachImagesToComposer(page, turn.imagePaths, turn.signal);
        }

        this.turnSeq += 1;
        const currentTurnSeq = this.turnSeq;
        await resetWireStreamTurn(page, currentTurnSeq);

        await insertPromptIntoComposer(page, turn.prompt);
        await triggerSend(page);

        // Wait until turn starts generating or our request hits ChatGPT.
        const startDeadline = Date.now() + 25_000;
        while (Date.now() < startDeadline) {
          if (turn.signal?.aborted) throw new ChatGptTurnCancelledError();
          if (httpFailure) throw httpFailure;
          const wireStart = await readWireStreamState(page, currentTurnSeq);
          const currentSnap = await readTurnSnapshot(page);
          const stopping = await page
            .locator(STOP_BUTTON_SELECTOR)
            .first()
            .isVisible()
            .catch(() => false);
          if (
            wireStart.sawFetch ||
            sawConversationPost ||
            stopping ||
            hasNewTurnStarted(currentSnap, initialSnapshot)
          ) {
            break;
          }
          await checkInlineAlertError(page);
          await sleep(120);
        }

        let lastEmittedText = "";
        let lastObservedText = "";
        let lastEmittedThought = "";
        let stableTicks = 0;
        let wireDoneAt: number | null = null;
        const turnStartedAt = Date.now();
        const streamDeadline = turnStartedAt + 10 * 60_000;

        while (Date.now() < streamDeadline) {
          if (turn.signal?.aborted) throw new ChatGptTurnCancelledError();
          if (httpFailure) throw httpFailure;
          if (page.isClosed()) {
            throw new Error("ChatGPT Web browser page closed unexpectedly during response.");
          }

          await checkInlineAlertError(page);

          const [wire, state] = await Promise.all([
            readWireStreamState(page, currentTurnSeq),
            extractLatestAssistantState(
              page,
              initialSnapshot.assistantCount,
              initialSnapshot.assistantIds,
            ),
          ]);

          if (
            wire.errorMessage &&
            !wire.finalText.trim() &&
            !state.text.trim() &&
            wire.streamDone
          ) {
            throw new Error(`ChatGPT Web error: ${wire.errorMessage}`);
          }

          const activeThought = wire.thoughtText || state.statusText;
          if (activeThought && activeThought !== lastEmittedThought && turn.onThought) {
            lastEmittedThought = activeThought;
            turn.onThought(activeThought);
          }

          const stopping = await page
            .locator(STOP_BUTTON_SELECTOR)
            .first()
            .isVisible()
            .catch(() => false);
          const streamBusy = activeStreams.size > 0;
          const useWireForStream =
            wire.finalText.trim().length > 0 &&
            (hasToolCallMarkup(wire.finalText) || !hasDilMarkup(wire.finalText));
          const effectiveText = useWireForStream ? wire.finalText : state.text;
          const streamCandidate = useWireForStream
            ? wire.finalText
            : stopping || streamBusy
              ? trimUnfinishedTailBlock(state.text)
              : state.text;

          const delta = computeStreamDelta(lastEmittedText, streamCandidate);
          if (delta.length > 0) {
            lastEmittedText = streamCandidate;
            turn.onDelta?.(delta);
          }

          if (
            !wire.sawFetch &&
            !sawConversationPost &&
            !stopping &&
            !streamBusy &&
            !state.hasAssistantTurn &&
            !effectiveText.trim() &&
            Date.now() - turnStartedAt > 35_000
          ) {
            throw new Error("ChatGPT Web did not start a response after prompt submission.");
          }

          if (wire.finalComplete && wire.finalText.trim().length > 0) {
            if (stopping) {
              await waitForStopGone(page, 4_000, turn.signal);
            }
            break;
          }

          if (wire.streamDone) {
            if (wireDoneAt === null) {
              wireDoneAt = Date.now();
            }
            if (effectiveText.trim().length > 0) {
              if (!useWireForStream) {
                await sleep(250);
              }
              break;
            }
            if (Date.now() - wireDoneAt > 2_500) {
              break;
            }
          } else if (effectiveText.trim().length > 0 && !stopping && !streamBusy && !wire.active) {
            const requiredTicks = state.hasCompletionControl ? 2 : 15;
            if (effectiveText === lastObservedText) {
              stableTicks += 1;
              if (stableTicks >= requiredTicks) break;
            } else {
              stableTicks = 0;
            }
          } else if (
            !effectiveText.trim() &&
            !wire.active &&
            !stopping &&
            !streamBusy &&
            streamFinishedAt !== null &&
            Date.now() - streamFinishedAt > 15_000
          ) {
            break;
          } else {
            stableTicks = 0;
          }

          lastObservedText = effectiveText;
          await sleep(180);
        }

        const [finalWire, finalState] = await Promise.all([
          readWireStreamState(page, currentTurnSeq),
          extractLatestAssistantState(
            page,
            initialSnapshot.assistantCount,
            initialSnapshot.assistantIds,
          ),
        ]);
        const domText =
          finalState.text ||
          (lastObservedText !== finalWire.finalText ? lastObservedText : "") ||
          lastEmittedText;
        this.lastUrl = page.url();
        if (!turn.useTemporaryChats && !this.lastUrl.includes("/c/") && finalWire.conversationId) {
          this.lastUrl = `${CHATGPT_ORIGIN}/c/${finalWire.conversationId}`;
        }

        const wireText = finalWire.finalText.replace(/<\/?escape>/gi, "").trim();
        const parsedWire = parseAssistantTurnOutput(wireText);
        let resolvedText = "";
        let resolvedMsgId = finalWire.finalMsgId;

        if (wireText.length > 0 && (hasToolCallMarkup(wireText) || !hasDilMarkup(wireText))) {
          resolvedText = wireText;
        } else if (
          domText.trim().length > 0 &&
          (wireText.length > 0 || finalState.hasCompletionControl)
        ) {
          resolvedText = domText;
        }

        const needsServerRecovery =
          finalWire.hasParagen ||
          finalWire.candidateCount > 1 ||
          (parsedWire.malformedToolCallCount > 0 && parsedWire.toolCalls.length === 0) ||
          !resolvedText.trim();

        if (needsServerRecovery && Date.now() >= this.serverApiRateLimitedUntil) {
          const serverMsg = await fetchLatestServerAssistantMarkdown(page, this.lastUrl).catch(
            () => null,
          );
          if (serverMsg?.rateLimited) {
            this.serverApiRateLimitedUntil = Date.now() + 60_000;
          } else if (serverMsg && serverMsg.id !== prevServerMsgId && serverMsg.markdown) {
            if (
              finalWire.hasParagen ||
              finalWire.candidateCount > 1 ||
              (parsedWire.malformedToolCallCount > 0 && parsedWire.toolCalls.length === 0) ||
              !resolvedText.trim()
            ) {
              resolvedText = serverMsg.markdown;
              resolvedMsgId = serverMsg.id;
            }
          }
        }

        const fallbackWireText =
          wireText && hasDilMarkup(wireText) ? stripDilMarkupToMarkdown(wireText) : wireText;
        const finalText = resolvedText || (domText.trim() ? domText : fallbackWireText);
        if (resolvedMsgId) {
          this.lastMsgIdByUrl.set(normalizeConversationUrl(this.lastUrl), resolvedMsgId);
        }
        if (!finalText.trim()) {
          await checkInlineAlertError(page);
          throw new Error("ChatGPT Web returned an empty response.");
        }

        this.hasConfirmedAuth = true;
        if (this.context) {
          const savedMtime = await persistStorageStateAtomic(
            this.context,
            this.storageStatePath,
          ).catch(() => undefined);
          if (savedMtime) {
            this.loadedStorageMtimeMs = savedMtime;
          }
        }
        return {
          text: finalText,
          conversationUrl: this.lastUrl,
        };
      } catch (error) {
        if (error instanceof ChatGptAuthRequiredError) {
          this.hasConfirmedAuth = false;
          writeSessionState(this.options.profileDir, {
            logged_in: false,
            email: null,
            updatedAt: new Date().toISOString(),
          });
        }
        throw error;
      } finally {
        turn.signal?.removeEventListener("abort", onAbort);
        page.off("request", onRequest);
        page.off("response", onResponse);
        page.off("requestfinished", onRequestDone);
        page.off("requestfailed", onRequestDone);
      }
    } finally {
      this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
      this.resetIdleTimer();
    }
  }
}

async function waitForOperationalPage(page: Page, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + 60_000;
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
    "ChatGPT composer did not become available within 60s. Try clicking Sign in under Settings -> Providers -> ChatGPT Web.",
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
  const formControl = form.locator(EFFORT_CONTROL_SELECTOR).filter({ visible: true }).first();
  const explicitPageControl = page
    .locator(
      [
        'button[data-testid="model-switcher-dropdown-button"][aria-haspopup="menu"]',
        'button[data-codex-intelligence-trigger="true"][data-composer-navigation-target="reasoning"][aria-haspopup="menu"]',
        'button[data-composer-navigation-target="reasoning"][data-selected-reasoning-effort][aria-haspopup="menu"]',
        'button[aria-label*="Select ChatGPT model" i][aria-haspopup="menu"]',
      ].join(", "),
    )
    .filter({ visible: true })
    .first();
  const control = (await formControl.count()) > 0 ? formControl : explicitPageControl;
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
    .locator(
      ':scope[data-model-picker-view="simple"] [data-model-picker-view-toggle="true"], [data-model-picker-view="simple"] [data-model-picker-view-toggle="true"]',
    )
    .filter({ visible: true })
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

  const olderToggle = menu
    .locator(
      '[role="menuitem"][aria-expanded="false"]:not([data-model-picker-view-toggle], [data-reasoning-slider])',
    )
    .filter({ visible: true })
    .first();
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

async function dismissParagenChooserIfPresent(page: Page): Promise<void> {
  const chooser = page
    .locator(
      'button:has-text("I prefer this response"), button:has-text("Prefer this response"), button[data-testid*="paragen-prefer"]',
    )
    .filter({ visible: true })
    .first();
  if ((await chooser.count().catch(() => 0)) > 0) {
    await chooser.click({ force: true, timeout: 2_000 }).catch(() => {});
    await sleep(250);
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

  const insertScript = `((args) => {
    const candidates = Array.from(document.querySelectorAll(args.sel));
    const target = candidates.find((el) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    });
    if (!target) return false;
    if (document.activeElement !== target) target.focus();
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(target);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    const okExec = typeof document.execCommand === "function" && document.execCommand("insertText", false, args.text);
    if (okExec && (target.textContent ?? "").trim().length > 0) {
      return true;
    }
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(target);
      selection.removeAllRanges();
      selection.addRange(range);
    }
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

  const insertedViaScript = await (page.evaluate(insertScript) as Promise<boolean>).catch(
    () => false,
  );

  if (!insertedViaScript) {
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

function normalizeConversationUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.pathname.startsWith("/c/")) {
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`;
  } catch {
    return url.replace(/[?#].*$/, "").replace(/\/+$/, "");
  }
}

export async function readTurnSnapshot(page: Page): Promise<TurnDomSnapshot> {
  const script = `((selectors) => {
    const getTurnId = (el) => {
      const turnKey = el.getAttribute("data-turn-key");
      if (turnKey) return "tk:" + turnKey;
      const msgId =
        el.getAttribute("data-message-id") ||
        el.querySelector("[data-message-id]")?.getAttribute("data-message-id");
      if (msgId) return "mid:" + msgId;
      const testId = el.getAttribute("data-testid");
      if (testId) return "tid:" + testId;
      return null;
    };
    const collect = (sel) => {
      const els = Array.from(document.querySelectorAll(sel));
      const ids = [];
      for (const el of els) {
        const id = getTurnId(el);
        if (id) ids.push(id);
      }
      return { count: els.length, ids };
    };
    const user = collect(selectors.user);
    const assistant = collect(selectors.assistant);
    return {
      userCount: user.count,
      assistantCount: assistant.count,
      userIds: user.ids,
      assistantIds: assistant.ids,
    };
  })(${JSON.stringify({ user: USER_TURN_SELECTOR, assistant: ASSISTANT_TURN_SELECTOR })})`;
  return await (page.evaluate(script) as Promise<TurnDomSnapshot>).catch(() => ({
    userCount: 0,
    assistantCount: 0,
    userIds: [],
    assistantIds: [],
  }));
}

function hasNewTurnStarted(current: TurnDomSnapshot, initial: TurnDomSnapshot): boolean {
  if (current.assistantCount > initial.assistantCount || current.userCount > initial.userCount) {
    return true;
  }
  const initialAssistantSet = new Set(initial.assistantIds);
  if (current.assistantIds.some((id) => !initialAssistantSet.has(id))) {
    return true;
  }
  const initialUserSet = new Set(initial.userIds);
  return current.userIds.some((id) => !initialUserSet.has(id));
}

export async function waitForConversationHydrated(
  page: Page,
  hasServerAssistantHistory: boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (hasServerAssistantHistory) {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new ChatGptTurnCancelledError();
      const snap = await readTurnSnapshot(page);
      if (snap.assistantCount > 0) {
        await sleep(250);
        return;
      }
      await sleep(150);
    }
    return;
  }

  const firstSnap = await readTurnSnapshot(page);
  if (firstSnap.assistantCount > 0) return;

  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new ChatGptTurnCancelledError();
    const snap = await readTurnSnapshot(page);
    if (snap.assistantCount > 0) {
      await sleep(200);
      return;
    }
    const title = await page.title().catch(() => "");
    if (title && title !== "New chat" && title !== "ChatGPT") {
      await sleep(200);
      return;
    }
    await sleep(150);
  }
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

/**
 * Holds back an actively typing trailing line, unclosed code fence, or live Markdown table
 * while ChatGPT is streaming so incomplete cells and partial fences are never emitted.
 */
export function trimUnfinishedTailBlock(text: string): string {
  if (!text) return "";
  let safe = text;
  const fenceMatches = safe.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    const lastFenceIdx = safe.lastIndexOf("```");
    if (lastFenceIdx <= 0) return "";
    safe = safe.slice(0, lastFenceIdx).replace(/\n+$/, "\n");
  }
  const lines = safe.split("\n");
  if (lines.length <= 1) return "";
  let end = lines.length - 1;
  while (end > 0 && /^\s*\|/.test(lines[end - 1] ?? "")) {
    end -= 1;
  }
  if (end <= 0) return "";
  return `${lines.slice(0, end).join("\n")}\n`;
}

/**
 * Computes the newly appended text slice even if ChatGPT's DOM reflowed earlier markdown
 * formatting or trimmed trailing whitespace between polling ticks.
 */
export function computeStreamDelta(emitted: string, next: string): string {
  if (!next) return "";
  if (!emitted) return next;
  if (next.startsWith(emitted)) {
    return next.slice(emitted.length);
  }
  const trimmedEmitted = emitted.trimEnd();
  if (!trimmedEmitted) return next;
  const minExpectedEnd = Math.floor(trimmedEmitted.length * 0.4);
  for (const anchorLen of [48, 28, 16]) {
    if (trimmedEmitted.length < anchorLen) continue;
    const anchor = trimmedEmitted.slice(-anchorLen);
    if (!/[^\s|`]/.test(anchor)) continue;
    const idx = next.lastIndexOf(anchor);
    if (idx !== -1 && idx + anchor.length >= minExpectedEnd) {
      return next.slice(idx + anchor.length);
    }
  }
  const lines = trimmedEmitted
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 6 && !/^\|[\s|:-]*\|$/.test(line) && !line.endsWith("|  |"));
  const lastLine = lines[lines.length - 1];
  if (lastLine) {
    const idx = next.lastIndexOf(lastLine);
    if (
      idx !== -1 &&
      idx + lastLine.length >= minExpectedEnd &&
      idx + lastLine.length < next.length
    ) {
      return next.slice(idx + lastLine.length);
    }
  }
  if (next.startsWith(trimmedEmitted) && next.length > trimmedEmitted.length) {
    return next.slice(trimmedEmitted.length);
  }
  return "";
}

export function buildExtractLatestAssistantStateScript(
  previousAssistantCount: number,
  knownAssistantIds: ReadonlyArray<string> = [],
): string {
  const args = {
    prevCount: previousAssistantCount,
    knownIds: knownAssistantIds,
    turnSelector: ASSISTANT_TURN_SELECTOR,
    answerRootSelector: ANSWER_ROOT_SELECTOR,
    completionSelector: COMPLETION_CONTROL_SELECTOR,
  };
  return `((cfg) => {
    const turns = Array.from(document.querySelectorAll(cfg.turnSelector));
    if (turns.length === 0) {
      return { hasAssistantTurn: false, text: "", statusText: "", hasCompletionControl: false };
    }
    const getTurnId = (el) => {
      const turnKey = el.getAttribute("data-turn-key");
      if (turnKey) return "tk:" + turnKey;
      const msgId =
        el.getAttribute("data-message-id") ||
        el.querySelector("[data-message-id]")?.getAttribute("data-message-id");
      if (msgId) return "mid:" + msgId;
      const testId = el.getAttribute("data-testid");
      if (testId) return "tid:" + testId;
      return null;
    };
    const knownSet = new Set(Array.isArray(cfg.knownIds) ? cfg.knownIds : []);
    let root = null;
    if (knownSet.size > 0) {
      for (let i = turns.length - 1; i >= 0; i -= 1) {
        const candidate = turns[i];
        const tid = getTurnId(candidate);
        if (tid && !knownSet.has(tid)) {
          root = candidate;
          break;
        }
      }
      if (!root && turns.length > cfg.prevCount) {
        const last = turns[turns.length - 1];
        const lastId = getTurnId(last);
        if (!lastId || !knownSet.has(lastId)) {
          root = last;
        }
      }
    } else if (turns.length > cfg.prevCount) {
      root = turns[turns.length - 1];
    }
    if (!root) {
      return { hasAssistantTurn: false, text: "", statusText: "", hasCompletionControl: false };
    }
    const isRendered = (el) => {
      if (!el || el.isConnected === false) return false;
      for (let node = el; node; node = node.parentElement) {
        if (typeof node.hasAttribute === "function" && node.hasAttribute("hidden")) return false;
        if (typeof getComputedStyle === "function") {
          const style = getComputedStyle(node);
          if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
            return false;
          }
        }
      }
      return true;
    };

    const activityContainers = Array.from(root.querySelectorAll("[data-chatgpt-agent-turn-start]"))
      .map((marker) => marker.parentElement)
      .filter(Boolean);

    const streamingStatusContainers = Array.from(
      root.querySelectorAll("[data-streaming-response-status]"),
    ).filter(isRendered);
    const firstStatusContainer = streamingStatusContainers[0];

    const statusNode = root.querySelector('[data-testid*="reasoning"], .result-thinking, [data-streaming-response-status]');
    const statusText = (statusNode?.textContent ?? "").replace(/\\s+/g, " ").trim();

    const isGrouped = root.hasAttribute("data-turn-key");
    const allRoots = Array.from(root.querySelectorAll(cfg.answerRootSelector)).filter((candidate) => {
      if (candidate.parentElement?.closest?.(cfg.answerRootSelector)) return false;
      if (!isRendered(candidate)) return false;
      if (isGrouped || candidate.hasAttribute("data-markdown-text-style")) {
        const unit = candidate.closest("[data-content-search-unit-key]");
        if (unit) {
          const hasAssistantChild = Array.from(unit.children).some(
            (child) =>
              child.getAttribute("data-conversation-role") === "assistant" ||
              child.getAttribute("data-message-author-role") === "assistant",
          );
          if (!hasAssistantChild) return false;
        } else {
          if (activityContainers.some((container) => container.contains(candidate))) return false;
          if (
            candidate.closest(
              '[data-user-message-bubble], [data-conversation-role="user"], [data-message-author-role="user"]',
            )
          ) {
            return false;
          }
          const inAssistant =
            candidate.getAttribute("data-markdown-text-style") === "assistant-message" ||
            Boolean(
              candidate.closest(
                '[data-conversation-role="assistant"], [data-message-author-role="assistant"]',
              ),
            );
          if (!inAssistant) return false;
        }
      } else if (
        candidate.closest(
          '[data-user-message-bubble], [data-conversation-role="user"], [data-message-author-role="user"]',
        )
      ) {
        return false;
      }

      if (candidate.closest('[data-streaming-response-status], [data-testid^="cot-v5"]')) {
        return false;
      }
      if (
        firstStatusContainer &&
        typeof candidate.compareDocumentPosition === "function" &&
        Boolean(candidate.compareDocumentPosition(firstStatusContainer) & 4)
      ) {
        return false;
      }
      return true;
    });

    const serializeNode = (node) => {
      if (!node) return "";
      if (node.nodeType === 3) {
        return node.textContent ?? "";
      }
      if (node.nodeType !== 1) return "";
      const el = node;
      const tag = (el.tagName || "").toLowerCase();
      if (
        tag === "button" ||
        tag === "svg" ||
        el.getAttribute("aria-hidden") === "true" ||
        el.hasAttribute("hidden")
      ) {
        return "";
      }
      const readCodeBlockHeaderLang = (nodeEl) => {
        const widget = nodeEl.closest && nodeEl.closest('[data-client-defined-widget="code_block"]');
        if (!widget || !widget.querySelectorAll) return "";
        const candidates = Array.from(widget.querySelectorAll("span, div"));
        for (const cand of candidates) {
          if (cand.closest && cand.closest("pre, .cm-content, button")) continue;
          if (cand.querySelector && cand.querySelector("pre, .cm-content")) continue;
          const label = (cand.textContent ?? "").trim();
          if (/^[a-zA-Z0-9_+-]{1,32}$/.test(label)) {
            return label;
          }
        }
        return "";
      };
      if (tag === "pre") {
        const cmContent = el.querySelector(".cm-content");
        const codeEl = el.querySelector("code");
        let rawCode = "";
        if (cmContent) {
          const lines = Array.from(cmContent.querySelectorAll(".cm-line"));
          rawCode = lines.length > 0 ? lines.map((l) => l.textContent ?? "").join("\\n") : cmContent.textContent ?? "";
        } else if (codeEl) {
          rawCode = codeEl.textContent ?? "";
        } else {
          let buf = "";
          for (const ch of el.childNodes) buf += serializeNode(ch);
          rawCode = buf;
        }
        const langMatch = codeEl?.className?.match(/language-([a-zA-Z0-9_+-]+)/);
        const lang = langMatch?.[1] ?? el.getAttribute("data-language") ?? readCodeBlockHeaderLang(el);
        return "\\n\`\`\`" + lang + "\\n" + rawCode.replace(/\\n$/, "") + "\\n\`\`\`\\n";
      }
      if (el.classList?.contains?.("cm-content")) {
        const lines = Array.from(el.querySelectorAll(".cm-line"));
        const rawCode =
          lines.length > 0
            ? lines.map((l) => l.textContent ?? "").join("\\n")
            : el.textContent ?? "";
        const lang = el.getAttribute("data-language") ?? readCodeBlockHeaderLang(el);
        return "\\n\`\`\`" + lang + "\\n" + rawCode.replace(/\\n$/, "") + "\\n\`\`\`\\n";
      }
      if (tag === "code") {
        const rawCode = el.textContent ?? "";
        if (rawCode.includes("\\n")) {
          const langMatch = el.className?.match?.(/language-([a-zA-Z0-9_+-]+)/);
          const lang = langMatch?.[1] ?? "";
          return "\\n\`\`\`" + lang + "\\n" + rawCode.replace(/\\n$/, "") + "\\n\`\`\`\\n";
        }
        return "\`" + rawCode + "\`";
      }
      if (tag === "br") return "\\n";
      if (tag === "hr") return "\\n---\\n";
      if (tag === "table") {
        const rows = Array.from(el.querySelectorAll("tr"));
        if (rows.length === 0) return "";
        const matrix = rows
          .map((tr) =>
            Array.from(tr.querySelectorAll("th, td")).map((cell) => {
              let cellText = "";
              for (const ch of cell.childNodes) cellText += serializeNode(ch);
              return cellText.replace(/\\s+/g, " ").trim().split("|").join("\\\\|");
            }),
          )
          .filter((r) => r.length > 0);
        if (matrix.length === 0) return "";
        const colCount = Math.max(...matrix.map((r) => r.length));
        const padRow = (r) => {
          const padded = r.slice();
          while (padded.length < colCount) padded.push("");
          return "| " + padded.join(" | ") + " |";
        };
        const out = [padRow(matrix[0]), "| " + Array(colCount).fill("---").join(" | ") + " |"];
        for (let i = 1; i < matrix.length; i += 1) {
          const row = matrix[i];
          if (i === matrix.length - 1 && row.every((cell) => !cell)) continue;
          if (i === matrix.length - 1 && row.some((cell) => !cell)) {
            out.push("| " + row.filter((cell) => Boolean(cell)).join(" | "));
          } else {
            out.push(padRow(row));
          }
        }
        return "\\n" + out.join("\\n") + "\\n\\n";
      }
      if (el.getAttribute && el.getAttribute("data-d-direction") === "row") {
        const items = [];
        for (const child of el.childNodes) {
          const part = serializeNode(child).replace(/\\s+/g, " ").trim();
          if (part) items.push(part);
        }
        return items.length > 0 ? items.join(" ") + "\\n" : "";
      }
      let inner = "";
      for (const child of el.childNodes) {
        inner += serializeNode(child);
      }
      const hMatch = /^h([1-6])$/.exec(tag);
      if (hMatch) {
        const clean = inner
          .replace(/^\\*\\*([\\s\\S]*)\\*\\*$/, "$1")
          .replace(/\\s+/g, " ")
          .trim();
        return clean ? "\\n" + "#".repeat(Number(hMatch[1])) + " " + clean + "\\n\\n" : "";
      }
      if (tag === "strong" || tag === "b") {
        const clean = inner.trim();
        return clean ? "**" + clean + "**" : inner;
      }
      if (tag === "em" || tag === "i") {
        const clean = inner.trim();
        return clean ? "*" + clean + "*" : inner;
      }
      if (tag === "a") {
        const href = (el.getAttribute("href") || "").trim();
        const clean = inner.trim();
        if (
          clean &&
          (href.startsWith("http://") || href.startsWith("https://") || href.startsWith("file://")) &&
          clean !== href
        ) {
          return "[" + clean + "](" + href + ")";
        }
        return inner;
      }
      if (tag === "li") {
        const parentTag = (el.parentElement?.tagName || "").toLowerCase();
        let prefix = "- ";
        if (parentTag === "ol") {
          const siblings = Array.from(el.parentElement.children).filter(
            (c) => (c.tagName || "").toLowerCase() === "li",
          );
          const idx = siblings.indexOf(el);
          prefix = (idx >= 0 ? idx + 1 : 1) + ". ";
        }
        return prefix + inner.replace(/^\\n+/, "").trimEnd() + "\\n";
      }
      if (tag === "p" || tag === "div" || tag === "blockquote" || tag === "tr") {
        return inner + "\\n";
      }
      return inner;
    };

    const parts = allRoots
      .map((mdRoot) => serializeNode(mdRoot).replace(/\\n{3,}/g, "\\n\\n").trim())
      .filter(Boolean);
    const raw = parts.join("\\n\\n").replace(/\\n{3,}/g, "\\n\\n").trim();

    const lastAnswerRoot = allRoots[allRoots.length - 1];
    const hasFooterButton = Array.from(root.querySelectorAll(cfg.completionSelector)).some((btn) => {
      if (!isRendered(btn)) return false;
      if (
        btn.closest(
          '[data-user-message-bubble], [data-conversation-role="user"], [data-message-author-role="user"]',
        )
      ) {
        return false;
      }
      if (btn.closest && btn.closest("pre, code, .cm-content")) {
        return false;
      }
      if (
        lastAnswerRoot &&
        typeof lastAnswerRoot.contains === "function" &&
        lastAnswerRoot.contains(btn)
      ) {
        return false;
      }
      if (lastAnswerRoot && typeof lastAnswerRoot.compareDocumentPosition === "function") {
        return Boolean(lastAnswerRoot.compareDocumentPosition(btn) & 4);
      }
      return true;
    });
    const talvtComplete =
      raw.length > 0 &&
      Boolean(root.querySelector('[data-talvt-turn-state="complete"]')) &&
      !root.querySelector('[data-talvt-turn-state="in_progress"]');
    const hasCompletionControl = hasFooterButton || talvtComplete;

    return {
      hasAssistantTurn: true,
      text: raw,
      statusText,
      hasCompletionControl,
    };
  })(${JSON.stringify(args)})`;
}

async function extractLatestAssistantState(
  page: Page,
  previousAssistantCount: number,
  knownAssistantIds: ReadonlyArray<string> = [],
): Promise<{
  hasAssistantTurn: boolean;
  text: string;
  statusText: string;
  hasCompletionControl: boolean;
}> {
  const script = buildExtractLatestAssistantStateScript(previousAssistantCount, knownAssistantIds);
  return await (
    page.evaluate(script) as Promise<{
      hasAssistantTurn: boolean;
      text: string;
      statusText: string;
      hasCompletionControl: boolean;
    }>
  ).catch(() => ({
    hasAssistantTurn: false,
    text: "",
    statusText: "",
    hasCompletionControl: false,
  }));
}

export async function fetchLatestServerAssistantMarkdown(
  page: Page,
  conversationUrl: string,
): Promise<{
  readonly id: string;
  readonly markdown: string | null;
  readonly isComplete: boolean;
  readonly rateLimited?: boolean;
} | null> {
  if (!conversationUrl || !conversationUrl.startsWith(CHATGPT_ORIGIN)) return null;
  const convMatch = /\/c\/([a-f0-9-]{8,})/i.exec(conversationUrl);
  if (!convMatch?.[1]) return null;
  const convId = convMatch[1];

  const payload = await (
    page.evaluate(
      `((id) => (async () => {
        try {
          const sess = await fetch("/api/auth/session", { credentials: "include" }).then((r) => r.json()).catch(() => null);
          const token = sess && typeof sess.accessToken === "string" ? sess.accessToken : "";
          if (!token) return null;
          const res = await fetch("/backend-api/conversation/" + encodeURIComponent(id), {
            credentials: "include",
            headers: { authorization: "Bearer " + token },
          });
          if (res.status === 429) return { rateLimited: true };
          if (!res.ok) return null;
          const conv = await res.json();
          const mapping = conv && typeof conv.mapping === "object" ? conv.mapping : null;
          if (!mapping) return null;
          let nodeId = conv.current_node;
          const seen = new Set();
          let chosen = null;
          while (nodeId && mapping[nodeId] && !seen.has(nodeId)) {
            seen.add(nodeId);
            const node = mapping[nodeId];
            const msg = node && node.message;
            if (
              msg &&
              msg.author &&
              msg.author.role === "assistant" &&
              !(msg.metadata && (msg.metadata.is_thinking_preamble_message || msg.metadata.is_visually_hidden_from_conversation)) &&
              msg.content &&
              msg.content.content_type === "text" &&
              Array.isArray(msg.content.parts)
            ) {
              const joined = msg.content.parts.filter((p) => typeof p === "string").join("\\n").trim();
              if (joined) {
                chosen = msg;
                break;
              }
            }
            nodeId = node.parent;
          }
          if (!chosen) {
            const allMsgs = Object.values(mapping)
              .map((n) => n && n.message)
              .filter(
                (m) =>
                  m &&
                  m.author &&
                  m.author.role === "assistant" &&
                  !(m.metadata && (m.metadata.is_thinking_preamble_message || m.metadata.is_visually_hidden_from_conversation)) &&
                  m.content &&
                  m.content.content_type === "text" &&
                  Array.isArray(m.content.parts),
              );
            allMsgs.sort((a, b) => Number(b.create_time || 0) - Number(a.create_time || 0));
            for (const m of allMsgs) {
              const joined = m.content.parts.filter((p) => typeof p === "string").join("\\n").trim();
              if (joined) {
                chosen = m;
                break;
              }
            }
          }
          if (!chosen) return null;
          const rawText = chosen.content.parts.filter((p) => typeof p === "string").join("\\n").trim();
          return {
            id: String(chosen.id || ""),
            rawText,
            isComplete: chosen.status === "finished_successfully",
          };
        } catch {
          return null;
        }
      })())(${JSON.stringify(convId)})`,
    ) as Promise<{
      id?: string;
      rawText?: string;
      isComplete?: boolean;
      rateLimited?: boolean;
    } | null>
  ).catch(() => null);

  if (!payload) return null;
  if (payload.rateLimited) {
    return { id: "", markdown: null, isComplete: false, rateLimited: true };
  }
  if (!payload.id || typeof payload.rawText !== "string") return null;
  const cleaned = payload.rawText.replace(/<\/?escape>/gi, "").trim();
  const hasDil = hasDilMarkup(cleaned);
  return {
    id: payload.id,
    markdown: hasDil ? stripDilMarkupToMarkdown(cleaned) : cleaned,
    isComplete: Boolean(payload.isComplete),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
