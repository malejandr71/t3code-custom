// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/extends-native-error, t3code/no-global-process-runtime -- Direct AugLoop WebSocket + OAuth2 token engine for Microsoft PowerPoint Copilot (zero Chromium at runtime).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import type { BrowserContext, Page } from "playwright-core";
import { Agent as UndiciAgent, WebSocket as UndiciWebSocket, ping as undiciPing } from "undici";

import { expandHome, resolveBrowserExecutable } from "../chatgptWeb/browserEngine.ts";
import {
  CopilotAuthRequiredError,
  CopilotModelMismatchError,
  CopilotRefusedError,
  CopilotTransientError,
  CopilotTurnCancelledError,
  POWERPOINT_HOME_URL,
  POWERPOINT_ORIGIN,
  readCopilotSessionState,
  writeCopilotSessionState,
  type CopilotSendTurnOptions,
  type CopilotSendTurnResult,
  type CopilotTurnImage,
} from "./browserEngine.ts";
import { isAcceptableGpt63ServerModel, type CopilotWebModelSpec } from "./modelCatalog.ts";

const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const MS_TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
const PPT_SPA_CLIENT_ID = "2821b473-fe24-4c86-ba16-62834d6e80c3";
const PPT_SPA_REDIRECT_URI = "https://powerpoint.cloud.microsoft/auth.html";
const AUGLOOP_SCOPE = "https://augloop.office.com/v2/.default openid profile offline_access";
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

const TOKEN_REFRESH_LEAD_MS = 10 * 60_000;
const ANON_TOKEN_REFRESH_LEAD_MS = 15 * 60_000;
const DEFAULT_IDLE_CLOSE_MS = 15 * 60_000;
const WS_KEEPALIVE_MS = 10_000;
const TURN_TIMEOUT_MS = 120_000;
const SEED_DEADLINE_MS = 125_000;
const MAX_HISTORY_MESSAGES = 20;
const MAX_HISTORY_CHARS = 240_000;
const MAX_AUGLOOP_TURN_IMAGES = 4;

export interface DirectAugLoopUploadedImage {
  readonly fileId: string;
  readonly fileKey: string;
  readonly fileName: string;
}

export interface DirectAugLoopPart {
  readonly key: string;
  readonly name?: string;
}

export interface DirectAugLoopLaneSeed {
  readonly sessionKey: string;
  readonly sliceUrl: string;
  readonly sessionUrlBase?: string;
  readonly origin: string;
  readonly routingSessionKey?: string;
  readonly anonymousToken: string;
  readonly anonymousTokenExpiresAt: number;
  readonly partData: ReadonlyArray<DirectAugLoopPart>;
  readonly fileUrl: string;
  readonly clientMetadata?: Record<string, unknown>;
  readonly seededAt: string;
}

export interface DirectAugLoopPersistedState {
  readonly version: 1;
  readonly refreshToken?: string;
  readonly refreshTokenExpiresAt?: number;
  readonly augToken?: string;
  readonly augTokenExpiresAt?: number;
  readonly lanes: Readonly<Record<string, DirectAugLoopLaneSeed>>;
  readonly updatedAt: string;
}

export interface DirectAugLoopSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (ev: {
      readonly data?: unknown;
      readonly error?: unknown;
      readonly message?: string;
      readonly code?: number;
      readonly reason?: string;
    }) => void,
    options?: { once?: boolean },
  ): void;
}

export interface DirectAugLoopTokenResponse {
  readonly accessToken: string;
  readonly accessTokenExpiresAt: number;
  readonly refreshToken?: string;
  readonly refreshTokenExpiresAt?: number;
}

export interface DirectAugLoopSeedResult {
  readonly laneSeed: DirectAugLoopLaneSeed;
  readonly augToken?: string;
  readonly augTokenExpiresAt?: number;
  readonly refreshToken?: string;
  readonly refreshTokenExpiresAt?: number;
  readonly deckUrl?: string;
}

export interface DirectAugLoopEngineOptions {
  readonly profileDir: string;
  readonly browserPath?: string;
  readonly deckUrl?: string;
  readonly maxLanes?: number;
  readonly idleCloseMs?: number;
  readonly turnTimeoutMs?: number;
  readonly firstResponseTimeoutMs?: number;
  readonly log?: (line: string) => void;
  /** Test seam: override WebSocket creation (e.g. connect to a local mock server). */
  readonly createWebSocket?: (
    url: string,
    headers: Readonly<Record<string, string>>,
  ) => DirectAugLoopSocketLike;
  /** Test seam: override OAuth2 refresh-token exchange. */
  readonly refreshTokenFn?: (refreshToken: string) => Promise<DirectAugLoopTokenResponse>;
  /** Test seam: override ephemeral Playwright session seeding. */
  readonly seedLaneFn?: (lane: number, signal?: AbortSignal) => Promise<DirectAugLoopSeedResult>;
  /** Test seam: override direct AugLoop `/files` image upload. */
  readonly uploadImageFn?: (params: {
    readonly sliceUrl: string;
    readonly sessionKey: string;
    readonly origin: string;
    readonly augToken: string;
    readonly image: CopilotTurnImage;
    readonly fileKey: string;
    readonly fileName: string;
    readonly signal?: AbortSignal;
  }) => Promise<DirectAugLoopUploadedImage>;
}

export class SeedExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedExpiredError";
  }
}

interface PendingQuery {
  accumulated: string;
  thoughts: string;
  startedAt: number;
  firstFrameAt?: number;
  frameCount: number;
  thoughtChunks: number;
  realThoughtChunks: number;
  modelUsed?: string;
  effort?: string;
  responseId?: string;
  onDelta?: ((delta: string) => void) | undefined;
  onThought?: ((thought: string, hardcoded: boolean) => void) | undefined;
  /** First query-matched ack frame: refreshes pre-output liveness once. */
  onProgress?: (() => void) | undefined;
  resolve: (result: {
    text: string;
    thought: string;
    modelUsed?: string;
    effort?: string;
    responseId?: string;
  }) => void;
  reject: (err: Error) => void;
}

interface DirectSharedTransport {
  ws: DirectAugLoopSocketLike | undefined;
  wsReady: boolean;
  keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  provisionedToken: string | undefined;
  cvBase: string;
  seq: number;
  pendingQueries: Map<string, PendingQuery>;
  connectInFlight: Promise<void> | undefined;
}

interface DirectLaneRuntime {
  readonly lane: number;
  epoch: number;
  conversationId: string | undefined;
  previousResponseId: string | undefined;
  history: Array<{ readonly role: "user" | "assistant"; readonly content: string }>;
  queue: Promise<void>;
  active: boolean;
  lastUsed: number;
}

function cleanThoughtChunk(raw: string): string {
  return raw.replace(/<\|im_sep\|>/g, "").trim();
}

export function decodeJwtExpiryMs(token: string | undefined): number | undefined {
  if (!token) return undefined;
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    ) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1_000
      : undefined;
  } catch {
    return undefined;
  }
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
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; cur && depth < 4; depth += 1) {
    if (cur instanceof Error) {
      parts.push(cur.message);
      const code = (cur as NodeJS.ErrnoException).code;
      if (typeof code === "string") parts.push(code);
      cur = (cur as { cause?: unknown }).cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return /ETIMEDOUT|ECONNRESET|ENETUNREACH|EAI_AGAIN|socket hang up|EPIPE|ECONNREFUSED|socket disconnected|before secure TLS|EPROTO|ERR_SSL|UND_ERR_SOCKET/i.test(
    parts.join(" "),
  );
}

const PLAYWRIGHT_TRANSIENT_NAV_ERROR_RE =
  /net::ERR_(?:CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_ABORTED|CONNECTION_REFUSED|TIMED_OUT|HTTP2_PROTOCOL_ERROR|SSL_PROTOCOL_ERROR|SOCKET_NOT_CONNECTED|NETWORK_CHANGED|ADDRESS_UNREACHABLE|NAME_NOT_RESOLVED)|Timeout \d+ms exceeded/i;

export function isPlaywrightTransientNavError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return PLAYWRIGHT_TRANSIENT_NAV_ERROR_RE.test(msg);
}

/**
 * Retries transient Chromium navigation resets (e.g. `net::ERR_CONNECTION_RESET`) inside the
 * current browser instance before surfacing a clean `CopilotTransientError` (HTTP 503).
 */
export async function navigatePageWithRetries(
  page: Pick<Page, "goto">,
  url: string,
  opts?: {
    readonly maxAttempts?: number;
    readonly timeoutMs?: number;
    readonly deadlineMs?: number;
    readonly signal?: AbortSignal | undefined;
    readonly baseBackoffMs?: number;
    readonly label?: string;
    readonly log?: (line: string) => void;
  },
): Promise<void> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 6);
  const timeoutMs = Math.max(5_000, opts?.timeoutMs ?? 30_000);
  const baseBackoffMs = Math.max(0, opts?.baseBackoffMs ?? 500);
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (opts?.signal?.aborted) throw new CopilotTurnCancelledError();
    const remaining = opts?.deadlineMs ? opts.deadlineMs - Date.now() : timeoutMs;
    if (opts?.deadlineMs && remaining <= 2_000) break;
    const perAttemptTimeout = opts?.deadlineMs
      ? Math.max(5_000, Math.min(timeoutMs, remaining))
      : timeoutMs;
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: perAttemptTimeout });
      return;
    } catch (err) {
      lastErr = err;
      if (opts?.signal?.aborted) throw new CopilotTurnCancelledError();
      if (!isPlaywrightTransientNavError(err)) throw err;
      const firstLine = (err instanceof Error ? err.message : String(err)).split("\n", 1)[0] ?? "";
      if (attempt < maxAttempts) {
        const delayMs = Math.min(2_500, baseBackoffMs * attempt);
        if (opts?.deadlineMs && Date.now() + delayMs + 3_000 >= opts.deadlineMs) break;
        opts?.log?.(
          `[copilot-web:direct] Navigation retry ${attempt}/${maxAttempts - 1} after transient error: ${firstLine.slice(0, 140)}`,
        );
        if (delayMs > 0) await sleep(delayMs, opts?.signal);
      }
    }
  }

  const rawMsg =
    lastErr instanceof Error
      ? (lastErr.message.split("\n", 1)[0] ?? lastErr.message)
      : String(lastErr ?? "Navigation failed");
  throw new CopilotTransientError(opts?.label ? `${opts.label}: ${rawMsg}` : rawMsg);
}

const MICROSOFT_STATIC_CDN_RE =
  /^https:\/\/([^/]+\.(?:static\.microsoft|cdn\.office\.net|resources\.office\.net|s-microsoft\.com|sharepointonline\.com|msocdn\.com|msftauth\.net)|fa000000129\.officeapps\.live\.com|appsforoffice\.microsoft\.com|common\.online\.office\.com|content\.lifecycle\.office\.net|js\.live\.net)\//i;
const MICROSOFT_CRITICAL_POST_RE =
  /^https:\/\/(login\.microsoftonline\.com\/[^/]+\/oauth2\/v2\.0\/token|powerpoint\.officeapps\.live\.com\/pods\/PodHandler\.ashx\?.*UploadRichContent)/i;

/**
 * Routes static Microsoft CDN GET/HEAD bundles and critical OAuth2 / `UploadRichContent` POSTs
 * through a small keep-alive IPv4 pool with automatic retry + in-memory cache so intermittent TCP
 * resets on cold ephemeral Chromium loads do not break PowerPoint/Copilot bootstrap.
 */
