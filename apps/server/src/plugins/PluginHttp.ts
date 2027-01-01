import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { ServerConfig } from "../config.ts";
import {
  createCustomPlugin,
  createStandaloneSkill,
  getInstalledPluginSlugs,
  installLocalPlugin,
  listAllGlobalMcps,
  listAllGlobalSkills,
  listPluginsCatalog,
  migrateAllToT3App,
  readGlobalSkillContent,
  readPluginIcon,
  readPluginSkillContent,
  removeCustomMcpServer,
  removeLocalPlugin,
  removeStandaloneSkill,
  setGlobalMcpEnabled,
  setGlobalSkillEnabled,
  setPluginEnabled,
  syncCodexPluginsToT3,
  testAppMcpConnection,
  upsertAppMcpServer,
  type CreatePluginInput,
  type UpsertAppMcpInput,
} from "./PluginService.ts";
import {
  installPluginFromStore,
  queryStoreCatalog,
  type T3StoreSource,
} from "./PluginStoreService.ts";
import { ensureBuiltInColabCliInstalled } from "./BuiltInColabCli.ts";
import { ensureBuiltInDecepticonInstalled } from "./BuiltInDecepticon.ts";
import { ensureBuiltInGoogleFlowInstalled } from "./BuiltInGoogleFlow.ts";
import { ensureBuiltInMoltskinBrowserInstalled } from "./BuiltInMoltskinBrowser.ts";

function parseRequestUrl(request: HttpServerRequest.HttpServerRequest): URL {
  return new URL(request.url, "http://localhost");
}

function readJsonBody(request: HttpServerRequest.HttpServerRequest) {
  return request.json.pipe(
    Effect.map((value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {},
    ),
    Effect.orElseSucceed(() => ({}) as Record<string, unknown>),
  );
}

const listPluginsRoute = HttpRouter.add(
  "GET",
  "/api/plugins",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const catalog = yield* Effect.promise(() => listPluginsCatalog(config.baseDir));
    return HttpServerResponse.jsonUnsafe(catalog, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }),
);

const queryStoreRoute = HttpRouter.add(
  "GET",
  "/api/plugins/store",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = parseRequestUrl(request);
    const query = url.searchParams.get("q") ?? undefined;
    const rawStore = url.searchParams.get("store");
    const store: "all" | T3StoreSource =
      rawStore === "codex-store" || rawStore === "claude-store" ? rawStore : "all";
    const category = url.searchParams.get("category") ?? undefined;
    const hasSkillsOnly = url.searchParams.get("hasSkills") === "1";
    const page = Number(url.searchParams.get("page") ?? "1") || 1;
    const pageSize = Number(url.searchParams.get("pageSize") ?? "36") || 36;

    const installedSlugs = yield* Effect.promise(() => getInstalledPluginSlugs(config.baseDir));
    const result = yield* Effect.promise(() =>
      queryStoreCatalog({
        query,
        store,
        category,
        hasSkillsOnly,
        page,
        pageSize,
        installedSlugs,
      }),
    );
    return HttpServerResponse.jsonUnsafe(result, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }),
);

const installStoreRoute = HttpRouter.add(
  "POST",
  "/api/plugins/store/install",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody(request);
    const storeId = typeof body.storeId === "string" ? body.storeId.trim() : "";
    if (!storeId) {
      return HttpServerResponse.jsonUnsafe({ error: "storeId is required." }, { status: 400 });
    }
    return yield* Effect.tryPromise({
      try: async () => {
        const installed = await installPluginFromStore(config.baseDir, storeId);
        const catalog = await setPluginEnabled(config.baseDir, installed.installedSlug, true);
        return { ...installed, catalog };
      },
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(
      Effect.map((data) => HttpServerResponse.jsonUnsafe(data, { status: 200 })),
      Effect.catch((message) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: 400 })),
      ),
    );
  }),
);

const createPluginRoute = HttpRouter.add(
  "POST",
  "/api/plugins/create",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody(request);
    return yield* Effect.tryPromise({
      try: () => createCustomPlugin(config.baseDir, body as unknown as CreatePluginInput),
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(
      Effect.map((data) => HttpServerResponse.jsonUnsafe(data, { status: 200 })),
      Effect.catch((message) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: 400 })),
      ),
    );
  }),
);

const migrateAllRoute = HttpRouter.add(
  "POST",
  "/api/plugins/migrate-all",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return yield* Effect.tryPromise({
      try: () => migrateAllToT3App(config.baseDir),
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(
      Effect.map((data) => HttpServerResponse.jsonUnsafe(data, { status: 200 })),
      Effect.catch((message) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: 500 })),
      ),
    );
  }),
);

