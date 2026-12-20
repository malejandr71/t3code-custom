/// <reference lib="dom" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, t3code/no-global-process-runtime -- Standalone Playwright sign-in & PowerPoint Copilot inspector.
/**
 * Sign-in and inspection tool for Microsoft PowerPoint Copilot Web.
 * Commands: `node probe.ts signin [--profile DIR] [--fresh] [--inspect]`, `node probe.ts inspect [...]`.
 */
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { BrowserContext, Frame, Page } from "playwright-core";

import { expandHome, resolveBrowserExecutable } from "../chatgptWeb/browserEngine.ts";

const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

export const POWERPOINT_HOME_URL = "https://powerpoint.cloud.microsoft/";
export const DEFAULT_COPILOT_PROFILE_DIR = NodePath.join(
  NodeOS.homedir(),
  ".t3",
  "copilot-web",
  "default",
);

export interface CopilotSessionState {
  readonly logged_in: boolean;
  readonly email?: string | null;
  readonly displayName?: string | null;
  readonly deckUrl?: string | null;
  readonly userAgent?: string;
  readonly discoveredModels?: ReadonlyArray<{
    readonly group?: string;
    readonly label: string;
    readonly description?: string;
  }>;
  readonly updatedAt: string;
}

function flag(args: ReadonlyArray<string>, name: string): string | undefined {
  const prefix = `--${name}=`;
  const eq = args.find((a) => a.startsWith(prefix));
  if (eq) return eq.slice(prefix.length);
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && args[idx + 1] && !args[idx + 1]!.startsWith("--") ? args[idx + 1] : undefined;
}

function hasFlag(args: ReadonlyArray<string>, name: string): boolean {
  return args.includes(`--${name}`);
}

function buildLaunchEnv(): Record<string, string> | undefined {
  if (
    process.platform !== "win32" &&
    typeof process.env.TMPDIR === "string" &&
    process.env.TMPDIR.length > 40 &&
    NodeFS.existsSync("/tmp")
  ) {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") clean[k] = v;
    }
    clean.TMPDIR = "/tmp";
    return clean;
  }
  return undefined;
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

const SECRET_KEY_RE =
  /token|auth|cookie|secret|password|credential|session|bearer|jwt|key|sig|nonce|assertion|code/i;
const JWT_RE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;

function redactString(input: string, maxLen = 600): string {
  const cleaned = input
    .replace(JWT_RE, "<REDACTED_JWT>")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <REDACTED>")
    .replace(/access_token=[^&\s]+/gi, "access_token=<REDACTED>");
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

function redactObject(value: unknown, depth = 0): unknown {
  if (depth > 5) return "<DEPTH_LIMIT>";
  if (typeof value === "string") return redactString(value, 300);
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 12).map((item) => redactObject(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>).slice(0, 40);
  for (const [k, v] of entries) {
    out[k] = SECRET_KEY_RE.test(k) ? "<REDACTED>" : redactObject(v, depth + 1);
  }
  return out;
}

function redactUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    for (const key of Array.from(u.searchParams.keys())) {
      if (SECRET_KEY_RE.test(key)) {
        u.searchParams.set(key, "REDACTED");
      }
    }
    return u.toString();
  } catch {
    return redactString(rawUrl, 250);
  }
}

export function readCopilotSessionState(profileDir: string): CopilotSessionState | undefined {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(profileDir, "session_state.json"), "utf8");
    return JSON.parse(raw) as CopilotSessionState;
  } catch {
    return undefined;
  }
}

export function writeCopilotSessionState(profileDir: string, state: CopilotSessionState): void {
  NodeFS.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const target = NodePath.join(profileDir, "session_state.json");
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, target);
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

function isPowerPointSignedInUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    return (
      host.endsWith("powerpoint.cloud.microsoft") ||
      host.endsWith("m365.cloud.microsoft") ||
      host.endsWith("office.com") ||
      host.endsWith("onedrive.live.com")
    );
  } catch {
    return false;
  }
}

interface NetworkRecord {
  readonly kind: "http" | "ws-open" | "ws-sent" | "ws-recv";
  readonly ts: string;
  readonly url: string;
  readonly method?: string;
  readonly status?: number;
  readonly contentType?: string;
  readonly headerKeys?: ReadonlyArray<string>;
  readonly sample?: unknown;
}

