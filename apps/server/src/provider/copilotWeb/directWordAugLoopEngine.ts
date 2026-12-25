// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Direct AugLoop OfficeAgent WebSocket + OAuth2 engine for Microsoft Word Copilot (zero Chromium at runtime).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { Agent as UndiciAgent, WebSocket as UndiciWebSocket, ping as undiciPing } from "undici";

import { expandHome } from "../chatgptWeb/browserEngine.ts";
import {
  CopilotAuthRequiredError,
  CopilotRefusedError,
  CopilotTransientError,
  CopilotTurnCancelledError,
  readCopilotSessionState,
  type CopilotSendTurnOptions,
  type CopilotSendTurnResult,
  type CopilotTurnImage,
} from "./browserEngine.ts";
import {
  decodeJwtExpiryMs,
  exchangeMicrosoftRefreshToken,
  readDirectSessionState,
  writeDirectSessionState,
  type DirectAugLoopSocketLike,
  type DirectAugLoopTokenResponse,
} from "./directAugLoopEngine.ts";
import type { CopilotWebModelSpec } from "./modelCatalog.ts";

const WORD_AUGLOOP_WS_URL = "wss://augloop.svc.cloud.microsoft/";
const WORD_ORIGIN = "https://word-edit.officeapps.live.com";
const WORD_HOME_URL = "https://word.cloud.microsoft/";
const MS_TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
const OFFICE_SPA_CLIENT_ID = "2821b473-fe24-4c86-ba16-62834d6e80c3";
const OFFICE_SPA_REDIRECT_URI = "https://powerpoint.cloud.microsoft/auth.html";
const POWERPOINT_ORIGIN = "https://powerpoint.cloud.microsoft";
const GRAPH_SCOPE = "https://graph.microsoft.com/.default openid profile offline_access";
const GRAPH_UPLOADS_BASE = "https://graph.microsoft.com/v1.0/me/drive/special/copilotuploads";
const GRAPH_ITEMS_BASE = "https://graph.microsoft.com/v1.0/me/drive/items";
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

const TOKEN_REFRESH_LEAD_MS = 10 * 60_000;
const DEFAULT_IDLE_CLOSE_MS = 15 * 60_000;
const WS_KEEPALIVE_MS = 15_000;
const TURN_TIMEOUT_MS = 150_000;
const MAX_WORD_TURN_IMAGES = 4;
const SIMPLE_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
const GRAPH_CHUNK_BYTES = 3_276_800;

const OFFICE_AGENT_ANNOTATION = "AugLoop_OfficeAgent_OfficeAgentAnnotation";
const OFFICE_AGENT_INVOKE_ANNOTATION = "AugLoop_OfficeAgent_OfficeAgentInvokeFunctionAnnotation";
const OFFICE_AGENT_MODEL_ADJUSTED_ANNOTATION =
  "AugLoop_OfficeAgent_OfficeAgentModelSelectionAdjustedAnnotation";
const OFFICE_AGENT_SIGNAL_RESULT_ANNOTATION =
  "AugLoop_OfficeAgent_OfficeAgentSignalSendResultAnnotation";

export interface DirectWordUploadedImage {
  readonly itemId: string;
  readonly spoId?: string;
  readonly name: string;
  readonly groundingUrl: string;
  readonly webUrl?: string;
  readonly downloadUrl?: string;
  readonly fileExtension: string;
}

export interface DirectWordAugLoopEngineOptions {
  readonly profileDir: string;
  readonly maxLanes?: number;
  readonly idleCloseMs?: number;
  readonly turnTimeoutMs?: number;
  readonly log?: (line: string) => void;
  /** Test seam: override WebSocket creation. */
  readonly createWebSocket?: (
    url: string,
    headers: Readonly<Record<string, string>>,
  ) => DirectAugLoopSocketLike;
  /** Test seam: override AugLoop OAuth2 refresh-token exchange. */
  readonly refreshTokenFn?: (refreshToken: string) => Promise<DirectAugLoopTokenResponse>;
  /** Test seam: override Microsoft Graph OAuth2 refresh-token exchange (for vision uploads). */
  readonly refreshGraphTokenFn?: (refreshToken: string) => Promise<DirectAugLoopTokenResponse>;
  /** Test seam: override Graph image upload. */
  readonly uploadImageFn?: (params: {
    readonly graphToken: string;
    readonly image: CopilotTurnImage;
    readonly fileName: string;
    readonly signal?: AbortSignal;
  }) => Promise<DirectWordUploadedImage>;
  /** Test seam: override Graph temporary image cleanup. */
  readonly deleteImageFn?: (params: {
    readonly graphToken: string;
    readonly itemId: string;
  }) => Promise<void>;
}

interface PendingWordRequest {
  readonly lane: WordLaneRuntime;
  accumulated: string;
  thoughts: string;
  startedAt: number;
  firstFrameAt?: number;
  frameCount: number;
  conversationId?: string;
  modelUsed?: string;
  modelAdjusted?: unknown;
  onDelta?: ((delta: string) => void) | undefined;
  onThought?: ((thought: string) => void) | undefined;
  onProgress?: (() => void) | undefined;
  resolve: (result: {
    text: string;
    thought: string;
    conversationId?: string;
    modelUsed?: string;
    modelAdjusted?: unknown;
  }) => void;
  reject: (err: Error) => void;
}

interface WordSharedTransport {
  ws: DirectAugLoopSocketLike | undefined;
  wsReady: boolean;
  keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  provisionedToken: string | undefined;
  cvBase: string;
  seq: number;
  pendingRequests: Map<string, PendingWordRequest>;
  connectInFlight: Promise<void> | undefined;
}

