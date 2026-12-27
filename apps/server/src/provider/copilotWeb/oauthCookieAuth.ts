// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Pure-HTTP IPv4 silent OAuth2 PKCE token acquisition using saved Playwright cookies (zero Chromium).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeZlib from "node:zlib";

import { CopilotAuthRequiredError, CopilotTransientError } from "./browserEngine.ts";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

/** Default consumer MSA SPA refresh-token TTL fallback when Microsoft omits `refresh_token_expires_in` (24h minus 1h safety margin). */
export const DEFAULT_MSA_REFRESH_TOKEN_TTL_MS = 23 * 3_600_000;

/**
 * Office Online / WacOAuth client ID (`OAuthManagerServiceSettings.AppMapping.AugLoop`).
 * Unlike the AppHome shell SPA (`2821b473-...`), whose AugLoop tokens work for WS chat
 * but are rejected with HTTP 403 by AugLoop's `/files` blob upload endpoint, tokens minted
 * by `243c63a3-...` are authorized for both AugLoop WS chat and `/files` image uploads.
 */
export const AUGLOOP_WAC_CLIENT_ID = "243c63a3-247d-41c5-9d83-7788c43f1c43";
export const AUGLOOP_WAC_REDIRECT_URI = "https://oauth.officeapps.live.com/oa/OAuth.html";
export const AUGLOOP_WAC_ORIGIN = "https://oauth.officeapps.live.com";
export const AUGLOOP_SCOPE = "https://augloop.office.com/v2/.default openid profile offline_access";

const M365_ORIGIN = "https://copilot.cloud.microsoft";
const M365_BROKER_CLIENT_ID = "c0ab8ce9-e9a0-42e7-b064-33d422df41f1";
const M365_BRK_CLIENT_ID = "4765445b-32c6-49b0-83e6-1d93765276ca";
const M365_BRK_REDIRECT_URI = "https://copilot.cloud.microsoft/spalanding";
const M365_REDIRECT_URI = "brk-multihub://outlook.office.com";
const M365_SYDNEY_SCOPE =
  "https://substrate.office.com/sydney/v2/.default openid profile offline_access";

interface StorageCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

interface PlaywrightStorageState {
  cookies?: StorageCookie[];
  origins?: Array<{ origin: string; localStorage?: unknown[] }>;
}

export interface SilentOAuthTokenResult {
  readonly accessToken: string;
  readonly accessTokenExpiresAt: number;
  readonly refreshToken?: string;
  readonly refreshTokenExpiresAt?: number;
}

function decodeJwtExpiry(token: string | undefined): number | undefined {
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

function isTransientNetErr(err: unknown): boolean {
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

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

function readStorageState(storageStatePath: string): PlaywrightStorageState | undefined {
  try {
    const raw = NodeFS.readFileSync(storageStatePath, "utf8");
    const parsed = JSON.parse(raw) as PlaywrightStorageState;
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.cookies)) {
      return parsed;
    }
  } catch {
    // Missing or unreadable.
  }
  return undefined;
}

/**
 * True when `storage-state.json` exists and holds at least one non-expired Microsoft login cookie
 * (`login.live.com` or `login.microsoftonline.com`) usable for silent PKCE token acquisition.
 */
export function hasStorageStateCookies(storageStatePath: string): boolean {
  const state = readStorageState(storageStatePath);
  if (!state?.cookies || state.cookies.length === 0) return false;
  const nowSec = Date.now() / 1_000;
  return state.cookies.some((c) => {
    if (!c.name || !c.domain) return false;
    if (typeof c.expires === "number" && c.expires > 0 && c.expires < nowSec) return false;
    const dom = c.domain.toLowerCase();
    return dom.includes("live.com") || dom.includes("microsoftonline.com");
  });
}

