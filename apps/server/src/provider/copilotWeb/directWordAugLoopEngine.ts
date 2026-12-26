// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Direct AugLoop OfficeAgent WebSocket + OAuth2 engine for Microsoft Word Copilot (zero Chromium at runtime).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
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
  exchangeMicrosoftRefreshToken,
  extForAugLoopImageMime,
  readDirectSessionState,
  SeedExpiredError,
  uploadAugLoopImageDirect,
  writeDirectSessionState,
  type DirectAugLoopSocketLike,
  type DirectAugLoopTokenResponse,
  type DirectAugLoopUploadedImage,
} from "./directAugLoopEngine.ts";
import type { CopilotWebModelSpec } from "./modelCatalog.ts";

const WORD_AUGLOOP_WS_URL = "wss://augloop.svc.cloud.microsoft/";
const WORD_ORIGIN = "https://word-edit.officeapps.live.com";
const WORD_HOME_URL = "https://word.cloud.microsoft/";
const OFFICE_SPA_CLIENT_ID = "2821b473-fe24-4c86-ba16-62834d6e80c3";
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

const TOKEN_REFRESH_LEAD_MS = 10 * 60_000;
const DEFAULT_IDLE_CLOSE_MS = 15 * 60_000;
const WS_KEEPALIVE_MS = 10_000;
const TURN_TIMEOUT_MS = 150_000;
const MAX_WORD_TURN_IMAGES = 4;

const OFFICE_AGENT_ANNOTATION = "AugLoop_OfficeAgent_OfficeAgentAnnotation";
const OFFICE_AGENT_INVOKE_ANNOTATION = "AugLoop_OfficeAgent_OfficeAgentInvokeFunctionAnnotation";
const OFFICE_AGENT_MODEL_ADJUSTED_ANNOTATION =
  "AugLoop_OfficeAgent_OfficeAgentModelSelectionAdjustedAnnotation";
const OFFICE_AGENT_SIGNAL_RESULT_ANNOTATION =
  "AugLoop_OfficeAgent_OfficeAgentSignalSendResultAnnotation";

export interface DirectWordAugLoopEngineOptions {
  readonly profileDir: string;
  readonly maxLanes?: number;
  readonly idleCloseMs?: number;
  readonly turnTimeoutMs?: number;
  readonly firstResponseTimeoutMs?: number;
  readonly log?: (line: string) => void;
  /** Test seam: override WebSocket creation. */
  readonly createWebSocket?: (
    url: string,
    headers: Readonly<Record<string, string>>,
  ) => DirectAugLoopSocketLike;
  /** Test seam: override AugLoop OAuth2 refresh-token exchange. */
  readonly refreshTokenFn?: (refreshToken: string) => Promise<DirectAugLoopTokenResponse>;
  /** Test seam: override direct AugLoop `/files` image upload. */
  readonly uploadImageFn?: (params: {
    readonly sliceUrl: string;
    readonly sessionKey: string;
    readonly origin: string;
    readonly augToken: string;
    readonly image: CopilotTurnImage;
    readonly fileKey: string;
    readonly fileName: string;
    readonly httpOrigin?: string;
    readonly signal?: AbortSignal;
  }) => Promise<DirectAugLoopUploadedImage>;
}

interface PendingWordRequest {
  readonly lane: WordLaneRuntime;
  accumulated: string;
  workingMessageId?: string;
  thoughts: string;
  startedAt: number;
  firstFrameAt?: number;
  frameCount: number;
  thoughtChunks: number;
  lastProgressText?: string;
  progressChanges: number;
  conversationId?: string;
  modelUsed?: string;
  effortUsed?: string;
  modelAdjusted?: unknown;
  onDelta?: ((delta: string) => void) | undefined;
  onThought?: ((thought: string, changed: boolean) => void) | undefined;
  onProgress?: (() => void) | undefined;
  resolve: (result: {
    text: string;
    thought: string;
    conversationId?: string;
    modelUsed?: string;
    effortUsed?: string;
    modelAdjusted?: unknown;
  }) => void;
  reject: (err: Error) => void;
}