interface WordLaneRuntime {
  readonly lane: number;
  epoch: number;
  conversationId: string | undefined;
  clientConversationId: string | undefined;
  queue: Promise<void>;
  active: boolean;
  lastUsed: number;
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

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new CopilotTurnCancelledError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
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
    timer = setTimeout(() => reject(new CopilotTransientError(timeoutMessage)), ms);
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

function httpsRequestIpv4(
  urlStr: string,
  opts: {
    readonly method: string;
    readonly headers?: Readonly<Record<string, string | number>>;
    readonly body?: Buffer | string;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<{
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new CopilotTurnCancelledError());
      return;
    }
    const url = new URL(urlStr);
    const bodyBuf = typeof opts.body === "string" ? Buffer.from(opts.body, "utf8") : opts.body;
    const headers: Record<string, string | number> = {
      "Accept-Encoding": "gzip, deflate",
      ...opts.headers,
    };
    if (bodyBuf !== undefined && headers["Content-Length"] === undefined) {
      headers["Content-Length"] = bodyBuf.byteLength;
    }
    const req = NodeHttps.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: opts.method,
        family: 4,
        timeout: opts.timeoutMs ?? 25_000,
        headers,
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
          const outHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: outHeaders,
            body: decoded.toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    const onAbort = () => req.destroy(new CopilotTurnCancelledError());
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => opts.signal?.removeEventListener("abort", onAbort));
    req.on("timeout", () => req.destroy(new Error("HTTPS request timed out (ETIMEDOUT)")));
    req.on("error", reject);
    if (bodyBuf && bodyBuf.byteLength > 0) req.write(bodyBuf);
    req.end();
  });
}

async function httpsRequestWithRetries(
  urlStr: string,
  opts: Parameters<typeof httpsRequestIpv4>[1],
  maxAttempts = 4,
): Promise<Awaited<ReturnType<typeof httpsRequestIpv4>>> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await httpsRequestIpv4(urlStr, opts);
    } catch (err) {
      lastErr = err;
      if (
        err instanceof CopilotTurnCancelledError ||
        !isTransientNetworkError(err) ||
        attempt === maxAttempts
      ) {
        throw err;
      }
      await sleep(400 * attempt, opts.signal);
    }
  }
  throw lastErr;
}

export function extForWordImageMime(mimeType: string): string {
  const low = mimeType.trim().toLowerCase().split(";", 1)[0] ?? "";
  if (low === "image/jpeg" || low === "image/jpg") return "jpg";
  if (low === "image/webp") return "webp";
  if (low === "image/gif") return "gif";
  return "png";
}

function normalizeEffort(raw: string | undefined): string | undefined {
  const val = raw?.trim().toLowerCase();
  if (!val) return undefined;
  if (["low", "medium", "high", "xhigh", "max"].includes(val)) return val;
  return undefined;
}

export function mapWordSelectedModel(model: CopilotWebModelSpec): string {
  const id = model.xavierModelId?.trim();
  return id && id.length > 0 ? id : "Auto";
}

function extractRefreshTokenFromStorageState(storageStatePath: string): string | undefined {
  try {
    const raw = NodeFS.readFileSync(storageStatePath, "utf8");
    const state = JSON.parse(raw) as {
      origins?: Array<{
        localStorage?: Array<{ name?: string; value?: string }>;
      }>;
    };
    const candidates: Array<{ secret: string; expiresOn: number; priority: number }> = [];
    for (const origin of state.origins ?? []) {
      for (const item of origin.localStorage ?? []) {
        if (!item.name?.startsWith("msal.") || !item.value) continue;
        try {
          const entry = JSON.parse(item.value) as {
            credentialType?: string;
            clientId?: string;
            secret?: string;
            expiresOn?: string | number;
          };
          if (entry.credentialType !== "RefreshToken" || !entry.secret) continue;
          candidates.push({
            secret: entry.secret,
            expiresOn: Number(entry.expiresOn ?? 0),
            priority: entry.clientId === OFFICE_SPA_CLIENT_ID ? 2 : 1,
          });
        } catch {
          // Skip malformed MSAL entries.
        }
      }
    }
    candidates.sort((a, b) => b.priority - a.priority || b.expiresOn - a.expiresOn);
    return candidates[0]?.secret;
  } catch {
    return undefined;
  }
}

export async function exchangeMicrosoftGraphRefreshToken(
  refreshToken: string,
  userAgent = DEFAULT_USER_AGENT,
): Promise<DirectAugLoopTokenResponse> {
  const form = new URLSearchParams({
    client_id: OFFICE_SPA_CLIENT_ID,
    redirect_uri: OFFICE_SPA_REDIRECT_URI,
    scope: GRAPH_SCOPE,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  }).toString();
  const res = await httpsRequestWithRetries(MS_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: POWERPOINT_ORIGIN,
      "User-Agent": userAgent,
    },
    body: form,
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
      `Microsoft Graph token endpoint returned non-JSON HTTP ${res.status}.`,
    );
  }
  if (res.status !== 200 || !parsed.access_token) {
    const code = parsed.error ?? `http_${res.status}`;
    if (/invalid_grant|interaction_required|login_required|consent_required/i.test(code)) {
      throw new CopilotAuthRequiredError(`Microsoft OAuth refresh token expired (${code}).`);
    }
    throw new CopilotTransientError(
      `Microsoft Graph token refresh failed (${code}: ${(parsed.error_description ?? "").slice(0, 160)}).`,
    );
  }
  const now = Date.now();
  return {
    accessToken: parsed.access_token,
    accessTokenExpiresAt:
      decodeJwtExpiryMs(parsed.access_token) ?? now + Number(parsed.expires_in ?? 3600) * 1_000,
    ...(parsed.refresh_token ? { refreshToken: parsed.refresh_token } : {}),
    ...(typeof parsed.refresh_token_expires_in === "number"
      ? { refreshTokenExpiresAt: now + parsed.refresh_token_expires_in * 1_000 }
      : {}),
  };
}