const syncCodexRoute = HttpRouter.add(
  "POST",
  "/api/plugins/sync-codex",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return yield* Effect.tryPromise({
      try: () => syncCodexPluginsToT3(config.baseDir),
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(
      Effect.map((data) => HttpServerResponse.jsonUnsafe(data, { status: 200 })),
      Effect.catch((message) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: 500 })),
      ),
    );
  }),
);

const installLocalRoute = HttpRouter.add(
  "POST",
  "/api/plugins/install-local",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody(request);
    const directoryPath = typeof body.directoryPath === "string" ? body.directoryPath.trim() : "";
    if (!directoryPath) {
      return HttpServerResponse.jsonUnsafe(
        { error: "directoryPath is required." },
        { status: 400 },
      );
    }
    return yield* Effect.tryPromise({
      try: () => installLocalPlugin(config.baseDir, directoryPath),
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(
      Effect.map((data) => HttpServerResponse.jsonUnsafe(data, { status: 200 })),
      Effect.catch((message) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: 400 })),
      ),
    );
  }),
);

const pluginGetSubRoute = HttpRouter.add(
  "GET",
  "/api/plugins/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const suffix = pathname.slice("/api/plugins/".length);
    const parts = suffix
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));

    if (parts.length === 2 && parts[1] === "icon") {
      const icon = yield* Effect.promise(() => readPluginIcon(config.baseDir, parts[0]!));
      if (!icon) {
        return HttpServerResponse.empty({ status: 404 });
      }
      return HttpServerResponse.uint8Array(icon.bytes, {
        contentType: icon.mimeType,
        headers: {
          "cache-control": "public, max-age=3600",
          "x-content-type-options": "nosniff",
        },
      });
    }

    if (parts.length === 3 && parts[1] === "skill") {
      const data = yield* Effect.promise(() =>
        readPluginSkillContent(config.baseDir, parts[0]!, parts[2]!),
      );
      if (!data) {
        return HttpServerResponse.jsonUnsafe({ error: "Skill not found." }, { status: 404 });
      }
      return HttpServerResponse.jsonUnsafe(data, { status: 200 });
    }

    return HttpServerResponse.jsonUnsafe({ error: "Not found." }, { status: 404 });
  }),
);

const pluginPostSubRoute = HttpRouter.add(
  "POST",
  "/api/plugins/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const suffix = pathname.slice("/api/plugins/".length);
    const parts = suffix
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));

    if (parts.length === 2 && parts[1] === "toggle") {
      const body = yield* readJsonBody(request);
      const enabled = body.enabled === true;
      const catalog = yield* Effect.promise(() =>
        setPluginEnabled(config.baseDir, parts[0]!, enabled),
      );
      return HttpServerResponse.jsonUnsafe(catalog, { status: 200 });
    }

    return HttpServerResponse.jsonUnsafe({ error: "Not found." }, { status: 404 });
  }),
);

const pluginDeleteSubRoute = HttpRouter.add(
  "DELETE",
  "/api/plugins/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const suffix = pathname.slice("/api/plugins/".length);
    const parts = suffix
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));

    if (parts.length === 1 && parts[0]) {
      const catalog = yield* Effect.promise(() => removeLocalPlugin(config.baseDir, parts[0]!));
      return HttpServerResponse.jsonUnsafe(catalog, { status: 200 });
    }

    return HttpServerResponse.jsonUnsafe({ error: "Not found." }, { status: 404 });
  }),
);

// --- Global Skills Routes ---
const listSkillsRoute = HttpRouter.add(
  "GET",
  "/api/skills",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const data = yield* Effect.promise(() => listAllGlobalSkills(config.baseDir));
    return HttpServerResponse.jsonUnsafe(data, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }),
);

const createSkillRoute = HttpRouter.add(
  "POST",
  "/api/skills/create",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody(request);
    return yield* Effect.tryPromise({
      try: () =>
        createStandaloneSkill(config.baseDir, {
          name: typeof body.name === "string" ? body.name : "",
          description: typeof body.description === "string" ? body.description : "",
          instructions: typeof body.instructions === "string" ? body.instructions : "",
        }),
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(
      Effect.map((data) => HttpServerResponse.jsonUnsafe(data, { status: 200 })),
      Effect.catch((message) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: 400 })),
      ),
    );
  }),
);