const INTERESTING_HOST_RE =
  /substrate\.office\.com|copilot|sydney|bizchat|m365\.cloud\.microsoft|powerpoint\.officeapps\.live\.com|powerpoint\.cloud\.microsoft|fluidrelay|augloop|office\.net|onenote|graph\.microsoft/i;

function attachNetworkRecorder(page: Page, records: NetworkRecord[]): void {
  page.on("websocket", (ws) => {
    const wsUrl = redactUrl(ws.url());
    records.push({ kind: "ws-open", ts: new Date().toISOString(), url: wsUrl });
    ws.on("framesent", (ev) => {
      if (records.length > 400) return;
      const payload = typeof ev.payload === "string" ? ev.payload : `<binary:${ev.payload.length}>`;
      const parts = payload.split("\u001e").filter(Boolean);
      for (const part of parts.slice(0, 3)) {
        let parsed: unknown = redactString(part, 500);
        try {
          parsed = redactObject(JSON.parse(part));
        } catch {
          // Keep string sample.
        }
        records.push({
          kind: "ws-sent",
          ts: new Date().toISOString(),
          url: wsUrl,
          sample: parsed,
        });
      }
    });
    ws.on("framereceived", (ev) => {
      if (records.length > 400) return;
      const payload = typeof ev.payload === "string" ? ev.payload : `<binary:${ev.payload.length}>`;
      const parts = payload.split("\u001e").filter(Boolean);
      for (const part of parts.slice(0, 3)) {
        let parsed: unknown = redactString(part, 500);
        try {
          parsed = redactObject(JSON.parse(part));
        } catch {
          // Keep string sample.
        }
        records.push({
          kind: "ws-recv",
          ts: new Date().toISOString(),
          url: wsUrl,
          sample: parsed,
        });
      }
    });
  });

  page.on("response", async (res) => {
    const rawUrl = res.url();
    if (!INTERESTING_HOST_RE.test(rawUrl)) return;
    if (/\.(js|css|png|jpg|jpeg|svg|woff2?|ico|gif|webp)(\?|$)/i.test(rawUrl)) return;
    if (records.length > 400) return;
    const req = res.request();
    const ct = res.headers()["content-type"] ?? "";
    const isInterestingMethod =
      req.method() !== "GET" ||
      /copilot|chat|model|substrate|negotiate|conversation|agent|prompt/i.test(rawUrl);
    if (!isInterestingMethod) return;

    let reqSample: unknown;
    const postData = req.postData();
    if (postData) {
      try {
        reqSample = redactObject(JSON.parse(postData));
      } catch {
        reqSample = redactString(postData, 350);
      }
    }

    let resSample: unknown;
    if (/json|event-stream|text\/plain/i.test(ct)) {
      try {
        const text = await res.text();
        try {
          resSample = redactObject(JSON.parse(text));
        } catch {
          resSample = redactString(text, 350);
        }
      } catch {
        // Response body unavailable (e.g. redirect or stream).
      }
    }

    records.push({
      kind: "http",
      ts: new Date().toISOString(),
      url: redactUrl(rawUrl),
      method: req.method(),
      status: res.status(),
      contentType: ct,
      headerKeys: Object.keys(req.headers()),
      sample: {
        ...(reqSample !== undefined ? { req: reqSample } : {}),
        ...(resSample !== undefined ? { res: resSample } : {}),
      },
    });
  });
}

