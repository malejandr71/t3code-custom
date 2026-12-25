// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Shared server-side app-level MCP store read synchronously by provider adapters.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export type T3AppMcpTransport = "http" | "sse" | "stdio";

export type T3AppMcpAuthType = "none" | "bearer" | "api-key" | "env-bearer" | "headers" | "oauth";

export type T3AppMcpOrigin =
  | "t3-custom"
  | "migrated-codex"
  | "migrated-claude"
  | "migrated-claude-app"
  | "migrated-plugin"
  | "migrated-gemini"
  | "migrated-opencode"
  | "migrated-kimi";

export interface T3AppMcpServerRecord {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly transport: T3AppMcpTransport;
  readonly url?: string | undefined;
  readonly authType?: T3AppMcpAuthType | undefined;
  readonly bearerToken?: string | undefined;
  readonly bearerTokenEnvVar?: string | undefined;
  readonly apiKeyHeader?: string | undefined;
  readonly apiKeyValue?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly headersHelper?: string | undefined;
  readonly oauthClientId?: string | undefined;
  readonly oauthScopes?: ReadonlyArray<string> | undefined;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Record<string, string> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly origin: T3AppMcpOrigin;
  readonly originDetail?: string | undefined;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface T3AppMcpStoreFile {
  readonly version: 1;
  readonly migratedAt?: string | undefined;
  readonly servers: ReadonlyArray<T3AppMcpServerRecord>;
}

export interface T3ResolvedAppMcpServer {
  readonly record: T3AppMcpServerRecord;
  readonly safeName: string;
  readonly transport: T3AppMcpTransport;
  readonly url?: string | undefined;
  readonly resolvedHeaders: Record<string, string>;
  readonly bearerTokenEnvVar?: string | undefined;
  readonly command?: string | undefined;
  readonly absoluteCommand?: string | undefined;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env: Record<string, string>;
  readonly timeoutMs?: number | undefined;
}

const RESERVED_MCP_NAMES = new Set([
  "t3-code",
  "t3-code-direct",
  "t3_code",
  "t3_code_direct",
  "t3code",
]);

export function getRealHomeDir(): string {
  return process.env.T3CODE_REAL_HOME || NodeOS.homedir();
}

export function resolveDefaultT3BaseDir(baseDir?: string): string {
  if (baseDir && baseDir.trim().length > 0) return baseDir;
  if (process.env.T3CODE_HOME && process.env.T3CODE_HOME.trim().length > 0) {
    return process.env.T3CODE_HOME.trim();
  }
  return NodePath.join(getRealHomeDir(), ".t3");
}

export function getAppMcpServersPath(baseDir?: string): string {
  return NodePath.join(resolveDefaultT3BaseDir(baseDir), "userdata", "app-mcp-servers.json");
}

export function sanitizeMcpServerKey(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v === "string") out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseServerRecord(raw: unknown): T3AppMcpServerRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === "string" ? r.name.trim() : "";
  if (!name) return null;
  const id =
    typeof r.id === "string" && r.id.trim()
      ? r.id.trim()
      : `app:${sanitizeMcpServerKey(name).toLowerCase()}`;
  const rawTransport = typeof r.transport === "string" ? r.transport.toLowerCase() : "";
  const url = typeof r.url === "string" && r.url.trim() ? r.url.trim() : undefined;
  const command = typeof r.command === "string" && r.command.trim() ? r.command.trim() : undefined;
  const transport: T3AppMcpTransport =
    rawTransport === "sse"
      ? "sse"
      : rawTransport === "stdio"
        ? "stdio"
        : rawTransport === "http" || rawTransport === "streamable-http"
          ? "http"
          : url
            ? "http"
            : "stdio";
  if (transport !== "stdio" && !url) return null;
  if (transport === "stdio" && !command) return null;

  const rawAuth = typeof r.authType === "string" ? r.authType : undefined;
  const authType: T3AppMcpAuthType =
    rawAuth === "bearer" ||
    rawAuth === "api-key" ||
    rawAuth === "env-bearer" ||
    rawAuth === "headers" ||
    rawAuth === "oauth" ||
    rawAuth === "none"
      ? rawAuth
      : "none";

  const rawOrigin = typeof r.origin === "string" ? r.origin : "t3-custom";
  const origin: T3AppMcpOrigin =
    rawOrigin === "migrated-codex" ||
    rawOrigin === "migrated-claude" ||
    rawOrigin === "migrated-claude-app" ||
    rawOrigin === "migrated-plugin" ||
    rawOrigin === "migrated-gemini" ||
    rawOrigin === "migrated-opencode" ||
    rawOrigin === "migrated-kimi"
      ? rawOrigin
      : "t3-custom";