export async function attachResilientMicrosoftBootstrapRoute(
  context: BrowserContext,
  opts?: {
    readonly signal?: AbortSignal | undefined;
    readonly maxAttempts?: number;
    readonly timeoutMs?: number;
  },
): Promise<{
  readonly cleanup: () => void;
  readonly stats: () => {
    readonly routed: number;
    readonly retried: number;
    readonly cacheHits: number;
    readonly errors: number;
  };
}> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 7);
  const timeoutMs = Math.max(5_000, opts?.timeoutMs ?? 14_000);
  const agent = new NodeHttps.Agent({ keepAlive: true, maxSockets: 4, family: 4 });
  const memCache = new Map<
    string,
    { readonly status: number; readonly headers: Record<string, string>; readonly body: Buffer }
  >();
  const activeReqs = new Set<ReturnType<typeof NodeHttps.request>>();
  let destroyed = false;
  let routed = 0;
  let retried = 0;
  let cacheHits = 0;
  let errors = 0;

  const cleanup = () => {
    if (destroyed) return;
    destroyed = true;
    for (const req of activeReqs) {
      try {
        req.destroy();
      } catch {
        // Ignore.
      }
    }
    activeReqs.clear();
    memCache.clear();
    agent.destroy();
  };

  const onAbort = () => cleanup();
  opts?.signal?.addEventListener("abort", onAbort, { once: true });

  const fetchIpv4WithRetry = async (
    urlStr: string,
    method: string,
    reqHeaders: Record<string, string>,
    bodyBuf: Buffer | null,
    cacheable: boolean,
  ): Promise<{
    readonly status: number;
    readonly headers: Record<string, string>;
    readonly body: Buffer;
    readonly attempts: number;
  }> => {
    if (cacheable && method === "GET") {
      const cached = memCache.get(urlStr);
      if (cached) return { ...cached, attempts: 0 };
    }
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (destroyed || opts?.signal?.aborted) throw new CopilotTurnCancelledError();
      try {
        const res = await new Promise<{
          readonly status: number;
          readonly headers: Record<string, string>;
          readonly body: Buffer;
        }>((resolve, reject) => {
          const u = new URL(urlStr);
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(reqHeaders)) {
            const lk = k.toLowerCase();
            if (
              lk === "host" ||
              lk === "connection" ||
              lk === "content-length" ||
              lk.startsWith(":")
            ) {
              continue;
            }
            headers[k] = v;
          }
          headers["accept-encoding"] = "gzip, deflate, br";
          if (bodyBuf && bodyBuf.byteLength > 0) {
            headers["content-length"] = String(bodyBuf.byteLength);
          }
          const req = NodeHttps.request(
            {
              hostname: u.hostname,
              port: u.port || 443,
              path: `${u.pathname}${u.search}`,
              method,
              agent,
              timeout: timeoutMs,
              headers,
            },
            (inc) => {
              const chunks: Buffer[] = [];
              inc.on("data", (chunk: Buffer) => chunks.push(chunk));
              inc.on("end", () => {
                let raw: Buffer = Buffer.concat(chunks);
                const enc = String(inc.headers["content-encoding"] ?? "").toLowerCase();
                try {
                  if (enc === "gzip") raw = NodeZlib.gunzipSync(raw);
                  else if (enc === "deflate") raw = NodeZlib.inflateSync(raw);
                  else if (enc === "br") raw = NodeZlib.brotliDecompressSync(raw);
                } catch {
                  // Keep raw payload if decompression fails.
                }
                const outHeaders: Record<string, string> = {};
                for (const [hk, hv] of Object.entries(inc.headers)) {
                  const lhk = hk.toLowerCase();
                  if (
                    lhk === "content-encoding" ||
                    lhk === "content-length" ||
                    lhk === "transfer-encoding" ||
                    lhk === "connection" ||
                    lhk === "set-cookie"
                  ) {
                    continue;
                  }
                  outHeaders[hk] = Array.isArray(hv) ? hv.join(", ") : String(hv ?? "");
                }
                resolve({ status: inc.statusCode ?? 200, headers: outHeaders, body: raw });
              });
              inc.on("error", reject);
            },
          );
          activeReqs.add(req);
          req.on("close", () => activeReqs.delete(req));
          req.on("timeout", () => req.destroy(new Error("ETIMEDOUT")));
          req.on("error", reject);
          if (bodyBuf && bodyBuf.byteLength > 0) req.write(bodyBuf);
          req.end();
        });
        if (cacheable && method === "GET" && res.status === 200 && memCache.size < 600) {
          memCache.set(urlStr, res);
        }
        return { ...res, attempts: attempt };
      } catch (err) {
        lastErr = err;
        if (destroyed || opts?.signal?.aborted) throw new CopilotTurnCancelledError();
        if (!isTransientNetworkError(err) || attempt === maxAttempts) throw err;
        await sleep(Math.min(1_000, 150 * attempt), opts?.signal);
      }
    }
    throw lastErr;
  };

  await context.route("**/*", async (route) => {
    if (destroyed || opts?.signal?.aborted) {
      await route.abort("aborted").catch(() => {});
      return;
    }
    const req = route.request();
    const url = req.url();
    const method = req.method();
    const isStatic = (method === "GET" || method === "HEAD") && MICROSOFT_STATIC_CDN_RE.test(url);
    const isCriticalPost = method === "POST" && MICROSOFT_CRITICAL_POST_RE.test(url);
    if (!isStatic && !isCriticalPost) {
      await route.continue().catch(() => {});
      return;
    }
    routed += 1;
    try {
      const headers = await req.allHeaders();
      const body = isCriticalPost ? req.postDataBuffer() : null;
      const res = await fetchIpv4WithRetry(url, method, headers, body, isStatic);
      if (res.attempts === 0) cacheHits += 1;
      else if (res.attempts > 1) retried += 1;
      if (destroyed) return;
      await route
        .fulfill({ status: res.status, headers: res.headers, body: res.body })
        .catch(() => {});
    } catch {
      errors += 1;
      if (!destroyed) await route.continue().catch(() => {});
    }
  });

  return {
    cleanup: () => {
      opts?.signal?.removeEventListener("abort", onAbort);
      cleanup();
    },
    stats: () => ({ routed, retried, cacheHits, errors }),
  };
}

export function extForAugLoopImageMime(mimeType: string): string {
  const low = mimeType.trim().toLowerCase().split(";", 1)[0] ?? "";
  if (low === "image/jpeg" || low === "image/jpg") return "jpg";
  if (low === "image/webp") return "webp";
  if (low === "image/gif") return "gif";
  return "png";
}

export function resolveAugLoopFilesUrl(sliceUrl: string): string {
  const parsed = new URL(sliceUrl);
  const protocol = parsed.protocol === "ws:" ? "http:" : "https:";
  return `${protocol}//${parsed.host}/files`;
}

/**
 * Uploads one image directly to the AugLoop slice `/files` endpoint over IPv4 using the exact
 * `multipart/mixed` wire format PowerPoint's web client sends (zero Chromium required).
 */
export async function uploadAugLoopImageDirect(params: {
  readonly sliceUrl: string;
  readonly sessionKey: string;
  readonly origin: string;
  readonly augToken: string;
  readonly image: CopilotTurnImage;
  readonly fileKey: string;
  readonly fileName: string;
  readonly httpOrigin?: string;
  readonly signal?: AbortSignal;
}): Promise<DirectAugLoopUploadedImage> {
  if (params.signal?.aborted) throw new CopilotTurnCancelledError();
  const uploadUrl = new URL(resolveAugLoopFilesUrl(params.sliceUrl));
  const boundary = `file-upload-${NodeCrypto.randomUUID()}`;
  const headerPart = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Type: application/octet-stream\r\n` +
      `Content-Length: ${params.image.data.byteLength}\r\n` +
      `x-key: ${params.fileKey}\r\n` +
      `\r\n`,
    "utf8",
  );
  const footerPart = Buffer.from(`\r\n--${boundary}--`, "utf8");
  const payload = Buffer.concat([headerPart, params.image.data, footerPart]);

  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (params.signal?.aborted) throw new CopilotTurnCancelledError();
    try {
      const res = await new Promise<{ readonly status: number; readonly body: string }>(
        (resolve, reject) => {
          const req = NodeHttps.request(
            {
              protocol: uploadUrl.protocol,
              hostname: uploadUrl.hostname,
              port: uploadUrl.port || 443,
              path: `${uploadUrl.pathname}${uploadUrl.search}`,
              method: "POST",
              family: 4,
              timeout: 30_000,
              headers: {
                Authorization: `Bearer ${params.augToken}`,
                "Content-Type": `multipart/mixed; boundary=${boundary}`,
                "Content-Length": payload.byteLength,
                "x-session-key": params.sessionKey,
                "x-origin": params.origin,
                "x-total-length": String(params.image.data.byteLength),
                Origin: params.httpOrigin ?? "https://powerpoint.officeapps.live.com",
                "User-Agent": DEFAULT_USER_AGENT,
                "Accept-Encoding": "gzip, deflate",
              },
            },
            (incoming) => {
              const chunks: Buffer[] = [];
              incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
              incoming.on("end", () => {
                const raw = Buffer.concat(chunks);
                const enc = String(incoming.headers["content-encoding"] ?? "").toLowerCase();
                try {
                  const decoded =
                    enc === "gzip"
                      ? NodeZlib.gunzipSync(raw)
                      : enc === "deflate"
                        ? NodeZlib.inflateSync(raw)
                        : raw;
                  resolve({ status: incoming.statusCode ?? 0, body: decoded.toString("utf8") });
                } catch {
                  resolve({ status: incoming.statusCode ?? 0, body: raw.toString("utf8") });
                }
              });
              incoming.on("error", reject);
            },
          );
          const onAbort = () => {
            req.destroy(new CopilotTurnCancelledError());
          };
          params.signal?.addEventListener("abort", onAbort, { once: true });
          req.on("close", () => params.signal?.removeEventListener("abort", onAbort));
          req.on("timeout", () => req.destroy(new Error("ETIMEDOUT uploading image to AugLoop")));
          req.on("error", reject);
          req.write(payload);
          req.end();
        },
      );
      if (res.status === 401 || res.status === 403) {
        throw new SeedExpiredError(
          `Direct AugLoop image upload rejected with HTTP ${res.status}: ${res.body.slice(0, 160)}`,
        );
      }
      if (res.status < 200 || res.status >= 300) {
        throw new CopilotTransientError(
          `Direct AugLoop image upload failed (HTTP ${res.status}): ${res.body.slice(0, 200)}`,
        );
      }
      let containerFileId = params.fileKey;
      try {
        const parsed = JSON.parse(res.body) as { fileId?: unknown };
        if (typeof parsed.fileId === "string" && parsed.fileId.trim()) {
          containerFileId = parsed.fileId.trim();
        }
      } catch {
        // Non-JSON response body; fileKey still identifies the uploaded blob.
      }
      return {
        fileId: containerFileId,
        fileKey: params.fileKey,
        fileName: params.fileName,
      };
    } catch (err) {
      lastErr = err;
      if (err instanceof CopilotTurnCancelledError || err instanceof SeedExpiredError) {
        throw err;
      }
      const isNet = isTransientNetworkError(err);
      if (!isNet || attempt === 4) {
        if (isNet) {
          throw new CopilotTransientError(
            `Direct AugLoop image upload network error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        throw err;
      }
      await sleep(500 * (attempt + 1), params.signal);
    }
  }
  throw lastErr;
}

