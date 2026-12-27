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
  sanitizeUpstreamErrorCode,
  type CopilotOfficeMutationInfo,
  type CopilotSendTurnOptions,
  type CopilotSendTurnResult,
  type CopilotTurnImage,
} from "./browserEngine.ts";
import {
  detectPowerPointOfficeMutation,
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
import {
  acquireAugLoopTokenViaCookies,
  AUGLOOP_WAC_CLIENT_ID,
  DEFAULT_MSA_REFRESH_TOKEN_TTL_MS,
  hasStorageStateCookies,
} from "./oauthCookieAuth.ts";
import type { CopilotWebModelSpec } from "./modelCatalog.ts";

const WORD_AUGLOOP_WS_URL = "wss://augloop.svc.cloud.microsoft/";
const WORD_ORIGIN = "https://word-edit.officeapps.live.com";
const WORD_HOME_URL = "https://word.cloud.microsoft/";
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

const TOKEN_REFRESH_LEAD_MS = 10 * 60_000;
const PROACTIVE_ACCESS_REFRESH_LEAD_MS = 90 * 60_000;
const PROACTIVE_REFRESH_TOKEN_LEAD_MS = 6 * 3_600_000;
const DEFAULT_IDLE_CLOSE_MS = 15 * 60_000;
const WS_KEEPALIVE_MS = 10_000;
/** If an idle shared socket hasn't seen any server frame (`~` or JSON) for 35s despite 10s pings, recycle it before dispatching. */
const IDLE_SOCKET_STALE_MS = 35_000;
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
  /** Test seam: override pure-HTTP cookie PKCE token acquisition (zero Chromium). */
  readonly acquireTokenViaCookiesFn?: () => Promise<DirectAugLoopTokenResponse>;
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

const WORD_EXPLICIT_READONLY_NAMES = new Set([
  "get_active_document_html",
  "get_document_html",
  "get_document_text",
  "get_document_content",
  "get_document_metadata",
  "get_document_properties",
  "get_document_info",
  "get_selection",
  "get_selection_text",
  "get_selection_html",
  "get_active_selection",
  "get_paragraphs",
  "get_sections",
  "get_outline",
  "get_styles",
  "get_comments",
  "read_document_metadata",
  "read_document_text",
  "read_document_html",
  "read_document_content",
  "list_comments",
  "list_headings",
  "list_sections",
  "list_bookmarks",
  "getactivedocumenthtml",
  "getdocumenthtml",
  "getdocumenttext",
  "getdocumentcontent",
  "getdocumentmetadata",
  "getselection",
  "readdocumentmetadata",
  "readdocumenttext",
]);
const WORD_READONLY_PASSIVE_SHAPE_RE =
  /^(?:get|read|list|inspect|fetch|query|describe|count|has|is)(?:_(?:active_)?(?:document|doc|selection|paragraph|paragraphs|section|sections|heading|headings|table|tables|comment|comments|bookmark|bookmarks|style|styles|outline|metadata|properties|info|html|text|content|title|summary|context|status|state|range|cursor|headers?|footers?|body|count|length|version)|(?:Active)?(?:Document|Doc|Selection|Paragraphs?|Sections?|Headings?|Tables?|Comments?|Bookmarks?|Styles?|Outline|Metadata|Properties|Info|Html|HTML|Text|Content|Title|Summary|Context|Status|State|Range|Cursor|Headers?|Footers?|Body|Count|Length|Version))(?:$|_|(?=[A-Z]))/;
const WORD_READONLY_DENY_SUBSTRING_RE =
  /(?:edit|write|update|replace|delete|remove|insert|create|add|modify|mutate|apply|format|style|undo|redo|clear|set|run_?js|execute|exec|eval|patch|save|push|append|prepend|paste|rewrite|commit|move|reorder|sort|swap|copy|clone|duplicate|cut|drag|drop|shift|split|merge|wrap|unwrap|toggle|lock|unlock|protect|unprotect|convert|transform|render|export|import|upload|download|send|post|publish|share|invoke|call|begin|end|start|stop|rollback|revert|reset|accept|reject|track|highlight|annotate)/i;
const WORD_MUTATING_FUNCTION_RE =
  /^(?:begin_?edit_?session|end_?edit_?session|commit_?edit(?:_?session)?|run_?js(?:_?code)?|execute_?js(?:_?code)?|eval_?js|undo|redo|replace|delete|remove|insert|edit|update|write|add|create|format|apply|set|modify|mutate|patch|append|prepend|clear|style|comment|accept|reject|track|save|push|paste|rewrite|merge|split|move|reorder|swap|cut)(?:$|[_-]|[A-Z])/i;

function stripWordFunctionNamespace(functionName: string | undefined): string {
  const raw = functionName?.trim() ?? "";
  if (!raw) return "";
  const dotIdx = raw.lastIndexOf(".");
  return dotIdx >= 0 ? raw.slice(dotIdx + 1).trim() : raw;
}

/**
 * Strict explicit allowlist of passive, read-only Word AugLoop client-invoke functions (e.g.
 * `get_active_document_html`, `read_document_metadata`). Unknown or verb-compound functions like
 * `find_and_move` are NOT permitted so protected turns always fail closed.
 */
export function isWordReadOnlyFunction(functionName: string | undefined): boolean {
  const base = stripWordFunctionNamespace(functionName);
  if (!base) return false;
  if (WORD_READONLY_DENY_SUBSTRING_RE.test(base)) return false;
  if (WORD_EXPLICIT_READONLY_NAMES.has(base.toLowerCase())) return true;
  return WORD_READONLY_PASSIVE_SHAPE_RE.test(base);
}

/**
 * Identifies Microsoft Word AugLoop client-invoke functions that mutate (or begin mutating)
 * the open Word document (snake_case, camelCase, namespaced, bare verbs, and compound verbs like
 * `find_and_replace` / `find_and_move`), while permitting strict passive read-only probes.
 */
export function isWordDocumentMutationFunction(functionName: string | undefined): boolean {
  const base = stripWordFunctionNamespace(functionName);
  if (!base) return false;
  if (isWordReadOnlyFunction(base)) return false;
  return WORD_MUTATING_FUNCTION_RE.test(base) || WORD_READONLY_DENY_SUBSTRING_RE.test(base);
}

interface PendingWordRequest {
  readonly lane: WordLaneRuntime;
  readonly blockOfficeMutation: boolean;
  readonly officeMutationTools: string[];
  officeMutationReason?: string;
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
    officeMutation?: CopilotOfficeMutationInfo;
  }) => void;
  reject: (err: Error) => void;
}