interface WordSharedTransport {
  ws: DirectAugLoopSocketLike | undefined;
  wsReady: boolean;
  keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  provisionedToken: string | undefined;
  sliceUrl: string | undefined;
  sessionKey: string | undefined;
  origin: string | undefined;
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

function stripWsWithIndexMap(value: string): {
  readonly stripped: string;
  readonly origIndices: number[];
} {
  let stripped = "";
  const origIndices: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (!/\s/.test(ch)) {
      stripped += ch;
      origIndices.push(i);
    }
  }
  return { stripped, origIndices };
}

/**
 * Strips Word Copilot's `[^...]` footnote-parser prefix splice (`S + sep + P + S` -> `P + S`),
 * preventing leaked JSON tails and duplicate tool execution when commands contain regex classes.
 */
export function repairWordFootnoteTailCorruption(
  streamedWorking: string,
  completedText: string,
): string | undefined {
  const trimmedCompleted = completedText.trim();
  if (trimmedCompleted.length < 16) return undefined;

  const trimmedWorking = streamedWorking.trim();
  const { stripped: stripC, origIndices: idxC } = stripWsWithIndexMap(trimmedCompleted);

  // Strategy 1: Exact or whitespace-tolerant match of `streamedWorking` (`P`) inside `completedText`
  // at `idx > 0` where everything before `P` equals the trailing suffix of `completedText` (`S`).
  if (trimmedWorking.length >= 8) {
    const exactIdx = trimmedCompleted.indexOf(trimmedWorking);
    if (exactIdx > 0) {
      const prefix = trimmedCompleted.slice(0, exactIdx).trim();
      const rest = trimmedCompleted.slice(exactIdx).trim();
      const stripPrefix = prefix.replace(/\s+/g, "");
      const stripRest = rest.replace(/\s+/g, "");
      if (stripPrefix.length >= 4 && stripRest.endsWith(stripPrefix)) {
        return rest;
      }
    }
    const stripW = trimmedWorking.replace(/\s+/g, "");
    if (stripW.length >= 8) {
      const sIdx = stripC.indexOf(stripW);
      if (sIdx > 0) {
        const prefixStrip = stripC.slice(0, sIdx);
        const restStrip = stripC.slice(sIdx);
        if (prefixStrip.length >= 4 && restStrip.endsWith(prefixStrip)) {
          const origRestStart = idxC[sIdx]!;
          const tailStartInStrip = sIdx + stripW.length;
          if (
            restStrip.length === stripW.length + prefixStrip.length &&
            tailStartInStrip < idxC.length
          ) {
            const origTailStart = idxC[tailStartInStrip]!;
            // Preserve `streamedWorking`'s intact whitespace + the clean tail `S`.
            const workingHasTrailingSpace = /\s$/.test(streamedWorking);
            const prefixTail = trimmedCompleted.slice(origTailStart);
            return `${trimmedWorking}${workingHasTrailingSpace && !/^\s/.test(prefixTail) ? " " : ""}${prefixTail}`.trim();
          }
          return trimmedCompleted.slice(origRestStart).trim();
        }
      }
    }
  }

  // Strategy 2: Standalone mirror check (works even when `streamedWorking` was empty or split).
  // `completedText` starts with `[^` or `[[^` and its opening segment `S` is duplicated identically
  // as the trailing suffix of `completedText` (`C = S + sep + R` where `R` ends with `S`).
  if (trimmedCompleted.startsWith("[^") || trimmedCompleted.startsWith("[[^")) {
    const anchorLen = Math.min(32, Math.max(6, Math.floor(stripC.length / 4)));
    const anchor = stripC.slice(0, anchorLen);
    let pos = stripC.lastIndexOf(anchor);
    while (pos > 0) {
      const suffixLen = stripC.length - pos;
      if (suffixLen >= 4 && suffixLen < pos && stripC.slice(0, suffixLen) === stripC.slice(pos)) {
        const origRestStart = idxC[suffixLen]!;
        return trimmedCompleted.slice(origRestStart).trim();
      }
      pos = stripC.lastIndexOf(anchor, pos - 1);
    }
  }

  return undefined;
}