const skillsGetSubRoute = HttpRouter.add(
  "GET",
  "/api/skills/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const suffix = pathname.slice("/api/skills/".length);
    const parts = suffix
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));
    if (parts.length === 2 && parts[1] === "content") {
      const data = yield* Effect.promise(() => readGlobalSkillContent(config.baseDir, parts[0]!));
      if (!data) {
        return HttpServerResponse.jsonUnsafe({ error: "Skill not found." }, { status: 404 });
      }
      return HttpServerResponse.jsonUnsafe(data, { status: 200 });
    }
    return HttpServerResponse.jsonUnsafe({ error: "Not found." }, { status: 404 });
  }),
);

const skillsPostSubRoute = HttpRouter.add(
  "POST",
  "/api/skills/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const suffix = pathname.slice("/api/skills/".length);
    const parts = suffix
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));
    if (parts.length === 2 && parts[1] === "toggle") {
      const body = yield* readJsonBody(request);
      const data = yield* Effect.promise(() =>
        setGlobalSkillEnabled(config.baseDir, parts[0]!, body.enabled === true),
      );
      return HttpServerResponse.jsonUnsafe(data, { status: 200 });
    }
    return HttpServerResponse.jsonUnsafe({ error: "Not found." }, { status: 404 });
  }),
);

const skillsDeleteSubRoute = HttpRouter.add(
  "DELETE",
  "/api/skills/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const suffix = pathname.slice("/api/skills/".length);
    const parts = suffix
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));
    if (parts.length === 1 && parts[0]) {
      const data = yield* Effect.promise(() => removeStandaloneSkill(config.baseDir, parts[0]!));
      return HttpServerResponse.jsonUnsafe(data, { status: 200 });
    }
    return HttpServerResponse.jsonUnsafe({ error: "Not found." }, { status: 404 });
  }),
);

// --- Global MCP Servers Routes ---
const listMcpsRoute = HttpRouter.add(
  "GET",
  "/api/mcps",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const data = yield* Effect.promise(() => listAllGlobalMcps(config.baseDir));
    return HttpServerResponse.jsonUnsafe(data, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  }),
);

function parseStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function parseUpsertMcpBody(body: Record<string, unknown>): UpsertAppMcpInput {
  const rawTransport = body.transport ?? body.type;
  const transport: "http" | "sse" | "stdio" | undefined =
    rawTransport === "sse"
      ? "sse"
      : rawTransport === "stdio"
        ? "stdio"
        : rawTransport === "http" || rawTransport === "streamable-http"
          ? "http"
          : undefined;
  const rawAuth = body.authType;
  const authType: UpsertAppMcpInput["authType"] =
    rawAuth === "none" ||
    rawAuth === "bearer" ||
    rawAuth === "api-key" ||
    rawAuth === "env-bearer" ||
    rawAuth === "headers" ||
    rawAuth === "oauth"
      ? rawAuth
      : undefined;

  return {
    ...(typeof body.id === "string" && body.id.trim() ? { id: body.id.trim() } : {}),
    name: typeof body.name === "string" ? body.name : "",
    ...(typeof body.displayName === "string" ? { displayName: body.displayName } : {}),
    ...(typeof body.description === "string" ? { description: body.description } : {}),
    ...(transport ? { transport } : {}),
    ...(typeof body.url === "string" ? { url: body.url } : {}),
    ...(authType ? { authType } : {}),
    ...(typeof body.bearerToken === "string" ? { bearerToken: body.bearerToken } : {}),
    ...(typeof body.bearerTokenEnvVar === "string"
      ? { bearerTokenEnvVar: body.bearerTokenEnvVar }
      : {}),
    ...(typeof body.apiKeyHeader === "string" ? { apiKeyHeader: body.apiKeyHeader } : {}),
    ...(typeof body.apiKeyValue === "string" ? { apiKeyValue: body.apiKeyValue } : {}),
    ...(body.headers !== undefined ? { headers: parseStringRecord(body.headers) } : {}),
    ...(typeof body.headersHelper === "string" ? { headersHelper: body.headersHelper } : {}),
    ...(typeof body.oauthClientId === "string" ? { oauthClientId: body.oauthClientId } : {}),
    ...(Array.isArray(body.oauthScopes)
      ? { oauthScopes: body.oauthScopes.filter((s): s is string => typeof s === "string") }
      : {}),
    ...(typeof body.command === "string" ? { command: body.command } : {}),
    ...(Array.isArray(body.args)
      ? { args: body.args.filter((a): a is string => typeof a === "string") }
      : {}),
    ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
    ...(body.env !== undefined ? { env: parseStringRecord(body.env) } : {}),
    ...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
    ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
  };
}

