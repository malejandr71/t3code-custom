// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/extends-native-error, t3code/no-global-process-runtime -- Direct SignalR ChatHub + OAuth2 + UploadFile engine for Microsoft 365 Copilot Chat (zero Chromium at runtime).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import type { BrowserContext } from "playwright-core";
import { Agent as UndiciAgent, WebSocket as UndiciWebSocket, ping as undiciPing } from "undici";

import { expandHome, resolveBrowserExecutable } from "../chatgptWeb/browserEngine.ts";
import {
  CopilotAuthRequiredError,
  CopilotRefusedError,
  CopilotTransientError,
  CopilotTurnCancelledError,
  readCopilotSessionState,
  sanitizeUpstreamErrorCode,
  type CopilotOfficeMutationInfo,
  type CopilotSendTurnOptions,
  type CopilotSendTurnResult,
  type CopilotTurnImage,
} from "./browserEngine.ts";
import {
  attachResilientMicrosoftBootstrapRoute,
  decodeJwtExpiryMs,
  navigatePageWithRetries,
  type DirectAugLoopSocketLike,
} from "./directAugLoopEngine.ts";
import { M365_COPILOT_CHAT_URL } from "./m365ChatEngine.ts";
import type { CopilotWebModelSpec } from "./modelCatalog.ts";
import {
  acquireM365SydneyTokenViaCookies,
  DEFAULT_MSA_REFRESH_TOKEN_TTL_MS,
  hasStorageStateCookies,
} from "./oauthCookieAuth.ts";

const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const M365_ORIGIN = "https://copilot.cloud.microsoft";
const M365_BROKER_CLIENT_ID = "c0ab8ce9-e9a0-42e7-b064-33d422df41f1";
const M365_BRK_CLIENT_ID = "4765445b-32c6-49b0-83e6-1d93765276ca";
const M365_BRK_REDIRECT_URI = "https://copilot.cloud.microsoft/spalanding";
const M365_REDIRECT_URI = "brk-multihub://outlook.office.com";
const M365_SYDNEY_SCOPE =
  "https://substrate.office.com/sydney/v2/.default openid profile offline_access";
const M365_UPLOAD_URL = "https://substrate.office.com/m365Copilot/UploadFile";
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

const SIGNALR_SEP = "\u001e";
const TOKEN_REFRESH_LEAD_MS = 10 * 60_000;
const PROACTIVE_ACCESS_REFRESH_LEAD_MS = 90 * 60_000;
const PROACTIVE_REFRESH_TOKEN_LEAD_MS = 6 * 3_600_000;
const M365_WS_KEEPALIVE_MS = 15_000;
const M365_TURN_IDLE_TIMEOUT_MS = 240_000;
const M365_TURN_MAX_MS = 20 * 60_000;

const M365_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
};

const IGNORED_MESSAGE_TYPES = new Set([
  "NetworkInfo",
  "Progress",
  "ReferencesListComplete",
  "HintInvocation",
  "InternalSearchQuery",
  "InternalSearchResult",
  "RenderCardRequest",
  "ActionRequest",
  "Disengaged",
  "Loader",
]);

/** Clean optionsSets without cross-chat memory read/write so separate T3 threads stay isolated. */
const CLEAN_M365_OPTIONS_SETS: ReadonlyArray<string> = [
  "enable_msa_user",
  "cwcgptv",
  "flux_v3_gptv_enable_upload_multi_image_in_turn_wo_ch",
  "gptvnorm2048",
  "pdnascan",
  "cwc_flux_v3",
  "flux_v3_progress_messages",
  "enable_batch_token_processing",
  "enable_gg_gpt",
  "rich_responses",
];

/** Read-only optionsSets omitting rich interactive canvas/page cards when Office/sandbox mutation is blocked. */
const READ_ONLY_M365_OPTIONS_SETS: ReadonlyArray<string> = CLEAN_M365_OPTIONS_SETS.filter(
  (opt) => opt !== "rich_responses",
);

const ALLOWED_M365_MESSAGE_TYPES: ReadonlyArray<string> = [
  "Chat",
  "Progress",
  "Disengaged",
  "AuthError",
  "EndOfRequest",
  "Reasoning",
  "InternalThinking",
];

export interface DirectM365PersistedState {
  readonly version: 1;
  readonly userId?: string;
  readonly tenantId?: string;
  readonly chathubBasePath?: string;
  readonly anchorMailbox?: string;
  readonly oidAnchorMailbox?: string;
  readonly variants?: string;
  readonly scenario?: string;
  readonly sydneyToken?: string;
  readonly sydneyTokenExpiresAt?: number;
  readonly refreshToken?: string;
  readonly refreshTokenExpiresAt?: number;
  readonly updatedAt: string;
}

export interface DirectM365TokenResponse {
  readonly accessToken: string;
  readonly accessTokenExpiresAt: number;
  readonly refreshToken?: string;
  readonly refreshTokenExpiresAt?: number;
}

export interface DirectM365UploadedImage {
  readonly docId: string;
  readonly fileName: string;
  readonly fileType: string;
}

export interface DirectM365BootstrapResult {
  readonly userId: string;
  readonly tenantId: string;
  readonly chathubBasePath: string;
  readonly anchorMailbox?: string;
  readonly oidAnchorMailbox?: string;
  readonly variants?: string;
  readonly scenario?: string;
  readonly sydneyToken: string;
  readonly sydneyTokenExpiresAt: number;
  readonly refreshToken?: string;
  readonly refreshTokenExpiresAt?: number;
}

export interface DirectM365ChatEngineOptions {
  readonly profileDir: string;
  readonly browserPath?: string;
  readonly maxLanes?: number;
  readonly idleTimeoutMs?: number;
  readonly log?: (line: string) => void;
  /** Test seam: override SignalR WebSocket creation. */
  readonly createWebSocket?: (
    url: string,
    headers: Readonly<Record<string, string>>,
  ) => DirectAugLoopSocketLike;
  /** Test seam: override brokered OAuth2 Sydney refresh. */
  readonly refreshTokenFn?: (params: {
    readonly refreshToken: string;
    readonly tenantId: string;
    readonly oidAnchorMailbox?: string;
  }) => Promise<DirectM365TokenResponse>;
  /** Test seam: override pure-HTTP cookie PKCE Sydney token acquisition (zero Chromium). */
  readonly acquireTokenViaCookiesFn?: (params: {
    readonly tenantId?: string;
    readonly oidAnchorMailbox?: string;
  }) => Promise<DirectM365TokenResponse>;
  /** Test seam: override direct multipart UploadFile. */
  readonly uploadImageFn?: (params: {
    readonly image: CopilotTurnImage;
    readonly conversationId: string;
    readonly token: string;
    readonly anchorMailbox?: string;
    readonly scenario: string;
  }) => Promise<DirectM365UploadedImage>;
  /** Test seam: override one-time ephemeral Playwright token bootstrap. */
  readonly bootstrapFn?: (signal?: AbortSignal) => Promise<DirectM365BootstrapResult>;
}

class M365AuthExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "M365AuthExpiredError";
  }
}

interface M365LaneRuntime {
  readonly lane: number;
  epoch: number;
  conversationId: string | undefined;
  queue: Promise<void>;
}

interface SignalRMessageItem {
  author?: string;
  messageType?: string | null;
  contentType?: string | null;
  addToChainOfThought?: boolean;
  text?: string | null;
  adaptiveCards?: ReadonlyArray<unknown>;
}

const M365_OFFICE_ARTIFACT_CARD_RE =
  /\b(?:powerpoint|pptx|word\s+document|docx|copilot\s+pages?|loop\s+(?:pages?|components?)|createPresentation|createSlide|createDocument|createLoopPage|updateLoopPage|createPage)\b/i;
const M365_PPT_ARTIFACT_RE = /\b(?:powerpoint|pptx|createPresentation|createSlide)\b/i;
const M365_WORD_ARTIFACT_RE = /\b(?:word\s+document|docx|createDocument)\b/i;
const M365_LOOP_ARTIFACT_RE =
  /\b(?:copilot\s+pages?|loop\s+(?:pages?|components?)|createLoopPage|updateLoopPage|createPage)\b/i;