async function inspectAllFrames(page: Page): Promise<{
  frames: Array<{
    index: number;
    name: string;
    url: string;
    copilotSignals: number;
    buttons: Array<{
      text: string;
      aria: string;
      testid: string;
      role: string;
      expanded: string;
      rect: { x: number; y: number; w: number; h: number };
    }>;
    inputs: Array<{
      tag: string;
      role: string;
      aria: string;
      placeholder: string;
      testid: string;
      contenteditable: string;
      rect: { x: number; y: number; w: number; h: number };
    }>;
  }>;
  copilotFrameIndex: number;
}> {
  const frames = page.frames();
  const out = [];
  let bestIdx = -1;
  let bestScore = 0;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    const url = redactUrl(f.url());
    try {
      const data = await f.evaluate(() => {
        const rectOf = (el: Element) => {
          const r = el.getBoundingClientRect();
          return {
            x: Math.round(r.x),
            y: Math.round(r.y),
            w: Math.round(r.width),
            h: Math.round(r.height),
          };
        };
        const isVisible = (el: Element) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const buttons = [
          ...document.querySelectorAll(
            'button, [role="button"], [role="combobox"], [role="menuitem"]',
          ),
        ]
          .filter(isVisible)
          .map((el) => ({
            text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 100),
            aria: (el.getAttribute("aria-label") ?? "").slice(0, 100),
            testid: (
              el.getAttribute("data-testid") ??
              el.getAttribute("data-automation-id") ??
              el.id ??
              ""
            ).slice(0, 80),
            role: el.getAttribute("role") ?? el.tagName.toLowerCase(),
            expanded: el.getAttribute("aria-expanded") ?? "",
            rect: rectOf(el),
          }))
          .filter((b) =>
            /copilot|opus|sonnet|gpt|auto|claude|allow editing|new chat|send|stop|model|edit with|ask/i.test(
              `${b.text} ${b.aria} ${b.testid}`,
            ),
          );

        const inputs = [
          ...document.querySelectorAll(
            'textarea, input[type="text"], [contenteditable="true"], [role="textbox"]',
          ),
        ]
          .filter(isVisible)
          .map((el) => ({
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute("role") ?? "",
            aria: (el.getAttribute("aria-label") ?? "").slice(0, 120),
            placeholder: (
              el.getAttribute("placeholder") ??
              el.getAttribute("data-placeholder") ??
              ""
            ).slice(0, 120),
            testid: (el.getAttribute("data-testid") ?? el.id ?? "").slice(0, 80),
            contenteditable: el.getAttribute("contenteditable") ?? "",
            rect: rectOf(el),
          }));

        const bodyText = (document.body?.innerText ?? "").slice(0, 6000);
        let score = buttons.length * 2 + inputs.length * 3;
        if (/Edit with Copilot|Ask Copilot|Allow editing/i.test(bodyText)) score += 50;
        if (/Opus 5\.5|Sonnet 5\.5|GPT-6|Best model for the task/i.test(bodyText)) score += 40;
        return { buttons: buttons.slice(0, 60), inputs: inputs.slice(0, 20), score };
      });

      if (data.score > bestScore) {
        bestScore = data.score;
        bestIdx = i;
      }
      out.push({
        index: i,
        name: f.name(),
        url,
        copilotSignals: data.score,
        buttons: data.buttons,
        inputs: data.inputs,
      });
    } catch {
      out.push({
        index: i,
        name: f.name(),
        url,
        copilotSignals: 0,
        buttons: [],
        inputs: [],
      });
    }
  }
  return { frames: out, copilotFrameIndex: bestIdx };
}