function buildConsumerSharePointUrl(item: {
  readonly odataContext?: string;
  readonly parentPath?: string;
  readonly name: string;
}): string | undefined {
  if (!item.odataContext || !item.parentPath) return undefined;
  const apiIdx = item.odataContext.indexOf("/_api/");
  if (apiIdx <= 0) return undefined;
  let root: URL;
  try {
    root = new URL(item.odataContext.slice(0, apiIdx));
  } catch {
    return undefined;
  }
  if (!root.hostname.endsWith("microsoftpersonalcontent.com")) return undefined;
  const parts = (
    item.parentPath.startsWith("/drive/root:") ? item.parentPath.slice(12) : item.parentPath
  )
    .split("/")
    .filter(Boolean);
  if ((parts[0] ?? "").toLowerCase() !== "documents") parts.unshift("Documents");
  root.pathname = `${root.pathname.replace(/\/$/, "")}/${parts.map(encodeURIComponent).join("/")}/${encodeURIComponent(item.name)}`;
  return root.toString();
}

export async function uploadWordImageViaGraph(params: {
  readonly graphToken: string;
  readonly image: CopilotTurnImage;
  readonly fileName: string;
  readonly signal?: AbortSignal;
}): Promise<DirectWordUploadedImage> {
  const encodedName = encodeURIComponent(params.fileName);
  let rawItem: Record<string, unknown>;

  if (params.image.data.byteLength <= SIMPLE_UPLOAD_MAX_BYTES) {
    const res = await httpsRequestWithRetries(`${GRAPH_UPLOADS_BASE}:/${encodedName}:/content`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${params.graphToken}`,
        "Content-Type": params.image.mimeType || "application/octet-stream",
        KnownConsumerLocation: "true",
      },
      body: params.image.data,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (res.status === 401 || res.status === 403) {
      throw new CopilotTransientError(`Graph image upload rejected (HTTP ${res.status}).`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new CopilotTransientError(
        `Graph image upload failed (HTTP ${res.status}): ${res.body.slice(0, 200)}`,
      );
    }
    rawItem = JSON.parse(res.body) as Record<string, unknown>;
  } else {
    const sessionRes = await httpsRequestWithRetries(
      `${GRAPH_UPLOADS_BASE}:/${encodedName}:/createUploadSession`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${params.graphToken}`,
          "Content-Type": "application/json",
          KnownConsumerLocation: "true",
        },
        body: JSON.stringify({
          item: { "@microsoft.graph.conflictBehavior": "replace", name: params.fileName },
        }),
        ...(params.signal ? { signal: params.signal } : {}),
      },
    );
    if (sessionRes.status < 200 || sessionRes.status >= 300) {
      throw new CopilotTransientError(
        `Graph upload session creation failed (HTTP ${sessionRes.status}): ${sessionRes.body.slice(0, 200)}`,
      );
    }
    const session = JSON.parse(sessionRes.body) as { uploadUrl?: string };
    if (!session.uploadUrl) {
      throw new CopilotTransientError("Graph upload session response missing uploadUrl.");
    }
    let lastResBody = "";
    const total = params.image.data.byteLength;
    for (let offset = 0; offset < total; offset += GRAPH_CHUNK_BYTES) {
      const end = Math.min(offset + GRAPH_CHUNK_BYTES, total);
      const chunk = params.image.data.subarray(offset, end);
      const putRes = await httpsRequestWithRetries(session.uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Range": `bytes ${offset}-${end - 1}/${total}`,
          Prefer: "ExtractTextOnCommit",
          KnownConsumerLocation: "true",
        },
        body: chunk,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new CopilotTransientError(
          `Graph chunk upload failed (HTTP ${putRes.status}): ${putRes.body.slice(0, 200)}`,
        );
      }
      lastResBody = putRes.body;
    }
    rawItem = JSON.parse(lastResBody) as Record<string, unknown>;
  }

  const itemId = typeof rawItem.id === "string" ? rawItem.id.trim() : "";
  const webUrl = typeof rawItem.webUrl === "string" ? rawItem.webUrl : undefined;
  const downloadUrl =
    typeof rawItem["@content.downloadUrlNoAuth"] === "string"
      ? rawItem["@content.downloadUrlNoAuth"]
      : typeof rawItem["@microsoft.graph.downloadUrl"] === "string"
        ? rawItem["@microsoft.graph.downloadUrl"]
        : typeof rawItem["@content.downloadUrl"] === "string"
          ? rawItem["@content.downloadUrl"]
          : undefined;
  const name = typeof rawItem.name === "string" && rawItem.name ? rawItem.name : params.fileName;
  const parentRef =
    typeof rawItem.parentReference === "object" && rawItem.parentReference !== null
      ? (rawItem.parentReference as { path?: unknown })
      : undefined;
  const spoUrl = buildConsumerSharePointUrl({
    ...(typeof rawItem["@odata.context"] === "string"
      ? { odataContext: rawItem["@odata.context"] }
      : {}),
    ...(typeof parentRef?.path === "string" ? { parentPath: parentRef.path } : {}),
    name,
  });
  const groundingUrl = spoUrl || downloadUrl || webUrl || "";
  if (!itemId || !groundingUrl) {
    throw new CopilotTransientError("Graph image upload returned incomplete metadata.");
  }
  const dotIdx = name.lastIndexOf(".");
  const fileExtension = dotIdx >= 0 ? name.slice(dotIdx + 1).toLowerCase() : "png";
  return {
    itemId,
    ...(typeof rawItem.spoId === "string" ? { spoId: rawItem.spoId } : {}),
    name,
    groundingUrl,
    ...(webUrl ? { webUrl } : {}),
    ...(downloadUrl ? { downloadUrl } : {}),
    fileExtension,
  };
}