const M365_SANDBOX_URL_RE = /(?:sandbox:\/{1,3}mnt\/data(?:\/|\b)|file:\/\/\/mnt\/data(?:\/|\b))/i;
const M365_BARE_MNT_DATA_PATH_RE = /(?:^|[\s(`"'«»[(:])\/mnt\/data(?:\/[^\s)"'»\]]*|\b)/i;

/**
 * True when M365 response text references a cloud Code Interpreter `/mnt/data` sandbox artifact
 * (canonical `sandbox://mnt/data/...`, 3-slash `sandbox:///mnt/data/...`, `file:///mnt/data/...`,
 * or bare `/mnt/data/<file>` markdown/plain paths).
 */
export function detectM365SandboxTextArtifact(text: string, hasCloudCodeSandbox = false): boolean {
  if (!text) return false;
  if (M365_SANDBOX_URL_RE.test(text)) return true;
  if (M365_BARE_MNT_DATA_PATH_RE.test(text)) return true;
  if (hasCloudCodeSandbox && /\/mnt\/data\//i.test(text)) return true;
  return false;
}

/**
 * Inspects M365 ChatHub SignalR messages for cloud Code Interpreter sandbox execution
 * (`Progress:Code` writing isolated `/mnt/data` files) or native Office/Loop artifact cards,
 * tagging each host domain (`m365_powerpoint_artifact`, `m365_word_artifact`, `m365_loop_page`,
 * `m365_sandbox_mnt_data`) independently so permissions never cross-contaminate.
 */
export function inspectM365MessageForOfficeMutation(
  msg: SignalRMessageItem,
  detectedTools: Set<string>,
): void {
  if (msg.author !== "bot") return;
  const msgType = msg.messageType ?? "";
  const contentType = msg.contentType ?? "";
  const msgText = typeof msg.text === "string" ? msg.text : "";
  const cardJson =
    Array.isArray(msg.adaptiveCards) && msg.adaptiveCards.length > 0
      ? JSON.stringify(msg.adaptiveCards)
      : "";
  const tagHostArtifacts = (payload: string): void => {
    if (!payload) return;
    if (M365_PPT_ARTIFACT_RE.test(payload)) detectedTools.add("m365_powerpoint_artifact");
    if (M365_WORD_ARTIFACT_RE.test(payload)) detectedTools.add("m365_word_artifact");
    if (M365_LOOP_ARTIFACT_RE.test(payload)) detectedTools.add("m365_loop_page");
  };
  if (msgType === "Progress" && contentType === "Code") {
    detectedTools.add("m365_cloud_code_sandbox");
    if (/\/mnt\/data(?:\/|\b)/i.test(msgText) || M365_SANDBOX_URL_RE.test(msgText)) {
      detectedTools.add("m365_sandbox_mnt_data");
    }
  }
  if (
    M365_SANDBOX_URL_RE.test(msgText) ||
    M365_BARE_MNT_DATA_PATH_RE.test(msgText) ||
    (cardJson && (M365_SANDBOX_URL_RE.test(cardJson) || /\/mnt\/data(?:\/|\b)/i.test(cardJson)))
  ) {
    detectedTools.add("m365_sandbox_mnt_data");
  }
  if (
    (msgType === "ActionRequest" || msgType === "RenderCardRequest") &&
    ((msgText && M365_OFFICE_ARTIFACT_CARD_RE.test(msgText)) ||
      (cardJson && M365_OFFICE_ARTIFACT_CARD_RE.test(cardJson)))
  ) {
    detectedTools.add(`m365_${msgType.toLowerCase()}`);
    tagHostArtifacts(msgText);
    tagHostArtifacts(cardJson);
  }
  if (cardJson && M365_OFFICE_ARTIFACT_CARD_RE.test(cardJson)) {
    detectedTools.add("m365_office_adaptive_card");
    tagHostArtifacts(cardJson);
  }
}

export function isDisallowedM365Mutation(
  detectedTools: ReadonlySet<string>,
  opts: {
    readonly blockMutation: boolean;
    readonly allowM365Sandbox?: boolean;
    readonly allowLoopPageMutation?: boolean;
    readonly allowPowerPointMutation?: boolean;
    readonly allowWordMutation?: boolean;
  },
): boolean {
  if (!opts.blockMutation || detectedTools.size === 0) return false;
  const genericCardTags = new Set([
    "m365_actionrequest",
    "m365_rendercardrequest",
    "m365_office_adaptive_card",
  ]);
  let sawSpecificHostTag = false;
  let sawGenericCardTag = false;
  for (const tool of detectedTools) {
    if (tool === "m365_cloud_code_sandbox" || tool === "m365_sandbox_mnt_data") {
      sawSpecificHostTag = true;
      if (!opts.allowM365Sandbox) return true;
      continue;
    }
    if (tool === "m365_loop_page") {
      sawSpecificHostTag = true;
      if (!opts.allowLoopPageMutation) return true;
      continue;
    }
    if (tool === "m365_powerpoint_artifact") {
      sawSpecificHostTag = true;
      if (!opts.allowPowerPointMutation) return true;
      continue;
    }
    if (tool === "m365_word_artifact") {
      sawSpecificHostTag = true;
      if (!opts.allowWordMutation) return true;
      continue;
    }
    if (genericCardTags.has(tool)) {
      sawGenericCardTag = true;
      continue;
    }
    return true;
  }
  // A generic ActionRequest/AdaptiveCard tag is permitted ONLY when a specific host tag was parsed
  // alongside it and every parsed host tag is explicitly authorized; untagged generic cards fail closed.
  if (sawGenericCardTag && !sawSpecificHostTag) return true;
  return false;
}

interface SignalRFrame {
  type?: number;
  target?: string;
  error?: string;
  arguments?: Array<{
    cursor?: unknown;
    messages?: SignalRMessageItem[];
  }>;
  item?: {
    conversationId?: string;
    messages?: SignalRMessageItem[];
    result?: {
      value?: string;
      message?: string;
      errorCode?: string;
    };
  };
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

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  timeoutMessage: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new CopilotTurnCancelledError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new CopilotTransientError(timeoutMessage));
    }, ms);
    timer.unref();
    onAbort = () => reject(new CopilotTurnCancelledError());
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  timeoutPromise.catch(() => {});
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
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

function isTransientNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ETIMEDOUT|ECONNRESET|ENETUNREACH|EAI_AGAIN|socket hang up|EPIPE|ECONNREFUSED/i.test(msg);
}

async function postIpv4(
  urlStr: string,
  body: string | Buffer,
  headers: Readonly<Record<string, string>>,
): Promise<{ readonly status: number; readonly body: string }> {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await new Promise<{ readonly status: number; readonly body: string }>(
        (resolve, reject) => {
          const url = new URL(urlStr);
          const req = NodeHttps.request(
            {
              protocol: url.protocol,
              hostname: url.hostname,
              port: url.port || 443,
              path: `${url.pathname}${url.search}`,
              method: "POST",
              family: 4,
              timeout: 30_000,
              headers: {
                "Content-Length": buf.length,
                "Accept-Encoding": "gzip, deflate",
                ...headers,
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () => {
                const raw = Buffer.concat(chunks);
                const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
                let decoded: Buffer = raw;
                try {
                  if (enc === "gzip") decoded = NodeZlib.gunzipSync(raw);
                  else if (enc === "deflate") decoded = NodeZlib.inflateSync(raw);
                } catch {
                  decoded = raw;
                }
                resolve({ status: res.statusCode ?? 0, body: decoded.toString("utf8") });
              });
              res.on("error", reject);
            },
          );
          req.on("timeout", () => req.destroy(new Error("HTTPS request timed out (ETIMEDOUT)")));
          req.on("error", reject);
          req.write(buf);
          req.end();
        },
      );
    } catch (err) {
      lastErr = err;
      if (!isTransientNetworkError(err) || attempt === 2) throw err;
      await sleep(500 * (attempt + 1));
    }
  }
  throw lastErr;
}

export async function exchangeM365SydneyRefreshToken(params: {
  readonly refreshToken: string;
  readonly tenantId: string;
  readonly oidAnchorMailbox?: string;
  readonly userAgent?: string;
}): Promise<DirectM365TokenResponse> {
  const tenant = params.tenantId || "consumers";
  const url =
    `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token` +
    `?brk_client_id=${encodeURIComponent(M365_BRK_CLIENT_ID)}` +
    `&brk_redirect_uri=${encodeURIComponent(M365_BRK_REDIRECT_URI)}` +
    `&client_id=${encodeURIComponent(M365_BROKER_CLIENT_ID)}`;
  const form = new URLSearchParams({
    client_id: M365_BROKER_CLIENT_ID,
    redirect_uri: M365_REDIRECT_URI,
    scope: M365_SYDNEY_SCOPE,
    grant_type: "refresh_token",
    client_info: "1",
    refresh_token: params.refreshToken,
    brk_client_id: M365_BRK_CLIENT_ID,
    brk_redirect_uri: M365_BRK_REDIRECT_URI,
    ...(params.oidAnchorMailbox ? { "X-AnchorMailbox": params.oidAnchorMailbox } : {}),
  });
  const res = await postIpv4(url, form.toString(), {
    "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
    Origin: M365_ORIGIN,
    Referer: `${M365_ORIGIN}/`,
    "User-Agent": params.userAgent ?? DEFAULT_USER_AGENT,
  });
  let parsed: {
    access_token?: string;
    expires_in?: number;
    refresh_token?: string;
    refresh_token_expires_in?: number;
    error?: string;
    error_description?: string;
  };
  try {
    parsed = JSON.parse(res.body) as typeof parsed;
  } catch {
    throw new CopilotTransientError(
      `M365 Sydney token endpoint returned non-JSON HTTP ${res.status}.`,
    );
  }
  if (res.status !== 200 || !parsed.access_token) {
    const code = parsed.error ?? `http_${res.status}`;
    if (
      /invalid_grant|interaction_required|login_required|consent_required|invalid_request/i.test(
        code,
      )
    ) {
      throw new M365AuthExpiredError(`M365 Sydney refresh token expired (${code}).`);
    }
    throw new CopilotTransientError(
      `M365 Sydney OAuth refresh failed (${code}: ${(parsed.error_description ?? "").slice(0, 160)}).`,
    );
  }
  const now = Date.now();
  const accessTokenExpiresAt =
    decodeJwtExpiryMs(parsed.access_token) ?? now + Number(parsed.expires_in ?? 28_800) * 1_000;
  const refreshTokenExpiresAt = parsed.refresh_token
    ? typeof parsed.refresh_token_expires_in === "number"
      ? now + parsed.refresh_token_expires_in * 1_000
      : now + DEFAULT_MSA_REFRESH_TOKEN_TTL_MS
    : undefined;
  return {
    accessToken: parsed.access_token,
    accessTokenExpiresAt,
    ...(parsed.refresh_token ? { refreshToken: parsed.refresh_token } : {}),
    ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
  };
}

