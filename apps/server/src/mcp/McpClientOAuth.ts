// T3 Code signs agents' MCP servers in itself and keeps the tokens in its secret store.
// Only the MCP gateway reads them, to add them to the upstream request; they never reach
// provider config, logs, transcripts or tool output.
// oxlint-disable effecttsgo/node-builtin-import -- ephemeral 127.0.0.1 loopback OAuth callback listener (RFC 8252 §7.3).
import * as NodeHttp from "node:http";
import type { ResolvedMcpServer } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Base64Url from "effect/encoding/Base64Url";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

/** Safe to show: never carries a URL with a code, a token or a secret. */
export class McpClientOAuthError extends Schema.TaggedError<McpClientOAuthError>()(
  "McpClientOAuthError",
  {
    server: Schema.String,
    detail: Schema.String,
    /** T3 refused where the server sends its sign-in; no other client may sign it in either. */
    untrusted: Schema.optional(Schema.Boolean),
    /** The authorization server refused the grant or client; retrying won't help. */
    rejected: Schema.optional(Schema.Boolean),
    /** True while the local loopback callback is still waiting for browser approval. */
    pending: Schema.optional(Schema.Boolean),
  },
) {}

const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.optional(Schema.String),
    /** Epoch milliseconds. */
    expiresAt: Schema.optional(Schema.Number),
    tokenEndpoint: Schema.String,
    clientId: Schema.String,
    /** Only a secret the server issued at registration; a registered client's stays in settings. */
    issuedClientSecret: Schema.optional(Schema.String),
    /** The client came from settings, so its secret is read from there and only for this client. */
    configuredClient: Schema.optional(Schema.Boolean),
    /** The authorization server that issued the grant; refresh only goes to its token endpoint. */
    issuer: Schema.String,
    /** The token endpoint takes the client secret only as HTTP Basic. */
    basicAuth: Schema.optional(Schema.Boolean),
    resource: Schema.String,
    /** The server's URL when it was signed in; a changed URL needs a new sign-in. */
    url: Schema.String,
  }),
);
type StoredToken = typeof StoredToken.Type;
const decodeStored = Schema.decodeUnknownOption(StoredToken);
const encodeStored = Schema.encodeEffect(StoredToken);
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject);
const encodeRegistration = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

interface Discovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string | undefined;
  readonly scopes: ReadonlyArray<string>;
  readonly basicAuthOnly: boolean;
}

interface PendingSignIn {
  readonly startedAt: number;
  readonly configuredClient: boolean;
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly issuedClientSecret: string | undefined;
  readonly discovery: Discovery;
  readonly url: string;
  readonly closeCallbackServer: () => void;
  autoError?: McpClientOAuthError | undefined;
  completing?: Promise<void> | undefined;
}

interface CompletedSignIn {
  readonly completedAt: number;
  readonly url: string;
  readonly state: string;
}

const REFRESH_MARGIN_MS = 5 * 60_000;
/** The background refresh waits at least this long, so a short-lived or unrefreshable token never spins. */
const BACKGROUND_RETRY_MS = 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const COMPLETED_TTL_MS = 2 * 60_000;
/** RFC 6749 token error codes; anything else an upstream sends is not shown. */
const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);
const DISCOVERY_TTL_MS = 10 * 60_000;
/** Metadata and token responses are small JSON; a larger body is not one T3 will hold. */
const MAX_RESPONSE_BYTES = 256 * 1024;
/**
 * Token errors that mean the grant itself is gone. A refused client (`invalid_client`,
 * `unauthorized_client`) is a settings problem: fixing the client recovers the same grant.
 */
const TERMINAL_OAUTH_ERRORS: ReadonlySet<string> = new Set(["invalid_grant"]);
const REQUEST_TIMEOUT = "8 seconds";
const TOKEN_REQUEST_TIMEOUT = "6 seconds";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function callbackResultHtml(input: {
  readonly ok: boolean;
  readonly server: string;
  readonly detail?: string;
}): string {
  const safeServer = escapeHtml(input.server);
  const safeDetail = input.detail ? escapeHtml(input.detail) : "";
  const title = input.ok ? `Signed in to ${safeServer}` : `Sign-in to ${safeServer} failed`;
  const heading = input.ok ? `Connected to ${safeServer}` : `Couldn't sign in to ${safeServer}`;
  const body = input.ok
    ? "T3 Code received your authorization automatically. You can close this tab and return to T3 Code."
    : safeDetail || "Please return to T3 Code and try again.";
  const accent = input.ok ? "#10b981" : "#ef4444";
  const badge = input.ok ? "&#10003;" : "&#10005;";
  const autoClose = input.ok
    ? "<script>setTimeout(function(){try{window.close()}catch(_){}},1200);</script>"
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0b0d12;color:#f3f4f6}.card{max-width:420px;padding:28px 32px;border-radius:16px;background:#141821;border:1px solid rgba(255,255,255,.1);box-shadow:0 20px 50px rgba(0,0,0,.45);text-align:center}.icon{width:48px;height:48px;margin:0 auto 16px;border-radius:999px;display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:700;background:${accent}22;color:${accent};border:1px solid ${accent}55}h1{margin:0 0 8px;font-size:18px;font-weight:600}p{margin:0;font-size:14px;line-height:1.5;color:#9ca3af}</style></head><body><div class="card"><div class="icon">${badge}</div><h1>${heading}</h1><p>${body}</p></div>${autoClose}</body></html>`;
}

const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** The body as text, or undefined once it passes `MAX_RESPONSE_BYTES`; it is read no further. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let over = false;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        over = size > MAX_RESPONSE_BYTES;
        if (!over) chunks.push(chunk);
        return !over;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (over) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new TextDecoder().decode(bytes);
      }),
    );
  });