/** IPv4-only HTTPS POST helper (avoids Node 24 Happy Eyeballs IPv6 timeouts on Linux). */
async function postFormIpv4(
  urlStr: string,
  form: URLSearchParams,
  extraHeaders: Readonly<Record<string, string>> = {},
): Promise<{ readonly status: number; readonly body: string }> {
  const payload = form.toString();
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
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
              timeout: 25_000,
              headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                "Content-Length": Buffer.byteLength(payload),
                "Accept-Encoding": "gzip, deflate",
                ...extraHeaders,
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
          req.on("timeout", () => {
            req.destroy(new Error("HTTPS request timed out (ETIMEDOUT)"));
          });
          req.on("error", reject);
          req.write(payload);
          req.end();
        },
      );
    } catch (err) {
      lastErr = err;
      if (!isTransientNetworkError(err) || attempt === 4) throw err;
      await sleep(500 * (attempt + 1));
    }
  }
  throw lastErr;
}

export async function exchangeMicrosoftRefreshToken(
  refreshToken: string,
  userAgent = DEFAULT_USER_AGENT,
): Promise<DirectAugLoopTokenResponse> {
  const form = new URLSearchParams({
    client_id: PPT_SPA_CLIENT_ID,
    redirect_uri: PPT_SPA_REDIRECT_URI,
    scope: AUGLOOP_SCOPE,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const res = await postFormIpv4(MS_TOKEN_URL, form, {
    Origin: POWERPOINT_ORIGIN,
    "User-Agent": userAgent,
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
      `Microsoft token endpoint returned non-JSON HTTP ${res.status}.`,
    );
  }
  if (res.status !== 200 || !parsed.access_token) {
    const code = parsed.error ?? `http_${res.status}`;
    if (/invalid_grant|interaction_required|login_required|consent_required/i.test(code)) {
      throw new SeedExpiredError(`Microsoft OAuth refresh token expired (${code}).`);
    }
    throw new CopilotTransientError(
      `Microsoft OAuth token refresh failed (${code}: ${(parsed.error_description ?? "").slice(0, 160)}).`,
    );
  }
  const now = Date.now();
  const accessTokenExpiresAt =
    decodeJwtExpiryMs(parsed.access_token) ?? now + Number(parsed.expires_in ?? 3600) * 1_000;
  const refreshTokenExpiresAt =
    typeof parsed.refresh_token_expires_in === "number"
      ? now + parsed.refresh_token_expires_in * 1_000
      : undefined;
  return {
    accessToken: parsed.access_token,
    accessTokenExpiresAt,
    ...(parsed.refresh_token ? { refreshToken: parsed.refresh_token } : {}),
    ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
  };
}

export function readDirectSessionState(
  profileDir: string,
): DirectAugLoopPersistedState | undefined {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(profileDir, "direct-session.json"), "utf8");
    const parsed = JSON.parse(raw) as DirectAugLoopPersistedState;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      parsed.version === 1 &&
      typeof parsed.lanes === "object" &&
      parsed.lanes !== null
    ) {
      return parsed;
    }
  } catch {
    // Missing or unreadable.
  }
  return undefined;
}

export function writeDirectSessionState(
  profileDir: string,
  state: DirectAugLoopPersistedState,
): void {
  NodeFS.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const target = NodePath.join(profileDir, "direct-session.json");
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, target);
}

export function clearDirectSessionState(profileDir: string): void {
  try {
    NodeFS.rmSync(NodePath.join(profileDir, "direct-session.json"), { force: true });
  } catch {
    // Ignore.
  }
}

function mapModelToAgentModelType(model: CopilotWebModelSpec): string | undefined {
  const id = model.xavierModelId?.trim();
  if (!id || id.toLowerCase() === "auto") return undefined;
  return id;
}

function normalizeEffort(raw: string | undefined): string | undefined {
  const val = raw?.trim().toLowerCase();
  if (!val) return undefined;
  if (["low", "medium", "high", "xhigh", "max"].includes(val)) return val;
  return undefined;
}

export function trimHistory(
  history: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly content: string }>,
): Array<{ readonly role: "user" | "assistant"; readonly content: string }> {
  if (history.length <= 2) return [...history];
  // Preserve the opening user/assistant pair (protocol + goal + initial compliant turn) so
  // role alternation stays intact and intermediate turns are trimmed in whole pairs.
  const hasOpeningPair = history[0]?.role === "user" && history[1]?.role === "assistant";
  const headCount = hasOpeningPair ? 2 : 1;
  let out: Array<{ readonly role: "user" | "assistant"; readonly content: string }>;
  if (history.length > MAX_HISTORY_MESSAGES) {
    let tailCount = MAX_HISTORY_MESSAGES - headCount;
    let tail = history.slice(-tailCount);
    if (hasOpeningPair && tail[0]?.role === "assistant" && tailCount > 1) {
      tailCount -= 1;
      tail = history.slice(-tailCount);
    }
    out = [...history.slice(0, headCount), ...tail];
  } else {
    out = [...history];
  }
  const minKeep = hasOpeningPair ? 4 : 3;
  let total = out.reduce((sum, item) => sum + item.content.length, 0);
  while (out.length > minKeep && total > MAX_HISTORY_CHARS) {
    const canDropPair =
      hasOpeningPair &&
      out.length - 2 >= minKeep &&
      out[headCount]?.role === "user" &&
      out[headCount + 1]?.role === "assistant";
    const dropCount = canDropPair ? 2 : 1;
    const removed = out.splice(headCount, dropCount);
    for (const item of removed) total -= item.content.length;
  }
  return out;
}

export class DirectAugLoopEngine {
  private readonly profileDir: string;
  private readonly storageStatePath: string;
  private readonly browserPath: string | undefined;
  private readonly deckUrlOverride: string | undefined;
  private readonly maxLaneCount: number;
  private readonly idleCloseMs: number;
  private readonly turnTimeoutMs: number;
  private readonly firstResponseTimeoutMs: number | undefined;
  private readonly log: (line: string) => void;
  private readonly createWebSocket: (
    url: string,
    headers: Readonly<Record<string, string>>,
  ) => DirectAugLoopSocketLike;
  private readonly refreshTokenFn: (refreshToken: string) => Promise<DirectAugLoopTokenResponse>;
  private readonly seedLaneFn:
    | ((lane: number, signal?: AbortSignal) => Promise<DirectAugLoopSeedResult>)
    | undefined;
  private readonly uploadImageFn: NonNullable<DirectAugLoopEngineOptions["uploadImageFn"]>;

  private readonly undiciDispatcher: UndiciAgent;
  private readonly lanes = new Map<number, DirectLaneRuntime>();
  private state: DirectAugLoopPersistedState;
  private epochCounter = 0;
  private readonly shared: DirectSharedTransport = {
    ws: undefined,
    wsReady: false,
    keepaliveTimer: undefined,
    provisionedToken: undefined,
    cvBase: NodeCrypto.randomBytes(16).toString("base64").replace(/=+$/, ""),
    seq: 0,
    pendingQueries: new Map(),
    connectInFlight: undefined,
  };
  private refreshInFlight: Promise<string> | undefined;
  private activeSeedPromise: Promise<DirectAugLoopLaneSeed> | undefined;
  private activeSeedAbort: AbortController | undefined;
  private activeSeedWaiters = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private activeTurns = 0;

  constructor(options: DirectAugLoopEngineOptions) {
    this.profileDir = expandHome(options.profileDir);
    this.storageStatePath = NodePath.join(this.profileDir, "storage-state.json");
    this.browserPath = options.browserPath;
    this.deckUrlOverride = options.deckUrl;
    this.maxLaneCount = Math.max(1, options.maxLanes ?? 2);
    this.idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    this.turnTimeoutMs = options.turnTimeoutMs ?? TURN_TIMEOUT_MS;
    this.firstResponseTimeoutMs = options.firstResponseTimeoutMs;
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
      ((rt) => exchangeMicrosoftRefreshToken(rt, this.resolveUserAgent()));
    this.seedLaneFn = options.seedLaneFn;
    this.uploadImageFn = options.uploadImageFn ?? uploadAugLoopImageDirect;
    this.state = readDirectSessionState(this.profileDir) ?? {
      version: 1,
      lanes: {},
      updatedAt: new Date().toISOString(),
    };
  }

  maxLanes(): number {
    return this.maxLaneCount;
  }

  laneEpoch(lane: number): number {
    return this.getLane(lane).epoch;
  }

  private isSeedValid(seed: DirectAugLoopLaneSeed | undefined): seed is DirectAugLoopLaneSeed {
    if (!seed) return false;
    return (
      Boolean(
        seed.sessionKey && seed.sliceUrl && seed.anonymousToken && seed.partData.length > 0,
      ) && seed.anonymousTokenExpiresAt > Date.now() + ANON_TOKEN_REFRESH_LEAD_MS
    );
  }

  private getValidSharedSeed(): DirectAugLoopLaneSeed | undefined {
    const primary = this.state.lanes["0"];
    if (this.isSeedValid(primary)) return primary;
    for (const seed of Object.values(this.state.lanes)) {
      if (this.isSeedValid(seed)) return seed;
    }
    return undefined;
  }

  hasValidSeed(_lane = 0): boolean {
    return this.getValidSharedSeed() !== undefined;
  }

  getStatusSummary(): {
    readonly seededLanes: number;
    readonly hasRefreshToken: boolean;
    readonly augTokenExpiresAt: string | null;
  } {
    const now = Date.now();
    const seededLanes = Object.values(this.state.lanes).filter(
      (s) => s.anonymousTokenExpiresAt > now,
    ).length;
    return {
      seededLanes,
      hasRefreshToken: Boolean(this.state.refreshToken),
      augTokenExpiresAt: this.state.augTokenExpiresAt
        ? new Date(this.state.augTokenExpiresAt).toISOString()
        : null,
    };
  }

  private clampLane(lane: number): number {
    return Math.max(0, Math.min(this.maxLaneCount - 1, Math.trunc(lane)));
  }

  private getLane(lane: number): DirectLaneRuntime {
    const key = this.clampLane(lane);
    let rt = this.lanes.get(key);
    if (!rt) {
      rt = {
        lane: key,
        epoch: (this.epochCounter += 1),
        conversationId: undefined,
        previousResponseId: undefined,
        history: [],
        queue: Promise.resolve(),
        active: false,
        lastUsed: Date.now(),
      };
      this.lanes.set(key, rt);
    }
    return rt;
  }

  private resolveUserAgent(): string {
    return readCopilotSessionState(this.profileDir)?.userAgent || DEFAULT_USER_AGENT;
  }

  private resolveDeckUrl(): string {
    const saved = readCopilotSessionState(this.profileDir);
    return (
      this.deckUrlOverride?.trim() ||
      process.env.COPILOT_WEB_DECK_URL?.trim() ||
      saved?.deckUrl?.trim() ||
      POWERPOINT_HOME_URL
    );
  }

  private persistState(patch: {
    readonly refreshToken?: string | undefined;
    readonly refreshTokenExpiresAt?: number | undefined;
    readonly augToken?: string | undefined;
    readonly augTokenExpiresAt?: number | undefined;
    readonly lanes?: Readonly<Record<string, DirectAugLoopLaneSeed>>;
  }): void {
    const refreshToken = "refreshToken" in patch ? patch.refreshToken : this.state.refreshToken;
    const refreshTokenExpiresAt =
      "refreshTokenExpiresAt" in patch
        ? patch.refreshTokenExpiresAt
        : this.state.refreshTokenExpiresAt;
    const augToken = "augToken" in patch ? patch.augToken : this.state.augToken;
    const augTokenExpiresAt =
      "augTokenExpiresAt" in patch ? patch.augTokenExpiresAt : this.state.augTokenExpiresAt;
    this.state = {
      version: 1,
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
      ...(augToken !== undefined ? { augToken } : {}),
      ...(augTokenExpiresAt !== undefined ? { augTokenExpiresAt } : {}),
      lanes: patch.lanes ?? this.state.lanes,
      updatedAt: new Date().toISOString(),
    };
    writeDirectSessionState(this.profileDir, this.state);
  }