export async function uploadM365ImageDirect(params: {
  readonly image: CopilotTurnImage;
  readonly conversationId: string;
  readonly token: string;
  readonly anchorMailbox?: string;
  readonly scenario: string;
  readonly userAgent?: string;
}): Promise<DirectM365UploadedImage> {
  const ext = M365_IMAGE_EXTENSIONS[params.image.mimeType] ?? "png";
  const boundary = `----T3DirectM365${NodeCrypto.randomBytes(8).toString("hex")}`;
  const dataUrl = `data:${params.image.mimeType};base64,${params.image.data.toString("base64")}`;
  const payload = [
    `--${boundary}\r\nContent-Disposition: form-data; name="scenario"\r\n\r\nUploadImage\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="conversationId"\r\n\r\n${params.conversationId}\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="FileBase64"\r\n\r\n${dataUrl}\r\n`,
    `--${boundary}\r\nContent-Disposition: form-data; name="optionsSets"\r\n\r\ncwcgptvsan\r\n`,
    `--${boundary}--\r\n`,
  ].join("");

  const res = await postIpv4(M365_UPLOAD_URL, payload, {
    Authorization: `Bearer ${params.token}`,
    "Content-Type": `multipart/form-data; boundary=${boundary}`,
    Origin: M365_ORIGIN,
    Referer: `${M365_ORIGIN}/`,
    ...(params.anchorMailbox ? { "x-anchormailbox": params.anchorMailbox } : {}),
    "x-scenario": params.scenario,
    "x-variants": "feature.EnableImageSupportInUploadFile",
    "User-Agent": params.userAgent ?? DEFAULT_USER_AGENT,
  });

  if (res.status === 401 || res.status === 403) {
    throw new M365AuthExpiredError(`M365 UploadFile returned HTTP ${res.status}.`);
  }
  let parsed: {
    docId?: string;
    fileName?: string;
    fileType?: string;
    result?: { value?: string; message?: string };
  };
  try {
    parsed = JSON.parse(res.body) as typeof parsed;
  } catch {
    throw new CopilotTransientError(`M365 UploadFile returned non-JSON HTTP ${res.status}.`);
  }
  if (res.status !== 200 || !parsed.docId) {
    throw new CopilotTransientError(
      `M365 UploadFile failed (HTTP ${res.status}: ${parsed.result?.message ?? res.body.slice(0, 160)}).`,
    );
  }
  return {
    docId: parsed.docId,
    fileName: parsed.fileName ?? `image.${ext}`,
    fileType: (parsed.fileType ?? ext).replace(/^\./, ""),
  };
}

export function mapM365ModelToTone(model: CopilotWebModelSpec): string {
  if (model.id === "m365-gpt-6.2-sol" || model.uiLabel.toLowerCase().includes("sol")) {
    return "Gpt_62_Sol_Reasoning";
  }
  if (model.id === "m365-gpt-6.2" || model.uiLabel.toLowerCase().includes("gpt-6.2")) {
    return "Gpt_62_Chat";
  }
  return "Magic";
}

export function readDirectM365State(profileDir: string): DirectM365PersistedState | undefined {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(profileDir, "direct-m365-session.json"), "utf8");
    const parsed = JSON.parse(raw) as DirectM365PersistedState;
    if (typeof parsed === "object" && parsed !== null && parsed.version === 1) {
      return parsed;
    }
  } catch {
    // Missing or unreadable.
  }
  return undefined;
}

export function writeDirectM365State(profileDir: string, state: DirectM365PersistedState): void {
  NodeFS.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const target = NodePath.join(profileDir, "direct-m365-session.json");
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, target);
}

export function clearDirectM365State(profileDir: string): void {
  try {
    NodeFS.rmSync(NodePath.join(profileDir, "direct-m365-session.json"), { force: true });
  } catch {
    // Ignore.
  }
}

export class DirectM365ChatEngine {
  private readonly profileDir: string;
  private readonly storageStatePath: string;
  private readonly browserPath: string | undefined;
  private readonly maxLaneCount: number;
  private readonly idleTimeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly undiciDispatcher: UndiciAgent;
  private readonly createWebSocket: (
    url: string,
    headers: Readonly<Record<string, string>>,
  ) => DirectAugLoopSocketLike;
  private readonly refreshTokenFn: (params: {
    readonly refreshToken: string;
    readonly tenantId: string;
    readonly oidAnchorMailbox?: string;
  }) => Promise<DirectM365TokenResponse>;
  private readonly acquireTokenViaCookiesFn:
    | ((params: {
        readonly tenantId?: string;
        readonly oidAnchorMailbox?: string;
      }) => Promise<DirectM365TokenResponse>)
    | undefined;
  private readonly uploadImageFn: (params: {
    readonly image: CopilotTurnImage;
    readonly conversationId: string;
    readonly token: string;
    readonly anchorMailbox?: string;
    readonly scenario: string;
  }) => Promise<DirectM365UploadedImage>;
  private readonly bootstrapFn:
    | ((signal?: AbortSignal) => Promise<DirectM365BootstrapResult>)
    | undefined;

  private readonly lanes = new Map<number, M365LaneRuntime>();
  private state: DirectM365PersistedState;
  private epochCounter = 0;
  private refreshInFlight: Promise<string> | undefined;
  private bootstrapInFlight: Promise<void> = Promise.resolve();

  constructor(options: DirectM365ChatEngineOptions) {
    this.profileDir = expandHome(options.profileDir);
    this.storageStatePath = NodePath.join(this.profileDir, "storage-state.json");
    this.browserPath = options.browserPath;
    this.maxLaneCount = Math.max(1, options.maxLanes ?? 4);
    this.idleTimeoutMs = options.idleTimeoutMs ?? M365_TURN_IDLE_TIMEOUT_MS;
    this.log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
    this.undiciDispatcher = new UndiciAgent({
      connect: {
        family: 4,
        timeout: 30_000,
        keepAlive: true,
        keepAliveInitialDelay: 15_000,
      },
    });
    this.createWebSocket =
      options.createWebSocket ??
      ((url, headers) =>
        new UndiciWebSocket(url, {
          dispatcher: this.undiciDispatcher,
          headers: { ...headers },
        }) as unknown as DirectAugLoopSocketLike);
    this.refreshTokenFn =
      options.refreshTokenFn ??
      ((params) =>
        exchangeM365SydneyRefreshToken({
          ...params,
          userAgent: this.resolveUserAgent(),
        }));
    this.acquireTokenViaCookiesFn = options.acquireTokenViaCookiesFn;
    this.uploadImageFn =
      options.uploadImageFn ??
      ((params) =>
        uploadM365ImageDirect({
          ...params,
          userAgent: this.resolveUserAgent(),
        }));
    this.bootstrapFn = options.bootstrapFn;
    this.state = readDirectM365State(this.profileDir) ?? {
      version: 1,
      updatedAt: new Date().toISOString(),
    };
  }

  maxLanes(): number {
    return this.maxLaneCount;
  }

  laneEpoch(lane: number): number {
    return this.getLane(lane).epoch;
  }

  hasValidCredentials(): boolean {
    return Boolean(
      this.state.chathubBasePath &&
      (this.state.refreshToken ||
        (this.state.sydneyToken &&
          this.state.sydneyTokenExpiresAt &&
          this.state.sydneyTokenExpiresAt > Date.now() + TOKEN_REFRESH_LEAD_MS)),
    );
  }

  getStatusSummary(): {
    readonly ready: boolean;
    readonly hasRefreshToken: boolean;
    readonly sydneyTokenExpiresAt: string | null;
  } {
    return {
      ready: this.hasValidCredentials(),
      hasRefreshToken: Boolean(this.state.refreshToken),
      sydneyTokenExpiresAt: this.state.sydneyTokenExpiresAt
        ? new Date(this.state.sydneyTokenExpiresAt).toISOString()
        : null,
    };
  }

  private clampLane(lane: number): number {
    return Math.max(0, Math.min(this.maxLaneCount - 1, Math.trunc(lane)));
  }