const addMcpRoute = HttpRouter.add(
  "POST",
  "/api/mcps/add",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody(request);
    return yield* Effect.tryPromise({
      try: () => upsertAppMcpServer(config.baseDir, parseUpsertMcpBody(body)),
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(
      Effect.map((data) => HttpServerResponse.jsonUnsafe(data, { status: 200 })),
      Effect.catch((message) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: 400 })),
      ),
    );
  }),
);

const upsertMcpRoute = HttpRouter.add(
  "POST",
  "/api/mcps/upsert",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody(request);
    return yield* Effect.tryPromise({
      try: () => upsertAppMcpServer(config.baseDir, parseUpsertMcpBody(body)),
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(
      Effect.map((data) => HttpServerResponse.jsonUnsafe(data, { status: 200 })),
      Effect.catch((message) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: 400 })),
      ),
    );
  }),
);

const testMcpRoute = HttpRouter.add(
  "POST",
  "/api/mcps/test",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJsonBody(request);
    return yield* Effect.tryPromise({
      try: () => testAppMcpConnection(config.baseDir, parseUpsertMcpBody(body)),
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(
      Effect.map((data) => HttpServerResponse.jsonUnsafe(data, { status: 200 })),
      Effect.catch((message) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: 400 })),
      ),
    );
  }),
);

const migrateMcpsRoute = HttpRouter.add(
  "POST",
  "/api/mcps/migrate",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return yield* Effect.tryPromise({
      try: () => migrateAllToT3App(config.baseDir),
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(
      Effect.map((data) => HttpServerResponse.jsonUnsafe(data, { status: 200 })),
      Effect.catch((message) =>
        Effect.succeed(HttpServerResponse.jsonUnsafe({ error: message }, { status: 500 })),
      ),
    );
  }),
);

const mcpsPostSubRoute = HttpRouter.add(
  "POST",
  "/api/mcps/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const suffix = pathname.slice("/api/mcps/".length);
    const parts = suffix
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));
    if (parts.length === 2 && parts[1] === "toggle") {
      const body = yield* readJsonBody(request);
      const data = yield* Effect.promise(() =>
        setGlobalMcpEnabled(config.baseDir, parts[0]!, body.enabled === true),
      );
      return HttpServerResponse.jsonUnsafe(data, { status: 200 });
    }
    return HttpServerResponse.jsonUnsafe({ error: "Not found." }, { status: 404 });
  }),
);

const mcpsDeleteSubRoute = HttpRouter.add(
  "DELETE",
  "/api/mcps/*",
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = parseRequestUrl(request).pathname.replace(/\/+$/, "");
    const suffix = pathname.slice("/api/mcps/".length);
    const parts = suffix
      .split("/")
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));
    if (parts.length === 1 && parts[0]) {
      const data = yield* Effect.promise(() => removeCustomMcpServer(config.baseDir, parts[0]!));
      return HttpServerResponse.jsonUnsafe(data, { status: 200 });
    }
    return HttpServerResponse.jsonUnsafe({ error: "Not found." }, { status: 404 });
  }),
);

const bootstrapBuiltInPluginsLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    if (!process.env.VITEST) {
      yield* Effect.promise(() => ensureBuiltInColabCliInstalled(config.baseDir).catch(() => {}));
      yield* Effect.promise(() => ensureBuiltInGoogleFlowInstalled(config.baseDir).catch(() => {}));
      yield* Effect.promise(() =>
        ensureBuiltInMoltskinBrowserInstalled(config.baseDir).catch(() => {}),
      );
      yield* Effect.promise(() => ensureBuiltInDecepticonInstalled(config.baseDir).catch(() => {}));
    }
  }),
);

export const layer = Layer.mergeAll(
  bootstrapBuiltInPluginsLayer,
  listPluginsRoute,
  queryStoreRoute,
  installStoreRoute,
  createPluginRoute,
  migrateAllRoute,
  syncCodexRoute,
  installLocalRoute,
  pluginGetSubRoute,
  pluginPostSubRoute,
  pluginDeleteSubRoute,
  listSkillsRoute,
  createSkillRoute,
  skillsGetSubRoute,
  skillsPostSubRoute,
  skillsDeleteSubRoute,
  listMcpsRoute,
  addMcpRoute,
  upsertMcpRoute,
  testMcpRoute,
  migrateMcpsRoute,
  mcpsPostSubRoute,
  mcpsDeleteSubRoute,
);