/** A pasted address may lack its scheme. */
function parsePasted(text: string): URL | undefined {
  for (const candidate of [text.trim(), `http://${text.trim()}`]) {
    if (URL.canParse(candidate)) return new URL(candidate);
  }
  return undefined;
}

/** Equal as identifiers: RFC 8414 and 9728 compare them exactly, a trailing slash aside. */
const sameIdentifier = (left: string, right: string) =>
  left.replace(/\/$/, "") === right.replace(/\/$/, "");

const configuredOAuth = (server: ResolvedMcpServer) =>
  server.transport.type === "http" ? server.transport.oauth : undefined;
const configuredSecret = (server: ResolvedMcpServer) =>
  configuredOAuth(server)?.clientSecret?.value || undefined;

/**
 * Where a client from settings may sign in: the issuer pinned in settings, else, when it has a
 * secret, only the server's own origin. Discovery alone never decides where a secret goes.
 */
const configuredIssuerAllowed = (server: ResolvedMcpServer, issuer: string) => {
  const pinned = configuredOAuth(server)?.issuer;
  if (pinned !== undefined) return sameIdentifier(pinned, issuer);
  if (configuredSecret(server) === undefined || server.transport.type !== "http") return true;
  return new URL(issuer).origin === new URL(server.transport.url).origin;
};

/**
 * A client secret from settings goes only to the issuer's own origin or the exact endpoint pinned
 * in settings. Without one, everything sent there (codes, verifiers, a secret the issuer itself
 * issued, refresh tokens) came from that issuer, so the token endpoint its verified metadata
 * names is trusted: providers such as PlanetScale serve it from another host.
 */
const tokenEndpointTrusted = (server: ResolvedMcpServer, issuer: string, endpoint: string) => {
  const pinned = configuredOAuth(server)?.tokenEndpoint;
  // Exactly the pinned address: secrets go where the request goes, slash and all.
  if (pinned !== undefined) return URL.canParse(pinned) && new URL(pinned).href === endpoint;
  if (configuredSecret(server) === undefined) return true;
  return new URL(endpoint).origin === new URL(issuer).origin;
};

/**
 * A grant serves the client and endpoints it was issued for: a settings change of client, issuer
 * or token endpoint retires it before anything is sent with it.
 */
const grantMatches = (
  server: ResolvedMcpServer,
  grant: {
    readonly configuredClient?: boolean | undefined;
    readonly clientId: string;
    readonly issuer: string;
    readonly tokenEndpoint: string;
  },
) => {
  const configured = configuredOAuth(server);
  if (!tokenEndpointTrusted(server, grant.issuer, grant.tokenEndpoint)) return false;
  if (grant.configuredClient !== true) return configured === undefined;
  return configured?.clientId === grant.clientId && configuredIssuerAllowed(server, grant.issuer);
};

function discoveryFrom(
  issuer: string,
  protectedResource: Readonly<Record<string, unknown>> | undefined,
  authServer: Readonly<Record<string, unknown>> | undefined,
): Discovery | null {
  // The metadata must name the issuer it was fetched for, or another server's endpoints could
  // stand in for it (RFC 8414 §3.3).
  const named = stringOf(authServer?.issuer);
  if (named === undefined || !sameIdentifier(named, issuer)) return null;
  // Codes, verifiers, client secrets and refresh tokens go to these, so each must pass the
  // same policy as the server itself; a discovery document can name any address.
  const endpoint = (value: unknown) => {
    const text = stringOf(value);
    return text === undefined ? undefined : parseCredentialDestination(text)?.toString();
  };
  const authorizationEndpoint = endpoint(authServer?.authorization_endpoint);
  const tokenEndpoint = endpoint(authServer?.token_endpoint);
  if (authorizationEndpoint === undefined || tokenEndpoint === undefined) return null;
  const rawScopes = protectedResource?.scopes_supported;
  const authScopes = authServer?.scopes_supported;
  const scopes = Array.isArray(rawScopes)
    ? rawScopes.filter((scope): scope is string => typeof scope === "string")
    : [];
  const authSupported = Array.isArray(authScopes)
    ? authScopes.filter((scope): scope is string => typeof scope === "string")
    : [];
  // Ask for offline_access when the authorization server advertises it so refresh tokens are
  // issued instead of forcing daily re-sign-in (e.g. OpenSEO, Auth0, OIDC providers).
  const requestedScopes =
    scopes.length > 0 &&
    !scopes.includes("offline_access") &&
    authSupported.includes("offline_access")
      ? [...scopes, "offline_access"]
      : scopes;
  const methods = authServer?.token_endpoint_auth_methods_supported;
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    // Like the token endpoint, wherever the issuer's verified metadata puts it: registration
    // sends no secret, and any secret it issues is the issuer's own.
    registrationEndpoint: endpoint(authServer?.registration_endpoint),
    scopes: requestedScopes,
    // RFC 8414 §2: without the list, the server takes `client_secret_basic`.
    basicAuthOnly:
      methods === undefined ||
      (Array.isArray(methods) &&
        methods.includes("client_secret_basic") &&
        !methods.includes("client_secret_post")),
  };
}

export type McpAccessTokenStatus =
  | { readonly status: "token"; readonly token: string }
  | { readonly status: "signedOut" }
  | { readonly status: "transientError" };