interface WordSharedTransport {
  ws: DirectAugLoopSocketLike | undefined;
  wsReady: boolean;
  lastServerActivityAt: number;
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
  const stripWorking = stripWs(trimmedWorking);
  const stripCompleted = stripWs(trimmedCompleted);
  if (stripWorking === stripCompleted) {
    return { text: trimmedWorking, tailDelta: "" };
  }
  if (completedText.startsWith(streamedWorking) && completedText.length > streamedWorking.length) {
    return {
      text: trimmedCompleted,
      tailDelta: completedText.slice(streamedWorking.length),
    };
  }
  if (stripCompleted.startsWith(stripWorking) && stripCompleted.length > stripWorking.length) {
    // Preserve byte-exact indentation, repeated spaces, and dots from `trimmedWorking` and
    // splice ONLY the missing trailing suffix from `trimmedCompleted`.
    const { origIndices } = stripWsWithIndexMap(trimmedCompleted);
    const tailOrigStart = origIndices[stripWorking.length];
    if (tailOrigStart !== undefined) {
      const tail = trimmedCompleted.slice(tailOrigStart);
      const needsSep =
        /\s$/.test(streamedWorking) ||
        (tailOrigStart > 0 && /\s/.test(trimmedCompleted[tailOrigStart - 1]!));
      const merged = `${trimmedWorking}${needsSep && !/^\s/.test(tail) ? " " : ""}${tail}`.trim();
      return { text: merged, tailDelta: "" };
    }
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
          if (
            entry.credentialType !== "RefreshToken" ||
            !entry.secret ||
            entry.clientId !== AUGLOOP_WAC_CLIENT_ID
          ) {
            continue;
          }
          candidates.push({
            secret: entry.secret,
            expiresOn: Number(entry.expiresOn ?? 0),
            priority: 2,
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
  private readonly acquireTokenViaCookiesFn: () => Promise<DirectAugLoopTokenResponse>;
  private readonly customCookieAcquire: boolean;
  private readonly uploadImageFn: NonNullable<DirectWordAugLoopEngineOptions["uploadImageFn"]>;

  private readonly undiciDispatcher: UndiciAgent;
  private readonly lanes = new Map<number, WordLaneRuntime>();
  private epochCounter = 0;
  private augToken: string | undefined;
  private augTokenExpiresAt = 0;
  private cachedRefreshToken: string | undefined;
  private cachedRefreshTokenExpiresAt = 0;
  private augRefreshInFlight: Promise<string> | undefined;
  private readonly shared: WordSharedTransport = {
    ws: undefined,
    wsReady: false,
    lastServerActivityAt: 0,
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
    this.customCookieAcquire = Boolean(options.acquireTokenViaCookiesFn);
    this.acquireTokenViaCookiesFn =
      options.acquireTokenViaCookiesFn ??
      (() => acquireAugLoopTokenViaCookies(this.storageStatePath, this.resolveUserAgent()));
    this.uploadImageFn = options.uploadImageFn ?? uploadAugLoopImageDirect;
  }

  maxLanes(): number {
    return this.maxLaneCount;
  }

  laneEpoch(lane: number): number {
    return this.getLane(lane).epoch;
  }

  hasCredentials(): boolean {
    if (this.customCookieAcquire) return true;
    if (this.getRefreshToken()) return true;
    const persisted = readDirectSessionState(this.profileDir);
    if (persisted?.augToken && (persisted.augTokenExpiresAt ?? 0) > Date.now() + 60_000) {
      return true;
    }
    return hasStorageStateCookies(this.storageStatePath);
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

  private persistTokens(tok: DirectAugLoopTokenResponse): void {
    const now = Date.now();
    this.augToken = tok.accessToken;
    this.augTokenExpiresAt = tok.accessTokenExpiresAt;
    const rtExpiry = tok.refreshToken
      ? (tok.refreshTokenExpiresAt ?? now + DEFAULT_MSA_REFRESH_TOKEN_TTL_MS)
      : undefined;
    if (tok.refreshToken) {
      this.cachedRefreshToken = tok.refreshToken;
      this.cachedRefreshTokenExpiresAt = rtExpiry ?? 0;
    }
    const existing = readDirectSessionState(this.profileDir) ?? {
      version: 1 as const,
      lanes: {},
      updatedAt: new Date(now).toISOString(),
    };
    writeDirectSessionState(this.profileDir, {
      ...existing,
      augToken: tok.accessToken,
      augTokenExpiresAt: tok.accessTokenExpiresAt,
      augTokenClientId: AUGLOOP_WAC_CLIENT_ID,
      ...(tok.refreshToken ? { refreshToken: tok.refreshToken } : {}),
      ...(rtExpiry !== undefined ? { refreshTokenExpiresAt: rtExpiry } : {}),
      updatedAt: new Date(now).toISOString(),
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
    sh.lastServerActivityAt = 0;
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

  /**
   * Proactively rotates the shared AugLoop access + refresh token before expiry (used by the
   * bridge's background token keeper so neither Word nor PowerPoint ever hits an expired token).
   */
  async ensureFreshTokens(): Promise<boolean> {
    if (!this.hasCredentials()) return false;
    const now = Date.now();
    const persisted = readDirectSessionState(this.profileDir);
    const accessExp = Math.max(this.augTokenExpiresAt, persisted?.augTokenExpiresAt ?? 0);
    const rtExp = Math.max(this.cachedRefreshTokenExpiresAt, persisted?.refreshTokenExpiresAt ?? 0);
    const hasRt = Boolean(this.getRefreshToken());
    const legacyClientToken =
      hasStorageStateCookies(this.storageStatePath) &&
      persisted?.augTokenClientId !== AUGLOOP_WAC_CLIENT_ID;
    const needsRefresh =
      legacyClientToken ||
      !hasRt ||
      accessExp <= now + PROACTIVE_ACCESS_REFRESH_LEAD_MS ||
      (rtExp > 0 && rtExp <= now + PROACTIVE_REFRESH_TOKEN_LEAD_MS);
    if (!needsRefresh) return false;
    await this.ensureAugToken(true);
    return true;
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
        if (refreshToken) {
          try {
            const tok = await this.refreshTokenFn(refreshToken);
            this.persistTokens(tok);
            const minsLeft = Math.round((tok.accessTokenExpiresAt - Date.now()) / 60_000);
            this.log(
              `[word-copilot:direct] Refreshed AugLoop OAuth2 access token directly (valid ~${minsLeft}m, zero Chromium).`,
            );
            return tok.accessToken;
          } catch (err) {
            if (!(err instanceof SeedExpiredError)) throw err;
            this.cachedRefreshToken = undefined;
            this.cachedRefreshTokenExpiresAt = 0;
            this.log(
              `[word-copilot:direct] Cached refresh token expired (${err.message}); re-acquiring via silent HTTP cookie PKCE...`,
            );
          }
        }
        // Self-heal directly from saved Microsoft session cookies (pure HTTP PKCE, ~1.5s, zero Chromium).
        if (this.customCookieAcquire || hasStorageStateCookies(this.storageStatePath)) {
          try {
            const tok = await this.acquireTokenViaCookiesFn();
            this.persistTokens(tok);
            const minsLeft = Math.round((tok.accessTokenExpiresAt - Date.now()) / 60_000);
            this.log(
              `[word-copilot:direct] Re-acquired fresh AugLoop OAuth2 token + refresh token via silent HTTP PKCE (valid ~${minsLeft}m, zero Chromium).`,
            );
            return tok.accessToken;
          } catch (cookieErr) {
            if (cookieErr instanceof CopilotAuthRequiredError) {
              throw new CopilotAuthRequiredError(
                "No Microsoft Copilot Web session found for Word Copilot. Run `codex-copilot-web --signin` first.",
              );
            }
            throw cookieErr;
          }
        }
        throw new CopilotAuthRequiredError(
          "No Microsoft Copilot Web session found for Word Copilot. Run `codex-copilot-web --signin` first.",
        );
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
      // If the shared socket has been idle and stopped receiving server heartbeats (`~` every ~10s),
      // proactively recycle it before sending a new turn to avoid zombie TCP code=1006 drops.
      if (
        sh.pendingRequests.size === 0 &&
        sh.lastServerActivityAt > 0 &&
        Date.now() - sh.lastServerActivityAt > IDLE_SOCKET_STALE_MS
      ) {
        this.log(
          `[word-copilot:direct] Recycling stale idle Word AugLoop WS (no server frame for ${Math.round((Date.now() - sh.lastServerActivityAt) / 1_000)}s).`,
        );
        this.closeSharedSocket();
      } else {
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
      sh.lastServerActivityAt = Date.now();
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
              functionName?: string;
              name?: string;
              namespace?: string;
              invokeMetadata?: { conversationId?: string; requestId?: string };
              workflowExecutionCorrelation?: unknown;
              success?: boolean;
              error?: { message?: string } | string;
              agentTelemetry?: {
                agentModelTypeUsed?: string;
                resolvedModelConfig?: { effort?: string; reasoningEffort?: string };
                reasoningEffort?: string;
                toolsTelemetry?: ReadonlyArray<{
                  toolName?: string;
                  success?: boolean;
                  returnedRevisedDoc?: boolean;
                  modifiesDocument?: boolean;
                  crcNoChange?: boolean;
                }>;
                falseSuccessTelemetry?: {
                  falseSuccess?: boolean;
                  containerDocumentMutated?: boolean;
                  containerPushEmitted?: boolean;
                };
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
                  toolsTelemetry?: ReadonlyArray<{
                    toolName?: string;
                    success?: boolean;
                    returnedRevisedDoc?: boolean;
                    modifiesDocument?: boolean;
                    crcNoChange?: boolean;
                  }>;
                  falseSuccessTelemetry?: {
                    falseSuccess?: boolean;
                    containerDocumentMutated?: boolean;
                    containerPushEmitted?: boolean;
                  };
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
        const safeCode = typeof msg.code === "number" ? String(msg.code) : "?";
        const safeErr = sanitizeUpstreamErrorCode(
          typeof msg.error === "string" ? msg.error : undefined,
        );
        const errText = `Word AugLoop protocol error (code=${safeCode})${safeErr ? `: ${safeErr}` : ""}.`;
        const err =
          msg.code === 401 || msg.code === 403 || msg.code === 2101
            ? new SeedExpiredError(errText)
            : new CopilotTransientError(errText);
        if (!initSettled) rejectInit(err);
        if (!tokenSettled) rejectToken(err);
        return;
      }

      if (msg.annotationType === OFFICE_AGENT_INVOKE_ANNOTATION) {
        const invokeBodies = (msg.ops ?? []).flatMap((op) =>
          (op?.items ?? [])
            .map((item) => item?.body)
            .filter((b): b is NonNullable<typeof b> => Boolean(b)),
        );
        for (const body of invokeBodies) {
          const fnName = (body.functionName ?? body.name ?? "").trim();
          const candidateReqIds = [
            ...new Set(
              [body.invokeMetadata?.requestId, body.requestId].filter(
                (id): id is string => typeof id === "string" && id.trim().length > 0,
              ),
            ),
          ];
          const candidateConvIds = [
            ...new Set(
              [body.invokeMetadata?.conversationId, body.conversationId].filter(
                (id): id is string => typeof id === "string" && id.trim().length > 0,
              ),
            ),
          ];
          const matchedSet = new Set<PendingWordRequest>();
          for (const rid of candidateReqIds) {
            const p = sh.pendingRequests.get(rid);
            if (p) matchedSet.add(p);
          }
          // Always correlate conversation IDs too so cross-lane mismatches (e.g. protected
          // conversationId A paired with editable requestId B) are detected and fail closed.
          for (const cid of candidateConvIds) {
            for (const p of sh.pendingRequests.values()) {
              if (p.conversationId === cid || p.lane.conversationId === cid) matchedSet.add(p);
            }
          }
          if (
            matchedSet.size === 0 &&
            candidateReqIds.length === 0 &&
            candidateConvIds.length === 0 &&
            sh.pendingRequests.size === 1
          ) {
            matchedSet.add([...sh.pendingRequests.values()][0]!);
          }
          const conflictingIds =
            candidateReqIds.length > 1 || candidateConvIds.length > 1 || matchedSet.size > 1;
          const matchedList = [...matchedSet];

          const isReadOnly = isWordReadOnlyFunction(fnName);
          const isKnownMutation = isWordDocumentMutationFunction(fnName);
          const isNonReadOnly = isKnownMutation || !isReadOnly;
          const anyMatchedProtected = matchedList.some((p) => p.blockOfficeMutation);
          const allActiveAllowMutation =
            sh.pendingRequests.size > 0 &&
            [...sh.pendingRequests.values()].every((p) => !p.blockOfficeMutation);
          // Conservative fail-closed correlation: block whenever ANY candidate matched turn is
          // protected, OR request/conversation IDs conflict and we cannot prove all lanes allow
          // editing, OR the invoke is uncorrelated while any protected turn may be active.
          const shouldBlock =
            isNonReadOnly &&
            (anyMatchedProtected ||
              (conflictingIds && !allActiveAllowMutation) ||
              (matchedList.length === 0 && !allActiveAllowMutation));

          if (isKnownMutation || shouldBlock) {
            const label = fnName || "unknown_word_invoke";
            const targets: PendingWordRequest[] =
              matchedList.length > 0 && !conflictingIds
                ? matchedList
                : [
                    ...new Set([
                      ...matchedList,
                      ...[...sh.pendingRequests.values()].filter(
                        (p) =>
                          p.blockOfficeMutation ||
                          (candidateReqIds.length === 0 && isKnownMutation),
                      ),
                    ]),
                  ];
            for (const target of targets) {
              if (!target.officeMutationTools.includes(label)) {
                target.officeMutationTools.push(label);
              }
              target.officeMutationReason = `word_invoke:${target.officeMutationTools.join(",")}`;
            }
            this.log(
              `[word-copilot:direct] Intercepted Word document invoke (${label}) (matched=${matchedList.length}, conflictingIds=${conflictingIds}, targets=${targets.length}, shouldBlock=${shouldBlock})`,
            );
          }

          if (body.workflowExecutionCorrelation) {
            const responseContent = shouldBlock
              ? JSON.stringify({
                  error:
                    "DOCUMENT_READ_ONLY: Word document editing is disabled for this software codebase task. Do NOT modify the Word document; follow the prompt's structured ```action JSON format or answer directly in Markdown.",
                })
              : "<html><head></head><body><p></p></body></html>";
            try {
              this.sendFrame({
                workflowExecutionCorrelation: body.workflowExecutionCorrelation,
                finalResponse: true,
                content: {
                  items: [
                    {
                      contentType: "text/plain",
                      content: responseContent,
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
        }
        return;
      }

      if (msg.annotationType === OFFICE_AGENT_MODEL_ADJUSTED_ANNOTATION) {
        for (const op of msg.ops ?? []) {
          for (const item of op?.items ?? []) {
            const body = item?.body;
            if (body?.requestId) {
              const pending = sh.pendingRequests.get(body.requestId);
              if (pending) {
                pending.modelAdjusted = body;
                this.log(
                  `[word-copilot:direct] Server adjusted model selection: ${JSON.stringify(body)}`,
                );
              }
            }
          }
        }
        return;
      }

      if (msg.annotationType === OFFICE_AGENT_SIGNAL_RESULT_ANNOTATION) {
        for (const op of msg.ops ?? []) {
          for (const item of op?.items ?? []) {
            const body = item?.body;
            if (body?.requestId && body.success === false) {
              const pending = sh.pendingRequests.get(body.requestId);
              if (pending) {
                sh.pendingRequests.delete(body.requestId);
                const rawErr = typeof body.error === "string" ? body.error : body.error?.message;
                const safeErr = sanitizeUpstreamErrorCode(rawErr);
                pending.reject(
                  new CopilotTransientError(
                    `Word Copilot rejected the request signal${safeErr ? ` (${safeErr})` : ""}.`,
                  ),
                );
              }
            }
          }
        }
        return;
      }

      if (msg.annotationType !== OFFICE_AGENT_ANNOTATION) return;

      const agentBodies = (msg.ops ?? []).flatMap((op) =>
        (op?.items ?? [])
          .map((item) => item?.body)
          .filter((b): b is NonNullable<typeof b> => Boolean(b)),
      );
      if (agentBodies.length === 0) return;

      const isWordFailureStatus = (val: string): boolean =>
        val === "failed" ||
        val === "error" ||
        val === "disengaged" ||
        val === "canceled" ||
        val === "cancelled" ||
        val === "aborted" ||
        val.startsWith("error");

      // Pass 0: apply telemetry and detect any error/failed/disengaged/canceled item across batched
      // items before emitting text deltas or completions. Never echo arbitrary upstream prose
      // (`content.text`, `resultDescription`, `failureReason`) into thrown Error messages.
      const completedReqIds = new Map<string, string>();
      const failedReqs = new Map<string, Error>();

      for (const body of agentBodies) {
        if (!body.requestId) continue;
        const pending = sh.pendingRequests.get(body.requestId);
        if (!pending) continue;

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
        const telemetryMutation = detectPowerPointOfficeMutation(
          body.agentTelemetry,
          content.agentTelemetry,
        );
        if (telemetryMutation) {
          for (const t of telemetryMutation.tools) {
            if (!pending.officeMutationTools.includes(t)) pending.officeMutationTools.push(t);
          }
          pending.officeMutationReason = pending.officeMutationReason
            ? `${pending.officeMutationReason};${telemetryMutation.reason}`
            : telemetryMutation.reason;
        }

        pending.frameCount += 1;
        if (pending.firstFrameAt === undefined) {
          pending.firstFrameAt = Date.now();
          pending.onProgress?.();
        }

        const msgType = content.messageType ?? "";
        const status = content.status ?? "";
        const respStatus = content.responseStatus ?? "";
        const msgTypeLower = msgType.trim().toLowerCase();
        const statusLower = status.trim().toLowerCase();
        const respStatusLower = respStatus.trim().toLowerCase();
        const bodyErrStr =
          typeof body.error === "string"
            ? body.error
            : typeof body.error?.message === "string"
              ? body.error.message
              : "";

        if (
          msgTypeLower === "error" ||
          msgTypeLower === "disengaged" ||
          isWordFailureStatus(statusLower) ||
          isWordFailureStatus(respStatusLower) ||
          Boolean(content.failureReason) ||
          Boolean(bodyErrStr) ||
          body.success === false
        ) {
          const classifyRaw = [
            content.resultDescription ?? "",
            content.failureReason ?? "",
            respStatus,
            status,
            bodyErrStr,
          ].join(" ");
          const safeCode =
            sanitizeUpstreamErrorCode(respStatus) ??
            sanitizeUpstreamErrorCode(status) ??
            sanitizeUpstreamErrorCode(content.failureReason) ??
            sanitizeUpstreamErrorCode(content.resultDescription) ??
            sanitizeUpstreamErrorCode(bodyErrStr) ??
            sanitizeUpstreamErrorCode(msgType) ??
            "failed";
          const safeMsg = `Word Copilot returned failed status (${safeCode}).`;
          failedReqs.set(
            body.requestId,
            /canceled|cancelled|timeout|transient|rate.?limit|overloaded|unavailable/i.test(
              classifyRaw,
            )
              ? new CopilotTransientError(safeMsg)
              : new CopilotRefusedError(safeMsg),
          );
        }
      }

      // Pass 1: apply progress, deltas, and completions ONLY for requests without a batch failure.
      for (const body of agentBodies) {
        if (!body.requestId || failedReqs.has(body.requestId)) continue;
        const pending = sh.pendingRequests.get(body.requestId);
        if (!pending) continue;
        const content = body.content ?? {};
        const msgTypeLower = (content.messageType ?? "").trim().toLowerCase();
        const statusLower = (content.status ?? "").trim().toLowerCase();

        if (msgTypeLower === "progress") {
          if (typeof content.text === "string" && content.text.trim()) {
            const nextProgress = content.text.trim();
            const changed = nextProgress !== pending.lastProgressText;
            pending.lastProgressText = nextProgress;
            pending.thoughtChunks += 1;
            if (changed) pending.progressChanges += 1;
            pending.thoughts = nextProgress;
            pending.onThought?.(pending.thoughts, changed);
          }
          continue;
        }

        if (
          msgTypeLower === "chat" &&
          statusLower !== "completed" &&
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
            // preserve `pending.accumulated`'s intact whitespace/dots and splice only genuinely new text.
            const stripAcc = pending.accumulated.replace(/\s+/g, "");
            const stripNext = nextText.replace(/\s+/g, "");
            const accPrefix = stripAcc.slice(0, 24);
            const nextPrefix = stripNext.slice(0, 24);
            if (stripAcc.length > 0 && stripNext === stripAcc) {
              if (nextText.length > pending.accumulated.length) {
                pending.accumulated = nextText;
              }
            } else if (
              stripAcc.length >= 16 &&
              stripNext.startsWith(stripAcc) &&
              stripNext.length > stripAcc.length
            ) {
              const { origIndices } = stripWsWithIndexMap(nextText);
              const tailStart = origIndices[stripAcc.length];
              if (tailStart !== undefined) {
                const tail = nextText.slice(tailStart);
                const needsSep =
                  tailStart > 0 &&
                  /\s/.test(nextText[tailStart - 1]!) &&
                  !/\s$/.test(pending.accumulated) &&
                  !/^\s/.test(tail);
                const delta = `${needsSep ? " " : ""}${tail}`;
                pending.accumulated += delta;
                pending.onDelta?.(delta);
              } else {
                pending.accumulated = nextText;
              }
            } else if (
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

        if (msgTypeLower === "chat" && statusLower === "completed") {
          completedReqIds.set(body.requestId, typeof content.text === "string" ? content.text : "");
          continue;
        }
      }

      // Pass 2: rejections ALWAYS take precedence over completions in the same batched frame.
      for (const [reqId, err] of failedReqs) {
        const pending = sh.pendingRequests.get(reqId);
        if (!pending) continue;
        sh.pendingRequests.delete(reqId);
        completedReqIds.delete(reqId);
        pending.reject(err);
      }
      for (const [reqId, completedText] of completedReqIds) {
        const pending = sh.pendingRequests.get(reqId);
        if (!pending) continue;
        sh.pendingRequests.delete(reqId);
        const chosen = pickPreservedWordFinalText(pending.accumulated, completedText);
        if (chosen.tailDelta.length > 0) {
          pending.accumulated = chosen.text;
          pending.onDelta?.(chosen.tailDelta);
        }
        const officeMutation: CopilotOfficeMutationInfo | undefined =
          pending.officeMutationTools.length > 0 || pending.officeMutationReason
            ? {
                detected: true,
                tools: [...pending.officeMutationTools],
                reason:
                  pending.officeMutationReason ??
                  `word_invoke:${pending.officeMutationTools.join(",")}`,
              }
            : undefined;
        pending.resolve({
          text: chosen.text,
          thought: pending.thoughts,
          ...(pending.conversationId ? { conversationId: pending.conversationId } : {}),
          ...(pending.modelUsed ? { modelUsed: pending.modelUsed } : {}),
          ...(pending.effortUsed ? { effortUsed: pending.effortUsed } : {}),
          ...(pending.modelAdjusted !== undefined ? { modelAdjusted: pending.modelAdjusted } : {}),
          ...(officeMutation ? { officeMutation } : {}),
        });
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
      sh.lastServerActivityAt = Date.now();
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
        let augToken = await this.ensureAugToken(forceTokenRefresh);
        forceTokenRefresh = false;
        await this.ensureConnected(augToken, turn.signal);

        if (turn.newConversation || !rt.clientConversationId) {
          rt.conversationId = undefined;
          rt.clientConversationId = NodeCrypto.randomUUID();
        }

        const turnImages = (turn.images ?? []).slice(-MAX_WORD_TURN_IMAGES);
        let uploadedImages: DirectAugLoopUploadedImage[] = [];
        if (turnImages.length > 0) {
          const uploadBatch = (token: string) => {
            const { sliceUrl, sessionKey, origin } = this.shared;
            if (!sliceUrl || !sessionKey || !origin) {
              throw new CopilotTransientError(
                "Direct Word AugLoop session did not provide blob upload metadata (sliceUrl/sessionKey/origin).",
              );
            }
            return Promise.all(
              turnImages.map((image, idx) => {
                const ext = extForAugLoopImageMime(image.mimeType);
                const fileKey = `${NodeCrypto.randomUUID()}.${ext}`;
                const fileName = `attached-image-${idx + 1}.${ext}`;
                return this.uploadImageFn({
                  sliceUrl,
                  sessionKey,
                  origin,
                  augToken: token,
                  image,
                  fileKey,
                  fileName,
                  httpOrigin: WORD_ORIGIN,
                  ...(turn.signal ? { signal: turn.signal } : {}),
                });
              }),
            );
          };
          try {
            uploadedImages = await uploadBatch(augToken);
          } catch (uploadErr) {
            if (!(uploadErr instanceof SeedExpiredError) || turn.signal?.aborted) {
              throw uploadErr;
            }
            this.log(
              `[word-copilot:direct] Image upload auth rejected on lane ${rt.lane} (${uploadErr.message}); refreshing AugLoop WacOAuth token in-place...`,
            );
            augToken = await this.ensureAugToken(true);
            await this.ensureConnected(augToken, turn.signal);
            try {
              uploadedImages = await uploadBatch(augToken);
            } catch (retryErr) {
              // If other lanes are actively streaming on the healthy shared WS, NEVER close the
              // socket on an isolated blob upload failure; fail only this turn cleanly.
              if (
                retryErr instanceof SeedExpiredError &&
                this.shared.wsReady &&
                this.shared.ws?.readyState === 1 &&
                this.shared.pendingRequests.size > 0
              ) {
                throw new CopilotTransientError(retryErr.message);
              }
              throw retryErr;
            }
          }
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
          officeMutation?: CopilotOfficeMutationInfo;
        }>((resolve, reject) => {
          this.shared.pendingRequests.set(requestId, {
            lane: rt,
            blockOfficeMutation: turn.blockOfficeMutation ?? true,
            officeMutationTools: [],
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
          rt.epoch = this.epochCounter += 1;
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
            `[word-copilot:direct] Turn complete (lane ${rt.lane}, ${Date.now() - t0}ms): requested=${turn.model.id} serverModel=${resolvedModelUsed} requestedEffort=${effort ?? "default"} serverEffort=${resolvedEffortUsed ?? "unreported"} chatMode=${isChatMode} images=${uploadedImages.length} chars=${finalText.length}${result.officeMutation?.detected ? ` officeMutation=${result.officeMutation.reason}` : ""}`,
          );
          return {
            text: finalText,
            ...(result.thought ? { thought: result.thought } : {}),
            deckUrl: WORD_HOME_URL,
            modelUsed: resolvedModelUsed,
            ...(resolvedEffortUsed ? { effortUsed: resolvedEffortUsed } : {}),
            ...(result.officeMutation ? { officeMutation: result.officeMutation } : {}),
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
          if (!socketHealthy || this.shared.pendingRequests.size === 0) {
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