function cookieMatchesUrl(cookie: StorageCookie, url: URL, nowSec: number): boolean {
  if (typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires < nowSec) {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const dom = cookie.domain.toLowerCase();
  const hostMatch = dom.startsWith(".")
    ? host === dom.slice(1) || host.endsWith(dom)
    : host === dom;
  if (!hostMatch) return false;
  const reqPath = url.pathname || "/";
  const cPath = cookie.path || "/";
  return (
    reqPath === cPath ||
    reqPath.startsWith(cPath.endsWith("/") ? cPath : `${cPath}/`) ||
    cPath === "/"
  );
}

function parseSetCookie(raw: string, fallbackHost: string): StorageCookie | undefined {
  const parts = raw
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  const first = parts[0];
  if (!first) return undefined;
  const eqIdx = first.indexOf("=");
  if (eqIdx <= 0) return undefined;
  const name = first.slice(0, eqIdx).trim();
  const value = first.slice(eqIdx + 1).trim();
  if (!name) return undefined;

  let domain = fallbackHost;
  let path = "/";
  let expires = -1;
  let httpOnly = false;
  let secure = false;
  let sameSite: string | undefined;

  for (const attr of parts.slice(1)) {
    const attrEq = attr.indexOf("=");
    const key = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase();
    const val = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : "";
    if (key === "domain" && val) {
      domain = val.startsWith(".") ? val.toLowerCase() : `.${val.toLowerCase()}`;
    } else if (key === "path" && val) {
      path = val;
    } else if (key === "max-age" && val) {
      const n = Number(val);
      if (Number.isFinite(n)) expires = Math.floor(Date.now() / 1_000) + n;
    } else if (key === "expires" && val) {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed)) expires = Math.floor(parsed / 1_000);
    } else if (key === "httponly") {
      httpOnly = true;
    } else if (key === "secure") {
      secure = true;
    } else if (key === "samesite" && val) {
      sameSite = val;
    }
  }

  return {
    name,
    value,
    domain,
    path,
    expires,
    httpOnly,
    secure,
    ...(sameSite ? { sameSite } : {}),
  };
}

function mergeRotatedCookiesIntoStorage(
  storageStatePath: string,
  rotated: ReadonlyArray<StorageCookie>,
): void {
  if (rotated.length === 0) return;
  try {
    const existing = readStorageState(storageStatePath);
    if (!existing?.cookies) return;
    const map = new Map<string, StorageCookie>();
    const keyOf = (c: StorageCookie) => `${c.domain.toLowerCase()}|${c.path || "/"}|${c.name}`;
    for (const c of existing.cookies) map.set(keyOf(c), c);
    const nowSec = Date.now() / 1_000;
    let changed = false;
    for (const c of rotated) {
      const k = keyOf(c);
      if (!c.value || (c.expires > 0 && c.expires < nowSec)) continue;
      // Only persist persistent cookies or updates to existing auth cookies.
      if (c.expires > nowSec || map.has(k)) {
        const prev = map.get(k);
        if (!prev || prev.value !== c.value || prev.expires !== c.expires) {
          map.set(k, { ...prev, ...c });
          changed = true;
        }
      }
    }
    if (!changed) return;
    const tmp = `${storageStatePath}.tmp-${process.pid}-${Date.now()}`;
    NodeFS.writeFileSync(
      tmp,
      JSON.stringify({ cookies: [...map.values()], origins: existing.origins ?? [] }),
      { mode: 0o600 },
    );
    NodeFS.renameSync(tmp, storageStatePath);
  } catch {
    // Non-fatal cookie persistence failure.
  }
}