export class McpClientOAuth extends Context.Service<
  McpClientOAuth,
  {
    /** The page to approve on. T3 listens on a local loopback callback so approval finishes automatically. */
    readonly start: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<{ readonly authorizationUrl: string }, McpClientOAuthError>;
    readonly complete: (
      server: ResolvedMcpServer,
      callbackUrl: string,
    ) => Effect.Effect<void, McpClientOAuthError>;
    /**
     * `noSignIn`: it answers but offers no OAuth sign-in; `unreachable`: nothing answered.
     * Undefined for a server with no address, which runs as a command.
     */
    readonly status: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<"signedIn" | "signedOut" | "noSignIn" | "unreachable" | undefined>;
    /** A fresh access token; undefined when T3 holds no usable sign-in for the server's URL. */
    readonly accessToken: (
      server: ResolvedMcpServer,
      refused?: string,
    ) => Effect.Effect<string | undefined>;
    /** Distinguishes an absent/revoked sign-in from a transient refresh outage. */
    readonly accessTokenStatus?: (
      server: ResolvedMcpServer,
      refused?: string,
    ) => Effect.Effect<McpAccessTokenStatus>;
    readonly holdsToken: (server: ResolvedMcpServer) => Effect.Effect<boolean>;
    /** Forgets T3's sign-in to the server, and any sign-in still waiting for its address. */
    readonly signOut: (server: ResolvedMcpServer) => Effect.Effect<void, McpClientOAuthError>;
    /** Pre-warms stored grants and schedules background refreshes (startup & resume from sleep). */
    readonly warmUp?: (servers: ReadonlyArray<ResolvedMcpServer>) => Effect.Effect<void>;
    /** Registers a callback fired whenever a local loopback OAuth callback finishes automatically. */
    readonly onAutoCompleted?: (
      listener: (server: ResolvedMcpServer) => Effect.Effect<void>,
    ) => Effect.Effect<() => void>;
  }