export async function deleteWordImageViaGraph(params: {
  readonly graphToken: string;
  readonly itemId: string;
}): Promise<void> {
  await httpsRequestIpv4(`${GRAPH_ITEMS_BASE}/${encodeURIComponent(params.itemId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${params.graphToken}` },
    timeoutMs: 10_000,
  }).catch(() => {});
}

export class DirectWordAugLoopEngine {
  private readonly profileDir: string;
  private readonly storageStatePath: string;
  private readonly maxLaneCount: number;
  private readonly idleCloseMs: number;
  private readonly turnTimeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly createWebSocket: (
    url: string,
    headers: Readonly<Record<string, string>>,
  ) => DirectAugLoopSocketLike;
  private readonly refreshTokenFn: (refreshToken: string) => Promise<DirectAugLoopTokenResponse>;
  private readonly refreshGraphTokenFn: (
    refreshToken: string,
  ) => Promise<DirectAugLoopTokenResponse>;
  private readonly uploadImageFn: NonNullable<DirectWordAugLoopEngineOptions["uploadImageFn"]>;
  private readonly deleteImageFn: NonNullable<DirectWordAugLoopEngineOptions["deleteImageFn"]>;

  private readonly undiciDispatcher: UndiciAgent;
  private readonly lanes = new Map<number, WordLaneRuntime>();
  private epochCounter = 0;
  private augToken: string | undefined;
  private augTokenExpiresAt = 0;
  private graphToken: string | undefined;
  private graphTokenExpiresAt = 0;
  private cachedRefreshToken: string | undefined;
  private augRefreshInFlight: Promise<string> | undefined;
  private graphRefreshInFlight: Promise<string> | undefined;
  private readonly shared: WordSharedTransport = {
    ws: undefined,
    wsReady: false,
    keepaliveTimer: undefined,
    provisionedToken: undefined,
    cvBase: NodeCrypto.randomBytes(16).toString("base64").replace(/=+$/, ""),
    seq: 0,
    pendingRequests: new Map(),
    connectInFlight: undefined,
  };
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private activeTurns = 0;

  constructor(options: DirectWordAugLoopEngineOptions) {
    this.profileDir = expandHome(options.profileDir);
    this.storageStatePath = NodePath.join(this.profileDir, "storage-state.json");
    this.maxLaneCount = Math.max(1, options.maxLanes ?? 4);
    this.idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    this.turnTimeoutMs = options.turnTimeoutMs ?? TURN_TIMEOUT_MS;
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
    this.refreshGraphTokenFn =
      options.refreshGraphTokenFn ??
      ((rt) => exchangeMicrosoftGraphRefreshToken(rt, this.resolveUserAgent()));
    this.uploadImageFn = options.uploadImageFn ?? uploadWordImageViaGraph;
    this.deleteImageFn = options.deleteImageFn ?? deleteWordImageViaGraph;
  }

  maxLanes(): number {
    return this.maxLaneCount;
  }

  laneEpoch(lane: number): number {
    return this.getLane(lane).epoch;
  }

  hasCredentials(): boolean {
    return Boolean(this.getRefreshToken());
  }

  private resolveUserAgent(): string {
    return readCopilotSessionState(this.profileDir)?.userAgent || DEFAULT_USER_AGENT;
  }

  private getRefreshToken(): string | undefined {
    const persisted = readDirectSessionState(this.profileDir)?.refreshToken;
    if (persisted) return persisted;
    if (this.cachedRefreshToken) return this.cachedRefreshToken;
    return extractRefreshTokenFromStorageState(this.storageStatePath);
  }