async function httpsRequestIpv4(params: {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}): Promise<{
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}> {
  const payload = params.body !== undefined ? Buffer.from(params.body, "utf8") : undefined;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await new Promise((resolve, reject) => {
        const u = new URL(params.url);
        const req = NodeHttps.request(
          {
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || 443,
            path: `${u.pathname}${u.search}`,
            method: params.method,
            family: 4,
            timeout: 20_000,
            headers: {
              "Accept-Encoding": "gzip, deflate",
              ...(payload !== undefined ? { "Content-Length": payload.byteLength } : {}),
              ...params.headers,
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
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: decoded.toString("utf8"),
              });
            });
            res.on("error", reject);
          },
        );
        req.on("timeout", () => req.destroy(new Error("HTTPS silent auth timed out (ETIMEDOUT)")));
        req.on("error", reject);
        if (payload !== undefined) req.write(payload);
        req.end();
      });
    } catch (err) {
      lastErr = err;
      if (!isTransientNetErr(err) || attempt === 3) throw err;
      await sleepMs(400 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function runSilentPkceCookieFlow(params: {
  readonly label: string;
  readonly storageStatePath: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly callbackPrefixes: ReadonlyArray<string>;
  readonly scope: string;
  readonly origin: string;
  readonly extraAuthorizeParams?: Readonly<Record<string, string>>;
  readonly extraTokenParams?: Readonly<Record<string, string>>;
  readonly userAgent?: string;
}): Promise<SilentOAuthTokenResult> {
  const storage = readStorageState(params.storageStatePath);
  if (!storage?.cookies || storage.cookies.length === 0) {
    throw new CopilotAuthRequiredError(
      `No Microsoft Copilot Web storage cookies found for ${params.label}. Run \`codex-copilot-web --signin\` first.`,
    );
  }

  const ua = params.userAgent || DEFAULT_USER_AGENT;
  const verifier = NodeCrypto.randomBytes(32).toString("base64url");
  const challenge = NodeCrypto.createHash("sha256").update(verifier).digest("base64url");

  const authUrl = new URL(params.authorizeUrl);
  for (const [k, v] of Object.entries({
    client_id: params.clientId,
    scope: params.scope,
    redirect_uri: params.redirectUri,
    response_type: "code",
    response_mode: "fragment",
    prompt: "none",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...params.extraAuthorizeParams,
  })) {
    authUrl.searchParams.set(k, v);
  }

  const jar: StorageCookie[] = [...storage.cookies];
  const rotatedCookies: StorageCookie[] = [];
  let currentUrl = authUrl.toString();
  let authCode: string | undefined;

  for (let hop = 0; hop < 8; hop += 1) {
    const parsedUrl = new URL(currentUrl);
    const nowSec = Date.now() / 1_000;
    const matched = new Map<string, string>();
    for (const c of jar) {
      if (cookieMatchesUrl(c, parsedUrl, nowSec)) {
        matched.set(c.name, c.value);
      }
    }
    const cookieHeader = [...matched.entries()].map(([n, v]) => `${n}=${v}`).join("; ");

    const res = await httpsRequestIpv4({
      method: "GET",
      url: currentUrl,
      headers: {
        "User-Agent": ua,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    });

    const rawSetCookies = res.headers["set-cookie"];
    if (Array.isArray(rawSetCookies)) {
      for (const sc of rawSetCookies) {
        const parsedCookie = parseSetCookie(sc, parsedUrl.hostname);
        if (parsedCookie) {
          jar.push(parsedCookie);
          rotatedCookies.push(parsedCookie);
        }
      }
    }

    const loc = typeof res.headers.location === "string" ? res.headers.location : undefined;
    if (loc && params.callbackPrefixes.some((prefix) => loc.startsWith(prefix))) {
      const paramStr = loc.includes("#")
        ? loc.slice(loc.indexOf("#") + 1)
        : loc.includes("?")
          ? loc.slice(loc.indexOf("?") + 1)
          : "";
      const cbParams = new URLSearchParams(paramStr);
      const code = cbParams.get("code");
      if (code) {
        authCode = code;
        break;
      }
      const errCode = cbParams.get("error") ?? "unknown";
      const errDesc = cbParams.get("error_description") ?? "";
      if (/login_required|interaction_required|consent_required|invalid_grant/i.test(errCode)) {
        throw new CopilotAuthRequiredError(
          `Microsoft silent sign-in for ${params.label} requires interactive login (${errCode}). Run \`codex-copilot-web --signin\` first.`,
        );
      }
      throw new CopilotTransientError(
        `Microsoft silent OAuth authorize for ${params.label} failed (${errCode}: ${errDesc.slice(0, 140)}).`,
      );
    }

    if (loc && [301, 302, 303, 307, 308].includes(res.status)) {
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }

    // Stopped without redirecting to callback (typically means Microsoft rendered a login prompt).
    if (/login\.(live|microsoftonline)\.com/i.test(parsedUrl.hostname)) {
      throw new CopilotAuthRequiredError(
        `Microsoft session cookies expired during silent sign-in for ${params.label} (HTTP ${res.status}). Run \`codex-copilot-web --signin\` first.`,
      );
    }
    throw new CopilotTransientError(
      `Microsoft silent OAuth authorize for ${params.label} stopped unexpectedly (HTTP ${res.status} at ${parsedUrl.hostname}).`,
    );
  }

  if (!authCode) {
    throw new CopilotTransientError(
      `Microsoft silent OAuth authorize for ${params.label} did not yield an authorization code.`,
    );
  }

  const form = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    scope: params.scope,
    grant_type: "authorization_code",
    code: authCode,
    code_verifier: verifier,
    ...params.extraTokenParams,
  });

  const tokRes = await httpsRequestIpv4({
    method: "POST",
    url: params.tokenUrl,
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
      Origin: params.origin,
      Referer: `${params.origin}/`,
      "User-Agent": ua,
    },
    body: form.toString(),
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
    parsed = JSON.parse(tokRes.body) as typeof parsed;
  } catch {
    throw new CopilotTransientError(
      `Microsoft silent OAuth token endpoint for ${params.label} returned non-JSON HTTP ${tokRes.status}.`,
    );
  }

  if (tokRes.status !== 200 || !parsed.access_token) {
    const code = parsed.error ?? `http_${tokRes.status}`;
    if (/invalid_grant|interaction_required|login_required|consent_required/i.test(code)) {
      throw new CopilotAuthRequiredError(
        `Microsoft silent token exchange for ${params.label} rejected (${code}). Run \`codex-copilot-web --signin\` first.`,
      );
    }
    throw new CopilotTransientError(
      `Microsoft silent token exchange for ${params.label} failed (${code}: ${(parsed.error_description ?? "").slice(0, 140)}).`,
    );
  }

  mergeRotatedCookiesIntoStorage(params.storageStatePath, rotatedCookies);

  const now = Date.now();
  const accessTokenExpiresAt =
    decodeJwtExpiry(parsed.access_token) ?? now + Number(parsed.expires_in ?? 28_800) * 1_000;
  const refreshTokenExpiresAt = parsed.refresh_token
    ? typeof parsed.refresh_token_expires_in === "number"
      ? now + parsed.refresh_token_expires_in * 1_000
      : now + DEFAULT_MSA_REFRESH_TOKEN_TTL_MS
    : undefined;

  return {
    accessToken: parsed.access_token,
    accessTokenExpiresAt,
    ...(parsed.refresh_token ? { refreshToken: parsed.refresh_token } : {}),
    ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
  };
}

/**
 * Acquires a fresh AugLoop OAuth2 access token (~8h) and rotated SPA refresh token (~24h)
 * directly via HTTP PKCE using saved Microsoft session cookies in `storage-state.json` (zero Chromium).
 * Shared by both PowerPoint Copilot and Word Copilot.
 */
export async function acquireAugLoopTokenViaCookies(
  storageStatePath: string,
  userAgent?: string,
): Promise<SilentOAuthTokenResult> {
  return runSilentPkceCookieFlow({
    label: "AugLoop (PowerPoint/Word)",
    storageStatePath,
    authorizeUrl: "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token",
    clientId: AUGLOOP_WAC_CLIENT_ID,
    redirectUri: AUGLOOP_WAC_REDIRECT_URI,
    callbackPrefixes: [AUGLOOP_WAC_REDIRECT_URI],
    scope: AUGLOOP_SCOPE,
    origin: AUGLOOP_WAC_ORIGIN,
    ...(userAgent ? { userAgent } : {}),
  });
}

/**
 * Acquires a fresh M365 Copilot Sydney OAuth2 access token (~8h) and rotated broker refresh token (~24h)
 * directly via HTTP PKCE using saved Microsoft session cookies in `storage-state.json` (zero Chromium).
 */
export async function acquireM365SydneyTokenViaCookies(params: {
  readonly storageStatePath: string;
  readonly tenantId?: string;
  readonly oidAnchorMailbox?: string;
  readonly userAgent?: string;
}): Promise<SilentOAuthTokenResult> {
  const tenant = params.tenantId?.trim() || "consumers";
  const tokenUrl =
    `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token` +
    `?brk_client_id=${encodeURIComponent(M365_BRK_CLIENT_ID)}` +
    `&brk_redirect_uri=${encodeURIComponent(M365_BRK_REDIRECT_URI)}` +
    `&client_id=${encodeURIComponent(M365_BROKER_CLIENT_ID)}`;
  return runSilentPkceCookieFlow({
    label: "M365 Copilot Chat",
    storageStatePath: params.storageStatePath,
    authorizeUrl: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`,
    tokenUrl,
    clientId: M365_BROKER_CLIENT_ID,
    redirectUri: M365_REDIRECT_URI,
    callbackPrefixes: [M365_BRK_REDIRECT_URI, M365_REDIRECT_URI],
    scope: M365_SYDNEY_SCOPE,
    origin: M365_ORIGIN,
    extraAuthorizeParams: {
      brk_client_id: M365_BRK_CLIENT_ID,
      brk_redirect_uri: M365_BRK_REDIRECT_URI,
    },
    extraTokenParams: {
      client_info: "1",
      brk_client_id: M365_BRK_CLIENT_ID,
      brk_redirect_uri: M365_BRK_REDIRECT_URI,
      ...(params.oidAnchorMailbox ? { "X-AnchorMailbox": params.oidAnchorMailbox } : {}),
    },
    ...(params.userAgent ? { userAgent: params.userAgent } : {}),
  });
}