  const args = Array.isArray(r.args)
    ? r.args.filter((a): a is string => typeof a === "string")
    : undefined;
  const headers = normalizeStringRecord(r.headers);
  const env = normalizeStringRecord(r.env);
  const oauthScopes = Array.isArray(r.oauthScopes)
    ? r.oauthScopes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : undefined;

  return {
    id,
    name,
    ...(typeof r.displayName === "string" && r.displayName.trim()
      ? { displayName: r.displayName.trim() }
      : {}),
    ...(typeof r.description === "string" && r.description.trim()
      ? { description: r.description.trim() }
      : {}),
    transport,
    ...(url ? { url } : {}),
    authType,
    ...(typeof r.bearerToken === "string" && r.bearerToken.trim()
      ? { bearerToken: r.bearerToken.trim() }
      : {}),
    ...(typeof r.bearerTokenEnvVar === "string" && r.bearerTokenEnvVar.trim()
      ? { bearerTokenEnvVar: r.bearerTokenEnvVar.trim() }
      : {}),
    ...(typeof r.apiKeyHeader === "string" && r.apiKeyHeader.trim()
      ? { apiKeyHeader: r.apiKeyHeader.trim() }
      : {}),
    ...(typeof r.apiKeyValue === "string" && r.apiKeyValue.trim()
      ? { apiKeyValue: r.apiKeyValue.trim() }
      : {}),
    ...(headers ? { headers } : {}),
    ...(typeof r.headersHelper === "string" && r.headersHelper.trim()
      ? { headersHelper: r.headersHelper.trim() }
      : {}),
    ...(typeof r.oauthClientId === "string" && r.oauthClientId.trim()
      ? { oauthClientId: r.oauthClientId.trim() }
      : {}),
    ...(oauthScopes && oauthScopes.length > 0 ? { oauthScopes } : {}),
    ...(command ? { command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(typeof r.cwd === "string" && r.cwd.trim() ? { cwd: r.cwd.trim() } : {}),
    ...(env ? { env } : {}),
    ...(typeof r.timeoutMs === "number" && Number.isFinite(r.timeoutMs) && r.timeoutMs > 0
      ? { timeoutMs: Math.round(r.timeoutMs) }
      : {}),
    origin,
    ...(typeof r.originDetail === "string" && r.originDetail.trim()
      ? { originDetail: r.originDetail.trim() }
      : {}),
    enabled: r.enabled !== false,
    createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date().toISOString(),
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : new Date().toISOString(),
  };
}

export function loadAppMcpStoreSync(baseDir?: string): T3AppMcpStoreFile {
  const filePath = getAppMcpServersPath(baseDir);
  try {
    if (!NodeFS.existsSync(filePath)) {
      return { version: 1, servers: [] };
    }
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const rawServers = Array.isArray(parsed.servers) ? parsed.servers : [];
    const servers: T3AppMcpServerRecord[] = [];
    for (const item of rawServers) {
      const rec = parseServerRecord(item);
      if (rec) servers.push(rec);
    }
    return {
      version: 1,
      ...(typeof parsed.migratedAt === "string" ? { migratedAt: parsed.migratedAt } : {}),
      servers,
    };
  } catch {
    return { version: 1, servers: [] };
  }
}

export async function loadAppMcpStore(baseDir?: string): Promise<T3AppMcpStoreFile> {
  const filePath = getAppMcpServersPath(baseDir);
  try {
    const raw = await NodeFSP.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const rawServers = Array.isArray(parsed.servers) ? parsed.servers : [];
    const servers: T3AppMcpServerRecord[] = [];
    for (const item of rawServers) {
      const rec = parseServerRecord(item);
      if (rec) servers.push(rec);
    }
    return {
      version: 1,
      ...(typeof parsed.migratedAt === "string" ? { migratedAt: parsed.migratedAt } : {}),
      servers,
    };
  } catch {
    return { version: 1, servers: [] };
  }
}

export async function saveAppMcpStore(
  baseDir: string | undefined,
  store: T3AppMcpStoreFile,
): Promise<void> {
  const filePath = getAppMcpServersPath(baseDir);
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, `${JSON.stringify(store, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function runHeadersHelperSync(helperCmd: string): Record<string, string> {
  try {
    const parts = helperCmd.trim().split(/\s+/).filter(Boolean);
    const bin = parts[0];
    if (!bin) return {};
    const out = NodeChildProcess.execFileSync(bin, parts.slice(1), {
      encoding: "utf8",
      timeout: 2500,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, HOME: getRealHomeDir() },
    }).trim();
    if (!out) return {};
    const parsed = JSON.parse(out);
    return normalizeStringRecord(parsed) ?? {};
  } catch {
    return {};
  }
}

function resolveExecutablePathSync(cmd: string): string | undefined {
  if (!cmd) return undefined;
  if (NodePath.isAbsolute(cmd)) {
    return NodeFS.existsSync(cmd) ? cmd : undefined;
  }
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, cmd);
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return undefined;
}

export function resolveHeadersForAppMcpSync(rec: T3AppMcpServerRecord): Record<string, string> {
  const headers: Record<string, string> = {};
  if (rec.headers) {
    Object.assign(headers, rec.headers);
  }
  const authType = rec.authType ?? "none";
  if (authType === "bearer" && rec.bearerToken) {
    headers.Authorization = rec.bearerToken.startsWith("Bearer ")
      ? rec.bearerToken
      : `Bearer ${rec.bearerToken}`;
  } else if (authType === "api-key" && rec.apiKeyValue) {
    const headerName = rec.apiKeyHeader?.trim() || "X-API-Key";
    headers[headerName] = rec.apiKeyValue;
  } else if (authType === "env-bearer" && rec.bearerTokenEnvVar) {
    const val = process.env[rec.bearerTokenEnvVar]?.trim();
    if (val) {
      headers.Authorization = val.startsWith("Bearer ") ? val : `Bearer ${val}`;
    }
  }
  if (rec.headersHelper) {
    Object.assign(headers, runHeadersHelperSync(rec.headersHelper));
  }
  return headers;
}

export interface AppMcpExcludeOptions {
  /** Names already managed by T3 settings/gateway or explicitly disabled (matched case-insensitively). */
  readonly names?: ReadonlyArray<string> | undefined;
  /** HTTP URLs already managed by T3 settings/gateway (matched after trimming trailing slashes). */
  readonly urls?: ReadonlyArray<string> | undefined;
}

function normalizeComparableMcpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  return trimmed.replace(/\/+$/, "");
}

function isExcludedAppMcp(
  srv: T3ResolvedAppMcpServer,
  exclude: AppMcpExcludeOptions | undefined,
): boolean {
  if (!exclude) return false;
  if (exclude.names && exclude.names.length > 0) {
    const srvNameLower = srv.safeName.toLowerCase();
    const rawNameLower = srv.record.name.trim().toLowerCase();
    for (const name of exclude.names) {
      const lower = name.trim().toLowerCase();
      const safe = sanitizeMcpServerKey(name).toLowerCase();
      if (lower === srvNameLower || lower === rawNameLower || safe === srvNameLower) {
        return true;
      }
    }
  }
  if (exclude.urls && exclude.urls.length > 0 && srv.url) {
    const srvUrl = normalizeComparableMcpUrl(srv.url);
    if (srvUrl) {
      for (const u of exclude.urls) {
        if (normalizeComparableMcpUrl(u) === srvUrl) return true;
      }
    }
  }
  return false;
}

export function resolveActiveAppMcpServersSync(
  baseDir?: string,
  exclude?: AppMcpExcludeOptions,
): ReadonlyArray<T3ResolvedAppMcpServer> {
  if (baseDir === undefined && process.env.VITEST) {
    return [];
  }
  const store = loadAppMcpStoreSync(baseDir);
  const resolved: T3ResolvedAppMcpServer[] = [];
  const seen = new Set<string>();

  for (const rec of store.servers) {
    if (!rec.enabled) continue;
    const safeName = sanitizeMcpServerKey(rec.name);
    if (!safeName) continue;
    const lower = safeName.toLowerCase();
    if (RESERVED_MCP_NAMES.has(lower) || seen.has(lower)) continue;
    seen.add(lower);

    if (rec.transport === "stdio") {
      if (!rec.command) continue;
      // Never spawn broken unexpanded template variables or nonexistent absolute binaries.
      if (rec.command.includes("${") || (rec.args ?? []).some((a) => a.includes("${"))) continue;
      const absoluteCommand = resolveExecutablePathSync(rec.command);
      if (!absoluteCommand) continue;
      const entry: T3ResolvedAppMcpServer = {
        record: rec,
        safeName,
        transport: "stdio",
        resolvedHeaders: {},
        command: rec.command,
        absoluteCommand,
        args: rec.args ?? [],
        ...(rec.cwd ? { cwd: rec.cwd } : {}),
        env: rec.env ?? {},
        ...(rec.timeoutMs ? { timeoutMs: rec.timeoutMs } : {}),
      };
      if (!isExcludedAppMcp(entry, exclude)) resolved.push(entry);
    } else {
      if (!rec.url || rec.url.includes("${")) continue;
      const entry: T3ResolvedAppMcpServer = {
        record: rec,
        safeName,
        transport: rec.transport,
        url: rec.url,
        resolvedHeaders: resolveHeadersForAppMcpSync(rec),
        ...(rec.bearerTokenEnvVar ? { bearerTokenEnvVar: rec.bearerTokenEnvVar } : {}),
        args: [],
        env: {},
        ...(rec.timeoutMs ? { timeoutMs: rec.timeoutMs } : {}),
      };
      if (!isExcludedAppMcp(entry, exclude)) resolved.push(entry);
    }
  }
  return resolved;
}

/** Format active T3 App MCP servers for Claude Agent SDK `mcpServers` map. */
export function buildClaudeAppMcpServers(
  baseDir?: string,
  exclude?: AppMcpExcludeOptions,
): Record<
  string,
  | {
      type: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
    }
  | {
      type: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
    }
> {
  const out: Record<
    string,
    | {
        type: "http" | "sse";
        url: string;
        headers?: Record<string, string>;
      }
    | {
        type: "stdio";
        command: string;
        args?: string[];
        env?: Record<string, string>;
      }
  > = {};
  for (const srv of resolveActiveAppMcpServersSync(baseDir, exclude)) {
    if (srv.transport === "stdio" && srv.command) {
      out[srv.safeName] = {
        type: "stdio",
        command: srv.command,
        // Always send `args`: Claude Code spreads it, and a missing array crashes the server
        // start with "Spread syntax requires ...iterable not be null or undefined".
        args: [...srv.args],
        ...(Object.keys(srv.env).length > 0 ? { env: { ...srv.env } } : {}),
      };
    } else if (srv.url) {
      out[srv.safeName] = {
        type: srv.transport === "sse" ? "sse" : "http",
        url: srv.url,
        ...(Object.keys(srv.resolvedHeaders).length > 0
          ? { headers: { ...srv.resolvedHeaders } }
          : {}),
      };
    }
  }
  return out;
}

/** Format active T3 App MCP servers as Codex `config` entries (`mcp_servers.<name>`). */
export function buildCodexAppMcpConfigEntries(
  baseDir?: string,
  exclude?: AppMcpExcludeOptions,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const srv of resolveActiveAppMcpServersSync(baseDir, exclude)) {
    const key = `mcp_servers.${srv.safeName}`;
    if (srv.transport === "stdio" && srv.command) {
      out[key] = {
        command: srv.command,
        args: [...srv.args],
        ...(Object.keys(srv.env).length > 0 ? { env: { ...srv.env } } : {}),
        ...(srv.cwd ? { cwd: srv.cwd } : {}),
        ...(srv.timeoutMs
          ? { tool_timeout_sec: Math.max(10, Math.round(srv.timeoutMs / 1000)) }
          : {}),
        enabled: true,
      };
    } else if (srv.url) {
      out[key] = {
        url: srv.url,
        ...(Object.keys(srv.resolvedHeaders).length > 0
          ? { http_headers: { ...srv.resolvedHeaders } }
          : {}),
        ...(srv.bearerTokenEnvVar && !srv.resolvedHeaders.Authorization
          ? { bearer_token_env_var: srv.bearerTokenEnvVar }
          : {}),
        ...(srv.timeoutMs
          ? { tool_timeout_sec: Math.max(10, Math.round(srv.timeoutMs / 1000)) }
          : {}),
        enabled: true,
      };
    }
  }
  return out;
}

/** Format active T3 App MCP servers for ACP `session/new` & `session/load`. */
export function buildAcpAppMcpServers(
  baseDir?: string,
  exclude?: AppMcpExcludeOptions,
): {
  readonly httpServers: ReadonlyArray<{
    readonly type: "http";
    readonly name: string;
    readonly url: string;
    readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  }>;
  readonly stdioServers: ReadonlyArray<{
    readonly type: "stdio";
    readonly name: string;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  }>;
} {
  const httpServers: Array<{
    readonly type: "http";
    readonly name: string;
    readonly url: string;
    readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  }> = [];
  const stdioServers: Array<{
    readonly type: "stdio";
    readonly name: string;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  }> = [];

  for (const srv of resolveActiveAppMcpServersSync(baseDir, exclude)) {
    if (srv.transport === "stdio") {
      const cmd = srv.absoluteCommand ?? srv.command;
      if (!cmd || !NodePath.isAbsolute(cmd)) continue;
      stdioServers.push({
        type: "stdio",
        name: srv.safeName,
        command: cmd,
        args: [...srv.args],
        env: Object.entries(srv.env).map(([name, value]) => ({ name, value })),
      });
    } else if (srv.url) {
      httpServers.push({
        type: "http",
        name: srv.safeName,
        url: srv.url,
        headers: Object.entries(srv.resolvedHeaders).map(([name, value]) => ({ name, value })),
      });
    }
  }
  return { httpServers, stdioServers };
}