  private persistRotatedRefreshToken(
    refreshToken: string | undefined,
    refreshTokenExpiresAt: number | undefined,
  ): void {
    if (!refreshToken) return;
    this.cachedRefreshToken = refreshToken;
    const existing = readDirectSessionState(this.profileDir);
    if (!existing) return;
    if (existing.refreshToken === refreshToken) return;
    writeDirectSessionState(this.profileDir, {
      ...existing,
      refreshToken,
      ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  private clampLane(lane: number): number {
    return Math.max(0, Math.min(this.maxLaneCount - 1, Math.trunc(lane)));
  }

  private getLane(lane: number): WordLaneRuntime {
    const key = this.clampLane(lane);
    let rt = this.lanes.get(key);
    if (!rt) {
      rt = {
        lane: key,
        epoch: (this.epochCounter += 1),
        conversationId: undefined,
        clientConversationId: undefined,
        queue: Promise.resolve(),
        active: false,
        lastUsed: Date.now(),
      };
      this.lanes.set(key, rt);
    }
    return rt;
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
      throw new CopilotTransientError("Direct Word AugLoop WebSocket is not open.");
    }
    ws.send(JSON.stringify(obj));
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
    if (sh.pendingRequests.size > 0) {
      const err = reason ?? new CopilotTransientError("Direct Word AugLoop WebSocket closed.");
      for (const pending of sh.pendingRequests.values()) {
        pending.reject(err);
      }
      sh.pendingRequests.clear();
    }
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

  async recoverLane(lane?: number): Promise<void> {
    const targets = lane === undefined ? [...this.lanes.values()] : [this.getLane(lane)];
    for (const rt of targets) {
      if (lane === undefined && rt.active) continue;
      rt.conversationId = undefined;
      rt.clientConversationId = undefined;
      rt.epoch = this.epochCounter += 1;
    }
    if (this.shared.pendingRequests.size > 0 || this.shared.connectInFlight) return;
    if (lane !== undefined && this.shared.wsReady && this.shared.ws?.readyState === 1) return;
    this.closeSharedSocket();
  }

  async resetLane(lane?: number): Promise<void> {
    const targets = lane === undefined ? [...this.lanes.values()] : [this.getLane(lane)];
    for (const rt of targets) {
      rt.conversationId = undefined;
      rt.clientConversationId = undefined;
      rt.epoch = this.epochCounter += 1;
    }
    if (this.shared.pendingRequests.size > 0 || this.shared.connectInFlight) return;
    this.closeSharedSocket();
  }

  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.closeSharedSocket();
    for (const rt of this.lanes.values()) {
      rt.conversationId = undefined;
      rt.clientConversationId = undefined;
      rt.epoch = this.epochCounter += 1;
    }
    await this.undiciDispatcher.close().catch(() => {});
  }

  private async ensureAugToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (!forceRefresh && this.augToken && this.augTokenExpiresAt > now + TOKEN_REFRESH_LEAD_MS) {
      return this.augToken;
    }
    if (!forceRefresh) {
      const persisted = readDirectSessionState(this.profileDir);
      if (persisted?.augToken && (persisted.augTokenExpiresAt ?? 0) > now + TOKEN_REFRESH_LEAD_MS) {
        this.augToken = persisted.augToken;
        this.augTokenExpiresAt = persisted.augTokenExpiresAt!;
        return this.augToken;
      }
    }
    if (!this.augRefreshInFlight) {
      const refreshPromise = (async () => {
        const refreshToken = this.getRefreshToken();
        if (!refreshToken) {
          throw new CopilotAuthRequiredError(
            "No Microsoft Copilot Web session found for Word Copilot. Run `codex-copilot-web --signin` first.",
          );
        }
        const tok = await this.refreshTokenFn(refreshToken);
        this.augToken = tok.accessToken;
        this.augTokenExpiresAt = tok.accessTokenExpiresAt;
        this.persistRotatedRefreshToken(tok.refreshToken, tok.refreshTokenExpiresAt);
        return tok.accessToken;
      })();
      this.augRefreshInFlight = refreshPromise;
      const clear = () => {
        if (this.augRefreshInFlight === refreshPromise) this.augRefreshInFlight = undefined;
      };
      void refreshPromise.then(clear, clear);
    }
    return this.augRefreshInFlight;
  }

  private async ensureGraphToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.graphToken &&
      this.graphTokenExpiresAt > now + TOKEN_REFRESH_LEAD_MS
    ) {
      return this.graphToken;
    }
    if (!this.graphRefreshInFlight) {
      const refreshPromise = (async () => {
        const refreshToken = this.getRefreshToken();
        if (!refreshToken) {
          throw new CopilotAuthRequiredError(
            "No Microsoft Copilot Web session found for Word image upload. Run `codex-copilot-web --signin` first.",
          );
        }
        const tok = await this.refreshGraphTokenFn(refreshToken);
        this.graphToken = tok.accessToken;
        this.graphTokenExpiresAt = tok.accessTokenExpiresAt;
        this.persistRotatedRefreshToken(tok.refreshToken, tok.refreshTokenExpiresAt);
        return tok.accessToken;
      })();
      this.graphRefreshInFlight = refreshPromise;
      const clear = () => {
        if (this.graphRefreshInFlight === refreshPromise) this.graphRefreshInFlight = undefined;
      };
      void refreshPromise.then(clear, clear);
    }
    return this.graphRefreshInFlight;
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