  private getLane(lane: number): M365LaneRuntime {
    const key = this.clampLane(lane);
    let rt = this.lanes.get(key);
    if (!rt) {
      rt = {
        lane: key,
        epoch: (this.epochCounter += 1),
        conversationId: undefined,
        queue: Promise.resolve(),
      };
      this.lanes.set(key, rt);
    }
    return rt;
  }

  private resolveUserAgent(): string {
    return readCopilotSessionState(this.profileDir)?.userAgent || DEFAULT_USER_AGENT;
  }

  private persistState(patch: {
    readonly userId?: string | undefined;
    readonly tenantId?: string | undefined;
    readonly chathubBasePath?: string | undefined;
    readonly anchorMailbox?: string | undefined;
    readonly oidAnchorMailbox?: string | undefined;
    readonly variants?: string | undefined;
    readonly scenario?: string | undefined;
    readonly sydneyToken?: string | undefined;
    readonly sydneyTokenExpiresAt?: number | undefined;
    readonly refreshToken?: string | undefined;
    readonly refreshTokenExpiresAt?: number | undefined;
  }): void {
    const pick = <K extends keyof DirectM365PersistedState>(
      key: K,
    ): DirectM365PersistedState[K] | undefined =>
      key in patch
        ? (patch[key as keyof typeof patch] as DirectM365PersistedState[K])
        : this.state[key];

    const userId = pick("userId");
    const tenantId = pick("tenantId");
    const chathubBasePath = pick("chathubBasePath");
    const anchorMailbox = pick("anchorMailbox");
    const oidAnchorMailbox = pick("oidAnchorMailbox");
    const variants = pick("variants");
    const scenario = pick("scenario");
    const sydneyToken = pick("sydneyToken");
    const sydneyTokenExpiresAt = pick("sydneyTokenExpiresAt");
    const refreshToken = pick("refreshToken");
    const refreshTokenExpiresAt = pick("refreshTokenExpiresAt");

    this.state = {
      version: 1,
      ...(userId !== undefined ? { userId } : {}),
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(chathubBasePath !== undefined ? { chathubBasePath } : {}),
      ...(anchorMailbox !== undefined ? { anchorMailbox } : {}),
      ...(oidAnchorMailbox !== undefined ? { oidAnchorMailbox } : {}),
      ...(variants !== undefined ? { variants } : {}),
      ...(scenario !== undefined ? { scenario } : {}),
      ...(sydneyToken !== undefined ? { sydneyToken } : {}),
      ...(sydneyTokenExpiresAt !== undefined ? { sydneyTokenExpiresAt } : {}),
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeDirectM365State(this.profileDir, this.state);
  }

  async recoverLane(lane?: number): Promise<void> {
    // Keep server-side ConversationId intact so a transient WS hiccup on a delta turn can retry
    // directly into the same conversation without losing context.
    const targets = lane === undefined ? [...this.lanes.values()] : [this.getLane(lane)];
    for (const rt of targets) {
      void rt;
    }
  }

  async resetLane(lane?: number): Promise<void> {
    const targets = lane === undefined ? [...this.lanes.values()] : [this.getLane(lane)];
    for (const rt of targets) {
      rt.conversationId = undefined;
      rt.epoch = this.epochCounter += 1;
    }
    this.persistState({ sydneyToken: undefined, sydneyTokenExpiresAt: undefined });
  }

  async close(): Promise<void> {
    for (const rt of this.lanes.values()) {
      rt.conversationId = undefined;
      rt.epoch = this.epochCounter += 1;
    }
    await this.undiciDispatcher.close().catch(() => {});
  }

  /** Proactively refreshes M365 Sydney access + refresh tokens before expiry (zero Chromium). */
  async ensureFreshTokens(): Promise<boolean> {
    if (!this.state.chathubBasePath) return false;
    const hasSource = Boolean(
      this.state.refreshToken ||
      this.acquireTokenViaCookiesFn ||
      hasStorageStateCookies(this.storageStatePath),
    );
    if (!hasSource) return false;
    const now = Date.now();
    const accessExp = this.state.sydneyTokenExpiresAt ?? 0;
    const rtExp = this.state.refreshTokenExpiresAt ?? 0;
    const needsRefresh =
      !this.state.refreshToken ||
      accessExp <= now + PROACTIVE_ACCESS_REFRESH_LEAD_MS ||
      (rtExp > 0 && rtExp <= now + PROACTIVE_REFRESH_TOKEN_LEAD_MS);
    if (!needsRefresh) return false;
    await this.ensureSydneyToken(true);
    return true;
  }

  async ensureSydneyToken(forceRefresh = false, signal?: AbortSignal): Promise<string> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.state.chathubBasePath &&
      this.state.sydneyToken &&
      this.state.sydneyTokenExpiresAt &&
      this.state.sydneyTokenExpiresAt > now + TOKEN_REFRESH_LEAD_MS
    ) {
      return this.state.sydneyToken;
    }

    if (this.refreshInFlight) return this.refreshInFlight;

    if (this.state.chathubBasePath && this.state.refreshToken && this.state.tenantId) {
      const rt = this.state.refreshToken;
      const tenantId = this.state.tenantId;
      const oidAnchorMailbox = this.state.oidAnchorMailbox;
      this.refreshInFlight = (async () => {
        try {
          const res = await this.refreshTokenFn({
            refreshToken: rt,
            tenantId,
            ...(oidAnchorMailbox ? { oidAnchorMailbox } : {}),
          });
          const rtExp = res.refreshToken
            ? (res.refreshTokenExpiresAt ?? Date.now() + DEFAULT_MSA_REFRESH_TOKEN_TTL_MS)
            : undefined;
          this.persistState({
            sydneyToken: res.accessToken,
            sydneyTokenExpiresAt: res.accessTokenExpiresAt,
            ...(res.refreshToken ? { refreshToken: res.refreshToken } : {}),
            ...(rtExp !== undefined ? { refreshTokenExpiresAt: rtExp } : {}),
          });
          const minsLeft = Math.round((res.accessTokenExpiresAt - Date.now()) / 60_000);
          this.log(
            `[m365-copilot:direct] Refreshed Sydney OAuth2 access token directly (valid ~${minsLeft}m, zero Chromium).`,
          );
          return res.accessToken;
        } catch (err) {
          if (err instanceof M365AuthExpiredError) {
            this.persistState({
              sydneyToken: undefined,
              sydneyTokenExpiresAt: undefined,
              refreshToken: undefined,
              refreshTokenExpiresAt: undefined,
            });
          }
          throw err;
        } finally {
          this.refreshInFlight = undefined;
        }
      })();
      try {
        return await this.refreshInFlight;
      } catch (err) {
        if (!(err instanceof M365AuthExpiredError)) throw err;
        // Fall through to zero-Chromium silent HTTP PKCE (or ephemeral bootstrap if needed).
      }
    }

    // Pure-HTTP silent PKCE token acquisition when ChatHub routing metadata is already cached
    // (zero Chromium, ~1.5s roundtrip).
    const canTryCookiePkce = Boolean(
      this.state.chathubBasePath &&
      (this.acquireTokenViaCookiesFn || hasStorageStateCookies(this.storageStatePath)),
    );
    if (canTryCookiePkce) {
      const tenantId = this.state.tenantId;
      const oidAnchorMailbox = this.state.oidAnchorMailbox;
      this.refreshInFlight = (async () => {
        try {
          const res = await (this.acquireTokenViaCookiesFn
            ? this.acquireTokenViaCookiesFn({
                ...(tenantId ? { tenantId } : {}),
                ...(oidAnchorMailbox ? { oidAnchorMailbox } : {}),
              })
            : acquireM365SydneyTokenViaCookies({
                storageStatePath: this.storageStatePath,
                ...(tenantId ? { tenantId } : {}),
                ...(oidAnchorMailbox ? { oidAnchorMailbox } : {}),
                userAgent: this.resolveUserAgent(),
              }));
          const rtExp = res.refreshToken
            ? (res.refreshTokenExpiresAt ?? Date.now() + DEFAULT_MSA_REFRESH_TOKEN_TTL_MS)
            : undefined;
          this.persistState({
            sydneyToken: res.accessToken,
            sydneyTokenExpiresAt: res.accessTokenExpiresAt,
            ...(res.refreshToken ? { refreshToken: res.refreshToken } : {}),
            ...(rtExp !== undefined ? { refreshTokenExpiresAt: rtExp } : {}),
          });
          const minsLeft = Math.round((res.accessTokenExpiresAt - Date.now()) / 60_000);
          this.log(
            `[m365-copilot:direct] Re-acquired fresh Sydney OAuth2 token + refresh token via silent HTTP PKCE (valid ~${minsLeft}m, zero Chromium).`,
          );
          return res.accessToken;
        } finally {
          this.refreshInFlight = undefined;
        }
      })();
      return await this.refreshInFlight;
    }