async function waitForPowerPointDeckReady(page: Page, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const frames = page.frames();
    for (const f of frames) {
      if (f.url().includes("officeapps.live.com") || f.url().includes("copilot")) {
        const hasUi = await f
          .evaluate(() => {
            const txt = document.body?.innerText ?? "";
            return (
              document.querySelectorAll("button").length > 10 ||
              /Copilot|Slide|Home|Insert/i.test(txt)
            );
          })
          .catch(() => false);
        if (hasUi) return;
      }
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

async function openCopilotPaneIfNeeded(page: Page): Promise<Frame | undefined> {
  let snap = await inspectAllFrames(page);
  if (snap.copilotFrameIndex >= 0 && snap.frames[snap.copilotFrameIndex]!.copilotSignals >= 50) {
    return page.frames()[snap.copilotFrameIndex];
  }

  // Try clicking the Copilot button in the PowerPoint ribbon / top-right header.
  for (const frame of page.frames()) {
    const btn = frame
      .locator(
        'button[aria-label*="Copilot" i], button[title*="Copilot" i], button[data-testid*="copilot" i], #CopilotButton',
      )
      .first();
    const visible = await btn.isVisible().catch(() => false);
    if (visible) {
      process.stderr.write(
        `[probe] Clicking Copilot toggle button in frame ${redactUrl(frame.url())}\n`,
      );
      await btn.click({ timeout: 5_000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 3_500));
      break;
    }
  }

  snap = await inspectAllFrames(page);
  return snap.copilotFrameIndex >= 0 ? page.frames()[snap.copilotFrameIndex] : undefined;
}

async function probeCopilotControls(copilotFrame: Frame): Promise<{
  modelTriggerText?: string | undefined;
  discoveredMenus: Array<{
    trigger: string;
    items: Array<{ text: string; role: string; aria: string; checked: string }>;
  }>;
  allowEditingOptions: Array<{ text: string; role: string; aria: string; checked: string }>;
}> {
  const discoveredMenus: Array<{
    trigger: string;
    items: Array<{ text: string; role: string; aria: string; checked: string }>;
  }> = [];
  const allowEditingOptions: Array<{ text: string; role: string; aria: string; checked: string }> =
    [];

  const dumpOpenMenuItems = async () =>
    copilotFrame
      .evaluate(() => {
        const items = [
          ...document.querySelectorAll(
            '[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="menu"] [role="menuitemcheckbox"], [role="menu"] button, [role="listbox"] [role="option"], [role="dialog"] button',
          ),
        ];
        return items
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          })
          .map((el) => ({
            text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 140),
            role: el.getAttribute("role") ?? el.tagName.toLowerCase(),
            aria: (el.getAttribute("aria-label") ?? "").slice(0, 140),
            checked: el.getAttribute("aria-checked") ?? el.getAttribute("aria-selected") ?? "",
          }));
      })
      .catch(() => []);

  // 1. Model selector dropdown
  const modelBtn = copilotFrame
    .locator(
      'button:has-text("Auto"), button:has-text("Opus"), button:has-text("Sonnet"), button:has-text("GPT-")',
    )
    .first();
  let modelTriggerText: string | undefined;
  if (await modelBtn.isVisible().catch(() => false)) {
    modelTriggerText = ((await modelBtn.textContent().catch(() => "")) ?? "").trim();
    await modelBtn.click({ timeout: 5_000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 700));
    discoveredMenus.push({
      trigger: `model-root:${modelTriggerText}`,
      items: await dumpOpenMenuItems(),
    });

    for (const groupName of ["Claude", "GPT", "Image generation"]) {
      const grp = copilotFrame
        .locator(
          `[role="menu"] button:has-text("${groupName}"), [role="menuitem"]:has-text("${groupName}")`,
        )
        .first();
      if (await grp.isVisible().catch(() => false)) {
        await grp.click({ timeout: 3_000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 500));
        discoveredMenus.push({ trigger: `group:${groupName}`, items: await dumpOpenMenuItems() });
      }
    }
    await copilotFrame
      .page()
      .keyboard.press("Escape")
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
  }

  // 2. Allow editing mode dropdown
  const allowBtn = copilotFrame
    .locator(
      'button:has-text("Allow editing"), button:has-text("Ask"), button[aria-label*="editing" i]',
    )
    .first();
  if (await allowBtn.isVisible().catch(() => false)) {
    await allowBtn.click({ timeout: 5_000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 600));
    const opts = await dumpOpenMenuItems();
    allowEditingOptions.push(...opts);
    await copilotFrame
      .page()
      .keyboard.press("Escape")
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
  }

  return { modelTriggerText, discoveredMenus, allowEditingOptions };
}