  private async ensureConnected(augToken: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new CopilotTurnCancelledError();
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

    if (!sh.connectInFlight) {
      const connectPromise = (async () => {
        let lastErr: unknown;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await this.ensureConnectedOnce(augToken);
            return;
          } catch (err) {
            lastErr = err;
            if (err instanceof CopilotTurnCancelledError || attempt === 2) throw err;
            await sleep(800 * (attempt + 1));
          }
        }
        throw lastErr;
      })();
      sh.connectInFlight = connectPromise;
      const clear = () => {
        if (sh.connectInFlight === connectPromise) sh.connectInFlight = undefined;
      };
      void connectPromise.then(clear, clear);
    }

    await this.raceWithAbort(sh.connectInFlight, signal);
  }

  private async ensureConnectedOnce(augToken: string): Promise<void> {
    const sh = this.shared;
    if (sh.ws && sh.ws.readyState === 1 && sh.wsReady) return;
    this.closeSharedSocket();

    const t0 = Date.now();
    const ws = this.createWebSocket(WORD_AUGLOOP_WS_URL, {
      Origin: WORD_ORIGIN,
      "User-Agent": this.resolveUserAgent(),
    });
    sh.ws = ws;

    let resolveInit!: () => void;
    let rejectInit!: (err: Error) => void;
    let resolveToken!: () => void;
    let rejectToken!: (err: Error) => void;
    let initSettled = false;
    let tokenSettled = false;

    const initPromise = new Promise<void>((resolve, reject) => {
      resolveInit = () => {
        if (!initSettled) {
          initSettled = true;
          resolve();
        }
      };
      rejectInit = (err) => {
        if (!initSettled) {
          initSettled = true;
          reject(err);
        }
      };
    });
    initPromise.catch(() => {});

    const tokenPromise = new Promise<void>((resolve, reject) => {
      resolveToken = () => {
        if (!tokenSettled) {
          tokenSettled = true;
          resolve();
        }
      };
      rejectToken = (err) => {
        if (!tokenSettled) {
          tokenSettled = true;
          reject(err);
        }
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
          const msg =
            ev.error instanceof Error
              ? ev.error.message
              : typeof ev.message === "string" && ev.message.trim()
                ? ev.message
                : "WebSocket error";
          reject(new CopilotTransientError(`Direct Word AugLoop WS open failed: ${msg}`));
        },
        { once: true },
      );
      ws.addEventListener(
        "close",
        (ev) => {
          if (wsOpened) return;
          reject(
            new CopilotTransientError(
              `Direct Word AugLoop WS closed before open (code=${ev.code ?? "?"}).`,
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
        code?: number;
        error?: string;
        annotationType?: string;
        ops?: Array<{
          items?: Array<{
            body?: {
              requestId?: string;
              conversationId?: string;
              workflowExecutionCorrelation?: unknown;
              success?: boolean;
              error?: { message?: string } | string;
              agentTelemetry?: { agentModelTypeUsed?: string };
              content?: {
                messageType?: string;
                contentType?: string;
                status?: string;
                text?: string;
                failureReason?: string;
                resultDescription?: string;
                responseStatus?: string;
                agentTelemetry?: { agentModelTypeUsed?: string };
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
        resolveInit();
        return;
      }
      if (typeName === "AugLoop_Session_Protocol_TokenProvisionResponse") {
        resolveToken();
        return;
      }
      if (typeName === "AugLoop_Session_Protocol_ErrorResponse") {
        const errText = `Word AugLoop protocol error (code=${msg.code ?? "?"}): ${msg.error ?? "unknown"}`;
        const err = new CopilotTransientError(errText);
        if (!initSettled) rejectInit(err);
        if (!tokenSettled) rejectToken(err);
        return;
      }

      if (msg.annotationType === OFFICE_AGENT_INVOKE_ANNOTATION) {
        const body = msg.ops?.[0]?.items?.[0]?.body;
        if (body?.workflowExecutionCorrelation) {
          try {
            this.sendFrame({
              workflowExecutionCorrelation: body.workflowExecutionCorrelation,
              finalResponse: true,
              content: {
                items: [
                  {
                    contentType: "text/plain",
                    content: "<html><head></head><body><p></p></body></html>",
                  },
                ],
                H_: { T_: "AugLoop_OfficeAgent_OfficeAgentInvokeFunctionResultResponse", B_: [] },
              },
              H_: {
                T_: "AugLoop_Session_Protocol_ExecutionCorrelatedClientResponse",
                B_: ["AugLoop_Session_Protocol_Message"],
              },
              messageId: `cst-${++sh.seq}-0`,
              cv: this.nextCv(),
            });
          } catch {
            // Ignore.
          }
        }
        return;
      }

      if (msg.annotationType === OFFICE_AGENT_MODEL_ADJUSTED_ANNOTATION) {
        const body = msg.ops?.[0]?.items?.[0]?.body;
        if (body?.requestId) {
          const pending = sh.pendingRequests.get(body.requestId);
          if (pending) {
            pending.modelAdjusted = body;
            this.log(
              `[word-copilot:direct] Server adjusted model selection: ${JSON.stringify(body)}`,
            );
          }
        }
        return;
      }

      if (msg.annotationType === OFFICE_AGENT_SIGNAL_RESULT_ANNOTATION) {
        const body = msg.ops?.[0]?.items?.[0]?.body;
        if (body?.requestId && body.success === false) {
          const pending = sh.pendingRequests.get(body.requestId);
          if (pending) {
            sh.pendingRequests.delete(body.requestId);
            const errMsg =
              typeof body.error === "string"
                ? body.error
                : (body.error?.message ?? "Word Copilot rejected the request signal.");
            pending.reject(new CopilotTransientError(errMsg));
          }
        }
        return;
      }

      if (msg.annotationType !== OFFICE_AGENT_ANNOTATION) return;

      const body = msg.ops?.[0]?.items?.[0]?.body;
      if (!body?.requestId) return;
      const pending = sh.pendingRequests.get(body.requestId);
      if (!pending) return;

      if (typeof body.conversationId === "string" && body.conversationId) {
        pending.conversationId = body.conversationId;
        pending.lane.conversationId = body.conversationId;
      }
      const content = body.content ?? {};
      const usedModel =
        body.agentTelemetry?.agentModelTypeUsed ?? content.agentTelemetry?.agentModelTypeUsed;
      if (usedModel) pending.modelUsed = usedModel;

      pending.frameCount += 1;
      if (pending.firstFrameAt === undefined) pending.firstFrameAt = Date.now();
      pending.onProgress?.();

      const msgType = content.messageType ?? "";
      const status = content.status ?? "";

      if (msgType === "Progress") {
        if (typeof content.text === "string" && content.text.trim()) {
          pending.thoughts = content.text.trim();
          pending.onThought?.(pending.thoughts);
        }
        return;
      }

      if (msgType === "Chat" && typeof content.text === "string" && content.text.length > 0) {
        const nextText = content.text;
        if (
          nextText.startsWith(pending.accumulated) &&
          nextText.length > pending.accumulated.length
        ) {
          const delta = nextText.slice(pending.accumulated.length);
          pending.accumulated = nextText;
          pending.onDelta?.(delta);
        } else if (nextText !== pending.accumulated) {
          const prev = pending.accumulated;
          pending.accumulated = nextText;
          if (nextText.length > prev.length && !prev) {
            pending.onDelta?.(nextText);
          }
        }
      }

      if (msgType === "Chat" && status === "completed") {
        sh.pendingRequests.delete(body.requestId);
        pending.resolve({
          text: (content.text ?? pending.accumulated).trim(),
          thought: pending.thoughts,
          ...(pending.conversationId ? { conversationId: pending.conversationId } : {}),
          ...(pending.modelUsed ? { modelUsed: pending.modelUsed } : {}),
          ...(pending.modelAdjusted !== undefined ? { modelAdjusted: pending.modelAdjusted } : {}),
        });
        return;
      }

      if (
        msgType === "Error" ||
        msgType === "Disengaged" ||
        status === "failed" ||
        status === "error"
      ) {
        sh.pendingRequests.delete(body.requestId);
        const detail =
          content.resultDescription ||
          content.failureReason ||
          content.responseStatus ||
          content.text ||
          `Word Copilot returned ${msgType || status}.`;
        if (
          /canceled|cancelled|timeout|transient|rate.?limit|overloaded|unavailable/i.test(detail)
        ) {
          pending.reject(new CopilotTransientError(detail));
        } else {
          pending.reject(new CopilotRefusedError(detail));
        }
      }
    });

    ws.addEventListener("close", (ev) => {
      if (sh.ws !== ws) return;
      if (sh.pendingRequests.size > 0) {
        this.log(
          `[word-copilot:direct] Shared Word AugLoop WS closed (code=${ev.code ?? "?"}) with ${sh.pendingRequests.size} pending request(s).`,
        );
      }
      const err = new CopilotTransientError(
        `Direct Word AugLoop WebSocket closed (code=${ev.code ?? "?"}).`,
      );
      if (!initSettled) rejectInit(err);
      if (!tokenSettled) rejectToken(err);
      this.closeSharedSocket(err);
    });

    ws.addEventListener("error", (ev) => {
      if (sh.ws !== ws) return;
      const msg = ev.error instanceof Error ? ev.error.message : (ev.message ?? "socket error");
      const err = new CopilotTransientError(`Direct Word AugLoop WebSocket error: ${msg}`);
      if (!initSettled) rejectInit(err);
      if (!tokenSettled) rejectToken(err);
    });

    try {
      await withTimeout(openPromise, 30_000, "Timed out opening Direct Word AugLoop WebSocket.");

      ws.send("~");
      const sessionId = NodeCrypto.randomUUID();
      this.sendFrame({
        protocolVersion: 2,
        clientMetadata: {
          appName: "Word",
          appPlatform: "Web",
          appVersion: "20261215.4",
          uiLanguage: "en-US",
          releaseAudienceGroup: "Production",
          releaseCustomAudience: "5-SharePoint Online Consumer",
          sessionId,
          userSystemTimezone: "UTC",
          runtimeVersion: "3.0.123",
          docSessionId: sessionId,
        },
        extensionConfigs: [],
        returnWorkflowInputTypes: false,
        enableRemoteExecutionNotification: false,
        createBlobStorageContainer: false,
        H_: {
          T_: "AugLoop_Session_Protocol_SessionInitMessage",
          B_: ["AugLoop_Session_Protocol_Message"],
        },
        cv: this.nextCv(),
        messageId: this.nextMsgId(),
      });

      await withTimeout(
        initPromise,
        20_000,
        "Timed out waiting for Word AugLoop SessionInitResponse.",
      );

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
        "Timed out waiting for Word AugLoop TokenProvisionResponse.",
      );

      for (const ann of [
        OFFICE_AGENT_ANNOTATION,
        OFFICE_AGENT_INVOKE_ANNOTATION,
        OFFICE_AGENT_MODEL_ADJUSTED_ANNOTATION,
        OFFICE_AGENT_SIGNAL_RESULT_ANNOTATION,
      ]) {
        this.sendFrame({
          annotationType: ann,
          token: ann.slice(-16),
          ignoreExistingAnnotations: false,
          sendStateUpdates: false,
          returnAnnotationDoesNotExist: true,
          sendApologies: ann === OFFICE_AGENT_ANNOTATION,
          H_: {
            T_: "AugLoop_Session_Protocol_AnnotationActivationMessage",
            B_: ["AugLoop_Session_Protocol_Message"],
          },
          cv: this.nextCv(),
          messageId: this.nextMsgId(),
        });
      }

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
        `[word-copilot:direct] Shared Word AugLoop WS attached in ${Date.now() - t0}ms (zero Chromium, multiplexed up to ${this.maxLaneCount} lanes).`,
      );
    } catch (err) {
      this.closeSharedSocket();
      throw err;
    }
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
      return await this.executeTurnWithRetry(rt, turn);
    } finally {
      rt.active = false;
      rt.lastUsed = Date.now();
      this.activeTurns -= 1;
      if (this.activeTurns === 0) this.resetIdleTimer();
      release();
    }
  }

  private async executeTurnWithRetry(
    rt: WordLaneRuntime,
    turn: CopilotSendTurnOptions,
  ): Promise<CopilotSendTurnResult> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let emittedDelta = false;
      let uploaded: DirectWordUploadedImage[] = [];
      let graphToken: string | undefined;

      try {
        const augToken = await this.ensureAugToken(attempt > 0);
        await this.ensureConnected(augToken, turn.signal);

        if (turn.newConversation || !rt.clientConversationId) {
          rt.conversationId = undefined;
          rt.clientConversationId = NodeCrypto.randomUUID();
        }

        const turnImages = (turn.images ?? []).slice(-MAX_WORD_TURN_IMAGES);
        if (turnImages.length > 0) {
          graphToken = await this.ensureGraphToken(false);
          uploaded = await Promise.all(
            turnImages.map((image, idx) => {
              const ext = extForWordImageMime(image.mimeType);
              const fileName = `t3-word-${NodeCrypto.randomUUID().slice(0, 8)}-${idx + 1}.${ext}`;
              return this.uploadImageFn({
                graphToken: graphToken!,
                image,
                fileName,
                ...(turn.signal ? { signal: turn.signal } : {}),
              });
            }),
          );
        }

        const selectedModel = mapWordSelectedModel(turn.model);
        const effort = normalizeEffort(turn.effort ?? process.env.WORD_COPILOT_EFFORT);
        const heavyEffort = effort === "max" || effort === "xhigh";
        const shortTestTimeout = this.turnTimeoutMs < 60_000;
        const firstOutputTimeoutMs = shortTestTimeout
          ? this.turnTimeoutMs
          : heavyEffort
            ? 420_000
            : 180_000;
        const idleTimeoutMs = shortTestTimeout
          ? this.turnTimeoutMs
          : heavyEffort
            ? 420_000
            : 180_000;

        const t0 = Date.now();
        const itemId = NodeCrypto.randomUUID();
        const requestId = NodeCrypto.randomUUID();
        let sawOutput = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

        const armStallTimeout = () => {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          timeoutTimer = setTimeout(
            () => {
              const pending = this.shared.pendingRequests.get(requestId);
              if (!pending) return;
              this.shared.pendingRequests.delete(requestId);
              pending.reject(
                new CopilotTransientError(
                  sawOutput
                    ? `Direct Word AugLoop turn timed out after ${Math.round(idleTimeoutMs / 1_000)}s idle.`
                    : `Direct Word AugLoop turn timed out after ${Math.round(firstOutputTimeoutMs / 1_000)}s waiting for first output.`,
                ),
              );
            },
            sawOutput ? idleTimeoutMs : firstOutputTimeoutMs,
          );
          timeoutTimer.unref();
        };

        const turnPromise = new Promise<{
          text: string;
          thought: string;
          conversationId?: string;
          modelUsed?: string;
          modelAdjusted?: unknown;
        }>((resolve, reject) => {
          this.shared.pendingRequests.set(requestId, {
            lane: rt,
            accumulated: "",
            thoughts: "",
            startedAt: t0,
            frameCount: 0,
            onDelta: (delta) => {
              emittedDelta = true;
              sawOutput = true;
              armStallTimeout();
              turn.onDelta?.(delta);
            },
            onThought: (thought) => {
              sawOutput = true;
              armStallTimeout();
              turn.onThought?.(thought);
            },
            onProgress: () => armStallTimeout(),
            resolve,
            reject,
          });
        });
        turnPromise.catch(() => {});

        const onAbort = () => {
          const pending = this.shared.pendingRequests.get(requestId);
          if (pending) {
            this.shared.pendingRequests.delete(requestId);
            pending.reject(new CopilotTurnCancelledError());
          }
          rt.conversationId = undefined;
          rt.clientConversationId = undefined;
        };
        if (turn.signal?.aborted) {
          onAbort();
          throw new CopilotTurnCancelledError();
        }
        turn.signal?.addEventListener("abort", onAbort, { once: true });

        try {
          const imageAnnotations = uploaded.map((img) => ({
            id: img.spoId || img.itemId,
            messageAnnotationType: "FileUrl",
            text: img.name,
            messageAnnotationSource: "UserAnnotated",
            url: img.groundingUrl,
            messageAnnotationMetadata: {
              "@type": "FileUrl",
              fileType: img.fileExtension,
              ...(img.spoId ? { itemid: img.spoId } : {}),
            },
          }));

          this.sendFrame({
            cv: this.nextCv(),
            ops: [
              {
                parentPath: ["Signal", "AugLoop_OfficeAgent_OfficeAgentSignal"],
                items: [
                  {
                    id: itemId,
                    body: {
                      conversationId: rt.conversationId ?? "",
                      clientConversationId: rt.clientConversationId,
                      requestId,
                      content: {
                        messageType: "Chat",
                        query: turn.prompt,
                        messageAnnotations: [
                          {
                            id: "app-context",
                            messageAnnotationType: "AppContext",
                            text: "",
                            messageAnnotationSource: "ClientAnnotated",
                            messageAnnotationMetadata: {
                              app: "word",
                              selectedModel,
                              ...(effort ? { reasoningEffort: effort } : {}),
                              isAgentInChatMode: false,
                              interactionMode: "omni",
                              webSearch: false,
                              enterpriseSearch: false,
                            },
                          },
                          ...imageAnnotations,
                        ],
                        H_: {
                          T_: "AugLoop_OfficeAgent_OfficeAgentMessage",
                          B_: ["AugLoop_OfficeAgent_OfficeAgentRequest"],
                        },
                      },
                      capabilities: { skills: [], connectors: [] },
                      isNewConversation: !rt.conversationId,
                      H_: {
                        T_: "AugLoop_OfficeAgent_OfficeAgentSignal",
                        B_: [
                          "AugLoop_MicrosoftAiPlugins_PluginFunctionInputSignal",
                          "AugLoop_Signals_Signal",
                        ],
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

          let result: Awaited<typeof turnPromise>;
          try {
            result = await turnPromise;
          } finally {
            if (timeoutTimer) clearTimeout(timeoutTimer);
          }

          const finalText = result.text.trim();
          if (!finalText) {
            throw new CopilotTransientError("Direct Word AugLoop API returned an empty response.");
          }

          const resolvedModelUsed = result.modelUsed ?? selectedModel;
          this.log(
            `[word-copilot:direct] Turn complete (lane ${rt.lane}, ${Date.now() - t0}ms): requested=${turn.model.id} selected=${selectedModel} serverModel=${resolvedModelUsed} effort=${effort ?? "default"} images=${uploaded.length} chars=${finalText.length}`,
          );
          return {
            text: finalText,
            ...(result.thought ? { thought: result.thought } : {}),
            deckUrl: WORD_HOME_URL,
            modelUsed: resolvedModelUsed,
          };
        } finally {
          turn.signal?.removeEventListener("abort", onAbort);
        }
      } catch (err) {
        if (
          attempt === 0 &&
          !emittedDelta &&
          !turn.signal?.aborted &&
          (err instanceof CopilotTransientError || isTransientNetworkError(err))
        ) {
          this.log(
            `[word-copilot:direct] Transient failure on lane ${rt.lane} (${err instanceof Error ? err.message : String(err)}); reconnecting once...`,
          );
          this.closeSharedSocket();
          rt.conversationId = undefined;
          rt.clientConversationId = undefined;
          continue;
        }
        throw err;
      } finally {
        if (graphToken && uploaded.length > 0) {
          await Promise.all(
            uploaded.map((img) =>
              this.deleteImageFn({ graphToken: graphToken!, itemId: img.itemId }).catch(() => {}),
            ),
          );
        }
      }
    }
    throw new CopilotTransientError("Direct Word AugLoop turn failed after retry.");
  }
}