>()("t3/mcp/McpClientOAuth") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const runtimeServices = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(runtimeServices);
  const pending = new Map<string, PendingSignIn>();
  const completedSignIns = new Map<string, CompletedSignIn>();
  const autoCompleteListeners = new Set<(server: ResolvedMcpServer) => Effect.Effect<void>>();
  const discovered = new Map<string, { readonly at: number; readonly value: Discovery | null }>();
  // Per server, so one slow sign-in server never holds another server's requests.
  const refreshLock = yield* KeyedLock.make<string>();
  /** Grants a refresh rotated that couldn't be saved yet; they stay authoritative until saved. */
  const unsaved = new Map<string, StoredToken>();
  /** Sign-outs per server, so a start that began before one never publishes its attempt. */
  const signOuts = new Map<string, number>();
  /**
   * The grant each background refresh waits on and the latest config to refresh it with. A read
   * that finds the grant unusable under newer settings removes it, so none goes out stale.
   */
  const backgroundGrants = new Map<
    string,
    { readonly server: ResolvedMcpServer; readonly expiresAt: number }
  >();
  const backgroundRefreshes = yield* FiberMap.make<string>();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const attempt of pending.values()) {
        attempt.closeCallbackServer();
      }
      pending.clear();
    }),
  );

  // Name and URL: two projects can give one name different servers, each with its own grant.
  const keyOf = (server: ResolvedMcpServer) =>
    digest
      .digestHex(
        Digest.sha256,
        new TextEncoder().encode(`${server.name}\u0000${urlOf(server) ?? ""}`),
      )
      .pipe(Effect.map((hex) => `mcp-client-oauth-${hex.slice(0, 32)}`));
  const urlOf = (server: ResolvedMcpServer) =>
    server.transport.type === "http" ? server.transport.url : undefined;
  const fail = (server: ResolvedMcpServer, detail: string) =>
    new McpClientOAuthError({ server: server.name, detail });
  const refuseTrust = (server: ResolvedMcpServer) =>
    new McpClientOAuthError({
      server: server.name,
      detail: `${server.name} sends its sign-in to a server it doesn't trust. Set its OAuth issuer and token endpoint to trust them.`,
      untrusted: true,
    });
  const randomText = (bytes: number) =>
    random.randomBytes(bytes).pipe(Effect.map(Base64Url.encode));

  /** Status and a JSON object body; redirects are never followed, so a token can't leave. */
  const sendOnce = (
    request: HttpClientRequest.HttpClientRequest,
    timeout: Duration.Input = REQUEST_TIMEOUT,
  ) =>
    http.execute(HttpClientRequest.acceptJson(request)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // Span attributes would record discovered and configured URLs.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.flatMap((response) =>
        readCapped(response.stream).pipe(
          Effect.map((text) => ({
            status: response.status,
            body: text === undefined ? undefined : Option.getOrUndefined(decodeJsonObject(text)),
          })),
        ),
      ),
      Effect.timeout(timeout),
    );

  const isTransientOAuthTransportError = (err: unknown): boolean => {
    if (typeof err !== "object" || err === null) return false;
    const stack: Array<unknown> = [err];
    let sawTransport = false;
    while (stack.length > 0) {
      const cur = stack.pop();
      if (typeof cur !== "object" || cur === null) continue;
      const rec = cur as Record<string, unknown>;
      const code = typeof rec.code === "string" ? rec.code : "";
      if (code === "ECONNREFUSED") return false;
      if (
        code === "ECONNRESET" ||
        code === "ETIMEDOUT" ||
        code === "EPIPE" ||
        code === "EAI_AGAIN" ||
        code === "UND_ERR_SOCKET" ||
        code === "UND_ERR_CONNECT_TIMEOUT" ||
        code.startsWith("ERR_SSL")
      ) {
        sawTransport = true;
      }
      if (rec.cause !== undefined) stack.push(rec.cause);
    }
    return sawTransport;
  };

  // Single fast retry so transient TLS/socket drops recover quickly without exceeding 30s MCP handshakes.
  const OAUTH_RETRY_DELAYS_MS = [250] as const;
  const send = (
    request: HttpClientRequest.HttpClientRequest,
    timeout: Duration.Input = REQUEST_TIMEOUT,
  ) => {
    const attempt = (index: number): ReturnType<typeof sendOnce> =>
      sendOnce(request, timeout).pipe(
        Effect.catch((err) => {
          if (index >= OAUTH_RETRY_DELAYS_MS.length || !isTransientOAuthTransportError(err)) {
            return Effect.fail(err);
          }
          const delayMs = OAUTH_RETRY_DELAYS_MS[index]!;
          return Effect.promise<void>(
            () =>
              new Promise((resolve) => {
                globalThis.setTimeout(resolve, delayMs);
              }),
          ).pipe(Effect.andThen(attempt(index + 1)));
        }),
      );
    return attempt(0);
  };

  /**
   * A server may name its resource metadata only in the challenge to an unauthenticated request
   * (MCP authorization, RFC 9728 §5.1). Only an address on the server's own origin is followed.
   */
  const extractChallengedResourceMetadata = (
    resource: URL,
    request: HttpClientRequest.HttpClientRequest,
  ) =>
    http.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.map((response) => {
        const challenge = response.headers["www-authenticate"] ?? "";
        const named = /resource_metadata="([^"]+)"/i.exec(challenge)?.[1];
        const url = named === undefined ? undefined : parseCredentialDestination(named);
        return response.status === 401 && url?.origin === resource.origin ? url : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
    );

  const challengedMetadata = (resource: URL) =>
    extractChallengedResourceMetadata(resource, HttpClientRequest.get(resource.toString())).pipe(
      Effect.flatMap((url) =>
        url !== undefined
          ? Effect.succeed(url)
          : extractChallengedResourceMetadata(
              resource,
              HttpClientRequest.post(resource.toString()).pipe(
                HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
                HttpClientRequest.bodyText(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                      protocolVersion: "2025-03-26",
                      capabilities: {},
                      clientInfo: { name: "t3-code", version: "1.0.0" },
                    },
                  }),
                  "application/json",
                ),
              ),
            ),
      ),
      Effect.flatMap((url) => (url === undefined ? Effect.undefined : metadata(url.toString()))),
    );

  const metadata = (url: string) =>
    send(HttpClientRequest.get(url)).pipe(
      Effect.map((response) => (response.status === 200 ? response.body : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  /** RFC 9728 resource metadata, then RFC 8414 server metadata; null when it takes no OAuth. */
  const discover = Effect.fn("McpClientOAuth.discover")(function* (url: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = discovered.get(url);
    if (cached !== undefined && now - cached.at < DISCOVERY_TTL_MS) return cached.value;
    const resource = parseCredentialDestination(url);
    if (resource === undefined) return null;
    const resourcePath = resource.pathname === "/" ? "" : resource.pathname;
    const protectedResource =
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource${resourcePath}`)) ??
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource`)) ??
      (yield* challengedMetadata(resource));
    // A resource document naming another resource describes some other server (RFC 9728 §3.3).
    const named = stringOf(protectedResource?.resource);
    if (named !== undefined && !sameIdentifier(named, url)) {
      discovered.set(url, { at: now, value: null });
      return null;
    }
    const servers = protectedResource?.authorization_servers;
    const issuerText =
      Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : resource.origin;
    const issuer = parseCredentialDestination(issuerText);
    if (issuer === undefined) return null;
    const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
    const authServer =
      (yield* metadata(`${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`)) ??
      (issuerPath === ""
        ? undefined
        : yield* metadata(`${issuer.origin}/.well-known/oauth-authorization-server`)) ??
      (yield* metadata(`${issuer.origin}/.well-known/openid-configuration${issuerPath}`)) ??
      // OpenID Connect Discovery appends to an issuer's path instead.
      (issuerPath === ""
        ? undefined
        : yield* metadata(`${issuer.origin}${issuerPath}/.well-known/openid-configuration`));
    const value = discoveryFrom(issuer.toString(), protectedResource, authServer);
    discovered.set(url, { at: now, value });
    return value;
  });

  const readStored = Effect.fn("McpClientOAuth.readStored")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const held = unsaved.get(key);
    const stored =
      held !== undefined
        ? Option.some(held)
        : Option.flatMap(
            yield* store.get(key).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>())),
            (value) => decodeStored(new TextDecoder().decode(value)),
          );
    return stored.pipe(
      Option.filter((token) => token.url === urlOf(server) && grantMatches(server, token)),
    );
  });
  const writeStored = Effect.fn("McpClientOAuth.writeStored")(function* (
    server: ResolvedMcpServer,
    token: StoredToken,
  ) {
    const text = yield* encodeStored(token);
    yield* store.set(yield* keyOf(server), new TextEncoder().encode(text));
  });
  const forget = (server: ResolvedMcpServer) =>
    keyOf(server).pipe(
      Effect.tap((key) => Effect.sync(() => unsaved.delete(key))),
      Effect.flatMap(store.remove),
      Effect.ignore,
    );

  /** Only for a grant `readStored` matched to the current client. */
  const clientSecretOf = (server: ResolvedMcpServer, token: StoredToken) =>
    token.issuedClientSecret ??
    (token.configuredClient === true ? configuredSecret(server) : undefined);

  const tokenRequest = Effect.fn("McpClientOAuth.tokenRequest")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    form: Record<string, string>,
    client: { readonly id: string; readonly secret: string | undefined },
    basicAuthOnly: boolean,
  ) {
    const fields: Record<string, string> = { ...form, client_id: client.id };
    let request = HttpClientRequest.post(endpoint);
    if (client.secret !== undefined) {
      if (basicAuthOnly) {
        request = HttpClientRequest.basicAuth(
          request,
          encodeURIComponent(client.id),
          encodeURIComponent(client.secret),
        );
      } else {
        fields.client_secret = client.secret;
      }
    }
    const response = yield* send(
      HttpClientRequest.bodyUrlParams(request, fields),
      TOKEN_REQUEST_TIMEOUT,
    ).pipe(
      Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)),
    );
    const accessToken = stringOf(response.body?.access_token);
    if (response.status === 200 && accessToken !== undefined) {
      const expiresIn = response.body?.expires_in;
      const refreshToken = stringOf(response.body?.refresh_token);
      const now = yield* Clock.currentTimeMillis;
      return {
        accessToken,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        ...(typeof expiresIn === "number" ? { expiresAt: now + expiresIn * 1000 } : {}),
      };
    }
    // The server's error code only: some descriptions echo the request.
    const sent = stringOf(response.body?.error);
    const code = sent !== undefined && OAUTH_ERROR_CODES.has(sent) ? sent : "";
    return yield* new McpClientOAuthError({
      server: server.name,
      ...((response.status === 400 || response.status === 401) && TERMINAL_OAUTH_ERRORS.has(code)
        ? { rejected: true }
        : {}),
      detail:
        code === "invalid_client"
          ? `${server.name} didn't accept the client. Check its client ID and secret.`
          : `${server.name} didn't accept the sign-in${code ? ` (${code})` : ""}. Start again.`,
    });
  });

  const register = Effect.fn("McpClientOAuth.register")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    redirectUri: string,
  ) {
    const body = yield* encodeRegistration({
      client_name: "T3 Code",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }).pipe(Effect.orDie);
    const response = yield* send(
      HttpClientRequest.post(endpoint).pipe(HttpClientRequest.bodyText(body, "application/json")),
    ).pipe(Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)));
    const clientId = stringOf(response.body?.client_id);
    if (clientId === undefined) {
      return yield* fail(server, `${server.name} didn't register T3 Code as a client.`);
    }
    return { clientId, issuedClientSecret: stringOf(response.body?.client_secret) };
  });

  const bindLoopbackCallbackServer = (input: {
    readonly key: string;
    readonly server: ResolvedMcpServer;
    readonly state: string;
    readonly onCallbackUrl: (callbackUrl: string) => Promise<{ ok: boolean; detail?: string }>;
  }) =>
    Effect.tryPromise({
      try: () =>
        new Promise<{ readonly port: number; readonly close: () => void }>((resolve, reject) => {
          let closed = false;
          let handled = false;
          let ttlTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
          const httpServer = NodeHttp.createServer((req, res) => {
            const addr = httpServer.address();
            const boundPort = typeof addr === "object" && addr !== null ? addr.port : 0;
            const parsed = URL.parse(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
            if (req.method !== "GET" || parsed?.pathname !== "/callback") {
              res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
              res.end("Not found");
              return;
            }
            if (parsed.searchParams.get("state") !== input.state) {
              res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
              res.end(
                callbackResultHtml({
                  ok: false,
                  server: input.server.name,
                  detail: "This sign-in response does not match the active sign-in request.",
                }),
              );
              return;
            }
            if (handled) {
              res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
              res.end(callbackResultHtml({ ok: true, server: input.server.name }));
              return;
            }
            handled = true;
            const fullUrl = `http://127.0.0.1:${boundPort}${req.url ?? "/callback"}`;
            void input
              .onCallbackUrl(fullUrl)
              .then((outcome) => {
                res.writeHead(outcome.ok ? 200 : 400, {
                  "content-type": "text/html; charset=utf-8",
                  "cache-control": "no-store",
                  connection: "close",
                });
                res.end(
                  callbackResultHtml({
                    ok: outcome.ok,
                    server: input.server.name,
                    ...(outcome.detail ? { detail: outcome.detail } : {}),
                  }),
                  () => close(false),
                );
              })
              .catch(() => {
                res.writeHead(500, {
                  "content-type": "text/html; charset=utf-8",
                  connection: "close",
                });
                res.end(
                  callbackResultHtml({
                    ok: false,
                    server: input.server.name,
                    detail: "Sign-in could not be completed. Return to T3 Code and try again.",
                  }),
                  () => close(false),
                );
              });
          });
          const close = (force = true) => {
            if (closed) return;
            closed = true;
            if (ttlTimer !== undefined) {
              globalThis.clearTimeout(ttlTimer);
              ttlTimer = undefined;
            }
            if (force) {
              try {
                httpServer.closeAllConnections();
              } catch {
                // ignore
              }
            }
            try {
              httpServer.close();
            } catch {
              // ignore
            }
          };
          httpServer.once("error", (err) => {
            close();
            reject(err);
          });
          httpServer.listen(0, "127.0.0.1", () => {
            const addr = httpServer.address();
            if (!addr || typeof addr === "string") {
              close();
              reject(new Error("Loopback callback server failed to bind a TCP port."));
              return;
            }
            ttlTimer = globalThis.setTimeout(close, PENDING_TTL_MS);
            ttlTimer.unref();
            resolve({ port: addr.port, close });
          });
        }),
      catch: () => fail(input.server, `Couldn't start local sign-in callback for ${input.server.name}.`),
    });

  const start = Effect.fn("McpClientOAuth.start")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const signOutsAtStart = signOuts.get(key) ?? 0;
    const url = urlOf(server);
    if (url === undefined) {
      return yield* fail(server, `${server.name} runs locally; it has no sign-in.`);
    }
    const discovery = yield* discover(url);
    if (discovery === null) {
      return yield* fail(server, `${server.name} doesn't offer an OAuth sign-in.`);
    }
    if (!tokenEndpointTrusted(server, discovery.issuer, discovery.tokenEndpoint)) {
      return yield* refuseTrust(server);
    }
    const verifier = yield* randomText(32);
    const state = yield* randomText(16);
    // Start a real ephemeral loopback callback listener (RFC 8252 §7.3) so browser approval
    // automatically completes sign-in without manual URL copy-paste (Claude/Codex/AGY flow).
    const callbackListener = yield* bindLoopbackCallbackServer({
      key,
      server,
      state,
      onCallbackUrl: async (callbackUrl) => {
        try {
          await runPromise(
            completeInternal(server, callbackUrl, true).pipe(
              Effect.tap(() =>
                Effect.forEach(
                  [...autoCompleteListeners],
                  (listener) => listener(server).pipe(Effect.ignoreCause),
                  { discard: true },
                ),
              ),
            ),
          );
          return { ok: true };
        } catch (err) {
          const detail =
            typeof err === "object" &&
            err !== null &&
            "detail" in err &&
            typeof (err as { detail?: unknown }).detail === "string"
              ? (err as { detail: string }).detail
              : `Couldn't finish the sign-in to ${server.name}.`;
          const active = pending.get(key);
          if (active?.state === state) {
            active.autoError = fail(server, detail);
          }
          return { ok: false, detail };
        }
      },
    });
    const redirectUri = `http://127.0.0.1:${callbackListener.port}/callback`;
    const registered =
      server.transport.type === "http" ? server.transport.oauth?.clientId : undefined;
    let client: { readonly clientId: string; readonly issuedClientSecret: string | undefined };
    if (registered !== undefined) {
      if (!configuredIssuerAllowed(server, discovery.issuer)) {
        callbackListener.close();
        return yield* refuseTrust(server);
      }
      client = { clientId: registered, issuedClientSecret: undefined };
    } else if (discovery.registrationEndpoint !== undefined) {
      client = yield* register(server, discovery.registrationEndpoint, redirectUri).pipe(
        Effect.onError(() => Effect.sync(callbackListener.close)),
      );
    } else {
      callbackListener.close();
      return yield* fail(
        server,
        `${server.name} needs a client you register with it. Add its client ID (and secret) to the server.`,
      );
    }
    const challenge = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
    );
    const authorization = new URL(discovery.authorizationEndpoint);
    const params = authorization.searchParams;
    params.set("response_type", "code");
    params.set("client_id", client.clientId);
    params.set("redirect_uri", redirectUri);
    params.set("state", state);
    params.set("code_challenge", challenge);
    params.set("code_challenge_method", "S256");
    params.set("resource", url);
    if (discovery.scopes.length > 0) params.set("scope", discovery.scopes.join(" "));
    // Google issues a refresh token only when asked for offline access.
    if (authorization.hostname.endsWith("google.com")) {
      params.set("access_type", "offline");
      params.set("prompt", "consent");
    }
    const startedAt = yield* Clock.currentTimeMillis;
    // Checked and published with nothing in between, so a sign-out can't land between the two.
    if ((signOuts.get(key) ?? 0) !== signOutsAtStart) {
      callbackListener.close();
      return yield* fail(server, `Start the sign-in to ${server.name} again.`);
    }
    pending.get(key)?.closeCallbackServer();
    completedSignIns.delete(key);
    pending.set(key, {
      startedAt,
      configuredClient: registered !== undefined,
      state,
      verifier,
      redirectUri,
      clientId: client.clientId,
      issuedClientSecret: client.issuedClientSecret,
      discovery,
      url,
      closeCallbackServer: callbackListener.close,
    });
    return { authorizationUrl: authorization.toString() };
  });

  const completeInternal = Effect.fn("McpClientOAuth.complete")(function* (
    server: ResolvedMcpServer,
    callbackUrl: string,
    fromAutoCallback: boolean,
  ) {
    const key = yield* keyOf(server);
    const trimmed = callbackUrl.trim();
    const now = yield* Clock.currentTimeMillis;
    const recent = completedSignIns.get(key);
    if (
      recent !== undefined &&
      now - recent.completedAt <= COMPLETED_TTL_MS &&
      recent.url === urlOf(server) &&
      (yield* holdsToken(server))
    ) {
      if (trimmed.length === 0) {
        completedSignIns.delete(key);
        return;
      }
      const parsed = parsePasted(trimmed);
      if (parsed?.searchParams.get("state") === recent.state) {
        completedSignIns.delete(key);
        return;
      }
    }
    const attempt = pending.get(key);
    // The attempt must still be fresh, for the same URL, client and trusted issuer.
    if (
      attempt === undefined ||
      now - attempt.startedAt > PENDING_TTL_MS ||
      attempt.url !== urlOf(server) ||
      !grantMatches(server, {
        configuredClient: attempt.configuredClient,
        clientId: attempt.clientId,
        issuer: attempt.discovery.issuer,
        tokenEndpoint: attempt.discovery.tokenEndpoint,
      })
    ) {
      // A newer attempt stored meanwhile stays: only this one is stale.
      if (pending.get(key) === attempt) {
        attempt?.closeCallbackServer();
        pending.delete(key);
      }
      return yield* fail(server, `Start the sign-in to ${server.name} again.`);
    }
    if (trimmed.length === 0) {
      if (attempt.autoError !== undefined) {
        const err = attempt.autoError;
        if (pending.get(key) === attempt) {
          attempt.closeCallbackServer();
          pending.delete(key);
        }
        return yield* err;
      }
      return yield* new McpClientOAuthError({
        server: server.name,
        detail: `Waiting for browser sign-in to ${server.name}…`,
        pending: true,
      });
    }
    const callback = parsePasted(trimmed);
    if (callback === undefined) {
      return yield* fail(
        server,
        "That isn't an address. Paste the whole address from your browser.",
      );
    }
    if (
      `${callback.origin}${callback.pathname}` !== attempt.redirectUri ||
      callback.searchParams.get("state") !== attempt.state
    ) {
      return yield* fail(
        server,
        "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
      );
    }
    const code = callback.searchParams.get("code");
    if (code === null) {
      if (pending.get(key) === attempt) {
        attempt.closeCallbackServer();
        pending.delete(key);
      }
      return yield* fail(
        server,
        callback.searchParams.get("error") === "access_denied"
          ? `The sign-in to ${server.name} was declined.`
          : `${server.name} didn't finish the sign-in. Start again.`,
      );
    }
    const granted = yield* tokenRequest(
      server,
      attempt.discovery.tokenEndpoint,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: attempt.redirectUri,
        code_verifier: attempt.verifier,
        resource: attempt.url,
      },
      {
        id: attempt.clientId,
        secret:
          attempt.issuedClientSecret ??
          (attempt.configuredClient ? configuredSecret(server) : undefined),
      },
      attempt.discovery.basicAuthOnly,
    );
    const grant: StoredToken = {
      ...granted,
      tokenEndpoint: attempt.discovery.tokenEndpoint,
      clientId: attempt.clientId,
      issuer: attempt.discovery.issuer,
      ...(attempt.configuredClient ? { configuredClient: true } : {}),
      ...(attempt.discovery.basicAuthOnly ? { basicAuth: true } : {}),
      ...(attempt.issuedClientSecret === undefined
        ? {}
        : { issuedClientSecret: attempt.issuedClientSecret }),
      resource: attempt.url,
      url: attempt.url,
    };
    // Under the refresh lock: a refresh already running must not overwrite the new grant. The
    // attempt must still be the current one, or a sign-out or a newer sign-in came meanwhile.
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        if (pending.get(key) !== attempt) {
          return yield* fail(server, `Start the sign-in to ${server.name} again.`);
        }
        yield* writeStored(server, grant).pipe(
          Effect.mapError(() => fail(server, `Couldn't save the sign-in to ${server.name}.`)),
        );
        unsaved.delete(key);
        // A newer sign-in may have started while this one saved; leave its attempt alone.
        // When invoked from the local callback listener, let it flush the HTML success page
        // before closing its own socket instead of tearing down the response mid-flight.
        if (pending.get(key) === attempt) {
          if (!fromAutoCallback) attempt.closeCallbackServer();
          pending.delete(key);
        }
        if (fromAutoCallback) {
          completedSignIns.set(key, {
            completedAt: yield* Clock.currentTimeMillis,
            url: attempt.url,
            state: attempt.state,
          });
        }
      }),
    );
    yield* keepFresh(key, server, grant);
  });

  const complete = (server: ResolvedMcpServer, callbackUrl: string) =>
    completeInternal(server, callbackUrl, false);

  /**
   * A token good for a few more minutes, refreshed when it isn't or when the upstream just
   * refused it; none once it can't be.
   */
  const freshToken = (
    server: ResolvedMcpServer,
    refused?: string,
  ): Effect.Effect<StoredToken | undefined> =>
    keyOf(server).pipe(
      Effect.flatMap((key) =>
        refreshLock
          .withLock(
            key,
            Effect.gen(function* () {
              const stored = yield* readStored(server);
              if (Option.isNone(stored)) return undefined;
              const token = stored.value;
              if (unsaved.has(key)) {
                yield* writeStored(server, token).pipe(
                  Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                  Effect.ignore,
                );
              }
              const now = yield* Clock.currentTimeMillis;
              const rejected = refused !== undefined && refused === token.accessToken;
              if (
                !rejected &&
                (token.expiresAt === undefined || token.expiresAt - now > REFRESH_MARGIN_MS)
              ) {
                return token;
              }
              if (token.refreshToken === undefined) {
                // A token that still works lasts until it expires; then the user signs in again.
                if (!rejected && token.expiresAt !== undefined && token.expiresAt > now)
                  return token;
                yield* forget(server);
                return undefined;
              }
              const refreshed = yield* tokenRequest(
                server,
                token.tokenEndpoint,
                {
                  grant_type: "refresh_token",
                  refresh_token: token.refreshToken,
                  resource: token.resource,
                },
                { id: token.clientId, secret: clientSecretOf(server, token) },
                token.basicAuth === true,
              ).pipe(Effect.result);
              if (refreshed._tag === "Failure") {
                // The request took time: the old token must still be good now, not when it began.
                const after = yield* Clock.currentTimeMillis;
                const usable =
                  !rejected && token.expiresAt !== undefined && token.expiresAt > after
                    ? token
                    : undefined;
                // Only a refused grant is forgotten; an outage keeps it for the next try.
                if (refreshed.failure.rejected === true && usable === undefined) {
                  yield* forget(server);
                }
                return usable;
              }
              // A refresh without `expires_in` leaves no expiry, not the old token's.
              const { expiresAt: _previous, ...kept } = token;
              const next: StoredToken = {
                ...kept,
                ...refreshed.success,
                refreshToken: refreshed.success.refreshToken ?? token.refreshToken,
              };
              // The issuer may already have retired the old refresh token: until the new grant is
              // saved, it stays the one this process uses.
              yield* writeStored(server, next).pipe(
                Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                Effect.catch(() =>
                  Effect.sync(() => unsaved.set(key, next)).pipe(
                    Effect.andThen(
                      Effect.logWarning("mcp-client-oauth.save-failed", { server: server.name }),
                    ),
                  ),
                ),
              );
              return next;
              // A caller that stops must not abandon a refresh between the issuer rotating the
              // grant and its save. Waiting for the lock stays interruptible, and each request
              // still ends at its own timeout.
            }).pipe(Effect.uninterruptible),
          )
          .pipe(Effect.tap((token) => keepFresh(key, server, token))),
      ),
    );

  /**
   * Refreshes a grant ahead of its expiry even while nothing calls the server, so a request
   * rarely waits on the issuer and an idle refresh token doesn't lapse. One per server, timed
   * to the newest grant; it ends when the grant can no longer be refreshed, and a sign-out stops it.
   */
  const keepFresh = (key: string, server: ResolvedMcpServer, token: StoredToken | undefined) =>
    Effect.suspend(() => {
      if (token?.refreshToken === undefined || token.expiresAt === undefined) {
        backgroundGrants.delete(key);
        return Effect.void;
      }
      const waitingOn = backgroundGrants.get(key)?.expiresAt;
      backgroundGrants.set(key, { server, expiresAt: token.expiresAt });
      if (waitingOn === token.expiresAt) return Effect.void;
      // Replaces the refresh timed to an older grant, even when this runs inside it.
      return FiberMap.run(backgroundRefreshes, key, refreshAhead(key, token.expiresAt)).pipe(
        Effect.asVoid,
      );
    });

  // Untraced: one span would last as long as the sign-in.
  const refreshAhead = Effect.fnUntraced(function* (key: string, expiresAt: number) {
    for (;;) {
      const due = expiresAt - REFRESH_MARGIN_MS - (yield* Clock.currentTimeMillis);
      yield* Effect.sleep(Duration.millis(Math.max(due, BACKGROUND_RETRY_MS)));
      const grant = backgroundGrants.get(key);
      if (grant?.expiresAt !== expiresAt) return;
      // Only an unchanged grant (the issuer was unreachable) is retried here; a new one has
      // its own refresh, and a lapsed one has none.
      if ((yield* freshToken(grant.server))?.expiresAt !== expiresAt) return;
    }
  });

  /**
   * Whether anything answers at the server's address, whatever the status. HEAD, since a GET to
   * an MCP endpoint may open an event stream nobody reads; even a 405 is an answer.
   */
  const answers = (url: string) =>
    http.execute(HttpClientRequest.head(url)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const status = Effect.fn("McpClientOAuth.status")(function* (server: ResolvedMcpServer) {
    const url = urlOf(server);
    if (url === undefined) return undefined;
    if ((yield* freshToken(server)) !== undefined) return "signedIn" as const;
    if ((yield* discover(url)) !== null) return "signedOut" as const;
    if (yield* answers(url)) return "noSignIn" as const;
    // Asked again next time, rather than reporting a server that's back as having no sign-in.
    discovered.delete(url);
    return "unreachable" as const;
  });

  /** A token a request can carry now, distinguishing signed-out from transient refresh outages. */
  const accessTokenStatus = Effect.fn("McpClientOAuth.accessTokenStatus")(function* (
    server: ResolvedMcpServer,
    refused?: string,
  ): Effect.fn.Return<McpAccessTokenStatus> {
    const token = yield* freshToken(server, refused);
    if (token !== undefined) return { status: "token", token: token.accessToken };
    // If a grant with a refresh token is still held after refresh failed, the failure was
    // transient (outage/timeout), not a revoked sign-in: keep the user signed in and return 503.
    const stillHeld = yield* holdsToken(server);
    return stillHeld ? { status: "transientError" } : { status: "signedOut" };
  });

  /** A token a request can carry now; one the upstream just refused is refreshed first. */
  const accessToken = Effect.fn("McpClientOAuth.accessToken")(function* (
    server: ResolvedMcpServer,
    refused?: string,
  ) {
    const result = yield* accessTokenStatus(server, refused);
    return result.status === "token" ? result.token : undefined;
  });

  /** Whether T3 holds a sign-in for this server at its current URL; reads only the store. */
  const holdsToken = Effect.fn("McpClientOAuth.holdsToken")(function* (server: ResolvedMcpServer) {
    const stored = yield* readStored(server);
    if (Option.isNone(stored)) return false;
    const { expiresAt, refreshToken } = stored.value;
    return (
      refreshToken !== undefined ||
      expiresAt === undefined ||
      expiresAt > (yield* Clock.currentTimeMillis)
    );
  });

  const warmUp = Effect.fn("McpClientOAuth.warmUp")(function* (
    servers: ReadonlyArray<ResolvedMcpServer>,
  ) {
    yield* Effect.forEach(
      servers,
      (server) =>
        Effect.gen(function* () {
          if (server.transport.type !== "http") return;
          if (!(yield* holdsToken(server))) return;
          yield* freshToken(server);
        }).pipe(Effect.ignoreCause),
      { concurrency: 4, discard: true },
    );
  });

  const onAutoCompleted = (listener: (server: ResolvedMcpServer) => Effect.Effect<void>) =>
    Effect.sync(() => {
      autoCompleteListeners.add(listener);
      return () => {
        autoCompleteListeners.delete(listener);
      };
    });

  const signOut = Effect.fn("McpClientOAuth.signOut")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    backgroundGrants.delete(key);
    completedSignIns.delete(key);
    yield* FiberMap.remove(backgroundRefreshes, key);
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        signOuts.set(key, (signOuts.get(key) ?? 0) + 1);
        pending.get(key)?.closeCallbackServer();
        pending.delete(key);
        // Unlike a lapsed grant's cleanup, a sign-out the user asked for must not pretend.
        yield* store
          .remove(key)
          .pipe(Effect.mapError(() => fail(server, `Couldn't sign out of ${server.name}.`)));
        // Only now: if the removal failed, a rotated grant held here is still the current one.
        unsaved.delete(key);
      }),
    );
  });

  return McpClientOAuth.of({
    start,
    complete,
    status,
    accessToken,
    accessTokenStatus,
    holdsToken,
    signOut,
    warmUp,
    onAutoCompleted,
  });
});

export const layer = Layer.effect(McpClientOAuth, make);