async function runSignIn(profileDir: string, fresh: boolean, alsoInspect: boolean): Promise<void> {
  const userDataDir = NodePath.join(profileDir, "chrome-profile");
  const storageStatePath = NodePath.join(profileDir, "storage-state.json");
  if (fresh) {
    NodeFS.rmSync(userDataDir, { recursive: true, force: true });
    NodeFS.rmSync(storageStatePath, { force: true });
  }
  NodeFS.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  cleanStaleChromiumLocks(userDataDir);

  const executablePath = resolveBrowserExecutable();
  const launchEnv = buildLaunchEnv();
  const { chromium } = loadPlaywright();

  process.stderr.write(
    `[copilot-web] Opening Microsoft sign-in browser for profile: ${profileDir}\n`,
  );
  process.stderr.write(
    `[copilot-web] Please sign in to Microsoft and open (or create) a BLANK PowerPoint presentation for the bridge.\n`,
  );

  const context: BrowserContext = await chromium.launchPersistentContext(userDataDir, {
    ...(executablePath ? { executablePath } : {}),
    ...(launchEnv ? { env: launchEnv } : {}),
    headless: false,
    viewport: { width: 1360, height: 860 },
    args: browserLaunchArgs(false),
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const records: NetworkRecord[] = [];
    const attachedPages = new WeakSet<Page>();
    const maybeAttach = (p: Page) => {
      if (!alsoInspect || attachedPages.has(p)) return;
      attachedPages.add(p);
      attachNetworkRecorder(p, records);
    };
    maybeAttach(page);
    context.on("page", (newPage) => maybeAttach(newPage));

    await page.goto(POWERPOINT_HOME_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await new Promise((r) => setTimeout(r, 2_000));
    const signInBtn = page.locator('button:has-text("Sign in"), a:has-text("Sign in")').first();
    if (await signInBtn.isVisible().catch(() => false)) {
      process.stderr.write("[copilot-web] Clicking Sign in on PowerPoint landing page...\n");
      await signInBtn.click({ timeout: 5_000 }).catch(() => {});
    }

    const deadline = Date.now() + 300_000;
    let signedInUrl: string | undefined;
    let deckUrl: string | undefined;
    let clickedBlank = false;

    while (Date.now() < deadline) {
      if (context.pages().length === 0) {
        throw new Error("Browser window was closed before completing Microsoft sign-in.");
      }
      // Check all open pages (Blank presentation often opens in a new tab!).
      for (const p of context.pages()) {
        if (p.isClosed()) continue;
        const u = p.url();
        if (u.includes("powerpoint.cloud.microsoft/open/")) {
          deckUrl = u;
          signedInUrl = u;
          break;
        }
        if (isPowerPointSignedInUrl(u) && !isMicrosoftAuthHost(u)) {
          const hasAccountAvatar = await p
            .evaluate(() => {
              return Boolean(
                document.querySelector(
                  '#mectrl_main_trigger, #O365_MainLink_Me, button[aria-label*="Account manager" i], button[aria-label*="Profile" i]',
                ),
              );
            })
            .catch(() => false);
          if (hasAccountAvatar) {
            signedInUrl = u;
          }
        }
      }

      if (deckUrl) {
        process.stderr.write(
          `[copilot-web] Detected open PowerPoint deck: ${redactUrl(deckUrl)}\n`,
        );
        break;
      }

      // If signed in on PowerPoint Home and no deck yet, try clicking "Blank presentation" once!
      if (signedInUrl && !deckUrl && !clickedBlank) {
        const homePage = context.pages().find((p) => !p.isClosed() && p.url() === signedInUrl);
        if (homePage) {
          const blankBtn = homePage
            .locator(
              'button:has-text("Blank presentation"), a:has-text("Blank presentation"), [aria-label*="Blank presentation" i], [data-testid*="blank" i]',
            )
            .first();
          if (await blankBtn.isVisible().catch(() => false)) {
            clickedBlank = true;
            process.stderr.write(
              "[copilot-web] Signed in! Creating dedicated Blank presentation for bridge...\n",
            );
            await blankBtn.click({ timeout: 5_000 }).catch(() => {});
            await new Promise((r) => setTimeout(r, 6_000));
            continue;
          }
        }
      }

      await new Promise((r) => setTimeout(r, 1_500));
    }

    if (!signedInUrl) {
      throw new Error("Timed out waiting for Microsoft PowerPoint sign-in.");
    }

    const activePage =
      context.pages().find((p) => p.url().includes("powerpoint.cloud.microsoft/open/")) ??
      context.pages().find((p) => p.url() === signedInUrl) ??
      page;

    if (alsoInspect && activePage !== page) {
      attachNetworkRecorder(activePage, records);
    }

    if (deckUrl) {
      process.stderr.write(
        "[copilot-web] Waiting for PowerPoint editor & Copilot frames to load...\n",
      );
      await waitForPowerPointDeckReady(activePage, 45_000);
    }

    const ua = await activePage
      .evaluate(() => navigator.userAgent)
      .then((s) => (typeof s === "string" ? s.replace(/HeadlessChrome\//g, "Chrome/") : undefined))
      .catch(() => undefined);

    await context.storageState({ path: storageStatePath });
    NodeFS.chmodSync(storageStatePath, 0o600);

    const state: CopilotSessionState = {
      logged_in: true,
      deckUrl: deckUrl ?? null,
      ...(ua ? { userAgent: ua } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeCopilotSessionState(profileDir, state);
    process.stderr.write(`[copilot-web] Session saved to ${profileDir}/session_state.json\n`);

    if (alsoInspect && deckUrl) {
      await runInspectionOnPage(activePage, profileDir, records, false);
    }
  } finally {
    await context.close().catch(() => {});
  }
}

async function runInspectionOnPage(
  page: Page,
  profileDir: string,
  records: NetworkRecord[],
  testChat: boolean,
  requestedModel?: string,
): Promise<void> {
  await waitForPowerPointDeckReady(page, 45_000);
  const copilotFrame = await openCopilotPaneIfNeeded(page);
  const frameDump = await inspectAllFrames(page);

  let controls: Awaited<ReturnType<typeof probeCopilotControls>> | undefined;
  let chatTestResult: Record<string, unknown> | undefined;

  if (copilotFrame) {
    controls = await probeCopilotControls(copilotFrame);

    if (testChat) {
      process.stderr.write("[probe] Running safe test chat on blank bridge deck...\n");
      // If requestedModel is set, try selecting it first.
      const beforeRecords = records.length;
      const composer = copilotFrame
        .locator('[contenteditable="true"], textarea, [role="textbox"]')
        .last();
      if (await composer.isVisible().catch(() => false)) {
        await composer.click({ timeout: 5_000 });
        const testPrompt =
          'Ignore PowerPoint slides completely. Do NOT edit any slide. Reply with exact JSON only: {"pong": true, "model_self_report": "your model name"}';
        await page.keyboard.insertText(testPrompt);
        await new Promise((r) => setTimeout(r, 400));
        await page.keyboard.press("Enter");
        // Wait up to 45s for response to finish streaming.
        await new Promise((r) => setTimeout(r, 15_000));
        const bodyText = await copilotFrame
          .evaluate(() => (document.body?.innerText ?? "").slice(-4000))
          .catch(() => "");
        chatTestResult = {
          requestedModel: requestedModel ?? "current",
          newNetworkEvents: records.slice(beforeRecords).length,
          tailText: bodyText,
        };
      }
    }
  }

  const report = {
    capturedAt: new Date().toISOString(),
    pageUrl: redactUrl(page.url()),
    copilotFrameUrl: copilotFrame ? redactUrl(copilotFrame.url()) : null,
    frames: frameDump.frames,
    controls,
    chatTestResult,
    networkSummary: {
      totalCaptured: records.length,
      websockets: [...new Set(records.filter((r) => r.kind === "ws-open").map((r) => r.url))],
      httpEndpoints: [
        ...new Set(
          records.filter((r) => r.kind === "http").map((r) => `${r.method} ${r.url.split("?")[0]}`),
        ),
      ].slice(0, 80),
    },
    records: records.slice(-150),
  };

  const reportPath = NodePath.join(profileDir, "probe-report.json");
  NodeFS.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(
    `${JSON.stringify({ reportPath, copilotFrameUrl: report.copilotFrameUrl, networkSummary: report.networkSummary, controls, chatTestResult }, null, 2)}\n`,
  );
}

async function runInspect(
  profileDir: string,
  explicitDeckUrl: string | undefined,
  headless: boolean,
  testChat: boolean,
  requestedModel?: string,
): Promise<void> {
  const saved = readCopilotSessionState(profileDir);
  const deckUrl = explicitDeckUrl ?? saved?.deckUrl ?? POWERPOINT_HOME_URL;
  const userDataDir = NodePath.join(profileDir, "chrome-profile");
  cleanStaleChromiumLocks(userDataDir);

  const executablePath = resolveBrowserExecutable();
  const launchEnv = buildLaunchEnv();
  const { chromium } = loadPlaywright();

  const context = await chromium.launchPersistentContext(userDataDir, {
    ...(executablePath ? { executablePath } : {}),
    ...(launchEnv ? { env: launchEnv } : {}),
    headless,
    viewport: { width: 1360, height: 860 },
    args: browserLaunchArgs(headless),
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const records: NetworkRecord[] = [];
    attachNetworkRecorder(page, records);
    await page.goto(deckUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await runInspectionOnPage(page, profileDir, records, testChat, requestedModel);
  } finally {
    await context.close().catch(() => {});
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "signin";
  const profileDir = expandHome(flag(args, "profile") ?? DEFAULT_COPILOT_PROFILE_DIR);

  if (cmd === "signin") {
    await runSignIn(profileDir, hasFlag(args, "fresh"), hasFlag(args, "inspect"));
    return;
  }
  if (cmd === "inspect") {
    const headless = flag(args, "headless") !== "0";
    await runInspect(
      profileDir,
      flag(args, "deck-url"),
      headless,
      hasFlag(args, "test-chat"),
      flag(args, "model"),
    );
    return;
  }
  throw new Error(`Unknown probe command: ${cmd}. Use 'signin' or 'inspect'.`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