/**
 * Preserves intact `status: "working"` text over Word's post-processed `status: "completed"` frame
 * (which collapses consecutive spaces and deletes spaces before `.`) when they match up to whitespace,
 * and repairs Word's `[^...]` footnote/citation prepended-tail corruption before returning.
 */
export function pickPreservedWordFinalText(
  streamedWorking: string,
  completedText: string,
): { readonly text: string; readonly tailDelta: string } {
  const repaired = repairWordFootnoteTailCorruption(streamedWorking, completedText);
  if (repaired !== undefined) {
    return { text: repaired, tailDelta: "" };
  }
  const trimmedWorking = streamedWorking.trim();
  const trimmedCompleted = completedText.trim();
  if (!trimmedWorking) {
    return { text: trimmedCompleted, tailDelta: completedText };
  }
  if (!trimmedCompleted) {
    return { text: trimmedWorking, tailDelta: "" };
  }
  const stripWs = (value: string) => value.replace(/\s+/g, "");
  if (stripWs(trimmedWorking) === stripWs(trimmedCompleted)) {
    return { text: trimmedWorking, tailDelta: "" };
  }
  if (completedText.startsWith(streamedWorking) && completedText.length > streamedWorking.length) {
    return {
      text: trimmedCompleted,
      tailDelta: completedText.slice(streamedWorking.length),
    };
  }
  if (
    stripWs(trimmedCompleted).startsWith(stripWs(trimmedWorking)) &&
    trimmedCompleted.length > trimmedWorking.length
  ) {
    return { text: trimmedCompleted, tailDelta: "" };
  }
  return trimmedWorking.length >= Math.floor(trimmedCompleted.length * 0.9)
    ? { text: trimmedWorking, tailDelta: "" }
    : { text: trimmedCompleted, tailDelta: "" };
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

function resolveLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export class DirectWordAugLoopEngine {
  private readonly profileDir: string;
  private readonly storageStatePath: string;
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
  private readonly uploadImageFn: NonNullable<DirectWordAugLoopEngineOptions["uploadImageFn"]>;

  private readonly undiciDispatcher: UndiciAgent;
  private readonly lanes = new Map<number, WordLaneRuntime>();
  private epochCounter = 0;
  private augToken: string | undefined;
  private augTokenExpiresAt = 0;
  private cachedRefreshToken: string | undefined;
  private augRefreshInFlight: Promise<string> | undefined;
  private readonly shared: WordSharedTransport = {
    ws: undefined,
    wsReady: false,
    keepaliveTimer: undefined,
    provisionedToken: undefined,
    sliceUrl: undefined,
    sessionKey: undefined,
    origin: undefined,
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
    this.uploadImageFn = options.uploadImageFn ?? uploadAugLoopImageDirect;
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
    sh.sliceUrl = undefined;
    sh.sessionKey = undefined;
    sh.origin = undefined;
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
    // Word conversations live server-side; after a socket drop, invalidate all lane epochs so
    // idle lanes rebuild full context instead of sending orphaned deltas to a stale conversationId.
    for (const rt of this.lanes.values()) {
      rt.conversationId = undefined;
      rt.clientConversationId = undefined;
      rt.epoch = this.epochCounter += 1;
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

    let resolveInit!: (meta: { sliceUrl?: string; sessionKey?: string; origin?: string }) => void;
    let rejectInit!: (err: Error) => void;
    let resolveToken!: () => void;
    let rejectToken!: (err: Error) => void;
    let initSettled = false;
    let tokenSettled = false;

    const initPromise = new Promise<{ sliceUrl?: string; sessionKey?: string; origin?: string }>(
      (resolve, reject) => {
        resolveInit = (meta) => {
          if (!initSettled) {
            initSettled = true;
            resolve(meta);
          }
        };
        rejectInit = (err) => {
          if (!initSettled) {
            initSettled = true;
            reject(err);
          }
        };
      },
    );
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
          reject(new CopilotTransientError(`Direct Word AugLoop WS open failed: ${full}`));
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
        sliceUrl?: string;
        sessionKey?: string;
        origin?: string;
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
              agentTelemetry?: {
                agentModelTypeUsed?: string;
                resolvedModelConfig?: { effort?: string; reasoningEffort?: string };
                reasoningEffort?: string;
              };
              modelDecision?: { resolvedModel?: string; resolvedEffort?: string };
              content?: {
                messageType?: string;
                contentType?: string;
                messageId?: string;
                status?: string;
                text?: string;
                failureReason?: string;
                resultDescription?: string;
                responseStatus?: string;
                agentTelemetry?: {
                  agentModelTypeUsed?: string;
                  resolvedModelConfig?: { effort?: string; reasoningEffort?: string };
                  reasoningEffort?: string;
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
          ...(typeof msg.sliceUrl === "string" && msg.sliceUrl ? { sliceUrl: msg.sliceUrl } : {}),
          ...(typeof msg.sessionKey === "string" && msg.sessionKey
            ? { sessionKey: msg.sessionKey }
            : {}),
          ...(typeof msg.origin === "string" && msg.origin ? { origin: msg.origin } : {}),
        });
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
        body.agentTelemetry?.agentModelTypeUsed ??
        content.agentTelemetry?.agentModelTypeUsed ??
        body.modelDecision?.resolvedModel;
      if (usedModel) pending.modelUsed = usedModel;
      const reportedEffort =
        body.agentTelemetry?.resolvedModelConfig?.effort ??
        body.agentTelemetry?.resolvedModelConfig?.reasoningEffort ??
        body.agentTelemetry?.reasoningEffort ??
        content.agentTelemetry?.resolvedModelConfig?.effort ??
        content.agentTelemetry?.resolvedModelConfig?.reasoningEffort ??
        content.agentTelemetry?.reasoningEffort ??
        body.modelDecision?.resolvedEffort;
      if (typeof reportedEffort === "string" && reportedEffort) {
        pending.effortUsed = reportedEffort;
      }

      pending.frameCount += 1;
      if (pending.firstFrameAt === undefined) {
        pending.firstFrameAt = Date.now();
        pending.onProgress?.();
      }

      const msgType = content.messageType ?? "";
      const status = content.status ?? "";

      if (msgType === "Progress") {
        if (typeof content.text === "string" && content.text.trim()) {
          const nextProgress = content.text.trim();
          const changed = nextProgress !== pending.lastProgressText;
          pending.lastProgressText = nextProgress;
          pending.thoughtChunks += 1;
          if (changed) pending.progressChanges += 1;
          pending.thoughts = nextProgress;
          pending.onThought?.(pending.thoughts, changed);
        }
        return;
      }

      if (
        msgType === "Chat" &&
        status !== "completed" &&
        typeof content.text === "string" &&
        content.text.length > 0
      ) {
        const nextText = content.text;
        const msgId = typeof content.messageId === "string" ? content.messageId : undefined;
        if (msgId && pending.workingMessageId && msgId !== pending.workingMessageId) {
          pending.accumulated = "";
        }
        if (msgId) pending.workingMessageId = msgId;
        if (
          pending.accumulated.length > 0 &&
          nextText.startsWith(pending.accumulated) &&
          nextText.length > pending.accumulated.length
        ) {
          const delta = nextText.slice(pending.accumulated.length);
          pending.accumulated = nextText;
          pending.onDelta?.(delta);
        } else if (nextText !== pending.accumulated) {
          // Guard against cumulative snapshot rewrites (e.g., Word collapsing whitespace mid-stream):
          // if `nextText` shares the same non-whitespace opening prefix as `pending.accumulated`,
          // replace rather than concatenating a duplicate copy.
          const accPrefix = pending.accumulated.replace(/\s+/g, "").slice(0, 24);
          const nextPrefix = nextText.replace(/\s+/g, "").slice(0, 24);
          if (
            accPrefix.length >= 16 &&
            nextPrefix === accPrefix &&
            nextText.length >= Math.floor(pending.accumulated.length * 0.7)
          ) {
            pending.accumulated = nextText;
          } else {
            pending.accumulated += nextText;
            pending.onDelta?.(nextText);
          }
        }
      }

      if (msgType === "Chat" && status === "completed") {
        sh.pendingRequests.delete(body.requestId);
        const completedText = typeof content.text === "string" ? content.text : "";
        const chosen = pickPreservedWordFinalText(pending.accumulated, completedText);
        if (chosen.tailDelta.length > 0) {
          pending.accumulated = chosen.text;
          pending.onDelta?.(chosen.tailDelta);
        }
        pending.resolve({
          text: chosen.text,
          thought: pending.thoughts,
          ...(pending.conversationId ? { conversationId: pending.conversationId } : {}),
          ...(pending.modelUsed ? { modelUsed: pending.modelUsed } : {}),
          ...(pending.effortUsed ? { effortUsed: pending.effortUsed } : {}),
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
        const now = Date.now();
        const details = [...sh.pendingRequests.values()]
          .map(
            (q) =>
              `elapsed=${Math.round((now - q.startedAt) / 1_000)}s frames=${q.frameCount} thoughts=${q.thoughtChunks} chars=${q.accumulated.length}`,
          )
          .join("; ");
        this.log(
          `[word-copilot:direct] Shared Word AugLoop WS closed (code=${ev.code ?? "?"}) with ${sh.pendingRequests.size} pending turn(s): ${details}`,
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
          userSystemTimezone: resolveLocalTimezone(),
          runtimeVersion: "3.0.123",
          docSessionId: sessionId,
        },
        extensionConfigs: [],
        returnWorkflowInputTypes: false,
        enableRemoteExecutionNotification: false,
        createBlobStorageContainer: true,
        H_: {
          T_: "AugLoop_Session_Protocol_SessionInitMessage",
          B_: ["AugLoop_Session_Protocol_Message"],
        },
        cv: this.nextCv(),
        messageId: this.nextMsgId(),
      });

      const initResp = await withTimeout(
        initPromise,
        20_000,
        "Timed out waiting for Word AugLoop SessionInitResponse.",
      );
      sh.sliceUrl = initResp.sliceUrl;
      sh.sessionKey = initResp.sessionKey;
      sh.origin = initResp.origin;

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
    let forceTokenRefresh = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const attemptStartedAt = Date.now();
      let emittedDelta = false;
      try {
        const augToken = await this.ensureAugToken(forceTokenRefresh);
        forceTokenRefresh = false;
        await this.ensureConnected(augToken, turn.signal);

        if (turn.newConversation || !rt.clientConversationId) {
          rt.conversationId = undefined;
          rt.clientConversationId = NodeCrypto.randomUUID();
        }

        const turnImages = (turn.images ?? []).slice(-MAX_WORD_TURN_IMAGES);
        let uploadedImages: DirectAugLoopUploadedImage[] = [];
        if (turnImages.length > 0) {
          const { sliceUrl, sessionKey, origin } = this.shared;
          if (!sliceUrl || !sessionKey || !origin) {
            throw new CopilotTransientError(
              "Direct Word AugLoop session did not provide blob upload metadata (sliceUrl/sessionKey/origin).",
            );
          }
          uploadedImages = await Promise.all(
            turnImages.map((image, idx) => {
              const ext = extForAugLoopImageMime(image.mimeType);
              const fileKey = `${NodeCrypto.randomUUID()}.${ext}`;
              const fileName = `attached-image-${idx + 1}.${ext}`;
              return this.uploadImageFn({
                sliceUrl,
                sessionKey,
                origin,
                augToken,
                image,
                fileKey,
                fileName,
                httpOrigin: WORD_ORIGIN,
                ...(turn.signal ? { signal: turn.signal } : {}),
              });
            }),
          );
        }

        const selectedModel = mapWordSelectedModel(turn.model);
        const effort = normalizeEffort(turn.effort ?? process.env.WORD_COPILOT_EFFORT);
        const isChatMode = turn.allowEditing === false;
        const heavyEffort = effort === "max" || effort === "xhigh";
        const isHigh = effort === "high";
        const shortTestTimeout = this.turnTimeoutMs < 60_000;
        const firstOutputTimeoutMs = shortTestTimeout
          ? this.turnTimeoutMs
          : heavyEffort
            ? 240_000
            : isHigh
              ? 210_000
              : 150_000;
        // Healthy Word delta turns routinely sit at frames=0 for 45-109s while Opus 5.5
        // thinks, so only enable an early 0-frame kill when explicitly configured via env.
        const envFirstFrameMs = Number.parseInt(process.env.COPILOT_WORD_FIRST_FRAME_MS ?? "", 10);
        const firstFrameTimeoutMs =
          !shortTestTimeout && Number.isFinite(envFirstFrameMs) && envFirstFrameMs >= 50
            ? envFirstFrameMs
            : 0;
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

        const t0 = Date.now();
        const itemId = NodeCrypto.randomUUID();
        const requestId = NodeCrypto.randomUUID();
        let sawResponse = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let firstResponseTimer: ReturnType<typeof setTimeout> | undefined;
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
          if (firstFrameTimer) {
            clearTimeout(firstFrameTimer);
            firstFrameTimer = undefined;
          }
        };
        const rejectTimedOut = (reason: string, message: string) => {
          const pending = this.shared.pendingRequests.get(requestId);
          if (!pending) return;
          clearTurnTimers();
          this.shared.pendingRequests.delete(requestId);
          this.log(
            `[word-copilot:direct] Turn timed out (lane ${rt.lane}, ${Math.round((Date.now() - t0) / 1_000)}s): requested=${turn.model.id} effort=${effort ?? "default"} reason=${reason} frames=${pending.frameCount} progress=${pending.thoughtChunks} progressChanges=${pending.progressChanges} chars=${pending.accumulated.length}`,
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
                ? `Direct Word AugLoop turn timed out after ${Math.round(streamIdleTimeoutMs / 1_000)}s idle.`
                : `Direct Word AugLoop turn timed out after ${Math.round(firstOutputTimeoutMs / 1_000)}s waiting for first output.`,
            );
          }, waitMs);
          timeoutTimer.unref();
        };
        const armFirstResponseDeadline = () => {
          if (firstResponseTimer) clearTimeout(firstResponseTimer);
          firstResponseTimer = setTimeout(() => {
            if (sawResponse) return;
            rejectTimedOut(
              "first_response_deadline",
              `Direct Word AugLoop turn timed out after ${Math.round(firstResponseDeadlineMs / 1_000)}s waiting for first response text.`,
            );
          }, firstResponseDeadlineMs);
          firstResponseTimer.unref();
        };
        const armFirstFrameTimeout = () => {
          if (firstFrameTimeoutMs <= 0 || firstFrameTimer) return;
          firstFrameTimer = setTimeout(() => {
            const pending = this.shared.pendingRequests.get(requestId);
            if (!pending || pending.frameCount > 0) return;
            rt.conversationId = undefined;
            rt.clientConversationId = undefined;
            rt.epoch = this.epochCounter += 1;
            rejectTimedOut(
              "no_first_frame",
              `Direct Word AugLoop turn timed out after ${Math.round(firstFrameTimeoutMs / 1_000)}s with 0 frames (stale session).`,
            );
            if (this.shared.pendingRequests.size === 0) {
              this.closeSharedSocket();
            }
          }, firstFrameTimeoutMs);
          firstFrameTimer.unref();
        };

        const turnPromise = new Promise<{
          text: string;
          thought: string;
          conversationId?: string;
          modelUsed?: string;
          effortUsed?: string;
          modelAdjusted?: unknown;
        }>((resolve, reject) => {
          this.shared.pendingRequests.set(requestId, {
            lane: rt,
            accumulated: "",
            thoughts: "",
            startedAt: t0,
            frameCount: 0,
            thoughtChunks: 0,
            progressChanges: 0,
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
              armStallTimeout();
              turn.onDelta?.(delta);
            },
            onThought: (thought, changed) => {
              if (firstFrameTimer) {
                clearTimeout(firstFrameTimer);
                firstFrameTimer = undefined;
              }
              if (changed && !sawResponse) armStallTimeout();
              turn.onThought?.(thought);
            },
            onProgress: () => {
              if (firstFrameTimer) {
                clearTimeout(firstFrameTimer);
                firstFrameTimer = undefined;
              }
              if (!sawResponse) armStallTimeout();
            },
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
          // Exact Word OfficeAgent image annotation format (`messageAnnotationType: "Image"`,
          // `id: fileKey`, `url: ""`): verified empirically on all 5 Consumer Premium Word models.
          const imageAnnotations = uploadedImages.map((img) => ({
            id: img.fileKey,
            messageAnnotationType: "Image",
            text: img.fileName,
            messageAnnotationSource: "UserAnnotated",
            url: "",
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
                              isAgentInChatMode: isChatMode,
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
          armFirstFrameTimeout();
          armFirstResponseDeadline();

          let result: Awaited<typeof turnPromise>;
          try {
            result = await turnPromise;
          } finally {
            clearTurnTimers();
          }

          const finalText = result.text.trim();
          if (!finalText) {
            throw new CopilotTransientError("Direct Word AugLoop API returned an empty response.");
          }

          const resolvedModelUsed = result.modelUsed ?? selectedModel;
          const resolvedEffortUsed = normalizeEffort(result.effortUsed);
          this.log(
            `[word-copilot:direct] Turn complete (lane ${rt.lane}, ${Date.now() - t0}ms): requested=${turn.model.id} serverModel=${resolvedModelUsed} requestedEffort=${effort ?? "default"} serverEffort=${resolvedEffortUsed ?? "unreported"} chatMode=${isChatMode} images=${uploadedImages.length} chars=${finalText.length}`,
          );
          return {
            text: finalText,
            ...(result.thought ? { thought: result.thought } : {}),
            deckUrl: WORD_HOME_URL,
            modelUsed: resolvedModelUsed,
            ...(resolvedEffortUsed ? { effortUsed: resolvedEffortUsed } : {}),
          };
        } finally {
          turn.signal?.removeEventListener("abort", onAbort);
        }
      } catch (err) {
        const isSeedExpired = err instanceof SeedExpiredError;
        const errMessage = err instanceof Error ? err.message : String(err);
        if (
          attempt === 0 &&
          !emittedDelta &&
          !turn.signal?.aborted &&
          (isSeedExpired || err instanceof CopilotTransientError || isTransientNetworkError(err))
        ) {
          const socketHealthy = this.shared.wsReady && this.shared.ws?.readyState === 1;
          if (isSeedExpired || !socketHealthy || this.shared.pendingRequests.size === 0) {
            this.closeSharedSocket();
          }
          if (isSeedExpired) {
            forceTokenRefresh = true;
          }
          rt.conversationId = undefined;
          rt.clientConversationId = undefined;
          rt.epoch = this.epochCounter += 1;
          if (
            this.turnTimeoutMs >= 60_000 &&
            (/Direct Word AugLoop turn timed out/i.test(errMessage) ||
              (!isSeedExpired && Date.now() - attemptStartedAt > 90_000))
          ) {
            throw err;
          }
          if (!turn.newConversation) {
            this.log(
              `[word-copilot:direct] Transient failure on delta turn lane ${rt.lane} (${errMessage}); delegating full-prompt recovery to bridge.`,
            );
            throw isSeedExpired ? new CopilotTransientError(errMessage) : err;
          }
          this.log(
            `[word-copilot:direct] Transient failure on lane ${rt.lane} (${errMessage}); reconnecting once...`,
          );
          continue;
        }
        if (isSeedExpired) {
          this.log(
            `[word-copilot:direct] Auth/blob upload failed on lane ${rt.lane}: ${errMessage}`,
          );
          throw new CopilotTransientError(errMessage);
        }
        throw err;
      }
    }
    throw new CopilotTransientError("Direct Word AugLoop turn failed after retry.");
  }
}