  private closeSharedSocket(reason?: Error): void {
    const sh = this.shared;
    if (sh.keepaliveTimer) {
      clearInterval(sh.keepaliveTimer);
      sh.keepaliveTimer = undefined;
    }
    const ws = sh.ws;
    sh.ws = undefined;
    sh.wsReady = false;
    sh.provisionedToken = undefined;
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore.
      }
    }
    if (sh.pendingQueries.size > 0) {
      const err = reason ?? new CopilotTransientError("Direct AugLoop WebSocket closed.");
      for (const pending of sh.pendingQueries.values()) {
        pending.reject(err);
      }
      sh.pendingQueries.clear();
    }
  }

  private invalidateSharedSeed(): void {
    this.closeSharedSocket();
    for (const rt of this.lanes.values()) {
      rt.conversationId = undefined;
      rt.previousResponseId = undefined;
      rt.history = [];
      rt.epoch = this.epochCounter += 1;
    }
    this.persistState({ lanes: {} });
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleCloseMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.activeTurns > 0) return;
      this.closeSharedSocket();
    }, this.idleCloseMs);
    this.idleTimer.unref();
  }

  /**
   * Reconnects the shared PowerPoint AugLoop WebSocket after a transient drop (e.g. code=1006)
   * without discarding any lane's client-side conversation history, so the turn retries on the
   * same warm conversation instead of forcing a cold full-history replay.
   */
  async reconnectSocket(): Promise<void> {
    if (this.shared.pendingQueries.size > 0 || this.shared.connectInFlight) return;
    if (this.shared.wsReady && this.shared.ws?.readyState === 1) return;
    this.closeSharedSocket();
  }

  async recoverLane(lane?: number): Promise<void> {
    const targets = lane === undefined ? [...this.lanes.values()] : [this.getLane(lane)];
    for (const rt of targets) {
      if (lane === undefined && rt.active) continue;
      rt.conversationId = undefined;
      rt.previousResponseId = undefined;
      rt.history = [];
      rt.epoch = this.epochCounter += 1;
    }
    // Never tear down a shared WS that another lane is actively connecting, actively using,
    // or has already re-established cleanly (the socket close handler already clears dead ones).
    if (this.shared.pendingQueries.size > 0 || this.shared.connectInFlight) return;
    if (lane !== undefined && this.shared.wsReady && this.shared.ws?.readyState === 1) return;
    this.closeSharedSocket();
  }

  async resetLane(lane?: number): Promise<void> {
    const targets = lane === undefined ? [...this.lanes.values()] : [this.getLane(lane)];
    for (const rt of targets) {
      rt.conversationId = undefined;
      rt.previousResponseId = undefined;
      rt.history = [];
      rt.epoch = this.epochCounter += 1;
    }
    // Never disrupt other lanes' active turns or in-flight reconnect, or discard a valid 24h seed.
    if (this.shared.pendingQueries.size > 0 || this.shared.connectInFlight) return;
    const existing = this.getValidSharedSeed();
    const seededAtMs = existing?.seededAt ? Date.parse(existing.seededAt) : 0;
    if (existing && Number.isFinite(seededAtMs) && Date.now() - seededAtMs < 5 * 60_000) {
      this.closeSharedSocket();
    } else if (lane === undefined) {
      this.invalidateSharedSeed();
    } else {
      this.closeSharedSocket();
    }
  }

  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.activeSeedAbort?.abort();
    this.closeSharedSocket();
    for (const rt of this.lanes.values()) {
      rt.conversationId = undefined;
      rt.previousResponseId = undefined;
      rt.history = [];
      rt.epoch = this.epochCounter += 1;
    }
    await this.undiciDispatcher.close().catch(() => {});
  }

  /** Returns a valid AugLoop access token, refreshing via serialized OAuth2 flow if near expiry. */
  async ensureAugToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.state.augToken &&
      this.state.augTokenExpiresAt &&
      this.state.augTokenExpiresAt > now + TOKEN_REFRESH_LEAD_MS
    ) {
      return this.state.augToken;
    }

    if (this.refreshInFlight) return this.refreshInFlight;

    const rt = this.state.refreshToken;
    if (!rt) {
      throw new SeedExpiredError("No cached Microsoft refresh token; session seed required.");
    }

    this.refreshInFlight = (async () => {
      try {
        const res = await this.refreshTokenFn(rt);
        this.persistState({
          augToken: res.accessToken,
          augTokenExpiresAt: res.accessTokenExpiresAt,
          ...(res.refreshToken ? { refreshToken: res.refreshToken } : {}),
          ...(res.refreshTokenExpiresAt
            ? { refreshTokenExpiresAt: res.refreshTokenExpiresAt }
            : {}),
        });
        const minsLeft = Math.round((res.accessTokenExpiresAt - Date.now()) / 60_000);
        this.log(
          `[copilot-web:direct] Refreshed AugLoop OAuth2 access token directly (valid ~${minsLeft}m, zero Chromium).`,
        );
        return res.accessToken;
      } catch (err) {
        if (err instanceof SeedExpiredError) {
          this.persistState({
            refreshToken: undefined,
            refreshTokenExpiresAt: undefined,
            augToken: undefined,
            augTokenExpiresAt: undefined,
          });
        }
        throw err;
      } finally {
        this.refreshInFlight = undefined;
      }
    })();

    return this.refreshInFlight;
  }

  /**
   * Ensures ONE valid 24h seeded AugLoop session exists for the shared multiplexed WebSocket.
   * All parallel lanes share this single seed (isolated by queryId & conversationId), so lanes 1..N
   * never launch extra Chromium bootstraps.
   */
  private async ensureSharedSeed(
    forceReseed: boolean,
    signal?: AbortSignal,
  ): Promise<DirectAugLoopLaneSeed> {
    if (signal?.aborted) throw new CopilotTurnCancelledError();
    const existing = this.getValidSharedSeed();
    if (!forceReseed && existing) {
      return existing;
    }

    // Single-flight seeding: all concurrent callers share ONE bootstrap attempt (so a transient
    // failure never triggers a serial storm of Chromium launches), and each caller aborts cleanly.
    if (!this.activeSeedPromise) {
      const seedAc = new AbortController();
      this.activeSeedAbort = seedAc;
      const seedPromise = (async () => {
        const recheck = this.getValidSharedSeed();
        if (!forceReseed && recheck) {
          return recheck;
        }
        let res: DirectAugLoopSeedResult;
        try {
          res = this.seedLaneFn
            ? await this.seedLaneFn(0, seedAc.signal)
            : await this.seedLaneViaPlaywright(0, seedAc.signal);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.log(`[copilot-web:direct] AugLoop session seed failed: ${msg}`);
          throw err;
        }
        this.persistState({
          lanes: { "0": res.laneSeed },
          ...(res.augToken ? { augToken: res.augToken } : {}),
          ...(res.augTokenExpiresAt ? { augTokenExpiresAt: res.augTokenExpiresAt } : {}),
          ...(res.refreshToken ? { refreshToken: res.refreshToken } : {}),
          ...(res.refreshTokenExpiresAt
            ? { refreshTokenExpiresAt: res.refreshTokenExpiresAt }
            : {}),
        });
        for (const laneRt of this.lanes.values()) {
          laneRt.conversationId = undefined;
          laneRt.previousResponseId = undefined;
          laneRt.history = [];
          laneRt.epoch = this.epochCounter += 1;
        }
        return res.laneSeed;
      })();
      this.activeSeedPromise = seedPromise;
      const clearSeed = () => {
        if (this.activeSeedPromise === seedPromise) {
          this.activeSeedPromise = undefined;
          this.activeSeedAbort = undefined;
        }
      };
      void seedPromise.then(clearSeed, clearSeed);
    }

    const sharedPromise = this.activeSeedPromise;
    const sharedAbort = this.activeSeedAbort;
    this.activeSeedWaiters += 1;
    try {
      return await this.raceWithAbort(sharedPromise, signal);
    } finally {
      this.activeSeedWaiters = Math.max(0, this.activeSeedWaiters - 1);
      if (this.activeSeedWaiters === 0 && this.activeSeedAbort === sharedAbort) {
        sharedAbort?.abort();
      }
    }
  }

  /**
   * Launches an ephemeral headless Chromium using read-only `storage-state.json` (never locks
   * `chrome-profile`), captures the seeded AugLoop session + partData + OAuth tokens, refreshes
   * `storage-state.json`, and closes Chromium immediately.
   */
  private async seedLaneViaPlaywright(
    lane: number,
    signal?: AbortSignal,
  ): Promise<DirectAugLoopSeedResult> {
    if (signal?.aborted) throw new CopilotTurnCancelledError();
    if (!NodeFS.existsSync(this.storageStatePath)) {
      throw new CopilotAuthRequiredError(
        "No Microsoft Copilot Web storage state found. Run `codex-copilot-web --signin` first.",
      );
    }

    const t0 = Date.now();
    this.log(
      `[copilot-web:direct] Seeding AugLoop session for lane ${lane} (one-time ephemeral headless bootstrap)...`,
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

    let sessionInit:
      | {
          sessionKey?: string;
          sliceUrl?: string;
          sessionUrlBase?: string;
          origin?: string;
          routingSessionKey?: string;
          anonymousToken?: string;
          tokenExpirationSeconds?: number;
        }
      | undefined;
    let augToken: string | undefined;
    let augTokenExpiresAt: number | undefined;
    let refreshToken: string | undefined;
    let refreshTokenExpiresAt: number | undefined;
    let partData: DirectAugLoopPart[] = [];
    let clientMetadata: Record<string, unknown> | undefined;
    let fileUrl: string | undefined;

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

      let pptAspxFailed = false;
      context.on("response", async (res) => {
        const u = res.url();
        if (u.includes("UploadRichContent") && res.status() === 200) {
          try {
            const json = (await res.json()) as {
              partData?: Array<{ partKey?: string; metadata?: { filename?: string } }>;
            };
            if (Array.isArray(json.partData) && json.partData.length > 0) {
              partData = json.partData
                .filter((p): p is { partKey: string; metadata?: { filename?: string } } =>
                  Boolean(p.partKey),
                )
                .map((p) => ({
                  key: p.partKey,
                  ...(p.metadata?.filename ? { name: p.metadata.filename } : {}),
                }));
            }
          } catch {
            // Ignore.
          }
        } else if (u.includes("oauth2/v2.0/token") && res.status() === 200) {
          try {
            const json = (await res.json()) as {
              access_token?: string;
              expires_in?: number;
              refresh_token?: string;
              refresh_token_expires_in?: number;
              scope?: string;
            };
            const post = res.request().postData() ?? "";
            const cid = new URLSearchParams(post).get("client_id");
            if (json.refresh_token && cid === PPT_SPA_CLIENT_ID) {
              refreshToken = json.refresh_token;
              if (typeof json.refresh_token_expires_in === "number") {
                refreshTokenExpiresAt = Date.now() + json.refresh_token_expires_in * 1_000;
              }
            }
            if (json.access_token && (json.scope ?? "").toLowerCase().includes("augloop")) {
              augToken = json.access_token;
              augTokenExpiresAt =
                decodeJwtExpiryMs(json.access_token) ??
                Date.now() + Number(json.expires_in ?? 3600) * 1_000;
            }
          } catch {
            // Ignore.
          }
        }
      });

      const attachListeners = (targetPage: typeof page) => {
        targetPage.on("requestfailed", (req) => {
          const u = req.url();
          const errText = req.failure()?.errorText ?? "";
          if (
            u.includes("powerpoint.officeapps.live.com/pods/ppt.aspx") &&
            isPlaywrightTransientNavError(errText)
          ) {
            pptAspxFailed = true;
          }
        });
        targetPage.on("websocket", (ws) => {
          if (!/augloop\.(office\.com|svc\.cloud\.microsoft)/i.test(ws.url())) return;
          ws.on("framesent", (ev) => {
            if (typeof ev.payload !== "string") return;
            if (ev.payload.includes("PowerPointSessionInitMessage")) {
              try {
                const m = JSON.parse(ev.payload) as {
                  clientMetadata?: Record<string, unknown>;
                  fileUrl?: string;
                };
                if (m.clientMetadata) clientMetadata = m.clientMetadata;
                if (m.fileUrl) fileUrl = m.fileUrl;
              } catch {
                // Ignore.
              }
            } else if (ev.payload.includes("TokenProvisionMessage")) {
              try {
                const m = JSON.parse(ev.payload) as { authToken?: string };
                if (m.authToken) {
                  augToken = m.authToken;
                  augTokenExpiresAt = decodeJwtExpiryMs(m.authToken) ?? Date.now() + 7 * 3_600_000;
                }
              } catch {
                // Ignore.
              }
            }
          });
          ws.on("framereceived", (ev) => {
            if (typeof ev.payload !== "string") return;
            if (ev.payload.includes("SessionInitResponse")) {
              try {
                const m = JSON.parse(ev.payload) as typeof sessionInit;
                if (m?.sessionKey && m.anonymousToken && m.sliceUrl) {
                  sessionInit = m;
                }
              } catch {
                // Ignore.
              }
            } else if (ev.payload.includes("PptAgentExperimentalGetModelContractAnnotation")) {
              try {
                const m = JSON.parse(ev.payload) as {
                  ops?: Array<{
                    items?: Array<{
                      body?: {
                        models?: Array<{
                          modelId?: string;
                          displayName?: string;
                          family?: string;
                          availabilityState?: string;
                        }>;
                      };
                    }>;
                  }>;
                };
                const models = m.ops?.[0]?.items?.[0]?.body?.models;
                if (Array.isArray(models) && models.length > 0) {
                  const discovered = models
                    .filter((item) => item.availabilityState === "available" && item.displayName)
                    .map((item) => ({
                      ...(item.modelId ? { id: item.modelId } : {}),
                      ...(item.family ? { group: item.family } : {}),
                      label: item.displayName!,
                    }));
                  const prev = readCopilotSessionState(this.profileDir);
                  if (prev) {
                    writeCopilotSessionState(this.profileDir, {
                      ...prev,
                      discoveredModels: discovered,
                      updatedAt: new Date().toISOString(),
                    });
                  }
                }
              } catch {
                // Ignore.
              }
            }
          });
        });
      };

      attachListeners(page);
      let activePage = page;
      const deadline = Date.now() + SEED_DEADLINE_MS;
      const deckUrl = this.resolveDeckUrl();
      await navigatePageWithRetries(activePage, deckUrl, {
        maxAttempts: 6,
        timeoutMs: 30_000,
        deadlineMs: deadline,
        signal,
        label: "AugLoop session bootstrap navigation failed",
        log: this.log,
      });

      // Wait briefly if a silent cookie-based SSO bounce through login.microsoftonline.com is running.
      for (let ssoWait = 0; ssoWait < 25 && isMicrosoftAuthHost(activePage.url()); ssoWait += 1) {
        await sleep(1_000, signal);
      }
      if (isMicrosoftAuthHost(activePage.url())) {
        throw new CopilotAuthRequiredError(
          "Microsoft session expired and redirected to login. Run `codex-copilot-web --signin`.",
        );
      }

      if (!activePage.url().includes("/open/")) {
        const hasSignInCta = await activePage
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
        const blankBtn = activePage
          .locator(
            'button:has-text("Create blank presentation"), button:has-text("Blank presentation"), a:has-text("Blank presentation")',
          )
          .first();
        if (await blankBtn.isVisible().catch(() => false)) {
          const beforePages = new Set(context.pages());
          await blankBtn.click({ timeout: 5_000 }).catch(() => {});
          await sleep(8_000, signal);
          const newTab = context.pages().find((p) => !beforePages.has(p) && !p.isClosed());
          if (newTab) {
            activePage = newTab;
            attachListeners(activePage);
          }
          const openedUrl = activePage.url();
          if (openedUrl.includes("/open/")) {
            const prev = readCopilotSessionState(this.profileDir);
            writeCopilotSessionState(this.profileDir, {
              ...(prev ?? { logged_in: true }),
              logged_in: true,
              deckUrl: openedUrl,
              updatedAt: new Date().toISOString(),
            });
          }
        }
      }

      // Wait for WacFrame_PowerPoint_0 and enabled "Chat with Copilot" button.
      // Navigate directly back to `deckUrl` (never `page.reload()`, which gets stuck if PowerPoint
      // redirected to `/open/onedrive/error/` or `chrome-error://`) whenever a frame load drops.
      let wacFrame: ReturnType<typeof activePage.frames>[number] | undefined;
      let authHostTicks = 0;
      let notReadyTicks = 0;
      let reloadCount = 0;
      const renavigateDeck = async (reason: string) => {
        reloadCount += 1;
        notReadyTicks = 0;
        sessionInit = undefined;
        partData = [];
        this.log(`[copilot-web:direct] ${reason}; navigating back to deck (${reloadCount}/4)...`);
        await sleep(500, signal);
        await navigatePageWithRetries(activePage, deckUrl, {
          maxAttempts: 4,
          timeoutMs: 25_000,
          deadlineMs: deadline,
          signal,
          log: this.log,
        }).catch(() => {});
        pptAspxFailed = false;
      };
      for (let i = 0; i < 85 && Date.now() < deadline; i += 1) {
        if (signal?.aborted) throw new CopilotTurnCancelledError();
        const curUrl = activePage.url();
        if (isMicrosoftAuthHost(curUrl)) {
          authHostTicks += 1;
          if (authHostTicks >= 25) {
            throw new CopilotAuthRequiredError(
              "Microsoft session expired and redirected to login. Run `codex-copilot-web --signin`.",
            );
          }
          await sleep(1_000, signal);
          continue;
        }
        authHostTicks = 0;
        if (
          (/\/error(?:\/|$|\?)/i.test(curUrl) ||
            curUrl.startsWith("chrome-error://") ||
            pptAspxFailed) &&
          reloadCount < 4 &&
          Date.now() + 20_000 < deadline
        ) {
          const reason = pptAspxFailed
            ? "PowerPoint editor frame request dropped"
            : "PowerPoint shell landed on error page";
          pptAspxFailed = false;
          await renavigateDeck(reason);
          continue;
        }
        wacFrame = activePage
          .frames()
          .find((f) => f.url().includes("powerpoint.officeapps.live.com/pods/ppt.aspx"));
        if (
          wacFrame &&
          (await wacFrame
            .locator('button[aria-label="Chat with Copilot"]')
            .first()
            .isEnabled()
            .catch(() => false))
        ) {
          break;
        }
        notReadyTicks += 1;
        const staleThreshold = wacFrame ? 22 : 12;
        if (notReadyTicks >= staleThreshold && reloadCount < 4 && Date.now() + 20_000 < deadline) {
          await renavigateDeck(
            wacFrame
              ? "PowerPoint Copilot button did not become ready"
              : "PowerPoint editor frame not loaded yet",
          );
          continue;
        }
        await sleep(1_000, signal);
      }

      if (!wacFrame) {
        throw new CopilotTransientError(
          "PowerPoint editor frame did not load during AugLoop session bootstrap.",
        );
      }

      // Click "Chat with Copilot" only while the Copilot taskpane drawer is still collapsed
      // (width < 200): PowerPoint pre-warms the iframe at width=0 before sliding open to ~380px,
      // and clicking the toggle again once open closes the pane before UploadRichContent finishes.
      let lastDrawerWidth = 0;
      for (
        let attempt = 1;
        attempt <= 6 &&
        Date.now() < deadline &&
        (partData.length === 0 || !sessionInit?.sessionKey);
        attempt += 1
      ) {
        if (signal?.aborted) throw new CopilotTurnCancelledError();
        lastDrawerWidth = await wacFrame
          .evaluate(() => {
            const ifr = [...document.querySelectorAll("iframe")].find(
              (f) => (f.src || "").includes("fa000000129") || (f.src || "").includes("taskpane"),
            );
            return ifr ? Math.round(ifr.getBoundingClientRect().width) : 0;
          })
          .catch(() => 0);
        if (lastDrawerWidth < 200) {
          await wacFrame
            .locator('button[aria-label="Chat with Copilot"]')
            .first()
            .click({ timeout: 5_000 })
            .catch(() => {});
        }
        for (
          let tick = 0;
          tick < 8 && Date.now() < deadline && (partData.length === 0 || !sessionInit?.sessionKey);
          tick += 1
        ) {
          await sleep(1_000, signal);
          const cop = activePage
            .frames()
            .find((f) => f.url().includes("fa000000129") || f.url().includes("taskpane.html"));
          if (cop) {
            const box = cop.locator('[aria-label="Type your message"]').first();
            if (await box.isVisible().catch(() => false)) {
              await box.click({ timeout: 1_500, force: true }).catch(() => {});
            }
          }
        }
      }

      // Fall back to reading MSAL refresh token from localStorage if not seen on network.
      if (!refreshToken) {
        const found = await activePage
          .evaluate((targetClientId) => {
            const out: Array<{ secret: string; expiresOn: number }> = [];
            for (const key of Object.keys(localStorage)) {
              if (!key.startsWith("msal.")) continue;
              try {
                const entry = JSON.parse(localStorage.getItem(key) ?? "") as {
                  credentialType?: string;
                  clientId?: string;
                  secret?: string;
                  expiresOn?: string | number;
                };
                if (
                  entry.credentialType === "RefreshToken" &&
                  entry.secret &&
                  (!entry.clientId || entry.clientId === targetClientId)
                ) {
                  out.push({ secret: entry.secret, expiresOn: Number(entry.expiresOn ?? 0) });
                }
              } catch {
                // Ignore.
              }
            }
            return out.sort((a, b) => b.expiresOn - a.expiresOn)[0];
          }, PPT_SPA_CLIENT_ID)
          .catch(() => undefined);
        if (found?.secret) {
          refreshToken = found.secret;
          if (found.expiresOn > 0) refreshTokenExpiresAt = found.expiresOn * 1_000;
        }
      }

      // Refresh storage-state.json cookies while preserving localStorage of unvisited origins.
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

      const routeStats = bootstrapRoute.stats();
      if (
        !sessionInit?.sessionKey ||
        !sessionInit.sliceUrl ||
        !sessionInit.origin ||
        !sessionInit.anonymousToken ||
        partData.length === 0
      ) {
        throw new CopilotTransientError(
          `AugLoop session bootstrap incomplete (session=${Boolean(sessionInit?.sessionKey)}, parts=${partData.length}, drawerWidth=${lastDrawerWidth}, cdnRetried=${routeStats.retried}).`,
        );
      }

      const now = Date.now();
      const anonExpiry =
        decodeJwtExpiryMs(sessionInit.anonymousToken) ??
        now + Number(sessionInit.tokenExpirationSeconds ?? 86_400) * 1_000;

      const laneSeed: DirectAugLoopLaneSeed = {
        sessionKey: sessionInit.sessionKey,
        sliceUrl: sessionInit.sliceUrl,
        ...(sessionInit.sessionUrlBase ? { sessionUrlBase: sessionInit.sessionUrlBase } : {}),
        origin: sessionInit.origin,
        ...(sessionInit.routingSessionKey
          ? { routingSessionKey: sessionInit.routingSessionKey }
          : {}),
        anonymousToken: sessionInit.anonymousToken,
        anonymousTokenExpiresAt: anonExpiry,
        partData,
        fileUrl: fileUrl || activePage.url(),
        ...(clientMetadata ? { clientMetadata } : {}),
        seededAt: new Date().toISOString(),
      };

      const sliceHost = (() => {
        try {
          return new URL(laneSeed.sliceUrl).hostname;
        } catch {
          return "augloop";
        }
      })();
      this.log(
        `[copilot-web:direct] Seeded lane ${lane} in ${Date.now() - t0}ms (slice=${sliceHost}, parts=${partData.length}, hasAugToken=${Boolean(augToken)}, hasRefreshToken=${Boolean(refreshToken)}, cdnRetried=${routeStats.retried}, cacheHits=${routeStats.cacheHits}); Chromium closed.`,
      );

      return {
        laneSeed,
        ...(augToken ? { augToken } : {}),
        ...(augTokenExpiresAt ? { augTokenExpiresAt } : {}),
        ...(refreshToken ? { refreshToken } : {}),
        ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
        deckUrl: activePage.url(),
      };
    } finally {
      bootstrapRoute?.cleanup();
      await bootstrapContext?.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
      await browser.close().catch(() => {});
    }
  }

  private nextCv(): string {
    this.shared.seq += 1;
    return `${this.shared.cvBase}.${this.shared.seq}`;
  }

  private nextMsgId(): string {
    this.shared.seq += 1;
    return `c${this.shared.seq}`;
  }

  private sendFrame(obj: Record<string, unknown>): void {
    const ws = this.shared.ws;
    if (!ws || ws.readyState !== 1) {
      throw new CopilotTransientError("Direct AugLoop WebSocket is not open.");
    }
    ws.send(JSON.stringify(obj));
  }

  private raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(new CopilotTurnCancelledError());
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new CopilotTurnCancelledError());
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  }

  private async ensureSharedConnected(
    seed: DirectAugLoopLaneSeed,
    augToken: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) throw new CopilotTurnCancelledError();
    const sh = this.shared;
    if (sh.ws && sh.ws.readyState === 1 && sh.wsReady) {
      // Re-provision refreshed AugLoop token on existing open socket if it rotated.
      if (sh.provisionedToken !== augToken) {
        this.sendFrame({
          authToken: augToken,
          version: 1,
          H_: {
            T_: "AugLoop_Session_Protocol_TokenProvisionMessage",
            B_: ["AugLoop_Session_Protocol_Message"],
          },
          cv: this.nextCv(),
          messageId: this.nextMsgId(),
        });
        sh.provisionedToken = augToken;
      }
      return;
    }

    if (!sh.connectInFlight) {
      const connectPromise = (async () => {
        let lastErr: unknown;
        for (let connectAttempt = 0; connectAttempt < 2; connectAttempt += 1) {
          try {
            await this.ensureSharedConnectedOnce(seed, augToken);
            return;
          } catch (err) {
            lastErr = err;
            if (
              err instanceof CopilotTurnCancelledError ||
              err instanceof SeedExpiredError ||
              connectAttempt === 1
            ) {
              throw err;
            }
            await sleep(1_500);
          }
        }
        throw lastErr;
      })();
      sh.connectInFlight = connectPromise;
      const clearConnectionAttempt = () => {
        if (sh.connectInFlight === connectPromise) sh.connectInFlight = undefined;
      };
      void connectPromise.then(clearConnectionAttempt, clearConnectionAttempt);
    }

    await this.raceWithAbort(sh.connectInFlight, signal);
  }

  private async ensureSharedConnectedOnce(
    seed: DirectAugLoopLaneSeed,
    augToken: string,
  ): Promise<void> {
    const sh = this.shared;
    if (sh.ws && sh.ws.readyState === 1 && sh.wsReady) {
      if (sh.provisionedToken !== augToken) {
        this.sendFrame({
          authToken: augToken,
          version: 1,
          H_: {
            T_: "AugLoop_Session_Protocol_TokenProvisionMessage",
            B_: ["AugLoop_Session_Protocol_Message"],
          },
          cv: this.nextCv(),
          messageId: this.nextMsgId(),
        });
        sh.provisionedToken = augToken;
      }
      return;
    }

    this.closeSharedSocket();

    const t0 = Date.now();
    const ws = this.createWebSocket(seed.sliceUrl, {
      Origin: "https://powerpoint.officeapps.live.com",
      "User-Agent": this.resolveUserAgent(),
    });
    sh.ws = ws;

    let resolveInit!: (msg: { sessionKey?: string; sliceUrl?: string }) => void;
    let rejectInit!: (err: Error) => void;
    let resolveToken!: () => void;
    let rejectToken!: (err: Error) => void;
    let initSettled = false;
    let tokenSettled = false;

    const initPromise = new Promise<{ sessionKey?: string; sliceUrl?: string }>(
      (resolve, reject) => {
        resolveInit = (val) => {
          if (initSettled) return;
          initSettled = true;
          resolve(val);
        };
        rejectInit = (err) => {
          if (initSettled) return;
          initSettled = true;
          reject(err);
        };
      },
    );
    initPromise.catch(() => {});
    const tokenPromise = new Promise<void>((resolve, reject) => {
      resolveToken = () => {
        if (tokenSettled) return;
        tokenSettled = true;
        resolve();
      };
      rejectToken = (err) => {
        if (tokenSettled) return;
        tokenSettled = true;
        reject(err);
      };
    });
    tokenPromise.catch(() => {});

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
          const base =
            ev.error instanceof Error && ev.error.message.trim()
              ? ev.error.message.trim()
              : typeof ev.message === "string" && ev.message.trim()
                ? ev.message.trim()
                : "WebSocket connection failed";
          const rawCause =
            ev.error instanceof Error ? (ev.error as { cause?: unknown }).cause : undefined;
          const causeMsg =
            rawCause instanceof Error
              ? rawCause.message
              : typeof rawCause === "string"
                ? rawCause
                : "";
          const full = causeMsg && !base.includes(causeMsg) ? `${base} (${causeMsg})` : base;
          reject(
            /\b(401|403|404|410)\b|Unauthorized|Forbidden/i.test(full)
              ? new SeedExpiredError(`Direct AugLoop WS auth/seed rejected: ${full}`)
              : new CopilotTransientError(`Direct AugLoop WS open failed: ${full}`),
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
              `Direct AugLoop WS closed before open (code=${ev.code ?? "?"}).`,
            ),
          );
        },
        { once: true },
      );
    });
    openPromise.catch(() => {});

    ws.addEventListener("message", (ev) => {
      if (sh.ws !== ws) return;
      const raw =
        typeof ev.data === "string"
          ? ev.data
          : Buffer.isBuffer(ev.data)
            ? ev.data.toString("utf8")
            : ev.data instanceof ArrayBuffer
              ? Buffer.from(ev.data).toString("utf8")
              : String(ev.data ?? "");
      if (!raw || raw === "~") return;

      let msg: {
        messageId?: string;
        H_?: { T_?: string };
        sessionKey?: string;
        sliceUrl?: string;
        code?: number;
        error?: string;
        annotationType?: string;
        ops?: Array<{
          items?: Array<{
            body?: {
              queryId?: string;
              chunkType?: string;
              chunkContent?: string;
              responseStatus?: string;
              errorMessage?: string;
              error?: { message?: string };
              agentTelemetry?: { agentModelTypeUsed?: string };
              modelDecision?: { resolvedModel?: string; resolvedEffort?: string };
              finalResponse?: {
                assistantResponse?: string;
                thoughts?: string;
                responseId?: string;
                agentTelemetry?: {
                  agentModelTypeUsed?: string;
                  resolvedModelConfig?: { effort?: string };
                };
              };
            };
          }>;
        }>;
      };
      try {
        msg = JSON.parse(raw) as typeof msg;
      } catch {
        return;
      }

      if (typeof msg.messageId === "string" && msg.messageId.startsWith("s")) {
        try {
          ws.send(
            JSON.stringify({
              H_: { T_: "AugLoop_Session_Protocol_Response", B_: [] },
              messageId: msg.messageId,
            }),
          );
        } catch {
          // Ignore send failure on closing socket.
        }
      }

      const typeName = msg.H_?.T_ ?? "";
      if (typeName === "AugLoop_Session_Protocol_SessionInitResponse") {
        resolveInit({
          ...(msg.sessionKey ? { sessionKey: msg.sessionKey } : {}),
          ...(msg.sliceUrl ? { sliceUrl: msg.sliceUrl } : {}),
        });
        return;
      }
      if (typeName === "AugLoop_Session_Protocol_TokenProvisionResponse") {
        resolveToken();
        return;
      }
      if (typeName === "AugLoop_Session_Protocol_ErrorResponse") {
        const errText = `AugLoop protocol error (code=${msg.code ?? "?"}): ${msg.error ?? "unknown"}`;
        const err =
          msg.code === 401 || msg.code === 403 || msg.code === 2101
            ? new SeedExpiredError(errText)
            : new CopilotTransientError(errText);
        if (!initSettled) rejectInit(err);
        if (!tokenSettled) rejectToken(err);
        return;
      }

      if (
        msg.annotationType !== "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation"
      ) {
        return;
      }

      const body = msg.ops?.[0]?.items?.[0]?.body;
      if (!body?.queryId) return;
      const pending = sh.pendingQueries.get(body.queryId);
      if (!pending) return;

      const usedModel =
        body.finalResponse?.agentTelemetry?.agentModelTypeUsed ??
        body.modelDecision?.resolvedModel ??
        body.agentTelemetry?.agentModelTypeUsed;
      if (usedModel) pending.modelUsed = usedModel;
      pending.frameCount += 1;
      if (pending.firstFrameAt === undefined) {
        pending.firstFrameAt = Date.now();
        // Refresh liveness once when the server first acknowledges this queryId; repeated empty
        // partial frames or canned spinner ticks must not reset the stall timer indefinitely.
        pending.onProgress?.();
      }
      const effort =
        body.finalResponse?.agentTelemetry?.resolvedModelConfig?.effort ??
        body.modelDecision?.resolvedEffort;
      if (typeof effort === "string" && effort) pending.effort = effort;
      if (typeof body.finalResponse?.responseId === "string" && body.finalResponse.responseId) {
        pending.responseId = body.finalResponse.responseId;
      }

      if (typeof body.chunkContent === "string" && body.chunkContent.length > 0) {
        if (body.chunkType === "response") {
          pending.accumulated += body.chunkContent;
          pending.onDelta?.(body.chunkContent);
        } else if (body.chunkType === "thoughts" || body.chunkType === "thoughts_hardcoded") {
          const isHardcoded = body.chunkType === "thoughts_hardcoded";
          pending.thoughtChunks += 1;
          if (!isHardcoded) pending.realThoughtChunks += 1;
          const cleaned = cleanThoughtChunk(body.chunkContent);
          if (cleaned) {
            pending.thoughts = pending.thoughts ? `${pending.thoughts}\n${cleaned}` : cleaned;
            pending.onThought?.(pending.thoughts, isHardcoded);
          }
        }
      }

      if (body.finalResponse) {
        const assistantResp =
          typeof body.finalResponse.assistantResponse === "string"
            ? body.finalResponse.assistantResponse
            : "";
        if (assistantResp.length > 0) {
          if (
            assistantResp.startsWith(pending.accumulated) &&
            assistantResp.length > pending.accumulated.length
          ) {
            const tail = assistantResp.slice(pending.accumulated.length);
            pending.accumulated = assistantResp;
            pending.onDelta?.(tail);
          }
        }
        if (typeof body.finalResponse.thoughts === "string") {
          const cleaned = cleanThoughtChunk(body.finalResponse.thoughts);
          if (cleaned) pending.thoughts = cleaned;
        }
        const status = typeof body.responseStatus === "string" ? body.responseStatus : "";
        if (!assistantResp && status.startsWith("error")) {
          sh.pendingQueries.delete(body.queryId);
          if (
            status === "error_missing_part_datas" ||
            status === "error_missing_presentation_version"
          ) {
            pending.reject(new SeedExpiredError(`AugLoop session parts expired (${status}).`));
          } else if (status === "error_query_canceled") {
            pending.reject(new CopilotTransientError("AugLoop query was canceled by server."));
          } else {
            pending.reject(
              new CopilotRefusedError(
                `Microsoft Copilot refused this turn for ${
                  pending.modelUsed ?? "the selected model"
                } (${status}). The model is listed but not usable on this account; pick another model.`,
              ),
            );
          }
          return;
        }
        if (assistantResp.length > 0 || status !== "partial") {
          sh.pendingQueries.delete(body.queryId);
          pending.resolve({
            text: assistantResp || pending.accumulated,
            thought: pending.thoughts,
            ...(pending.modelUsed ? { modelUsed: pending.modelUsed } : {}),
            ...(pending.effort ? { effort: pending.effort } : {}),
            ...(pending.responseId ? { responseId: pending.responseId } : {}),
          });
        }
        return;
      }

      if (body.responseStatus === "failed" || body.errorMessage || body.error?.message) {
        sh.pendingQueries.delete(body.queryId);
        pending.reject(
          new CopilotTransientError(
            body.errorMessage ??
              body.error?.message ??
              "Copilot Web direct API returned a failed turn status.",
          ),
        );
      }
    });

    ws.addEventListener("close", (ev) => {
      if (sh.ws !== ws) return;
      if (sh.pendingQueries.size > 0) {
        const now = Date.now();
        const details = [...sh.pendingQueries.values()]
          .map(
            (q) =>
              `elapsed=${Math.round((now - q.startedAt) / 1_000)}s frames=${q.frameCount} thoughts=${q.thoughtChunks} chars=${q.accumulated.length}`,
          )
          .join("; ");
        this.log(
          `[copilot-web:direct] Shared AugLoop WS closed (code=${ev.code ?? "?"}) with ${sh.pendingQueries.size} pending turn(s): ${details}`,
        );
      }
      const err = new CopilotTransientError(
        `Direct AugLoop WebSocket closed (code=${ev.code ?? "?"}).`,
      );
      if (!initSettled) rejectInit(err);
      if (!tokenSettled) rejectToken(err);
      this.closeSharedSocket(err);
    });

    ws.addEventListener("error", (ev) => {
      if (sh.ws !== ws) return;
      const msg = ev.error instanceof Error ? ev.error.message : (ev.message ?? "socket error");
      const err = new CopilotTransientError(`Direct AugLoop WebSocket error: ${msg}`);
      if (!initSettled) rejectInit(err);
      if (!tokenSettled) rejectToken(err);
    });

    try {
      await withTimeout(openPromise, 30_000, "Timed out opening Direct AugLoop WebSocket.");

      ws.send("~");
      const clientMetadata = {
        appName: "PowerPoint",
        appPlatform: "Web",
        appVersion: "20261220.10",
        uiLanguage: "en-US",
        releaseAudienceGroup: "Production",
        runtimeVersion: "3.0.123",
        ...seed.clientMetadata,
      };
      this.sendFrame({
        protocolVersion: 2,
        clientMetadata,
        sessionKey: seed.sessionKey,
        origin: seed.origin,
        authToken: seed.anonymousToken,
        messageId: this.nextMsgId(),
        cv: this.nextCv(),
        fileUrl: seed.fileUrl,
        createBlobStorageContainer: true,
        documentOpenType: 1,
        H_: {
          T_: "AugLoop_Powerpoint_Session_Protocol_PowerPointSessionInitMessage",
          B_: ["AugLoop_Session_Protocol_SessionInitMessage", "AugLoop_Session_Protocol_Message"],
        },
      });

      const initResp = await withTimeout(
        initPromise,
        20_000,
        "Timed out waiting for AugLoop SessionInitResponse.",
      );

      if (initResp.sessionKey && initResp.sessionKey !== seed.sessionKey) {
        throw new SeedExpiredError(
          "AugLoop server allocated a fresh session instead of reattaching; re-seed required.",
        );
      }

      this.sendFrame({
        authToken: augToken,
        version: 1,
        H_: {
          T_: "AugLoop_Session_Protocol_TokenProvisionMessage",
          B_: ["AugLoop_Session_Protocol_Message"],
        },
        cv: this.nextCv(),
        messageId: this.nextMsgId(),
      });

      await withTimeout(
        tokenPromise,
        20_000,
        "Timed out waiting for AugLoop TokenProvisionResponse.",
      );

      this.sendFrame({
        annotationType: "AugLoop_PptAgentExperimental_PptAgentExperimentalOutputAnnotation",
        token: "out",
        ignoreExistingAnnotations: false,
        sendStateUpdates: false,
        returnAnnotationDoesNotExist: true,
        sendApologies: false,
        H_: {
          T_: "AugLoop_Session_Protocol_AnnotationActivationMessage",
          B_: ["AugLoop_Session_Protocol_Message"],
        },
        cv: this.nextCv(),
        messageId: this.nextMsgId(),
      });

      sh.wsReady = true;
      sh.provisionedToken = augToken;
      sh.keepaliveTimer = setInterval(() => {
        if (sh.ws === ws && ws.readyState === 1) {
          try {
            ws.send("~");
            if (ws instanceof UndiciWebSocket) {
              undiciPing(ws);
            } else {
              const pingable = ws as unknown as { ping?: () => void };
              if (typeof pingable.ping === "function") pingable.ping();
            }
          } catch {
            // Ignore.
          }
        }
      }, WS_KEEPALIVE_MS);
      sh.keepaliveTimer.unref();

      this.log(
        `[copilot-web:direct] Shared AugLoop WS attached in ${Date.now() - t0}ms (zero Chromium, multiplexed up to ${this.maxLaneCount} lanes).`,
      );
    } catch (err) {
      this.closeSharedSocket();
      throw err;
    }
  }

  private rememberModelEffort(modelId: string, effort: string): void {
    const prev = readCopilotSessionState(this.profileDir);
    if (!prev || prev.modelEfforts?.[modelId] === effort) return;
    writeCopilotSessionState(this.profileDir, {
      ...prev,
      modelEfforts: { ...prev.modelEfforts, [modelId]: effort },
    });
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

    this.activeTurns += 1;
    rt.active = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }

    try {
      return await this.executeDirectTurnWithAutoSeed(rt, turn);
    } finally {
      rt.active = false;
      rt.lastUsed = Date.now();
      this.activeTurns -= 1;
      if (this.activeTurns === 0) this.resetIdleTimer();
      release();
    }
  }

  private async executeDirectTurnWithAutoSeed(
    rt: DirectLaneRuntime,
    turn: CopilotSendTurnOptions,
  ): Promise<CopilotSendTurnResult> {
    let forceReseed = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let emittedDelta = false;
      try {
        const seed = await this.ensureSharedSeed(forceReseed, turn.signal);
        let augToken: string;
        try {
          augToken = await this.ensureAugToken(false);
        } catch (err) {
          if (err instanceof SeedExpiredError && !forceReseed) {
            forceReseed = true;
            continue;
          }
          throw err;
        }
        await this.ensureSharedConnected(seed, augToken, turn.signal);

        if (turn.newConversation || !rt.conversationId) {
          rt.conversationId = NodeCrypto.randomUUID();
          rt.previousResponseId = undefined;
          rt.history = [];
        }

        const t0 = Date.now();
        const queryId = NodeCrypto.randomUUID();
        const agentModelType = mapModelToAgentModelType(turn.model);
        const effort = normalizeEffort(turn.effort ?? process.env.COPILOT_WEB_EFFORT);
        const isChatMode = turn.allowEditing === false;

        const turnImages = (turn.images ?? []).slice(-MAX_AUGLOOP_TURN_IMAGES);
        const uploadedImages =
          turnImages.length > 0
            ? await Promise.all(
                turnImages.map((image, idx) => {
                  const ext = extForAugLoopImageMime(image.mimeType);
                  const fileKey = `${NodeCrypto.randomUUID()}.${ext}`;
                  const fileName = `attached-image-${idx + 1}.${ext}`;
                  return this.uploadImageFn({
                    sliceUrl: seed.sliceUrl,
                    sessionKey: seed.sessionKey,
                    origin: seed.origin,
                    augToken,
                    image,
                    fileKey,
                    fileName,
                    ...(turn.signal ? { signal: turn.signal } : {}),
                  });
                }),
              )
            : [];
        const promptEntities = uploadedImages.map((img) => {
          const idx = turn.prompt.indexOf(img.fileName);
          return {
            range: {
              start: idx >= 0 ? idx : Math.max(0, turn.prompt.length - 1),
              length: idx >= 0 ? img.fileName.length : 0,
            },
            type: "ImageFile",
            origin: 3,
            file: {
              fileType: 5,
              fileReference: {
                id: img.fileKey,
                sharepointId: "",
                url: "",
                webUrl: "",
                fileId: img.fileKey,
              },
              name: img.fileName,
            },
          };
        });

        const heavyEffort = effort === "max" || effort === "xhigh";
        const isHigh = effort === "high";
        const shortTestTimeout = this.turnTimeoutMs < 60_000;
        const firstOutputTimeoutMs = shortTestTimeout
          ? this.turnTimeoutMs
          : heavyEffort
            ? 360_000
            : isHigh
              ? 240_000
              : 120_000;
        // PowerPoint Opus 5.5 max/xhigh emits only `thoughts_hardcoded` while thinking for
        // 155-350s (p50=169s, p90=316s); only enable canned-spinner early kill when opted in.
        const envSpinnerMs = Number.parseInt(process.env.COPILOT_WEB_SPINNER_STALL_MS ?? "", 10);
        const hardcodedSpinnerTimeoutMs =
          !shortTestTimeout && Number.isFinite(envSpinnerMs) && envSpinnerMs >= 50
            ? envSpinnerMs
            : 0;
        const envFirstFrameMs = Number.parseInt(process.env.COPILOT_WEB_FIRST_FRAME_MS ?? "", 10);
        const firstFrameTimeoutMs = shortTestTimeout
          ? 0
          : Number.isFinite(envFirstFrameMs) && envFirstFrameMs >= 50
            ? envFirstFrameMs
            : 45_000;
        const streamIdleTimeoutMs = shortTestTimeout
          ? this.turnTimeoutMs
          : heavyEffort
            ? 180_000
            : 120_000;
        const firstResponseDeadlineMs =
          this.firstResponseTimeoutMs ??
          (shortTestTimeout
            ? this.turnTimeoutMs * 3
            : heavyEffort
              ? 480_000
              : isHigh
                ? 300_000
                : 180_000);
        let sawResponse = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let firstResponseTimer: ReturnType<typeof setTimeout> | undefined;
        let spinnerStallTimer: ReturnType<typeof setTimeout> | undefined;
        let firstFrameTimer: ReturnType<typeof setTimeout> | undefined;
        const clearTurnTimers = () => {
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = undefined;
          }
          if (firstResponseTimer) {
            clearTimeout(firstResponseTimer);
            firstResponseTimer = undefined;
          }
          if (spinnerStallTimer) {
            clearTimeout(spinnerStallTimer);
            spinnerStallTimer = undefined;
          }
          if (firstFrameTimer) {
            clearTimeout(firstFrameTimer);
            firstFrameTimer = undefined;
          }
        };
        const rejectTimedOut = (reason: string, message: string) => {
          const pending = this.shared.pendingQueries.get(queryId);
          if (!pending) return;
          clearTurnTimers();
          this.shared.pendingQueries.delete(queryId);
          this.log(
            `[copilot-web:direct] Turn timed out (lane ${rt.lane}, ${Math.round((Date.now() - t0) / 1_000)}s): requested=${turn.model.id} effort=${effort ?? "default"} reason=${reason} frames=${pending.frameCount} thoughts=${pending.thoughtChunks} realThoughts=${pending.realThoughtChunks} chars=${pending.accumulated.length}`,
          );
          pending.reject(new CopilotTransientError(message));
        };
        const armStallTimeout = () => {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          const waitMs = sawResponse ? streamIdleTimeoutMs : firstOutputTimeoutMs;
          timeoutTimer = setTimeout(() => {
            rejectTimedOut(
              sawResponse ? "stream_idle" : "no_progress",
              sawResponse
                ? `Direct AugLoop turn timed out after ${Math.round(streamIdleTimeoutMs / 1_000)}s idle.`
                : `Direct AugLoop turn timed out after ${Math.round(firstOutputTimeoutMs / 1_000)}s waiting for first output.`,
            );
          }, waitMs);
          timeoutTimer.unref();
        };
        const armSpinnerStallTimeout = () => {
          if (hardcodedSpinnerTimeoutMs <= 0 || spinnerStallTimer || sawResponse) return;
          spinnerStallTimer = setTimeout(() => {
            const pending = this.shared.pendingQueries.get(queryId);
            if (!pending || sawResponse || pending.realThoughtChunks > 0) return;
            rejectTimedOut(
              "hardcoded_spinner_stall",
              `Direct AugLoop turn timed out after ${Math.round(hardcodedSpinnerTimeoutMs / 1_000)}s stalled on canned progress (0 real thoughts, 0 chars).`,
            );
          }, hardcodedSpinnerTimeoutMs);
          spinnerStallTimer.unref();
        };
        const armFirstFrameTimeout = () => {
          if (firstFrameTimeoutMs <= 0 || firstFrameTimer) return;
          firstFrameTimer = setTimeout(() => {
            const pending = this.shared.pendingQueries.get(queryId);
            if (!pending || pending.frameCount > 0) return;
            rt.conversationId = undefined;
            rt.previousResponseId = undefined;
            rt.history = [];
            rt.epoch = this.epochCounter += 1;
            rejectTimedOut(
              "no_first_frame",
              `Direct AugLoop turn timed out after ${Math.round(firstFrameTimeoutMs / 1_000)}s with 0 frames (stale sessionKey).`,
            );
            if (this.shared.pendingQueries.size === 0) {
              this.closeSharedSocket();
            }
          }, firstFrameTimeoutMs);
          firstFrameTimer.unref();
        };
        const armFirstResponseDeadline = () => {
          if (firstResponseTimer) clearTimeout(firstResponseTimer);
          firstResponseTimer = setTimeout(() => {
            if (sawResponse) return;
            rejectTimedOut(
              "first_response_deadline",
              `Direct AugLoop turn timed out after ${Math.round(firstResponseDeadlineMs / 1_000)}s waiting for first response text.`,
            );
          }, firstResponseDeadlineMs);
          firstResponseTimer.unref();
        };

        const turnPromise = new Promise<{
          text: string;
          thought: string;
          modelUsed?: string;
          effort?: string;
          responseId?: string;
        }>((resolve, reject) => {
          this.shared.pendingQueries.set(queryId, {
            accumulated: "",
            thoughts: "",
            startedAt: t0,
            frameCount: 0,
            thoughtChunks: 0,
            realThoughtChunks: 0,
            onDelta: (delta) => {
              emittedDelta = true;
              sawResponse = true;
              if (firstFrameTimer) {
                clearTimeout(firstFrameTimer);
                firstFrameTimer = undefined;
              }
              if (firstResponseTimer) {
                clearTimeout(firstResponseTimer);
                firstResponseTimer = undefined;
              }
              if (spinnerStallTimer) {
                clearTimeout(spinnerStallTimer);
                spinnerStallTimer = undefined;
              }
              armStallTimeout();
              turn.onDelta?.(delta);
            },
            onThought: (thought, hardcoded) => {
              if (firstFrameTimer) {
                clearTimeout(firstFrameTimer);
                firstFrameTimer = undefined;
              }
              if (!hardcoded) {
                if (spinnerStallTimer) {
                  clearTimeout(spinnerStallTimer);
                  spinnerStallTimer = undefined;
                }
                if (!sawResponse) armStallTimeout();
              } else if (!sawResponse) {
                const pending = this.shared.pendingQueries.get(queryId);
                if (pending && pending.realThoughtChunks === 0 && pending.thoughtChunks >= 2) {
                  armSpinnerStallTimeout();
                }
              }
              turn.onThought?.(thought);
            },
            onProgress: () => {
              if (!sawResponse) armStallTimeout();
            },
            resolve,
            reject,
          });
        });
        turnPromise.catch(() => {});

        const onAbort = () => {
          const pending = this.shared.pendingQueries.get(queryId);
          if (pending) {
            this.shared.pendingQueries.delete(queryId);
            pending.reject(new CopilotTurnCancelledError());
          }
          // Reset only this lane's conversation after an aborted turn; other lanes keep running.
          rt.conversationId = undefined;
          rt.previousResponseId = undefined;
          rt.history = [];
        };
        if (turn.signal?.aborted) {
          onAbort();
          throw new CopilotTurnCancelledError();
        }
        turn.signal?.addEventListener("abort", onAbort, { once: true });

        try {
          this.sendFrame({
            cv: this.nextCv(),
            ops: [
              {
                parentPath: ["Signal", "AugLoop_PptAgentExperimental_PptAgentExperimentalSignal"],
                items: [
                  {
                    id: queryId,
                    body: {
                      clientConfig: { clientName: "Aurora", clientUILocale: "en-US" },
                      queryId,
                      query: turn.prompt,
                      ...(promptEntities.length > 0 ? { promptEntities } : {}),
                      ...(agentModelType ? { agentModelType } : {}),
                      ...(effort ? { effort } : {}),
                      allowResume: false,
                      conversation: {
                        conversationId: rt.conversationId,
                        messages: rt.history,
                        ...(rt.previousResponseId
                          ? { previousResponseId: rt.previousResponseId }
                          : {}),
                      },
                      featureOverrides: { SingleLineCOTEnabled: true },
                      partData: seed.partData,
                      documentState: {
                        isDocDirty: false,
                        isCreateNewFromBlank: false,
                        isCreateNew: false,
                        isIrm: false,
                        slideCount: 1,
                        hasSection: false,
                      },
                      documentConfig: {
                        documentId: "",
                        documentName: "",
                        documentType: "",
                        documentUrl: seed.fileUrl,
                        isReadOnly: false,
                      },
                      connections: [],
                      capabilities: { skills: [], plugins: [] },
                      imageGenerationConfig: {},
                      taskOperationParams: {
                        scenario: "PptAgentExperimental",
                        ttlInS: 172_800,
                      },
                      isAgentInChatMode: isChatMode,
                      H_: {
                        T_: "AugLoop_PptAgentExperimental_PptAgentExperimentalSignal",
                        B_: ["AugLoop_Core_TaskSignal", "AugLoop_Signals_Signal"],
                      },
                    },
                    contextId: `C${++this.shared.seq}`,
                  },
                ],
                H_: {
                  T_: "AugLoop_Signals_SignalOperation",
                  B_: ["AugLoop_Core_Operation"],
                },
              },
            ],
            H_: {
              T_: "AugLoop_Session_Protocol_SyncMessage",
              B_: ["AugLoop_Session_Protocol_Message"],
            },
            messageId: this.nextMsgId(),
          });

          armStallTimeout();
          armFirstFrameTimeout();
          armFirstResponseDeadline();

          let result: Awaited<typeof turnPromise>;
          try {
            result = await turnPromise;
          } finally {
            clearTurnTimers();
          }

          const resolvedEffort = normalizeEffort(result.effort);
          if (effort && resolvedEffort && resolvedEffort !== effort) {
            rt.conversationId = "";
            throw new CopilotRefusedError(
              `Microsoft PowerPoint Copilot used ${resolvedEffort} effort for ${turn.model.uiLabel} after receiving ${effort}.`,
            );
          }
          const strictGpt63 = process.env.COPILOT_WEB_STRICT_GPT63 === "1";
          if (
            agentModelType === "Gpt63" &&
            !isAcceptableGpt63ServerModel(result.modelUsed, strictGpt63)
          ) {
            rt.conversationId = "";
            throw new CopilotModelMismatchError(result.modelUsed);
          }
          const finalText = result.text.trim();
          if (!finalText) {
            throw new CopilotTransientError("Direct AugLoop API returned an empty response.");
          }

          if (result.responseId) {
            rt.previousResponseId = result.responseId;
          }
          rt.history = trimHistory([
            ...rt.history,
            { role: "user", content: turn.prompt },
            { role: "assistant", content: finalText },
          ]);

          const resolvedModelUsed = result.modelUsed ?? turn.model.id;
          if (result.modelUsed && result.effort && !effort) {
            this.rememberModelEffort(result.modelUsed, result.effort);
          }

          this.log(
            `[copilot-web:direct] Turn complete (lane ${rt.lane}, ${Date.now() - t0}ms): requested=${turn.model.id} serverModel=${resolvedModelUsed} requestedEffort=${effort ?? "default"} serverEffort=${result.effort ?? "?"} chatMode=${isChatMode} images=${uploadedImages.length} chars=${finalText.length}`,
          );

          return {
            text: finalText,
            ...(result.thought ? { thought: result.thought } : {}),
            deckUrl: seed.fileUrl,
            modelUsed: resolvedModelUsed,
            ...(resolvedEffort ? { effortUsed: resolvedEffort } : {}),
          };
        } finally {
          turn.signal?.removeEventListener("abort", onAbort);
        }
      } catch (err) {
        if (
          err instanceof SeedExpiredError &&
          attempt === 0 &&
          !emittedDelta &&
          !turn.signal?.aborted
        ) {
          this.log(
            `[copilot-web:direct] Shared seed/token expired on lane ${rt.lane} (${err.message}); re-seeding once...`,
          );
          this.invalidateSharedSeed();
          forceReseed = true;
          continue;
        }
        if (err instanceof SeedExpiredError) {
          throw new CopilotTransientError(err.message);
        }
        throw err;
      }
    }
    throw new CopilotTransientError("Direct AugLoop turn failed after re-seeding.");
  }
}