    await this.bootstrapSerialized(signal);
    if (!this.state.sydneyToken) {
      throw new CopilotTransientError(
        "M365 Copilot direct bootstrap did not yield a Sydney token.",
      );
    }
    return this.state.sydneyToken;
  }

  private async bootstrapSerialized(signal?: AbortSignal): Promise<void> {
    const prev = this.bootstrapInFlight;
    let release!: () => void;
    this.bootstrapInFlight = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      if (
        this.state.chathubBasePath &&
        this.state.sydneyToken &&
        this.state.sydneyTokenExpiresAt &&
        this.state.sydneyTokenExpiresAt > Date.now() + TOKEN_REFRESH_LEAD_MS
      ) {
        return;
      }
      const res = this.bootstrapFn
        ? await this.bootstrapFn(signal)
        : await this.bootstrapViaPlaywright(signal);
      this.persistState({
        userId: res.userId,
        tenantId: res.tenantId,
        chathubBasePath: res.chathubBasePath,
        ...(res.anchorMailbox ? { anchorMailbox: res.anchorMailbox } : {}),
        ...(res.oidAnchorMailbox ? { oidAnchorMailbox: res.oidAnchorMailbox } : {}),
        ...(res.variants ? { variants: res.variants } : {}),
        ...(res.scenario ? { scenario: res.scenario } : {}),
        sydneyToken: res.sydneyToken,
        sydneyTokenExpiresAt: res.sydneyTokenExpiresAt,
        ...(res.refreshToken ? { refreshToken: res.refreshToken } : {}),
        ...(res.refreshTokenExpiresAt ? { refreshTokenExpiresAt: res.refreshTokenExpiresAt } : {}),
      });
    } finally {
      release();
    }
  }

  /**
   * One-time ephemeral headless Chromium bootstrap using `storage-state.json` (never locks
   * `chrome-profile`): captures the brokered Sydney OAuth2 refresh token, access token, ChatHub
   * routing path, and anchor mailbox, then closes Chromium immediately.
   */
  private async bootstrapViaPlaywright(signal?: AbortSignal): Promise<DirectM365BootstrapResult> {
    if (signal?.aborted) throw new CopilotTurnCancelledError();
    if (!NodeFS.existsSync(this.storageStatePath)) {
      throw new CopilotAuthRequiredError(
        "No Microsoft M365 Copilot storage state found. Run `codex-m365-copilot --signin` first.",
      );
    }

    const t0 = Date.now();
    this.log(
      "[m365-copilot:direct] Bootstrapping M365 Sydney OAuth2 tokens (one-time ephemeral headless)...",
    );

    const executablePath = resolveBrowserExecutable(this.browserPath);
    const launchEnv = buildBrowserLaunchEnv();
    const { chromium } = loadPlaywright();
    const userAgent = this.resolveUserAgent();

    const browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      ...(launchEnv ? { env: launchEnv } : {}),
      headless: true,
      args: [
        "--headless=new",
        "--disable-quic",
        "--disable-blink-features=AutomationControlled",
        "--no-default-browser-check",
        "--no-first-run",
        ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
      ],
    });

    let sydneyToken: string | undefined;
    let sydneyTokenExpiresAt: number | undefined;
    let refreshToken: string | undefined;
    let refreshTokenExpiresAt: number | undefined;
    let tenantId: string | undefined;
    let oidAnchorMailbox: string | undefined;
    let chathubBasePath: string | undefined;
    let userId: string | undefined;
    let variants: string | undefined;
    let scenario: string | undefined;

    let bootstrapContext: BrowserContext | undefined;
    let bootstrapRoute:
      | Awaited<ReturnType<typeof attachResilientMicrosoftBootstrapRoute>>
      | undefined;

    try {
      const context = await browser.newContext({
        storageState: this.storageStatePath,
        viewport: { width: 1440, height: 900 },
        userAgent,
      });
      bootstrapContext = context;
      bootstrapRoute = await attachResilientMicrosoftBootstrapRoute(context, { signal });
      const page = await context.newPage();

      page.on("websocket", (ws) => {
        if (!/chathub/i.test(ws.url())) return;
        try {
          const parsed = new URL(ws.url());
          chathubBasePath = `${parsed.origin}${parsed.pathname}`;
          const routingKey = parsed.searchParams.get("XRoutingParameterSessionKey");
          if (routingKey) userId = routingKey;
          const v = parsed.searchParams.get("variants");
          if (v) variants = v;
          const sc = parsed.searchParams.get("scenario");
          if (sc) scenario = sc;
          const tok = parsed.searchParams.get("access_token");
          if (tok && !sydneyToken) {
            sydneyToken = tok;
            sydneyTokenExpiresAt = decodeJwtExpiryMs(tok) ?? Date.now() + 7 * 3_600_000;
          }
        } catch {
          // Ignore.
        }
      });

      page.on("response", async (res) => {
        const req = res.request();
        const u = req.url();
        if (!/oauth2\/v2\.0\/token/i.test(u) || res.status() !== 200) return;
        try {
          const json = (await res.json()) as {
            access_token?: string;
            expires_in?: number;
            refresh_token?: string;
            refresh_token_expires_in?: number;
            scope?: string;
          };
          const params = new URLSearchParams(req.postData() ?? "");
          const cid = params.get("client_id");
          const tenantMatch = /login\.microsoftonline\.com\/([^/]+)\/oauth2/i.exec(u);
          if (tenantMatch?.[1]) tenantId = tenantMatch[1];
          const anchor = params.get("X-AnchorMailbox");
          if (anchor) oidAnchorMailbox = anchor;
          if (cid === M365_BROKER_CLIENT_ID && json.refresh_token) {
            refreshToken = json.refresh_token;
            if (typeof json.refresh_token_expires_in === "number") {
              refreshTokenExpiresAt = Date.now() + json.refresh_token_expires_in * 1_000;
            }
          }
          if (json.access_token && (json.scope ?? "").toLowerCase().includes("sydney")) {
            sydneyToken = json.access_token;
            sydneyTokenExpiresAt =
              decodeJwtExpiryMs(json.access_token) ??
              Date.now() + Number(json.expires_in ?? 28_800) * 1_000;
          }
        } catch {
          // Ignore.
        }
      });

      await navigatePageWithRetries(page, M365_COPILOT_CHAT_URL, {
        maxAttempts: 6,
        timeoutMs: 30_000,
        signal,
        label: "M365 Copilot bootstrap navigation failed",
        log: this.log,
      });
      let authHostTicks = 0;
      let signedOutTicks = 0;
      for (let i = 0; i < 45; i += 1) {
        if (signal?.aborted) throw new CopilotTurnCancelledError();
        if (isMicrosoftAuthHost(page.url())) {
          // Allow silent cookie SSO bounces through login.microsoftonline.com to complete.
          authHostTicks += 1;
          if (authHostTicks >= 25) {
            throw new CopilotAuthRequiredError(
              "Microsoft M365 Copilot session expired. Run `codex-m365-copilot --signin`.",
            );
          }
          await sleep(1_000, signal);
          continue;
        }
        authHostTicks = 0;
        if (sydneyToken && chathubBasePath && refreshToken) break;
        const signedOut = await page
          .evaluate(() => {
            const hasComposer = Boolean(
              document.querySelector(
                '#m365-chat-editor-target-element, [role="textbox"][aria-label*="Copilot" i]',
              ),
            );
            if (hasComposer) return false;
            return [...document.querySelectorAll("button, a")].some(
              (el) => (el.textContent ?? "").trim().toLowerCase() === "sign in",
            );
          })
          .catch(() => false);
        if (signedOut) {
          signedOutTicks += 1;
          if (signedOutTicks >= 6) {
            throw new CopilotAuthRequiredError(
              "Microsoft M365 Copilot is signed out. Run `codex-m365-copilot --signin`.",
            );
          }
        } else {
          signedOutTicks = 0;
        }
        await sleep(1_000, signal);
      }

      // Extract user email for MSA anchor mailbox header (needed by UploadFile).
      const email = await page
        .evaluate(() => {
          const el = document.querySelector(
            '#mectrl_main_trigger, #O365_MainLink_Me, button[aria-label*="Account manager" i]',
          );
          const aria = el?.getAttribute("aria-label") ?? "";
          const m = aria.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
          if (m?.[0]) return m[0];
          for (const k of Object.keys(localStorage)) {
            try {
              const v = JSON.parse(localStorage.getItem(k) ?? "") as { username?: string };
              if (typeof v?.username === "string" && v.username.includes("@")) return v.username;
            } catch {
              // Ignore.
            }
          }
          return undefined;
        })
        .catch(() => undefined);

      // Keep storage-state.json cookies fresh while preserving localStorage of unvisited origins.
      try {
        const prevRaw = JSON.parse(NodeFS.readFileSync(this.storageStatePath, "utf8")) as {
          origins?: Array<{ origin: string; localStorage?: unknown[] }>;
        };
        const freshState = (await context.storageState()) as {
          cookies: unknown[];
          origins: Array<{ origin: string; localStorage?: unknown[] }>;
        };
        const mergedOrigins = new Map<string, { origin: string; localStorage?: unknown[] }>();
        for (const o of prevRaw.origins ?? []) mergedOrigins.set(o.origin, o);
        for (const o of freshState.origins ?? []) mergedOrigins.set(o.origin, o);
        const tmpState = `${this.storageStatePath}.tmp-${process.pid}-${Date.now()}`;
        NodeFS.writeFileSync(
          tmpState,
          JSON.stringify({ cookies: freshState.cookies, origins: [...mergedOrigins.values()] }),
          { mode: 0o600 },
        );
        NodeFS.renameSync(tmpState, this.storageStatePath);
      } catch {
        // Non-fatal.
      }

      if (!sydneyToken || !chathubBasePath) {
        throw new CopilotTransientError(
          `M365 Copilot direct bootstrap incomplete (token=${Boolean(sydneyToken)}, chathub=${Boolean(chathubBasePath)}).`,
        );
      }

      const resolvedEmail = email ?? readCopilotSessionState(this.profileDir)?.email ?? undefined;
      const anchorMailbox = resolvedEmail
        ? `MSA:${resolvedEmail}`
        : oidAnchorMailbox
          ? oidAnchorMailbox
          : undefined;
      const resolvedUserId =
        userId ??
        /\/Chathub\/([^@/?]+)/i.exec(chathubBasePath)?.[1] ??
        "00000000-0000-0000-0000-000000000000";

      this.log(
        `[m365-copilot:direct] Bootstrapped M365 direct API in ${Date.now() - t0}ms (hasRefreshToken=${Boolean(refreshToken)}, hasAnchor=${Boolean(anchorMailbox)}); Chromium closed.`,
      );

      return {
        userId: resolvedUserId,
        tenantId: tenantId ?? "consumers",
        chathubBasePath,
        ...(anchorMailbox ? { anchorMailbox } : {}),
        ...(oidAnchorMailbox ? { oidAnchorMailbox } : {}),
        ...(variants ? { variants } : {}),
        scenario: scenario ?? "OfficeWebPremiumConsumerCopilot",
        sydneyToken,
        sydneyTokenExpiresAt: sydneyTokenExpiresAt ?? Date.now() + 7 * 3_600_000,
        ...(refreshToken ? { refreshToken } : {}),
        ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
      };
    } finally {
      bootstrapRoute?.cleanup();
      await bootstrapContext?.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
      await browser.close().catch(() => {});
    }
  }

  private buildChatHubWsUrl(params: {
    readonly token: string;
    readonly conversationId: string;
    readonly sessionId: string;
    readonly requestId: string;
  }): string {
    const base = this.state.chathubBasePath;
    if (!base) throw new M365AuthExpiredError("Missing M365 ChatHub base path.");
    const url = new URL(base);
    const compactSession = params.sessionId.replace(/-/g, "");
    url.searchParams.set("chatsessionid", compactSession);
    if (this.state.userId) {
      url.searchParams.set("XRoutingParameterSessionKey", this.state.userId);
    }
    url.searchParams.set("clientrequestid", params.requestId.replace(/-/g, ""));
    url.searchParams.set("X-SessionId", params.sessionId);
    url.searchParams.set("ConversationId", params.conversationId);
    url.searchParams.set("access_token", params.token);
    if (this.state.variants) url.searchParams.set("variants", this.state.variants);
    url.searchParams.set("source", "officeweb");
    url.searchParams.set("product", "Office");
    url.searchParams.set("agentHost", "Bizchat.FullScreen");
    url.searchParams.set("licenseType", "Premium");
    url.searchParams.set("isEdu", "false");
    url.searchParams.set("agent", "web");
    url.searchParams.set("scenario", this.state.scenario ?? "OfficeWebPremiumConsumerCopilot");
    return url.toString();
  }

  async sendTurn(turn: CopilotSendTurnOptions): Promise<CopilotSendTurnResult> {
    const rt = this.getLane(turn.lane ?? 0);
    let release!: () => void;
    const prev = rt.queue;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    rt.queue = mine;
    await prev;

    try {
      return await this.executeTurnWithAutoAuth(rt, turn);
    } finally {
      release();
    }
  }

  private async executeTurnWithAutoAuth(
    rt: M365LaneRuntime,
    turn: CopilotSendTurnOptions,
  ): Promise<CopilotSendTurnResult> {
    let forceAuthRefresh = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let emittedDelta = false;
      try {
        const token = await this.ensureSydneyToken(forceAuthRefresh, turn.signal);
        if (turn.newConversation || !rt.conversationId) {
          rt.conversationId = NodeCrypto.randomUUID();
        }
        const conversationId = rt.conversationId;
        const scenario = this.state.scenario ?? "OfficeWebPremiumConsumerCopilot";

        // Upload any images directly via multipart POST to /m365Copilot/UploadFile!
        const uploadedImages: DirectM365UploadedImage[] = [];
        const usableImages = (turn.images ?? []).filter(
          (img) => M365_IMAGE_EXTENSIONS[img.mimeType] !== undefined,
        );
        if (usableImages.length > 0) {
          const uploadStart = Date.now();
          for (const img of usableImages) {
            if (turn.signal?.aborted) throw new CopilotTurnCancelledError();
            const uploaded = await this.uploadImageFn({
              image: img,
              conversationId,
              token,
              ...(this.state.anchorMailbox ? { anchorMailbox: this.state.anchorMailbox } : {}),
              scenario,
            });
            uploadedImages.push(uploaded);
          }
          this.log(
            `[m365-copilot:direct] Uploaded ${uploadedImages.length} image(s) directly in ${Date.now() - uploadStart}ms (zero Chromium).`,
          );
        }

        const t0 = Date.now();
        // Match the browser SignalR client exactly: one UUID per turn where sessionId/X-SessionId
        // use the hyphenated UUID and chatsessionid/clientrequestid/requestId/traceId use its
        // 32-char hex form.
        const sessionId = NodeCrypto.randomUUID();
        const requestHex = sessionId.replace(/-/g, "");
        const wsUrl = this.buildChatHubWsUrl({
          token,
          conversationId,
          sessionId,
          requestId: requestHex,
        });

        const ws = this.createWebSocket(wsUrl, {
          Origin: M365_ORIGIN,
          "User-Agent": this.resolveUserAgent(),
        });

        let accumulated = "";
        let thoughts = "";
        const m365MutationTools = new Set<string>();
        const blockMutation = Boolean(
          turn.blockOfficeMutation || turn.readOnlyOfficeDocument || turn.allowEditing === false,
        );
        const allowM365Sandbox = Boolean(turn.allowM365Sandbox && turn.allowEditing !== false);
        const allowLoopPageMutation = Boolean(
          turn.allowLoopPageMutation && turn.allowEditing !== false,
        );
        const allowPowerPointMutation = Boolean(
          turn.allowPowerPointMutation && turn.allowEditing !== false,
        );
        const allowWordMutation = Boolean(turn.allowWordMutation && turn.allowEditing !== false);
        let blockedMutationDetected = false;
        let sentMutationCancel = false;
        const latchBlockedMutation = () => {
          if (
            !isDisallowedM365Mutation(m365MutationTools, {
              blockMutation,
              allowM365Sandbox,
              allowLoopPageMutation,
              allowPowerPointMutation,
              allowWordMutation,
            })
          ) {
            return;
          }
          blockedMutationDetected = true;
          if (!sentMutationCancel) {
            sentMutationCancel = true;
            try {
              ws.send(JSON.stringify({ type: 5, invocationId: "0" }) + SIGNALR_SEP);
            } catch {
              // Ignore best-effort cancel error.
            }
          }
        };
        let lastActivityAt = Date.now();
        let settled = false;
        let pendingType2Result: { text: string; thought: string; convId?: string } | undefined;
        let type3FallbackTimer: ReturnType<typeof setTimeout> | undefined;

        let resolveHandshake!: () => void;
        let rejectHandshake!: (err: Error) => void;
        const handshakePromise = new Promise<void>((resolve, reject) => {
          resolveHandshake = resolve;
          rejectHandshake = reject;
        });
        handshakePromise.catch(() => {});

        let resolveTurn!: (res: { text: string; thought: string; convId?: string }) => void;
        let rejectTurn!: (err: Error) => void;
        const turnPromise = new Promise<{ text: string; thought: string; convId?: string }>(
          (resolve, reject) => {
            resolveTurn = (val) => {
              if (settled) return;
              settled = true;
              if (type3FallbackTimer) {
                clearTimeout(type3FallbackTimer);
                type3FallbackTimer = undefined;
              }
              resolve(val);
            };
            rejectTurn = (err) => {
              if (settled) return;
              settled = true;
              if (type3FallbackTimer) {
                clearTimeout(type3FallbackTimer);
                type3FallbackTimer = undefined;
              }
              reject(err);
            };
          },
        );
        turnPromise.catch(() => {});

        let wsOpened = false;
        const openPromise = new Promise<void>((resolve, reject) => {
          ws.addEventListener(
            "open",
            () => {
              wsOpened = true;
              resolve();
            },
            { once: true },
          );
          ws.addEventListener(
            "error",
            (ev) => {
              const rawMsg =
                ev.error instanceof Error && ev.error.message.trim()
                  ? ev.error.message.trim()
                  : typeof ev.message === "string" && ev.message.trim()
                    ? ev.message.trim()
                    : "WebSocket open failed";
              reject(
                /401|403|Unauthorized/i.test(rawMsg)
                  ? new M365AuthExpiredError(`M365 ChatHub auth rejected: ${rawMsg}`)
                  : new CopilotTransientError(`M365 direct ChatHub WS open failed: ${rawMsg}`),
              );
            },
            { once: true },
          );
          ws.addEventListener(
            "close",
            (ev) => {
              if (wsOpened) return;
              reject(
                new CopilotTransientError(
                  `M365 direct ChatHub WS closed before open (code=${ev.code ?? "?"}).`,
                ),
              );
            },
            { once: true },
          );
        });
        openPromise.catch(() => {});

        let handshakeDone = false;
        ws.addEventListener("message", (ev) => {
          const raw =
            typeof ev.data === "string"
              ? ev.data
              : Buffer.isBuffer(ev.data)
                ? ev.data.toString("utf8")
                : ev.data instanceof ArrayBuffer
                  ? Buffer.from(ev.data).toString("utf8")
                  : String(ev.data ?? "");
          const frames: SignalRFrame[] = [];
          for (const rawPart of raw.split(SIGNALR_SEP).filter(Boolean)) {
            try {
              frames.push(JSON.parse(rawPart) as SignalRFrame);
            } catch {
              continue;
            }
          }
          if (frames.length === 0) return;

          // Pass 0: scan the entire SignalR batch for handshake/close/error/disengaged frames
          // BEFORE emitting any `onDelta` so a failed batch never leaks partial text.
          let batchRejection: Error | undefined;
          for (const frame of frames) {
            if (!handshakeDone && frame.type === undefined && !frame.error) {
              handshakeDone = true;
              resolveHandshake();
              continue;
            }
            if (!handshakeDone && frame.error) {
              handshakeDone = true;
              const safeErr = sanitizeUpstreamErrorCode(frame.error);
              rejectHandshake(
                new CopilotTransientError(
                  `M365 SignalR handshake error${safeErr ? `: ${safeErr}` : "."}`,
                ),
              );
              continue;
            }
            if (frame.type === 7) {
              const safeErr = sanitizeUpstreamErrorCode(frame.error);
              batchRejection =
                batchRejection ??
                new CopilotTransientError(
                  `M365 ChatHub closed by server${safeErr ? `: ${safeErr}` : "."}`,
                );
              continue;
            }
            if (frame.type === 1 && frame.target === "update") {
              for (const arg of frame.arguments ?? []) {
                for (const msg of arg?.messages ?? []) {
                  inspectM365MessageForOfficeMutation(msg, m365MutationTools);
                  latchBlockedMutation();
                  const mt = (msg.messageType ?? "").trim().toLowerCase();
                  if (mt === "disengaged") {
                    batchRejection =
                      batchRejection ?? new CopilotRefusedError("M365 Copilot Chat disengaged.");
                  } else if (mt === "autherror") {
                    batchRejection =
                      batchRejection ?? new M365AuthExpiredError("M365 Copilot Chat auth error.");
                  }
                }
              }
              continue;
            }
            if (frame.type === 2) {
              const messages = Array.isArray(frame.item?.messages) ? frame.item!.messages : [];
              for (const m of messages) {
                inspectM365MessageForOfficeMutation(m, m365MutationTools);
                if (
                  m.author === "bot" &&
                  typeof m.text === "string" &&
                  detectM365SandboxTextArtifact(
                    m.text,
                    m365MutationTools.has("m365_cloud_code_sandbox"),
                  )
                ) {
                  m365MutationTools.add("m365_sandbox_mnt_data");
                }
                latchBlockedMutation();
                const mt = (m.messageType ?? "").trim().toLowerCase();
                if (mt === "disengaged") {
                  batchRejection =
                    batchRejection ?? new CopilotRefusedError("M365 Copilot Chat disengaged.");
                } else if (mt === "autherror") {
                  batchRejection =
                    batchRejection ?? new M365AuthExpiredError("M365 Copilot Chat auth error.");
                }
              }
              const resultVal = frame.item?.result?.value ?? "";
              const resultValLower = resultVal.trim().toLowerCase();
              const resultMsg = frame.item?.result?.message ?? "";
              const safeVal = sanitizeUpstreamErrorCode(resultVal) ?? "error";
              const safeMsg = sanitizeUpstreamErrorCode(resultMsg);
              if (resultValLower && resultValLower !== "success" && !blockedMutationDetected) {
                batchRejection =
                  batchRejection ??
                  (/unauthorized|authentication/i.test(resultVal)
                    ? new M365AuthExpiredError(
                        `M365 Copilot Chat auth error (${safeVal}${safeMsg ? `: ${safeMsg}` : ""}).`,
                      )
                    : /throttled|ratelimit|quota|contentfiltered|disengaged|offense/i.test(
                          resultVal,
                        )
                      ? new CopilotRefusedError(
                          `M365 Copilot Chat returned ${safeVal}${safeMsg ? `: ${safeMsg}` : ""}.`,
                        )
                      : new CopilotTransientError(
                          `M365 Copilot Chat returned ${safeVal}${safeMsg ? `: ${safeMsg}` : ""}.`,
                        ));
              }
              continue;
            }
            if (frame.type === 3 && frame.error) {
              if (blockedMutationDetected) {
                continue;
              }
              const safeErr = sanitizeUpstreamErrorCode(frame.error);
              batchRejection =
                batchRejection ??
                new CopilotTransientError(
                  `M365 ChatHub stream error${safeErr ? `: ${safeErr}` : "."}`,
                );
            }
          }

          if (batchRejection) {
            if (blockedMutationDetected) {
              resolveTurn({ text: "", thought: "" });
              return;
            }
            pendingType2Result = undefined;
            rejectTurn(batchRejection);
            return;
          }

          for (const frame of frames) {
            if (frame.type === undefined) continue;
            if (frame.type === 6) {
              try {
                ws.send(JSON.stringify({ type: 6 }) + SIGNALR_SEP);
              } catch {
                // Ignore.
              }
              continue;
            }
            if (frame.type === 1 || frame.type === 2 || frame.type === 3) {
              lastActivityAt = Date.now();
            }

            if (frame.type === 1 && frame.target === "update") {
              if (blockedMutationDetected) continue;
              for (const arg of frame.arguments ?? []) {
                if (!Array.isArray(arg?.messages)) continue;
                for (const msg of arg.messages) {
                  if (msg.author !== "bot" || typeof msg.text !== "string") continue;
                  const msgType = msg.messageType ?? "";
                  if (
                    msgType === "Reasoning" ||
                    msgType === "InternalThinking" ||
                    msg.contentType === "ChainOfThought" ||
                    msg.addToChainOfThought === true
                  ) {
                    const cleaned = msg.text.trim();
                    if (cleaned && cleaned !== thoughts) {
                      thoughts = cleaned;
                      turn.onThought?.(cleaned);
                    }
                    continue;
                  }
                  if (msgType && IGNORED_MESSAGE_TYPES.has(msgType)) continue;
                  if (msg.contentType === "EarlyProgress") continue;
                  if (msgType && msgType !== "Chat") continue;

                  if (arg.cursor) {
                    accumulated += msg.text;
                    emittedDelta = true;
                    turn.onDelta?.(msg.text);
                  } else if (
                    msg.text.startsWith(accumulated) &&
                    msg.text.length > accumulated.length
                  ) {
                    const delta = msg.text.slice(accumulated.length);
                    accumulated = msg.text;
                    emittedDelta = true;
                    turn.onDelta?.(delta);
                  } else if (msg.text.length > accumulated.length) {
                    accumulated = msg.text;
                  }
                }
              }
              continue;
            }

            if (frame.type === 2) {
              if (blockedMutationDetected) {
                pendingType2Result = {
                  text: "",
                  thought: "",
                  ...(frame.item?.conversationId ? { convId: frame.item.conversationId } : {}),
                };
                if (!type3FallbackTimer) {
                  type3FallbackTimer = setTimeout(() => {
                    if (pendingType2Result) resolveTurn(pendingType2Result);
                  }, 1_500);
                  type3FallbackTimer.unref();
                }
                continue;
              }
              const messages = Array.isArray(frame.item?.messages) ? frame.item!.messages : [];
              const botMsgs = messages.filter(
                (m) =>
                  m.author === "bot" &&
                  (!m.messageType || m.messageType === "Chat") &&
                  m.contentType !== "EarlyProgress" &&
                  typeof m.text === "string" &&
                  m.text.trim().length > 0,
              );
              const resultVal = frame.item?.result?.value ?? "";
              const resultValLower = resultVal.trim().toLowerCase();
              const resultMsg = frame.item?.result?.message ?? "";

              const finalCandidate =
                botMsgs.at(-1)?.text ?? (resultValLower === "success" ? resultMsg : "");

              if (finalCandidate) {
                if (
                  finalCandidate.startsWith(accumulated) &&
                  finalCandidate.length > accumulated.length
                ) {
                  const tail = finalCandidate.slice(accumulated.length);
                  accumulated = finalCandidate;
                  emittedDelta = true;
                  turn.onDelta?.(tail);
                }
                pendingType2Result = {
                  text: finalCandidate,
                  thought: thoughts,
                  ...(frame.item?.conversationId ? { convId: frame.item.conversationId } : {}),
                };
                // Wait briefly for the SignalR type 3 completion frame so server-side turn
                // finalization completes cleanly before we close the socket.
                if (!type3FallbackTimer) {
                  type3FallbackTimer = setTimeout(() => {
                    if (pendingType2Result) resolveTurn(pendingType2Result);
                  }, 1_500);
                  type3FallbackTimer.unref();
                }
              } else if (accumulated.trim()) {
                pendingType2Result = {
                  text: accumulated,
                  thought: thoughts,
                  ...(frame.item?.conversationId ? { convId: frame.item.conversationId } : {}),
                };
                if (!type3FallbackTimer) {
                  type3FallbackTimer = setTimeout(() => {
                    if (pendingType2Result) resolveTurn(pendingType2Result);
                  }, 1_500);
                  type3FallbackTimer.unref();
                }
              } else {
                rejectTurn(
                  new CopilotTransientError(
                    `M365 Copilot Chat returned ${sanitizeUpstreamErrorCode(resultVal) ?? "empty"}.`,
                  ),
                );
              }
              continue;
            }

            if (frame.type === 3) {
              if (blockedMutationDetected) {
                resolveTurn({ text: "", thought: "" });
              } else if (pendingType2Result) {
                resolveTurn(pendingType2Result);
              } else if (!settled && accumulated.trim()) {
                resolveTurn({ text: accumulated, thought: thoughts });
              }
              return;
            }
          }
        });

        ws.addEventListener("close", (ev) => {
          if (!handshakeDone) {
            handshakeDone = true;
            rejectHandshake(
              new CopilotTransientError(
                `M365 ChatHub WS closed before handshake (code=${ev.code ?? "?"}).`,
              ),
            );
          }
          if (!settled) {
            if (blockedMutationDetected) {
              resolveTurn({ text: "", thought: "" });
            } else if (pendingType2Result) {
              resolveTurn(pendingType2Result);
            } else {
              rejectTurn(
                new CopilotTransientError(
                  `M365 ChatHub WS closed unexpectedly (code=${ev.code ?? "?"}).`,
                ),
              );
            }
          }
        });

        const onAbort = () => {
          rt.conversationId = undefined;
          rt.epoch = this.epochCounter += 1;
          rejectTurn(new CopilotTurnCancelledError());
          try {
            ws.close();
          } catch {
            // Ignore.
          }
        };
        if (turn.signal?.aborted) {
          onAbort();
          throw new CopilotTurnCancelledError();
        }
        turn.signal?.addEventListener("abort", onAbort, { once: true });

        const watchdog = setInterval(() => {
          const now = Date.now();
          if (now - lastActivityAt > this.idleTimeoutMs || now - t0 > M365_TURN_MAX_MS) {
            rejectTurn(
              new CopilotTransientError(
                `M365 direct ChatHub went silent for ${Math.round(this.idleTimeoutMs / 1_000)}s.`,
              ),
            );
            try {
              ws.close();
            } catch {
              // Ignore.
            }
          }
        }, 1_000);
        watchdog.unref();

        let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
        try {
          await withTimeout(
            openPromise,
            30_000,
            "Timed out opening M365 direct ChatHub WebSocket.",
            turn.signal,
          );

          ws.send(JSON.stringify({ protocol: "json", version: 1 }) + SIGNALR_SEP);
          await withTimeout(
            handshakePromise,
            20_000,
            "Timed out waiting for M365 SignalR handshake.",
            turn.signal,
          );

          keepaliveTimer = setInterval(() => {
            if (ws.readyState !== 1) return;
            try {
              ws.send(JSON.stringify({ type: 6 }) + SIGNALR_SEP);
              if (ws instanceof UndiciWebSocket) {
                undiciPing(ws);
              } else {
                const pingable = ws as unknown as { ping?: () => void };
                if (typeof pingable.ping === "function") pingable.ping();
              }
            } catch {
              // Ignore.
            }
          }, M365_WS_KEEPALIVE_MS);
          keepaliveTimer.unref();

          const tone = mapM365ModelToTone(turn.model);
          const chatFrame = {
            arguments: [
              {
                source: "officeweb",
                clientCorrelationId: requestHex,
                sessionId,
                optionsSets:
                  blockMutation && !allowLoopPageMutation
                    ? READ_ONLY_M365_OPTIONS_SETS
                    : CLEAN_M365_OPTIONS_SETS,
                streamingMode: "ConciseWithPadding",
                options: {},
                extraExtensionParameters: {},
                allowedMessageTypes: ALLOWED_M365_MESSAGE_TYPES,
                sliceIds: [],
                threadLevelGptId: {},
                requestId: requestHex,
                traceId: requestHex,
                // Match the browser client: false on every turn, while `?ConversationId=<uuid>`
                // in the WS URL binds multi-turn server context without off-by-one turn replay.
                isStartOfSession: false,
                clientInfo: {
                  clientPlatform: "ccmcopilot-web",
                  clientAppName: "Office",
                  clientEntrypoint: "ccmcopilot-officeweb",
                  clientSessionId: sessionId,
                  ProductCategory: "Chat",
                  clientAppType: "Web",
                  productEntryPoint: "ChatPanel",
                  deviceOS: "Linux",
                  deviceType: "Desktop",
                  clientPlatformVersion: "Unknown",
                },
                message: {
                  author: "user",
                  inputMethod: "Keyboard",
                  text: turn.prompt,
                  requestId: requestHex,
                  locale: "en-us",
                  messageType: "Chat",
                  ...(uploadedImages.length > 0
                    ? {
                        messageAnnotations: uploadedImages.map((img) => ({
                          id: img.docId,
                          messageAnnotationMetadata: {
                            "@type": "File",
                            annotationType: "File",
                            fileType: img.fileType,
                            fileName: img.fileName,
                          },
                          messageAnnotationType: "ImageFile",
                        })),
                      }
                    : {}),
                  experienceType: "Default",
                  adaptiveCards: [],
                },
                tone,
                disconnectBehavior: "continue",
              },
            ],
            invocationId: "0",
            target: "chat",
            type: 4,
          };

          ws.send(JSON.stringify(chatFrame) + SIGNALR_SEP);
          const result = await turnPromise;
          if (result.convId) rt.conversationId = result.convId;

          const finalText = result.text.trim();
          if (!finalText) {
            if (blockedMutationDetected && m365MutationTools.size > 0) {
              const officeMutation: CopilotOfficeMutationInfo = {
                detected: true,
                tools: [...m365MutationTools],
                reason: `m365:${[...m365MutationTools].join(",")}`,
              };
              this.log(
                `[m365-copilot:direct] Turn cancelled mid-flight on blocked mutation (lane ${rt.lane}, ${Date.now() - t0}ms): model=${turn.model.id} officeMutation=${officeMutation.reason}`,
              );
              return {
                text: "",
                deckUrl: M365_COPILOT_CHAT_URL,
                modelUsed: turn.model.id,
                officeMutation,
              };
            }
            throw new CopilotTransientError("M365 direct ChatHub returned an empty response.");
          }
          if (
            detectM365SandboxTextArtifact(
              finalText,
              m365MutationTools.has("m365_cloud_code_sandbox"),
            )
          ) {
            m365MutationTools.add("m365_sandbox_mnt_data");
          }
          const officeMutation: CopilotOfficeMutationInfo | undefined =
            m365MutationTools.size > 0
              ? {
                  detected: true,
                  tools: [...m365MutationTools],
                  reason: `m365:${[...m365MutationTools].join(",")}`,
                }
              : undefined;

          this.log(
            `[m365-copilot:direct] Turn complete (lane ${rt.lane}, ${Date.now() - t0}ms): model=${turn.model.id} tone=${tone} images=${uploadedImages.length} chars=${finalText.length}${officeMutation ? ` officeMutation=${officeMutation.reason}` : ""}`,
          );
          return {
            text: finalText,
            ...(result.thought ? { thought: result.thought } : {}),
            deckUrl: M365_COPILOT_CHAT_URL,
            modelUsed: turn.model.id,
            ...(officeMutation ? { officeMutation } : {}),
          };
        } finally {
          clearInterval(watchdog);
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = undefined;
          }
          if (type3FallbackTimer) {
            clearTimeout(type3FallbackTimer);
            type3FallbackTimer = undefined;
          }
          turn.signal?.removeEventListener("abort", onAbort);
          try {
            ws.close();
          } catch {
            // Ignore.
          }
        }
      } catch (err) {
        if (
          err instanceof M365AuthExpiredError &&
          attempt === 0 &&
          !emittedDelta &&
          !turn.signal?.aborted
        ) {
          this.log(
            `[m365-copilot:direct] Auth/token expired (${err.message}); refreshing token and retrying once...`,
          );
          forceAuthRefresh = true;
          continue;
        }
        if (err instanceof M365AuthExpiredError) {
          throw new CopilotTransientError(err.message);
        }
        throw err;
      }
    }
    throw new CopilotTransientError("M365 direct ChatHub turn failed after token refresh.");
  }
}
