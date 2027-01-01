// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- Plain async plugin, skill and MCP registry outside any Effect runtime: reads and writes plugin files, stamps store records, and probes MCP endpoints with fetch under abort deadlines.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ensureBuiltInColabCliInstalled } from "./BuiltInColabCli.ts";
import { ensureBuiltInDecepticonInstalled } from "./BuiltInDecepticon.ts";
import { ensureBuiltInGoogleFlowInstalled } from "./BuiltInGoogleFlow.ts";
import { ensureBuiltInMoltskinBrowserInstalled } from "./BuiltInMoltskinBrowser.ts";
import {
  getAppMcpServersPath,
  loadAppMcpStore,
  resolveHeadersForAppMcpSync,
  sanitizeMcpServerKey,
  saveAppMcpStore,
  type T3AppMcpAuthType,
  type T3AppMcpOrigin,
  type T3AppMcpServerRecord,
  type T3AppMcpTransport,
} from "@t3tools/shared/appMcpServers";

export type T3PluginSource =
  | "t3-app"
  | "t3-local"
  | "t3-store"
  | "codex-bundled"
  | "codex-runtime"
  | "codex-curated"
  | "gemini-plugin"
  | "claude-plugin"
  | "claude-official"
  | "claude-app";

export interface T3PluginSkill {
  readonly name: string;
  readonly description: string;
  readonly shortDescription: string;
  readonly path: string;
  readonly relativePath: string;
}

export interface T3PluginMcpServer {
  readonly name: string;
  readonly type: "http" | "streamable-http" | "stdio" | "unknown";
  readonly url?: string | undefined;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly enabled: boolean;
}

export interface T3PluginRecord {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly shortDescription: string;
  readonly longDescription: string;
  readonly category: string;
  readonly developerName: string;
  readonly version: string;
  readonly source: T3PluginSource;
  readonly originProvider?: string | undefined;
  readonly brandColor?: string | undefined;
  readonly websiteUrl?: string | undefined;
  readonly hasIcon: boolean;
  readonly iconUrl?: string | undefined;
  readonly enabled: boolean;
  readonly installedInT3: boolean;
  readonly removable: boolean;
  readonly capabilities: ReadonlyArray<string>;
  readonly defaultPrompts: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<T3PluginSkill>;
  readonly mcpServers: ReadonlyArray<T3PluginMcpServer>;
  readonly rootPath: string;
}

export interface T3PluginsCatalogResponse {
  readonly plugins: ReadonlyArray<T3PluginRecord>;
  readonly enabledCount: number;
  readonly totalCount: number;
  readonly totalSkillsCount: number;
  readonly totalMcpCount: number;
  readonly t3PluginsDir: string;
}

export type T3GlobalSkillSource =
  | "t3-local"
  | "t3-plugin"
  | "codex"
  | "claude"
  | "claude-app"
  | "gemini"
  | "agents"
  | "projects";

export interface T3GlobalSkillRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly shortDescription: string;
  readonly source: T3GlobalSkillSource;
  readonly ownerName: string;
  readonly path: string;
  readonly enabled: boolean;
  readonly removable: boolean;
}

export interface T3GlobalSkillsResponse {
  readonly skills: ReadonlyArray<T3GlobalSkillRecord>;
  readonly totalCount: number;
  readonly enabledCount: number;
  readonly sourceCounts: Record<string, number>;
}

export type T3GlobalMcpSource =
  | "t3-app"
  | "t3-custom"
  | "t3-plugin"
  | "codex"
  | "claude"
  | "claude-app"
  | "gemini"
  | "opencode"
  | "kimi";

export interface T3GlobalMcpRecord {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly type: "http" | "streamable-http" | "sse" | "stdio" | "unknown";
  readonly url?: string | undefined;
  readonly authType?: T3AppMcpAuthType | undefined;
  readonly bearerTokenEnvVar?: string | undefined;
  readonly apiKeyHeader?: string | undefined;
  readonly headerKeys?: ReadonlyArray<string> | undefined;
  readonly headersHelper?: string | undefined;
  readonly hasSecret?: boolean | undefined;
  readonly oauthClientId?: string | undefined;
  readonly oauthScopes?: ReadonlyArray<string> | undefined;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly cwd?: string | undefined;
  readonly envKeys?: ReadonlyArray<string> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly source: T3GlobalMcpSource;
  readonly origin?: T3AppMcpOrigin | undefined;
  readonly ownerName: string;
  readonly configPath: string;
  readonly appLevel: boolean;
  readonly enabled: boolean;
  readonly removable: boolean;
}

export interface UpsertAppMcpInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly transport?: T3AppMcpTransport | undefined;
  readonly type?: "http" | "streamable-http" | "sse" | "stdio" | undefined;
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
  readonly enabled?: boolean | undefined;
}

export interface TestMcpResult {
  readonly ok: boolean;
  readonly needsAuth?: boolean | undefined;
  readonly status?: number | undefined;
  readonly latencyMs: number;
  readonly message: string;
  readonly serverInfo?: string | undefined;
}

export interface T3GlobalMcpsResponse {
  readonly mcps: ReadonlyArray<T3GlobalMcpRecord>;
  readonly totalCount: number;
  readonly enabledCount: number;
  readonly sourceCounts: Record<string, number>;
}

export interface CreatePluginInput {
  readonly displayName: string;
  readonly slug?: string | undefined;
  readonly shortDescription: string;
  readonly longDescription?: string | undefined;
  readonly category?: string | undefined;
  readonly developerName?: string | undefined;
  readonly version?: string | undefined;
  readonly brandColor?: string | undefined;
  readonly websiteUrl?: string | undefined;
  readonly defaultPrompts?: ReadonlyArray<string> | undefined;
  readonly skills?:
    | ReadonlyArray<{
        readonly name: string;
        readonly description: string;
        readonly instructions: string;
      }>
    | undefined;
  readonly mcpServer?:
    | {
        readonly name: string;
        readonly type: "http" | "streamable-http" | "stdio";
        readonly url?: string | undefined;
        readonly command?: string | undefined;
        readonly args?: ReadonlyArray<string> | undefined;
      }
    | undefined;
}

export interface CustomMcpEntry {
  readonly id: string;
  readonly name: string;
  readonly type: "http" | "streamable-http" | "stdio";
  readonly url?: string | undefined;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly enabled: boolean;
}

interface PersistedPluginsState {
  enabledById: Record<string, boolean>;
  skillEnabledById: Record<string, boolean>;
  mcpEnabledById: Record<string, boolean>;
  customMcpServers: CustomMcpEntry[];
  customPaths: string[];
  lastSyncedAt?: string;
}

interface InternalPluginEntry {
  readonly record: T3PluginRecord;
  readonly iconPath?: string | undefined;
}

const DEFAULT_DISABLED_INTERNAL_SLUGS = new Set(["codex-app-tools", "unified-computer-use"]);

const MAX_INJECTED_SKILL_BYTES = 14_000;
const MAX_TOTAL_INJECTED_BYTES = 36_000;

export function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function getRealHomeDir(): string {
  return process.env.T3CODE_REAL_HOME || NodeOS.homedir();
}

export function getT3PluginsDir(baseDir: string): string {
  return NodePath.join(baseDir, "plugins");
}

export function getT3SkillsDir(baseDir: string): string {
  return NodePath.join(baseDir, "skills");
}

function getPluginsStatePath(baseDir: string): string {
  return NodePath.join(baseDir, "userdata", "plugins-state.json");
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch {
    return false;
  }
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await NodeFSP.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseBoolRecord(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
  }
  return out;
}

async function loadState(baseDir: string): Promise<PersistedPluginsState> {
  const statePath = getPluginsStatePath(baseDir);
  const parsed = await readJsonSafe(statePath);
  if (!parsed) {
    return {
      enabledById: {},
      skillEnabledById: {},
      mcpEnabledById: {},
      customMcpServers: [],
      customPaths: [],
    };
  }
  const customPaths = Array.isArray(parsed.customPaths)
    ? parsed.customPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  const customMcpServers: CustomMcpEntry[] = [];
  if (Array.isArray(parsed.customMcpServers)) {
    for (const rawMcp of parsed.customMcpServers) {
      if (!rawMcp || typeof rawMcp !== "object") continue;
      const m = rawMcp as Record<string, unknown>;
      const name = typeof m.name === "string" ? m.name.trim() : "";
      const id = typeof m.id === "string" ? m.id.trim() : `custom:${normalizeSlug(name)}`;
      if (!name || !id) continue;
      const type =
        m.type === "streamable-http" || m.type === "stdio" || m.type === "http"
          ? m.type
          : typeof m.url === "string"
            ? "http"
            : "stdio";
      customMcpServers.push({
        id,
        name,
        type,
        ...(typeof m.url === "string" && m.url.trim() ? { url: m.url.trim() } : {}),
        ...(typeof m.command === "string" && m.command.trim() ? { command: m.command.trim() } : {}),
        ...(Array.isArray(m.args)
          ? { args: m.args.filter((a): a is string => typeof a === "string") }
          : {}),
        enabled: m.enabled !== false,
      });
    }
  }
  const lastSyncedAt = typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : undefined;
  return {
    enabledById: parseBoolRecord(parsed.enabledById),
    skillEnabledById: parseBoolRecord(parsed.skillEnabledById),
    mcpEnabledById: parseBoolRecord(parsed.mcpEnabledById),
    customMcpServers,
    customPaths,
    ...(lastSyncedAt ? { lastSyncedAt } : {}),
  };
}

async function saveState(baseDir: string, state: PersistedPluginsState): Promise<void> {
  const statePath = getPluginsStatePath(baseDir);
  await NodeFSP.mkdir(NodePath.dirname(statePath), { recursive: true });
  await NodeFSP.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function parseSkillFrontmatter(content: string): { name?: string; description?: string } {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith("---")) return {};
  const endIdx = trimmed.indexOf("\n---", 3);
  if (endIdx === -1) return {};
  const fm = trimmed.slice(3, endIdx);
  let name: string | undefined;
  let description: string | undefined;
  for (const line of fm.split(/\r?\n/)) {
    const nameMatch = /^name\s*:\s*(.+)$/.exec(line);
    if (nameMatch?.[1]) {
      name = nameMatch[1].trim().replace(/^["']|["']$/g, "");
      continue;
    }
    const descMatch = /^description\s*:\s*(.+)$/.exec(line);
    if (descMatch?.[1]) {
      const val = descMatch[1].trim().replace(/^["']|["']$/g, "");
      if (val !== "|" && val !== ">") {
        description = val;
      }
    }
  }
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  };
}

async function findSkillFiles(rootDir: string, maxDepth = 4): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string, depth: number) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isDirectory() && entry.name.startsWith(".")) continue;
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name === "SKILL.md") {
        results.push(full);
      }
    }
  }
  await walk(rootDir, 0);
  results.sort();
  return results;
}

async function findMarkdownInstructionFiles(
  rootDir: string,
  subDir: "commands" | "agents",
): Promise<string[]> {
  const targetDir = NodePath.join(rootDir, subDir);
  if (!(await pathExists(targetDir))) return [];
  const results: string[] = [];
  async function walk(dir: string, depth: number) {
    if (depth > 2) return;
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (
        entry.isFile() &&
        entry.name.toLowerCase().endsWith(".md") &&
        entry.name.toLowerCase() !== "readme.md"
      ) {
        results.push(full);
      }
    }
  }
  await walk(targetDir, 0);
  results.sort();
  return results;
}

function extractFirstParagraph(content: string): string | undefined {
  const stripped = content.trimStart().startsWith("---")
    ? content.slice(Math.max(0, content.indexOf("\n---", 3) + 4))
    : content;
  for (const rawLine of stripped.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("```") || line.startsWith("---")) continue;
    return line
      .replace(/[*_`[\]]/g, "")
      .trim()
      .slice(0, 180);
  }
  return undefined;
}

async function resolvePluginRootDir(dir: string): Promise<string | null> {
  if (
    (await pathExists(NodePath.join(dir, ".codex-plugin", "plugin.json"))) ||
    (await pathExists(NodePath.join(dir, ".gemini-plugin", "plugin.json"))) ||
    (await pathExists(NodePath.join(dir, ".antigravity-plugin", "plugin.json"))) ||
    (await pathExists(NodePath.join(dir, ".claude-plugin", "plugin.json"))) ||
    (await pathExists(NodePath.join(dir, "plugin.json"))) ||
    (await pathExists(NodePath.join(dir, "skills"))) ||
    (await pathExists(NodePath.join(dir, "commands"))) ||
    (await pathExists(NodePath.join(dir, "agents"))) ||
    (await pathExists(NodePath.join(dir, ".mcp.json"))) ||
    (await pathExists(NodePath.join(dir, "mcp.json")))
  ) {
    return dir;
  }
  let entries;
  try {
    entries = await NodeFSP.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const subdirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort()
    .reverse();
  for (const sub of subdirs) {
    const candidate = NodePath.join(dir, sub);
    if (
      (await pathExists(NodePath.join(candidate, ".codex-plugin", "plugin.json"))) ||
      (await pathExists(NodePath.join(candidate, ".claude-plugin", "plugin.json"))) ||
      (await pathExists(NodePath.join(candidate, "plugin.json"))) ||
      (await pathExists(NodePath.join(candidate, "skills"))) ||
      (await pathExists(NodePath.join(candidate, "commands"))) ||
      (await pathExists(NodePath.join(candidate, "agents"))) ||
      (await pathExists(NodePath.join(candidate, ".mcp.json"))) ||
      (await pathExists(NodePath.join(candidate, "mcp.json")))
    ) {
      return candidate;
    }
  }
  return null;
}

async function findMcpJsonFiles(rootDir: string, maxDepth = 3): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string, depth: number) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isDirectory() && entry.name.startsWith(".")) continue;
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && (entry.name === ".mcp.json" || entry.name === "mcp.json")) {
        results.push(full);
      }
    }
  }
  await walk(rootDir, 0);
  return results;
}

function expandPluginVars(value: string, pluginRoot: string): string {
  return value
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, pluginRoot)
    .replace(/\$\{PLUGIN_ROOT\}/g, pluginRoot);
}

async function parseMcpServers(
  pluginRoot: string,
  manifestMcpRef?: unknown,
): Promise<T3PluginMcpServer[]> {
  const candidates: string[] = [];
  if (typeof manifestMcpRef === "string" && manifestMcpRef.trim().length > 0) {
    candidates.push(NodePath.resolve(pluginRoot, manifestMcpRef));
  }
  candidates.push(NodePath.join(pluginRoot, ".mcp.json"));
  candidates.push(NodePath.join(pluginRoot, "mcp.json"));
  candidates.push(...(await findMcpJsonFiles(pluginRoot, 3)));

  const seen = new Set<string>();
  const seenNames = new Set<string>();
  const servers: T3PluginMcpServer[] = [];

  for (const candidate of candidates) {
    const resolved = NodePath.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const json = await readJsonSafe(resolved);
    if (!json) continue;
    const map =
      json.mcpServers && typeof json.mcpServers === "object"
        ? (json.mcpServers as Record<string, unknown>)
        : json;
    for (const [name, rawDef] of Object.entries(map)) {
      if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
      const def = rawDef as Record<string, unknown>;
      const rawType = typeof def.type === "string" ? def.type.toLowerCase() : "";
      const rawUrl =
        typeof def.url === "string"
          ? def.url.trim()
          : typeof def.httpUrl === "string"
            ? def.httpUrl.trim()
            : undefined;
      const url =
        rawUrl && rawUrl.length > 0
          ? expandPluginVars(rawUrl, pluginRoot)
          : rawUrl === "" && (rawType === "http" || rawType === "streamable-http")
            ? `claude-connector://${normalizeSlug(name)}`
            : undefined;
      const command =
        typeof def.command === "string" && def.command.trim().length > 0
          ? expandPluginVars(def.command.trim(), pluginRoot)
          : undefined;
      if (!url && !command) continue;
      if (seenNames.has(name.toLowerCase())) continue;
      seenNames.add(name.toLowerCase());
      const args = Array.isArray(def.args)
        ? def.args
            .filter((a): a is string => typeof a === "string")
            .map((a) => expandPluginVars(a, pluginRoot))
        : undefined;
      const type: T3PluginMcpServer["type"] =
        rawType === "streamable-http"
          ? "streamable-http"
          : rawType === "http" || url
            ? "http"
            : rawType === "stdio" || command
              ? "stdio"
              : "unknown";
      servers.push({
        name,
        type,
        ...(url ? { url } : {}),
        ...(command ? { command } : {}),
        ...(args ? { args } : {}),
        enabled: def.enabled !== false,
      });
    }
  }
  return servers;
}

async function loadPluginFromDirectory(input: {
  readonly dirPath: string;
  readonly fallbackSlug: string;
  readonly source: T3PluginSource;
  readonly installedInT3: boolean;
  readonly state: PersistedPluginsState;
}): Promise<InternalPluginEntry | null> {
  const rootPath = await resolvePluginRootDir(input.dirPath);
  if (!rootPath) return null;

  const manifest =
    (await readJsonSafe(NodePath.join(rootPath, ".codex-plugin", "plugin.json"))) ??
    (await readJsonSafe(NodePath.join(rootPath, ".gemini-plugin", "plugin.json"))) ??
    (await readJsonSafe(NodePath.join(rootPath, ".antigravity-plugin", "plugin.json"))) ??
    (await readJsonSafe(NodePath.join(rootPath, ".claude-plugin", "plugin.json"))) ??
    (await readJsonSafe(NodePath.join(rootPath, "plugin.json"))) ??
    {};

  const extensions =
    manifest.extensions && typeof manifest.extensions === "object"
      ? (manifest.extensions as Record<string, unknown>)
      : undefined;
  const openAiExt =
    extensions?.["com.openai"] && typeof extensions["com.openai"] === "object"
      ? (extensions["com.openai"] as Record<string, unknown>)
      : undefined;
  const iface =
    (manifest.interface && typeof manifest.interface === "object"
      ? (manifest.interface as Record<string, unknown>)
      : undefined) ??
    (openAiExt?.interface && typeof openAiExt.interface === "object"
      ? (openAiExt.interface as Record<string, unknown>)
      : undefined) ??
    {};

  const rawName = typeof manifest.name === "string" ? manifest.name : input.fallbackSlug;
  const displayName =
    (typeof iface.displayName === "string" && iface.displayName.trim()) ||
    (typeof manifest.displayName === "string" && manifest.displayName.trim()) ||
    rawName
      .replace(/^app-[0-9a-f]+$/i, input.fallbackSlug)
      .split(/[-_]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");

  const slug =
    rawName.startsWith("app-") && typeof iface.displayName === "string" && iface.displayName.trim()
      ? normalizeSlug(iface.displayName)
      : normalizeSlug(rawName || input.fallbackSlug);
  const id = slug || normalizeSlug(input.fallbackSlug);

  const shortDescription =
    (typeof iface.shortDescription === "string" && iface.shortDescription.trim()) ||
    (typeof manifest.description === "string" && manifest.description.trim().slice(0, 140)) ||
    "Plugin";

  const longDescription =
    (typeof iface.longDescription === "string" && iface.longDescription.trim()) ||
    (typeof manifest.description === "string" && manifest.description.trim()) ||
    shortDescription;

  const category =
    (typeof iface.category === "string" && iface.category.trim()) ||
    (typeof manifest.category === "string" && manifest.category.trim()) ||
    (input.source === "gemini-plugin"
      ? "Antigravity / Gemini"
      : input.source === "claude-official"
        ? "Claude Official"
        : input.source === "claude-app"
          ? "Claude App"
          : input.source === "claude-plugin"
            ? "Claude Code"
            : "Productivity");

  const authorObj =
    manifest.author && typeof manifest.author === "object"
      ? (manifest.author as Record<string, unknown>)
      : undefined;
  const developerName =
    (typeof iface.developerName === "string" && iface.developerName.trim()) ||
    (typeof authorObj?.name === "string" && authorObj.name.trim()) ||
    (typeof manifest.author === "string" && manifest.author.trim()) ||
    (input.source === "gemini-plugin"
      ? "Antigravity / Gemini"
      : input.source === "claude-official"
        ? "Anthropic / Claude"
        : input.source === "claude-app"
          ? "Claude Desktop App"
          : input.source === "claude-plugin"
            ? "Claude Code"
            : "OpenAI / Codex");

  const version = (typeof manifest.version === "string" && manifest.version.trim()) || "1.0.0";

  const brandColor =
    typeof iface.brandColor === "string" && iface.brandColor.trim()
      ? iface.brandColor.trim()
      : input.source === "claude-official" ||
          input.source === "claude-app" ||
          input.source === "claude-plugin"
        ? "#d97757"
        : undefined;

  const websiteUrl =
    (typeof iface.websiteURL === "string" && iface.websiteURL.trim()) ||
    (typeof manifest.homepage === "string" && manifest.homepage.trim()) ||
    undefined;

  const capabilities = Array.isArray(iface.capabilities)
    ? iface.capabilities.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    : [];

  const defaultPrompts = Array.isArray(iface.defaultPrompt)
    ? iface.defaultPrompt.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : typeof iface.defaultPrompt === "string" && iface.defaultPrompt.trim().length > 0
      ? [iface.defaultPrompt.trim()]
      : [];

  let iconPath: string | undefined;
  const iconCandidates = [
    iface.composerIcon,
    iface.logo,
    "./.claude-plugin/icon.png",
    "./.claude-plugin/icon.svg",
    "./.claude-plugin/logo.png",
    "./.claude-plugin/logo.svg",
    "./assets/icon.png",
    "./assets/logo.png",
    "./assets/composer-icon.png",
    "./assets/icon.svg",
    "./assets/logo.svg",
    "./icon.png",
    "./logo.svg",
  ];
  for (const rel of iconCandidates) {
    if (typeof rel !== "string" || !rel.trim() || /^https?:\/\//i.test(rel)) continue;
    const resolved = NodePath.resolve(rootPath, rel);
    if (resolved.startsWith(rootPath) && (await pathExists(resolved))) {
      iconPath = resolved;
      break;
    }
  }
  const remoteIconUrl =
    typeof iface.remoteIconUrl === "string" && /^https?:\/\//i.test(iface.remoteIconUrl)
      ? iface.remoteIconUrl.trim()
      : undefined;

  const skillFiles = await findSkillFiles(rootPath);
  const skills: T3PluginSkill[] = [];
  const seenSkillNames = new Set<string>();
  for (const skillFile of skillFiles) {
    let raw = "";
    try {
      raw = await NodeFSP.readFile(skillFile, "utf8");
    } catch {
      continue;
    }
    const fm = parseSkillFrontmatter(raw);
    const parentName = NodePath.basename(NodePath.dirname(skillFile));
    const skillName = fm.name || parentName;
    const key = skillName.toLowerCase();
    if (seenSkillNames.has(key)) continue;
    seenSkillNames.add(key);
    const desc = fm.description || extractFirstParagraph(raw) || shortDescription;
    skills.push({
      name: skillName,
      description: desc,
      shortDescription: desc.length > 140 ? `${desc.slice(0, 137)}...` : desc,
      path: skillFile,
      relativePath: NodePath.relative(rootPath, skillFile),
    });
  }

  // Also load Claude-style commands/*.md and agents/*.md as skills
  for (const kind of ["commands", "agents"] as const) {
    const mdFiles = await findMarkdownInstructionFiles(rootPath, kind);
    for (const mdFile of mdFiles) {
      let raw = "";
      try {
        raw = await NodeFSP.readFile(mdFile, "utf8");
      } catch {
        continue;
      }
      const fm = parseSkillFrontmatter(raw);
      const baseName = NodePath.basename(mdFile, NodePath.extname(mdFile));
      const skillName = fm.name || baseName;
      const key = skillName.toLowerCase();
      if (seenSkillNames.has(key)) continue;
      seenSkillNames.add(key);
      const desc = fm.description || extractFirstParagraph(raw) || shortDescription;
      skills.push({
        name: skillName,
        description: desc,
        shortDescription: desc.length > 140 ? `${desc.slice(0, 137)}...` : desc,
        path: mdFile,
        relativePath: NodePath.relative(rootPath, mdFile),
      });
    }
  }

  const mcpServers = await parseMcpServers(rootPath, manifest.mcpServers);

  const defaultEnabled = !DEFAULT_DISABLED_INTERNAL_SLUGS.has(id);
  const enabled =
    typeof input.state.enabledById[id] === "boolean"
      ? input.state.enabledById[id]!
      : defaultEnabled;

  const originMeta = await readJsonSafe(NodePath.join(rootPath, ".t3-app-origin.json"));
  const originProvider =
    typeof originMeta?.originProvider === "string" && originMeta.originProvider.trim()
      ? originMeta.originProvider.trim()
      : undefined;

  const hasIcon = iconPath !== undefined || remoteIconUrl !== undefined;
  const iconUrl = iconPath ? `/api/plugins/${encodeURIComponent(id)}/icon` : remoteIconUrl;

  return {
    iconPath,
    record: {
      id,
      slug: id,
      displayName,
      shortDescription,
      longDescription,
      category,
      developerName,
      version,
      source: input.source,
      ...(originProvider ? { originProvider } : {}),
      ...(brandColor ? { brandColor } : {}),
      ...(websiteUrl ? { websiteUrl } : {}),
      hasIcon,
      ...(iconUrl ? { iconUrl } : {}),
      enabled,
      installedInT3: input.installedInT3,
      removable:
        input.source === "t3-app" || input.source === "t3-local" || input.source === "t3-store",
      capabilities,
      defaultPrompts,
      skills,
      mcpServers,
      rootPath,
    },
  };
}

function codexPluginSourceDirs(): ReadonlyArray<{
  readonly dir: string;
  readonly source: T3PluginSource;
  readonly groupDirName: string;
}> {
  const home = getRealHomeDir();
  return [
    {
      dir: NodePath.join(home, ".codex", "plugins", "cache", "openai-curated-remote"),
      source: "codex-curated",
      groupDirName: "codex-curated",
    },
    {
      dir: NodePath.join(
        home,
        ".cache",
        "codex-runtimes",
        "codex-primary-runtime",
        "plugins",
        "openai-primary-runtime",
        "plugins",
      ),
      source: "codex-runtime",
      groupDirName: "codex-runtime",
    },
    {
      dir: "/usr/lib/chatgpt/resources/plugins/openai-bundled/plugins",
      source: "codex-bundled",
      groupDirName: "codex-bundled",
    },
    {
      dir: NodePath.join(home, ".codex", "plugins", "cache", "openai-bundled"),
      source: "codex-bundled",
      groupDirName: "codex-bundled",
    },
  ];
}

interface ClaudePluginCandidate {
  readonly dirPath: string;
  readonly fallbackSlug: string;
  readonly source: T3PluginSource;
  readonly groupDirName: string;
}

async function discoverClaudePluginCandidates(): Promise<ClaudePluginCandidate[]> {
  const home = getRealHomeDir();
  const candidates: ClaudePluginCandidate[] = [];

  // A. Claude Code Official Marketplace plugins (installed & uninstalled: plugins/ + external_plugins/)
  const mpRoot = NodePath.join(home, ".claude", "plugins", "marketplaces");
  if (await pathExists(mpRoot)) {
    const marketplaces = await NodeFSP.readdir(mpRoot, { withFileTypes: true }).catch(() => []);
    for (const mp of marketplaces) {
      if (!mp.isDirectory() || mp.name.startsWith(".")) continue;
      for (const bucket of ["plugins", "external_plugins"]) {
        const bucketDir = NodePath.join(mpRoot, mp.name, bucket);
        if (!(await pathExists(bucketDir))) continue;
        const plugs = await NodeFSP.readdir(bucketDir, { withFileTypes: true }).catch(() => []);
        for (const pl of plugs) {
          if (!pl.isDirectory() || pl.name.startsWith(".")) continue;
          candidates.push({
            dirPath: NodePath.join(bucketDir, pl.name),
            fallbackSlug: pl.name,
            source: "claude-official",
            groupDirName: "claude-official",
          });
        }
      }
    }
  }

  // B. Claude Code installed plugin cache (~/.claude/plugins/cache/<mp>/<plugin>)
  const claudeCacheDir = NodePath.join(home, ".claude", "plugins", "cache");
  if (await pathExists(claudeCacheDir)) {
    const marketplaces = await NodeFSP.readdir(claudeCacheDir, { withFileTypes: true }).catch(
      () => [],
    );
    for (const mp of marketplaces) {
      if (!mp.isDirectory() || mp.name.startsWith(".")) continue;
      const mpDir = NodePath.join(claudeCacheDir, mp.name);
      const plugs = await NodeFSP.readdir(mpDir, { withFileTypes: true }).catch(() => []);
      for (const pl of plugs) {
        if (!pl.isDirectory() || pl.name.startsWith(".")) continue;
        candidates.push({
          dirPath: NodePath.join(mpDir, pl.name),
          fallbackSlug: pl.name,
          source: "claude-plugin",
          groupDirName: "claude-code",
        });
      }
    }
  }

  // C. Plugin-structured directories inside ~/.claude/skills (e.g. paradev, superset)
  const claudeSkillsDir = NodePath.join(home, ".claude", "skills");
  if (await pathExists(claudeSkillsDir)) {
    const entries = await NodeFSP.readdir(claudeSkillsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "synced") continue;
      const full = NodePath.join(claudeSkillsDir, entry.name);
      if (
        (await pathExists(NodePath.join(full, ".claude-plugin", "plugin.json"))) ||
        (await pathExists(NodePath.join(full, "plugin.json")))
      ) {
        candidates.push({
          dirPath: full,
          fallbackSlug: entry.name,
          source: "claude-plugin",
          groupDirName: "claude-code",
        });
      }
    }
  }

  // D. Claude Desktop App RPM plugins + built-in skills-plugin
  const lamDir = NodePath.join(home, ".config", "Claude", "local-agent-mode-sessions");
  if (await pathExists(lamDir)) {
    const walkLam = async (dir: string, depth: number) => {
      if (depth > 4) return;
      const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith("local_")) {
          continue;
        }
        const full = NodePath.join(dir, entry.name);
        if (entry.name === "rpm") {
          const rpmPlugs = await NodeFSP.readdir(full, { withFileTypes: true }).catch(() => []);
          for (const rp of rpmPlugs) {
            if (!rp.isDirectory() || rp.name.startsWith(".")) continue;
            candidates.push({
              dirPath: NodePath.join(full, rp.name),
              fallbackSlug: rp.name,
              source: "claude-app",
              groupDirName: "claude-app",
            });
          }
          continue;
        }
        if (
          (await pathExists(NodePath.join(full, ".claude-plugin", "plugin.json"))) &&
          full.includes(`${NodePath.sep}skills-plugin${NodePath.sep}`)
        ) {
          candidates.push({
            dirPath: full,
            fallbackSlug: "anthropic-skills",
            source: "claude-app",
            groupDirName: "claude-app",
          });
          continue;
        }
        await walkLam(full, depth + 1);
      }
    };
    await walkLam(lamDir, 0);
  }

  // E. Claude synced account plugins (~/.claude/plugins/synced/<bucket>/<plugin>)
  const syncedPlugsDir = NodePath.join(home, ".claude", "plugins", "synced");
  if (await pathExists(syncedPlugsDir)) {
    const buckets = await NodeFSP.readdir(syncedPlugsDir, { withFileTypes: true }).catch(() => []);
    for (const bucket of buckets) {
      if (!bucket.isDirectory() || bucket.name.startsWith(".")) continue;
      const bDir = NodePath.join(syncedPlugsDir, bucket.name);
      const plugs = await NodeFSP.readdir(bDir, { withFileTypes: true }).catch(() => []);
      for (const pl of plugs) {
        if (!pl.isDirectory() || pl.name.startsWith(".")) continue;
        const full = NodePath.join(bDir, pl.name);
        if (
          (await pathExists(NodePath.join(full, ".claude-plugin", "plugin.json"))) ||
          (await pathExists(NodePath.join(full, "plugin.json")))
        ) {
          candidates.push({
            dirPath: full,
            fallbackSlug: pl.name,
            source: "claude-app",
            groupDirName: "claude-app",
          });
        }
      }
    }
  }

  return candidates;
}

async function scanAllPluginEntries(baseDir: string): Promise<InternalPluginEntry[]> {
  if (!process.env.VITEST) {
    await ensureBuiltInColabCliInstalled(baseDir).catch(() => {});
    await ensureBuiltInGoogleFlowInstalled(baseDir).catch(() => {});
    await ensureBuiltInMoltskinBrowserInstalled(baseDir).catch(() => {});
    await ensureBuiltInDecepticonInstalled(baseDir).catch(() => {});
  }
  const state = await loadState(baseDir);
  const byId = new Map<string, InternalPluginEntry>();

  const register = (entry: InternalPluginEntry | null) => {
    if (!entry) return;
    const existing = byId.get(entry.record.id);
    if (!existing) {
      byId.set(entry.record.id, entry);
      return;
    }
    const existingScore =
      (existing.record.source === "t3-app" ? 12 : 0) +
      (existing.record.installedInT3 ? 4 : 0) +
      (existing.record.hasIcon ? 2 : 0) +
      existing.record.mcpServers.length * 2 +
      existing.record.skills.length;
    const nextScore =
      (entry.record.source === "t3-app" ? 12 : 0) +
      (entry.record.installedInT3 ? 4 : 0) +
      (entry.record.hasIcon ? 2 : 0) +
      entry.record.mcpServers.length * 2 +
      entry.record.skills.length;
    if (nextScore > existingScore) {
      byId.set(entry.record.id, entry);
    }
  };

  // 1. T3 Code's own plugins directory (~/.t3/plugins)
  const t3PluginsDir = getT3PluginsDir(baseDir);
  if (await pathExists(t3PluginsDir)) {
    const topEntries = await NodeFSP.readdir(t3PluginsDir, { withFileTypes: true }).catch(() => []);
    for (const top of topEntries) {
      if (!top.isDirectory() || top.name.startsWith(".")) continue;
      const topPath = NodePath.join(t3PluginsDir, top.name);
      const sourceForGroup: T3PluginSource =
        top.name === "app"
          ? "t3-app"
          : top.name === "codex-bundled"
            ? "codex-bundled"
            : top.name === "codex-runtime"
              ? "codex-runtime"
              : top.name === "codex-curated"
                ? "codex-curated"
                : top.name === "claude-official"
                  ? "claude-official"
                  : top.name === "claude-code"
                    ? "claude-plugin"
                    : top.name === "claude-app"
                      ? "claude-app"
                      : top.name === "store"
                        ? "t3-store"
                        : "t3-local";

      const isDirectPlugin =
        (await pathExists(NodePath.join(topPath, ".codex-plugin", "plugin.json"))) ||
        (await pathExists(NodePath.join(topPath, ".claude-plugin", "plugin.json"))) ||
        (await pathExists(NodePath.join(topPath, "plugin.json")));
      if (isDirectPlugin) {
        register(
          await loadPluginFromDirectory({
            dirPath: topPath,
            fallbackSlug: top.name,
            source: "t3-local",
            installedInT3: true,
            state,
          }),
        );
      } else {
        const children = await NodeFSP.readdir(topPath, { withFileTypes: true }).catch(() => []);
        for (const child of children) {
          if (!child.isDirectory() || child.name.startsWith(".")) continue;
          register(
            await loadPluginFromDirectory({
              dirPath: NodePath.join(topPath, child.name),
              fallbackSlug: child.name,
              source: sourceForGroup,
              installedInT3: true,
              state,
            }),
          );
        }
      }
    }
  }

  // 2. Live discovery from Codex & ChatGPT directories
  for (const src of codexPluginSourceDirs()) {
    if (!(await pathExists(src.dir))) continue;
    const entries = await NodeFSP.readdir(src.dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      register(
        await loadPluginFromDirectory({
          dirPath: NodePath.join(src.dir, entry.name),
          fallbackSlug: entry.name,
          source: src.source,
          installedInT3: false,
          state,
        }),
      );
    }
  }

  // 3. Live discovery from ~/.gemini/config/plugins
  const home = getRealHomeDir();
  const geminiPluginsDir = NodePath.join(home, ".gemini", "config", "plugins");
  if (await pathExists(geminiPluginsDir)) {
    const entries = await NodeFSP.readdir(geminiPluginsDir, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      register(
        await loadPluginFromDirectory({
          dirPath: NodePath.join(geminiPluginsDir, entry.name),
          fallbackSlug: entry.name,
          source: "gemini-plugin",
          installedInT3: false,
          state,
        }),
      );
    }
  }

  // 4. Live discovery from Claude Code (installed + official marketplace) & Claude Desktop App
  for (const candidate of await discoverClaudePluginCandidates()) {
    register(
      await loadPluginFromDirectory({
        dirPath: candidate.dirPath,
        fallbackSlug: candidate.fallbackSlug,
        source: candidate.source,
        installedInT3: false,
        state,
      }),
    );
  }

  // 5. Extra custom paths
  for (const customPath of state.customPaths) {
    if (!(await pathExists(customPath))) continue;
    register(
      await loadPluginFromDirectory({
        dirPath: customPath,
        fallbackSlug: NodePath.basename(customPath),
        source: "t3-local",
        installedInT3: true,
        state,
      }),
    );
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.record.enabled !== b.record.enabled) return a.record.enabled ? -1 : 1;
    return a.record.displayName.localeCompare(b.record.displayName);
  });
}

export async function listPluginsCatalog(baseDir: string): Promise<T3PluginsCatalogResponse> {
  const entries = await scanAllPluginEntries(baseDir);
  const plugins = entries.map((e) => e.record);
  const enabledCount = plugins.filter((p) => p.enabled).length;
  const totalSkillsCount = plugins.reduce((sum, p) => sum + p.skills.length, 0);
  const totalMcpCount = plugins.reduce((sum, p) => sum + p.mcpServers.length, 0);
  return {
    plugins,
    enabledCount,
    totalCount: plugins.length,
    totalSkillsCount,
    totalMcpCount,
    t3PluginsDir: getT3PluginsDir(baseDir),
  };
}

export async function getInstalledPluginSlugs(baseDir: string): Promise<Set<string>> {
  const entries = await scanAllPluginEntries(baseDir);
  return new Set(entries.map((e) => e.record.slug));
}

export interface T3MigrationResult {
  readonly migratedPluginsCount: number;
  readonly totalAppPluginsCount: number;
  readonly migratedMcpsCount: number;
  readonly totalAppMcpsCount: number;
  readonly syncedCount: number;
  readonly catalog: T3PluginsCatalogResponse;
  readonly mcps: T3GlobalMcpsResponse;
}

export async function setPluginEnabled(
  baseDir: string,
  pluginId: string,
  enabled: boolean,
): Promise<T3PluginsCatalogResponse> {
  const state = await loadState(baseDir);
  state.enabledById[pluginId] = enabled;
  await saveState(baseDir, state);
  return listPluginsCatalog(baseDir);
}

function originLabelForPluginSource(source: T3PluginSource): string {
  switch (source) {
    case "codex-bundled":
      return "Codex";
    case "codex-runtime":
      return "Codex Runtime";
    case "codex-curated":
      return "Codex Curated";
    case "claude-plugin":
      return "Claude Code";
    case "claude-official":
      return "Claude Official";
    case "claude-app":
      return "Claude App";
    case "gemini-plugin":
      return "Gemini / AGY";
    case "t3-store":
      return "T3 Store";
    case "t3-local":
      return "T3 Local";
    case "t3-app":
      return "T3 App";
  }
}

export async function migrateAllToT3App(baseDir: string): Promise<T3MigrationResult> {
  const t3PluginsDir = getT3PluginsDir(baseDir);
  const appPluginsDir = NodePath.join(t3PluginsDir, "app");
  await NodeFSP.mkdir(appPluginsDir, { recursive: true });
  const state = await loadState(baseDir);
  const home = getRealHomeDir();
  const now = new Date().toISOString();

  let migratedPluginsCount = 0;

  const copyFilter = (srcPath: string): boolean => {
    const base = NodePath.basename(srcPath);
    return (
      base !== ".git" &&
      base !== ".in_use" &&
      base !== ".aside" &&
      base !== ".staging" &&
      base !== ".trash" &&
      base !== "node_modules"
    );
  };

  const promotePluginDir = async (
    dirPath: string,
    fallbackSlug: string,
    source: T3PluginSource,
  ): Promise<void> => {
    const resolvedRoot = await resolvePluginRootDir(dirPath);
    if (!resolvedRoot) return;
    const parsed = await loadPluginFromDirectory({
      dirPath: resolvedRoot,
      fallbackSlug,
      source,
      installedInT3: true,
      state,
    });
    if (!parsed) return;
    const destDir = NodePath.join(appPluginsDir, parsed.record.id);
    const originMetaPath = NodePath.join(destDir, ".t3-app-origin.json");
    if (await pathExists(originMetaPath)) {
      return;
    }
    if (!(await pathExists(destDir))) {
      await NodeFSP.cp(resolvedRoot, destDir, {
        recursive: true,
        force: true,
        dereference: false,
        errorOnExist: false,
        filter: copyFilter,
      });
    }
    await NodeFSP.writeFile(
      originMetaPath,
      `${JSON.stringify(
        {
          originProvider: originLabelForPluginSource(source),
          originalSource: source,
          originalPath: resolvedRoot,
          migratedAt: now,
        },
        null,
        2,
      )}\n`,
      "utf8",
    ).catch(() => undefined);
    migratedPluginsCount += 1;
  };

  // 1. Promote ALL Codex & ChatGPT plugins into ~/.t3/plugins/app/<id>
  for (const src of codexPluginSourceDirs()) {
    if (!(await pathExists(src.dir))) continue;
    const entries = await NodeFSP.readdir(src.dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      await promotePluginDir(NodePath.join(src.dir, entry.name), entry.name, src.source);
    }
  }

  // 2. Promote ALL Claude Code, Claude Official & Claude Desktop App plugins
  for (const candidate of await discoverClaudePluginCandidates()) {
    await promotePluginDir(candidate.dirPath, candidate.fallbackSlug, candidate.source);
  }

  // 3. Promote ALL Gemini / Antigravity plugins
  const geminiPluginsDir = NodePath.join(home, ".gemini", "config", "plugins");
  if (await pathExists(geminiPluginsDir)) {
    const entries = await NodeFSP.readdir(geminiPluginsDir, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      await promotePluginDir(
        NodePath.join(geminiPluginsDir, entry.name),
        entry.name,
        "gemini-plugin",
      );
    }
  }

  // 4. Promote any previously synced provider-bucket folders inside ~/.t3/plugins/*
  const legacyBuckets: ReadonlyArray<{ readonly dir: string; readonly source: T3PluginSource }> = [
    { dir: "codex-bundled", source: "codex-bundled" },
    { dir: "codex-runtime", source: "codex-runtime" },
    { dir: "codex-curated", source: "codex-curated" },
    { dir: "claude-code", source: "claude-plugin" },
    { dir: "claude-official", source: "claude-official" },
    { dir: "claude-app", source: "claude-app" },
  ];
  for (const bucket of legacyBuckets) {
    const bucketDir = NodePath.join(t3PluginsDir, bucket.dir);
    if (!(await pathExists(bucketDir))) continue;
    const entries = await NodeFSP.readdir(bucketDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      await promotePluginDir(NodePath.join(bucketDir, entry.name), entry.name, bucket.source);
    }
  }

  // 5. Promote ALL MCP Servers from every provider into ~/.t3/userdata/app-mcp-servers.json
  const appStore = await loadAppMcpStore(baseDir);
  const servers: T3AppMcpServerRecord[] = [...appStore.servers];
  const seenKeys = new Set<string>(
    servers.map((s) => sanitizeMcpServerKey(s.name).toLowerCase()).filter(Boolean),
  );
  const RESERVED_NAMES = new Set(["t3-code", "t3-code-direct", "t3_code", "t3_code_direct"]);
  let migratedMcpsCount = 0;

  const promoteMcpCandidate = (
    rec: Omit<T3AppMcpServerRecord, "id" | "createdAt" | "updatedAt">,
  ): void => {
    const key = sanitizeMcpServerKey(rec.name).toLowerCase();
    if (!key || RESERVED_NAMES.has(key) || seenKeys.has(key)) return;
    if (rec.transport !== "stdio") {
      if (!rec.url || !/^https?:\/\//i.test(rec.url) || rec.url.includes("${")) return;
    }
    if (rec.transport === "stdio" && !rec.command) return;
    seenKeys.add(key);
    servers.push({
      ...rec,
      id: `app:${key}`,
      createdAt: now,
      updatedAt: now,
    });
    migratedMcpsCount += 1;
  };

  // 5a. Existing T3 legacy custom MCPs
  for (const custom of state.customMcpServers) {
    const transport: T3AppMcpTransport = custom.type === "stdio" ? "stdio" : "http";
    promoteMcpCandidate({
      name: custom.name,
      transport,
      ...(custom.url ? { url: custom.url } : {}),
      ...(custom.command ? { command: custom.command } : {}),
      ...(custom.args ? { args: custom.args } : {}),
      authType: "none",
      origin: "t3-custom",
      originDetail: "T3 Custom",
      enabled:
        typeof state.mcpEnabledById[custom.id] === "boolean"
          ? state.mcpEnabledById[custom.id]!
          : custom.enabled,
    });
  }

  // Helper for JSON mcpServers objects (Claude, Claude Desktop, Gemini, Kimi, OpenCode)
  const ingestJsonMcpMap = (
    mcpMap: Record<string, unknown>,
    origin: T3AppMcpOrigin,
    originDetail: string,
    defaultEnabled = true,
  ) => {
    for (const [name, rawDef] of Object.entries(mcpMap)) {
      if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
      const def = rawDef as Record<string, unknown>;
      if (def.disabled === true || def.enabled === false) {
        // Still migrate, just keep disabled
      }
      const rawUrl = typeof def.url === "string" && def.url.trim() ? def.url.trim() : undefined;
      const rawType = typeof def.type === "string" ? def.type.toLowerCase() : "";
      let command: string | undefined;
      let args: string[] | undefined;

      // OpenCode format: command: ["npx", "-y", "..."]
      if (Array.isArray(def.command)) {
        const parts = def.command.filter((p): p is string => typeof p === "string" && p.length > 0);
        if (parts.length > 0) {
          command = parts[0];
          args = parts.slice(1);
        }
      } else if (typeof def.command === "string" && def.command.trim()) {
        command = def.command.trim();
        args = Array.isArray(def.args)
          ? def.args.filter((a): a is string => typeof a === "string")
          : undefined;
      }
      if (!rawUrl && !command) continue;

      const transport: T3AppMcpTransport =
        rawType === "sse"
          ? "sse"
          : rawType === "stdio" || rawType === "local"
            ? "stdio"
            : rawUrl
              ? "http"
              : "stdio";

      const headersRaw =
        def.headers && typeof def.headers === "object" && !Array.isArray(def.headers)
          ? Object.fromEntries(
              Object.entries(def.headers as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            )
          : undefined;
      const envRaw =
        (def.env ?? def.environment) &&
        typeof (def.env ?? def.environment) === "object" &&
        !Array.isArray(def.env ?? def.environment)
          ? Object.fromEntries(
              Object.entries((def.env ?? def.environment) as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            )
          : undefined;

      const headersHelper =
        typeof def.headersHelper === "string" && def.headersHelper.trim()
          ? def.headersHelper.trim()
          : undefined;
      const bearerTokenEnvVar =
        typeof def.bearer_token_env_var === "string" && def.bearer_token_env_var.trim()
          ? def.bearer_token_env_var.trim()
          : undefined;
      const cwd = typeof def.cwd === "string" && def.cwd.trim() ? def.cwd.trim() : undefined;

      let authType: T3AppMcpAuthType = "none";
      if (bearerTokenEnvVar) {
        authType = "env-bearer";
      } else if (headersRaw && Object.keys(headersRaw).length > 0) {
        authType = "headers";
      } else if (def.oauth && def.oauth !== false) {
        authType = "oauth";
      }

      const isEnabled = def.disabled === true || def.enabled === false ? false : defaultEnabled;

      promoteMcpCandidate({
        name,
        transport,
        ...(rawUrl ? { url: rawUrl } : {}),
        authType,
        ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
        ...(headersRaw && Object.keys(headersRaw).length > 0 ? { headers: headersRaw } : {}),
        ...(headersHelper ? { headersHelper } : {}),
        ...(command ? { command } : {}),
        ...(args && args.length > 0 ? { args } : {}),
        ...(cwd ? { cwd } : {}),
        ...(envRaw && Object.keys(envRaw).length > 0 ? { env: envRaw } : {}),
        origin,
        originDetail,
        enabled: isEnabled,
      });
    }
  };

  // 5b. Claude Code (~/.claude.json top-level + project-scoped)
  const claudeJson = await readJsonSafe(NodePath.join(home, ".claude.json"));
  if (claudeJson) {
    if (claudeJson.mcpServers && typeof claudeJson.mcpServers === "object") {
      ingestJsonMcpMap(
        claudeJson.mcpServers as Record<string, unknown>,
        "migrated-claude",
        "Claude Code",
        true,
      );
    }
    if (claudeJson.projects && typeof claudeJson.projects === "object") {
      for (const [projPath, projRaw] of Object.entries(
        claudeJson.projects as Record<string, unknown>,
      )) {
        if (!projRaw || typeof projRaw !== "object") continue;
        const proj = projRaw as Record<string, unknown>;
        if (proj.mcpServers && typeof proj.mcpServers === "object") {
          ingestJsonMcpMap(
            proj.mcpServers as Record<string, unknown>,
            "migrated-claude",
            `Claude (${NodePath.basename(projPath) || "project"})`,
            true,
          );
        }
      }
    }
  }

  // 5c. Codex (~/.codex/config.toml)
  const codexTomlPath = NodePath.join(home, ".codex", "config.toml");
  if (await pathExists(codexTomlPath)) {
    const raw = await NodeFSP.readFile(codexTomlPath, "utf8").catch(() => "");
    for (const mcp of parseTomlMcpServers(raw)) {
      const isCodexInternal = mcp.name === "node_repl";
      const transport: T3AppMcpTransport = mcp.url ? "http" : "stdio";
      const authType: T3AppMcpAuthType = mcp.bearerTokenEnvVar
        ? "env-bearer"
        : mcp.httpHeaders && Object.keys(mcp.httpHeaders).length > 0
          ? "headers"
          : "none";
      promoteMcpCandidate({
        name: mcp.name,
        transport,
        ...(mcp.url ? { url: mcp.url } : {}),
        authType,
        ...(mcp.bearerTokenEnvVar ? { bearerTokenEnvVar: mcp.bearerTokenEnvVar } : {}),
        ...(mcp.httpHeaders && Object.keys(mcp.httpHeaders).length > 0
          ? { headers: mcp.httpHeaders }
          : {}),
        ...(mcp.command ? { command: mcp.command } : {}),
        ...(mcp.args && mcp.args.length > 0 ? { args: mcp.args } : {}),
        ...(mcp.cwd ? { cwd: mcp.cwd } : {}),
        ...(mcp.env && Object.keys(mcp.env).length > 0 ? { env: mcp.env } : {}),
        ...(mcp.timeoutMs ? { timeoutMs: mcp.timeoutMs } : {}),
        origin: "migrated-codex",
        originDetail: isCodexInternal ? "Codex (internal)" : "Codex config.toml",
        enabled: !isCodexInternal && mcp.enabled !== false,
      });
    }
  }

  // 5d. Claude Desktop, Gemini CLI, Kimi Code, OpenCode
  const extraJsonFiles: ReadonlyArray<{
    readonly file: string;
    readonly origin: T3AppMcpOrigin;
    readonly detail: string;
  }> = [
    {
      file: NodePath.join(home, ".config", "Claude", "claude_desktop_config.json"),
      origin: "migrated-claude-app",
      detail: "Claude Desktop",
    },
    {
      file: NodePath.join(home, ".gemini", "settings.json"),
      origin: "migrated-gemini",
      detail: "Gemini / AGY",
    },
    {
      file: NodePath.join(home, ".kimi", "mcp.json"),
      origin: "migrated-kimi",
      detail: "Kimi Code",
    },
    {
      file: NodePath.join(home, ".config", "opencode", "opencode.json"),
      origin: "migrated-opencode",
      detail: "OpenCode",
    },
    {
      file: NodePath.join(home, ".config", "opencode", "config.json"),
      origin: "migrated-opencode",
      detail: "OpenCode",
    },
  ];
  for (const src of extraJsonFiles) {
    const parsed = await readJsonSafe(src.file);
    if (!parsed) continue;
    if (parsed.mcpServers && typeof parsed.mcpServers === "object") {
      ingestJsonMcpMap(parsed.mcpServers as Record<string, unknown>, src.origin, src.detail, true);
    }
    if (parsed.mcp && typeof parsed.mcp === "object") {
      ingestJsonMcpMap(parsed.mcp as Record<string, unknown>, src.origin, src.detail, true);
    }
  }

  // 5e. Plugin-bundled .mcp.json servers (disabled by default unless explicitly enabled so
  // unauthenticated SaaS OAuth endpoints do not slow down session startup until toggled on)
  const catalogEntries = await scanAllPluginEntries(baseDir);
  for (const entry of catalogEntries) {
    const p = entry.record;
    for (const mcp of p.mcpServers) {
      const legacyId = `plugin:${p.id}:${normalizeSlug(mcp.name)}`;
      const isInternalPluginMcp = mcp.name === "codex_app" || mcp.name === "codex-security";
      const explicitlyEnabled = !isInternalPluginMcp && state.mcpEnabledById[legacyId] === true;
      const transport: T3AppMcpTransport = mcp.type === "stdio" ? "stdio" : "http";
      const resolvedCommand =
        mcp.command && mcp.command.startsWith("./")
          ? NodePath.resolve(p.rootPath, mcp.command)
          : mcp.command;
      promoteMcpCandidate({
        name: mcp.name,
        transport,
        ...(mcp.url ? { url: mcp.url } : {}),
        ...(resolvedCommand ? { command: resolvedCommand } : {}),
        ...(mcp.args && mcp.args.length > 0 ? { args: mcp.args } : {}),
        ...(resolvedCommand && mcp.command?.startsWith("./") ? { cwd: p.rootPath } : {}),
        authType: mcp.url ? "oauth" : "none",
        origin: "migrated-plugin",
        originDetail: `Plugin: ${p.displayName}`,
        enabled: explicitlyEnabled,
      });
    }
  }

  await saveAppMcpStore(baseDir, {
    version: 1,
    migratedAt: now,
    servers,
  });

  state.lastSyncedAt = now;
  await saveState(baseDir, state);

  const catalog = await listPluginsCatalog(baseDir);
  const mcps = await listAllGlobalMcps(baseDir);
  const totalAppPluginsCount = catalog.plugins.filter(
    (p) => p.source === "t3-app" || p.source === "t3-local" || p.source === "t3-store",
  ).length;

  return {
    migratedPluginsCount,
    totalAppPluginsCount,
    migratedMcpsCount,
    totalAppMcpsCount: servers.length,
    syncedCount: migratedPluginsCount,
    catalog,
    mcps,
  };
}

export async function syncCodexPluginsToT3(baseDir: string): Promise<T3MigrationResult> {
  return migrateAllToT3App(baseDir);
}

export async function installLocalPlugin(
  baseDir: string,
  sourceDirectoryPath: string,
): Promise<{ readonly installedPluginId: string; readonly catalog: T3PluginsCatalogResponse }> {
  const expanded = sourceDirectoryPath.startsWith("~/")
    ? NodePath.join(getRealHomeDir(), sourceDirectoryPath.slice(2))
    : NodePath.resolve(sourceDirectoryPath);
  const resolvedRoot = await resolvePluginRootDir(expanded);
  if (!resolvedRoot) {
    throw new Error(
      `Directory '${expanded}' does not contain a plugin.json, .codex-plugin/plugin.json, or skills/ folder.`,
    );
  }
  const state = await loadState(baseDir);
  const parsed = await loadPluginFromDirectory({
    dirPath: resolvedRoot,
    fallbackSlug: NodePath.basename(expanded),
    source: "t3-local",
    installedInT3: true,
    state,
  });
  if (!parsed) {
    throw new Error(`Could not read plugin metadata from '${expanded}'.`);
  }
  const destDir = NodePath.join(getT3PluginsDir(baseDir), "local", parsed.record.id);
  await NodeFSP.mkdir(NodePath.dirname(destDir), { recursive: true });
  await NodeFSP.rm(destDir, { recursive: true, force: true });
  await NodeFSP.cp(resolvedRoot, destDir, { recursive: true, force: true });
  state.enabledById[parsed.record.id] = true;
  await saveState(baseDir, state);
  return {
    installedPluginId: parsed.record.id,
    catalog: await listPluginsCatalog(baseDir),
  };
}

export async function createCustomPlugin(
  baseDir: string,
  input: CreatePluginInput,
): Promise<{ readonly pluginId: string; readonly catalog: T3PluginsCatalogResponse }> {
  const displayName = input.displayName.trim();
  if (!displayName) {
    throw new Error("Plugin display name is required.");
  }
  const slug = normalizeSlug(input.slug?.trim() || displayName);
  if (!slug) {
    throw new Error("Plugin slug must contain letters or numbers.");
  }
  const shortDescription = input.shortDescription.trim() || `${displayName} plugin`;
  const longDescription = input.longDescription?.trim() || shortDescription;
  const category = input.category?.trim() || "Productivity";
  const developerName = input.developerName?.trim() || "Local";
  const version = input.version?.trim() || "1.0.0";
  const brandColor = input.brandColor?.trim() || "#6366f1";
  const defaultPrompts = (input.defaultPrompts ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const destDir = NodePath.join(getT3PluginsDir(baseDir), "local", slug);
  await NodeFSP.mkdir(NodePath.join(destDir, ".codex-plugin"), { recursive: true });

  const hasMcp =
    input.mcpServer &&
    input.mcpServer.name.trim().length > 0 &&
    ((input.mcpServer.type !== "stdio" && (input.mcpServer.url?.trim().length ?? 0) > 0) ||
      (input.mcpServer.type === "stdio" && (input.mcpServer.command?.trim().length ?? 0) > 0));

  const manifest = {
    name: slug,
    version,
    description: longDescription,
    author: { name: developerName },
    ...(input.websiteUrl?.trim() ? { homepage: input.websiteUrl.trim() } : {}),
    skills: "./skills/",
    ...(hasMcp ? { mcpServers: "./.mcp.json" } : {}),
    interface: {
      displayName,
      shortDescription,
      longDescription,
      developerName,
      category,
      brandColor,
      capabilities: ["Interactive"],
      ...(input.websiteUrl?.trim() ? { websiteURL: input.websiteUrl.trim() } : {}),
      defaultPrompt: defaultPrompts,
    },
  };

  await NodeFSP.writeFile(
    NodePath.join(destDir, ".codex-plugin", "plugin.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  // Write skills
  const skills =
    input.skills && input.skills.length > 0
      ? input.skills
      : [
          {
            name: slug,
            description: shortDescription,
            instructions: `# ${displayName}\n\n${longDescription}\n`,
          },
        ];

  for (const skill of skills) {
    const skillName = skill.name.trim() || slug;
    const skillFolder = normalizeSlug(skillName) || slug;
    const skillDir = NodePath.join(destDir, "skills", skillFolder);
    await NodeFSP.mkdir(skillDir, { recursive: true });
    const safeDesc = (skill.description.trim() || shortDescription)
      .replace(/\r?\n/g, " ")
      .replace(/"/g, '\\"');
    const body = skill.instructions.trim() || `# ${skillName}\n\n${skill.description.trim()}`;
    const skillMd = `---\nname: ${skillName}\ndescription: "${safeDesc}"\n---\n\n${body}\n`;
    await NodeFSP.writeFile(NodePath.join(skillDir, "SKILL.md"), skillMd, "utf8");
  }

  // Write optional .mcp.json
  if (hasMcp && input.mcpServer) {
    const mcpName = input.mcpServer.name.trim();
    const mcpEntry =
      input.mcpServer.type === "stdio"
        ? {
            command: input.mcpServer.command!.trim(),
            args: (input.mcpServer.args ?? []).filter((a) => a.trim().length > 0),
          }
        : {
            type: input.mcpServer.type,
            url: input.mcpServer.url!.trim(),
          };
    await NodeFSP.writeFile(
      NodePath.join(destDir, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { [mcpName]: mcpEntry } }, null, 2)}\n`,
      "utf8",
    );
  }

  const state = await loadState(baseDir);
  state.enabledById[slug] = true;
  await saveState(baseDir, state);

  return {
    pluginId: slug,
    catalog: await listPluginsCatalog(baseDir),
  };
}

export async function removeLocalPlugin(
  baseDir: string,
  pluginId: string,
): Promise<T3PluginsCatalogResponse> {
  for (const group of ["app", "local", "store"]) {
    const dir = NodePath.join(getT3PluginsDir(baseDir), group, pluginId);
    if (await pathExists(dir)) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
  const state = await loadState(baseDir);
  delete state.enabledById[pluginId];
  await saveState(baseDir, state);
  return listPluginsCatalog(baseDir);
}

export async function readPluginIcon(
  baseDir: string,
  pluginId: string,
): Promise<{ readonly bytes: Uint8Array; readonly mimeType: string } | null> {
  const entries = await scanAllPluginEntries(baseDir);
  const match = entries.find((e) => e.record.id === pluginId);
  if (!match?.iconPath) return null;
  try {
    const bytes = new Uint8Array(await NodeFSP.readFile(match.iconPath));
    const ext = NodePath.extname(match.iconPath).toLowerCase();
    const mimeType =
      ext === ".svg"
        ? "image/svg+xml"
        : ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : "image/png";
    return { bytes, mimeType };
  } catch {
    return null;
  }
}

export async function readPluginSkillContent(
  baseDir: string,
  pluginId: string,
  skillName: string,
): Promise<{ readonly skill: T3PluginSkill; readonly content: string } | null> {
  const entries = await scanAllPluginEntries(baseDir);
  const match = entries.find((e) => e.record.id === pluginId);
  if (!match) return null;
  const skill = match.record.skills.find((s) => s.name === skillName);
  if (!skill) return null;
  try {
    const content = await NodeFSP.readFile(skill.path, "utf8");
    return { skill, content };
  } catch {
    return null;
  }
}

export async function listAllGlobalSkills(baseDir: string): Promise<T3GlobalSkillsResponse> {
  const state = await loadState(baseDir);
  const home = getRealHomeDir();
  const byKey = new Map<string, T3GlobalSkillRecord>();

  const addSkill = (record: T3GlobalSkillRecord) => {
    const dedupKey = `${record.name.toLowerCase()}::${record.source}`;
    if (!byKey.has(dedupKey)) {
      byKey.set(dedupKey, record);
    }
  };

  // 1. Standalone T3 skills (~/.t3/skills)
  const t3SkillsDir = getT3SkillsDir(baseDir);
  if (await pathExists(t3SkillsDir)) {
    const files = await findSkillFiles(t3SkillsDir, 3);
    for (const file of files) {
      const raw = await NodeFSP.readFile(file, "utf8").catch(() => "");
      const fm = parseSkillFrontmatter(raw);
      const name = fm.name || NodePath.basename(NodePath.dirname(file));
      const desc = fm.description || "Custom T3 skill";
      const id = `t3-local:${normalizeSlug(name)}`;
      addSkill({
        id,
        name,
        description: desc,
        shortDescription: desc.length > 160 ? `${desc.slice(0, 157)}...` : desc,
        source: "t3-local",
        ownerName: "T3 Custom",
        path: file,
        enabled: state.skillEnabledById[id] !== false,
        removable: true,
      });
    }
  }

  // 2. Skills from all installed T3/Codex/Gemini/Claude Code/Claude App plugins
  const plugins = await scanAllPluginEntries(baseDir);
  for (const entry of plugins) {
    const p = entry.record;
    const src: T3GlobalSkillSource =
      p.source === "gemini-plugin"
        ? "gemini"
        : p.source === "claude-app"
          ? "claude-app"
          : p.source === "claude-plugin" || p.source === "claude-official"
            ? "claude"
            : p.source === "codex-bundled" ||
                p.source === "codex-runtime" ||
                p.source === "codex-curated"
              ? "codex"
              : "t3-plugin";
    for (const skill of p.skills) {
      const id = `${src}:${p.id}:${normalizeSlug(skill.name)}`;
      const enabled =
        typeof state.skillEnabledById[id] === "boolean" ? state.skillEnabledById[id]! : p.enabled;
      addSkill({
        id,
        name: skill.name,
        description: skill.description,
        shortDescription: skill.shortDescription,
        source: src,
        ownerName: p.displayName,
        path: skill.path,
        enabled,
        removable: false,
      });
    }
  }

  // 3. Standalone skill folders across the machine
  const extraRoots: ReadonlyArray<{
    readonly dir: string;
    readonly source: T3GlobalSkillSource;
    readonly owner: string;
  }> = [
    {
      dir: NodePath.join(home, ".claude", "skills"),
      source: "claude",
      owner: "Claude Code Skills",
    },
    {
      dir: NodePath.join(home, ".config", "Claude", "local-agent-mode-sessions", "skills-plugin"),
      source: "claude-app",
      owner: "Claude Desktop App",
    },
    { dir: NodePath.join(home, ".agents", "skills"), source: "agents", owner: "Shared Agents" },
    { dir: NodePath.join(home, ".codex", "skills"), source: "codex", owner: "Codex Skills" },
    { dir: "/usr/lib/chatgpt/resources/skills", source: "codex", owner: "ChatGPT Built-in" },
    { dir: "/run/media/okaab/Storage/Projects/skills", source: "projects", owner: "Projects" },
  ];

  for (const root of extraRoots) {
    if (!(await pathExists(root.dir))) continue;
    const files = await findSkillFiles(root.dir, 4);
    for (const file of files) {
      const raw = await NodeFSP.readFile(file, "utf8").catch(() => "");
      const fm = parseSkillFrontmatter(raw);
      const name = fm.name || NodePath.basename(NodePath.dirname(file));
      const desc = fm.description || `${root.owner} skill`;
      const id = `${root.source}:standalone:${normalizeSlug(name)}`;
      addSkill({
        id,
        name,
        description: desc,
        shortDescription: desc.length > 160 ? `${desc.slice(0, 157)}...` : desc,
        source: root.source,
        ownerName: root.owner,
        path: file,
        enabled: state.skillEnabledById[id] !== false,
        removable: false,
      });
    }
  }

  const skills = Array.from(byKey.values()).sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const sourceCounts: Record<string, number> = {};
  for (const s of skills) {
    sourceCounts[s.source] = (sourceCounts[s.source] ?? 0) + 1;
  }

  return {
    skills,
    totalCount: skills.length,
    enabledCount: skills.filter((s) => s.enabled).length,
    sourceCounts,
  };
}

export async function setGlobalSkillEnabled(
  baseDir: string,
  skillId: string,
  enabled: boolean,
): Promise<T3GlobalSkillsResponse> {
  const state = await loadState(baseDir);
  state.skillEnabledById[skillId] = enabled;
  await saveState(baseDir, state);
  return listAllGlobalSkills(baseDir);
}

export async function readGlobalSkillContent(
  baseDir: string,
  skillId: string,
): Promise<{ readonly skill: T3GlobalSkillRecord; readonly content: string } | null> {
  const { skills } = await listAllGlobalSkills(baseDir);
  const match = skills.find((s) => s.id === skillId);
  if (!match) return null;
  try {
    const content = await NodeFSP.readFile(match.path, "utf8");
    return { skill: match, content };
  } catch {
    return null;
  }
}

export async function createStandaloneSkill(
  baseDir: string,
  input: {
    readonly name: string;
    readonly description: string;
    readonly instructions: string;
  },
): Promise<{ readonly skillId: string; readonly response: T3GlobalSkillsResponse }> {
  const name = input.name.trim();
  if (!name) throw new Error("Skill name is required.");
  const slug = normalizeSlug(name);
  if (!slug) throw new Error("Skill name must contain letters or numbers.");
  const desc = input.description.trim() || `${name} skill`;
  const safeDesc = desc.replace(/\r?\n/g, " ").replace(/"/g, '\\"');
  const body = input.instructions.trim() || `# ${name}\n\n${desc}`;
  const dir = NodePath.join(getT3SkillsDir(baseDir), slug);
  await NodeFSP.mkdir(dir, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: "${safeDesc}"\n---\n\n${body}\n`,
    "utf8",
  );
  const skillId = `t3-local:${slug}`;
  const state = await loadState(baseDir);
  state.skillEnabledById[skillId] = true;
  await saveState(baseDir, state);
  return { skillId, response: await listAllGlobalSkills(baseDir) };
}

export async function removeStandaloneSkill(
  baseDir: string,
  skillId: string,
): Promise<T3GlobalSkillsResponse> {
  if (skillId.startsWith("t3-local:")) {
    const slug = skillId.slice("t3-local:".length);
    const dir = NodePath.join(getT3SkillsDir(baseDir), slug);
    if (await pathExists(dir)) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
  const state = await loadState(baseDir);
  delete state.skillEnabledById[skillId];
  await saveState(baseDir, state);
  return listAllGlobalSkills(baseDir);
}

interface ParsedTomlMcpServer {
  name: string;
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  bearerTokenEnvVar?: string;
  httpHeaders?: Record<string, string>;
  env?: Record<string, string>;
  timeoutMs?: number;
  enabled?: boolean;
}

function parseInlineTomlStringMap(inlineText: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of inlineText.matchAll(/(?:"([^"]+)"|([A-Za-z0-9_.-]+))\s*=\s*"([^"]*)"/g)) {
    const key = match[1] ?? match[2];
    const val = match[3];
    if (key && val !== undefined) out[key] = val;
  }
  return out;
}

function parseTomlMcpServers(tomlContent: string): ParsedTomlMcpServer[] {
  const servers = new Map<string, ParsedTomlMcpServer>();
  let currentName: string | null = null;
  let subTable: "env" | "http_headers" | "other" | null = null;

  for (const rawLine of tomlContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch?.[1]) {
      const sec = sectionMatch[1].trim();
      const mcpMatch = /^mcp_servers\.([a-zA-Z0-9_"-]+)(?:\.(.+))?$/.exec(sec);
      if (mcpMatch?.[1]) {
        currentName = mcpMatch[1].replace(/^["']|["']$/g, "");
        const sub = mcpMatch[2]?.trim();
        subTable =
          sub === "env" ? "env" : sub === "http_headers" ? "http_headers" : sub ? "other" : null;
        if (!servers.has(currentName)) {
          servers.set(currentName, { name: currentName });
        }
      } else {
        currentName = null;
        subTable = null;
      }
      continue;
    }
    if (!currentName) continue;
    const entry = servers.get(currentName)!;

    if (subTable === "env" || subTable === "http_headers") {
      const kvMatch = /^(?:"([^"]+)"|([A-Za-z0-9_.-]+))\s*=\s*"([^"]*)"/.exec(line);
      if (kvMatch) {
        const key = kvMatch[1] ?? kvMatch[2];
        const val = kvMatch[3];
        if (key && val !== undefined) {
          if (subTable === "env") {
            entry.env = { ...entry.env, [key]: val };
          } else {
            entry.httpHeaders = { ...entry.httpHeaders, [key]: val };
          }
        }
      }
      continue;
    }
    if (subTable !== null) continue;

    const urlMatch = /^url\s*=\s*"([^"]+)"/.exec(line);
    if (urlMatch?.[1]) entry.url = urlMatch[1];
    const cmdMatch = /^command\s*=\s*"([^"]+)"/.exec(line);
    if (cmdMatch?.[1]) entry.command = cmdMatch[1];
    const cwdMatch = /^cwd\s*=\s*"([^"]+)"/.exec(line);
    if (cwdMatch?.[1]) entry.cwd = cwdMatch[1];
    const bearerEnvMatch = /^bearer_token_env_var\s*=\s*"([^"]+)"/.exec(line);
    if (bearerEnvMatch?.[1]) entry.bearerTokenEnvVar = bearerEnvMatch[1];
    const enabledMatch = /^enabled\s*=\s*(true|false)/.exec(line);
    if (enabledMatch?.[1]) entry.enabled = enabledMatch[1] === "true";
    const timeoutMatch =
      /^(?:tool_timeout_sec|startup_timeout_sec)\s*=\s*([0-9]+(?:\.[0-9]+)?)/.exec(line);
    if (timeoutMatch?.[1]) {
      const secs = Number(timeoutMatch[1]);
      if (Number.isFinite(secs) && secs > 0) entry.timeoutMs = Math.round(secs * 1000);
    }
    const argsMatch = /^args\s*=\s*\[([^\]]*)\]/.exec(line);
    if (argsMatch?.[1] !== undefined) {
      entry.args = Array.from(argsMatch[1].matchAll(/"([^"]*)"/g)).map((m) => m[1]!);
    }
    const inlineHeadersMatch = /^http_headers\s*=\s*\{([^}]*)\}/.exec(line);
    if (inlineHeadersMatch?.[1] !== undefined) {
      const parsed = parseInlineTomlStringMap(inlineHeadersMatch[1]);
      if (Object.keys(parsed).length > 0) {
        entry.httpHeaders = { ...entry.httpHeaders, ...parsed };
      }
    }
    const inlineEnvMatch = /^env\s*=\s*\{([^}]*)\}/.exec(line);
    if (inlineEnvMatch?.[1] !== undefined) {
      const parsed = parseInlineTomlStringMap(inlineEnvMatch[1]);
      if (Object.keys(parsed).length > 0) {
        entry.env = { ...entry.env, ...parsed };
      }
    }
  }
  return Array.from(servers.values()).filter((s) => s.url || s.command);
}

export async function listAllGlobalMcps(baseDir: string): Promise<T3GlobalMcpsResponse> {
  if (!process.env.VITEST) {
    await ensureBuiltInColabCliInstalled(baseDir).catch(() => {});
    await ensureBuiltInGoogleFlowInstalled(baseDir).catch(() => {});
    await ensureBuiltInMoltskinBrowserInstalled(baseDir).catch(() => {});
    await ensureBuiltInDecepticonInstalled(baseDir).catch(() => {});
  }
  const state = await loadState(baseDir);
  const home = getRealHomeDir();
  const byId = new Map<string, T3GlobalMcpRecord>();
  const seenSafeNames = new Set<string>();
  const appConfigPath = getAppMcpServersPath(baseDir);

  const registerMcp = (rec: T3GlobalMcpRecord) => {
    const safeName = sanitizeMcpServerKey(rec.name).toLowerCase();
    if (!rec.appLevel && safeName && seenSafeNames.has(safeName)) {
      return;
    }
    if (!byId.has(rec.id)) {
      byId.set(rec.id, rec);
      if (safeName) seenSafeNames.add(safeName);
    }
  };

  // 1. T3 Code App-Level MCP servers (active across ALL providers!)
  const appStore = await loadAppMcpStore(baseDir);
  for (const rec of appStore.servers) {
    const headerKeys = rec.headers ? Object.keys(rec.headers) : undefined;
    const envKeys = rec.env ? Object.keys(rec.env) : undefined;
    const hasSecret = Boolean(
      rec.bearerToken || rec.apiKeyValue || (headerKeys && headerKeys.length > 0),
    );
    registerMcp({
      id: rec.id,
      name: rec.name,
      ...(rec.displayName ? { displayName: rec.displayName } : {}),
      ...(rec.description ? { description: rec.description } : {}),
      type: rec.transport,
      ...(rec.url ? { url: rec.url } : {}),
      ...(rec.authType ? { authType: rec.authType } : {}),
      ...(rec.bearerTokenEnvVar ? { bearerTokenEnvVar: rec.bearerTokenEnvVar } : {}),
      ...(rec.apiKeyHeader ? { apiKeyHeader: rec.apiKeyHeader } : {}),
      ...(headerKeys && headerKeys.length > 0 ? { headerKeys } : {}),
      ...(rec.headersHelper ? { headersHelper: rec.headersHelper } : {}),
      hasSecret,
      ...(rec.oauthClientId ? { oauthClientId: rec.oauthClientId } : {}),
      ...(rec.oauthScopes && rec.oauthScopes.length > 0 ? { oauthScopes: rec.oauthScopes } : {}),
      ...(rec.command ? { command: rec.command } : {}),
      ...(rec.args && rec.args.length > 0 ? { args: rec.args } : {}),
      ...(rec.cwd ? { cwd: rec.cwd } : {}),
      ...(envKeys && envKeys.length > 0 ? { envKeys } : {}),
      ...(rec.timeoutMs ? { timeoutMs: rec.timeoutMs } : {}),
      source: rec.origin === "t3-custom" ? "t3-custom" : "t3-app",
      origin: rec.origin,
      ownerName: rec.originDetail || (rec.origin === "t3-custom" ? "T3 Custom" : "T3 App"),
      configPath: appConfigPath,
      appLevel: true,
      enabled: rec.enabled,
      removable: true,
    });
  }

  // 2. Legacy custom user-added MCP servers (not yet migrated)
  for (const custom of state.customMcpServers) {
    registerMcp({
      id: custom.id,
      name: custom.name,
      type: custom.type,
      ...(custom.url ? { url: custom.url } : {}),
      ...(custom.command ? { command: custom.command } : {}),
      ...(custom.args ? { args: custom.args } : {}),
      source: "t3-custom",
      ownerName: "T3 Custom",
      configPath: getPluginsStatePath(baseDir),
      appLevel: false,
      enabled:
        typeof state.mcpEnabledById[custom.id] === "boolean"
          ? state.mcpEnabledById[custom.id]!
          : custom.enabled,
      removable: true,
    });
  }

  // 3. Un-migrated MCP servers from discovered plugins
  const plugins = await scanAllPluginEntries(baseDir);
  for (const entry of plugins) {
    const p = entry.record;
    const src: T3GlobalMcpSource =
      p.source === "gemini-plugin"
        ? "gemini"
        : p.source === "claude-app"
          ? "claude-app"
          : p.source === "claude-plugin" || p.source === "claude-official"
            ? "claude"
            : p.source === "codex-bundled" ||
                p.source === "codex-runtime" ||
                p.source === "codex-curated"
              ? "codex"
              : "t3-plugin";
    for (const mcp of p.mcpServers) {
      const id = `plugin:${p.id}:${normalizeSlug(mcp.name)}`;
      registerMcp({
        id,
        name: mcp.name,
        type: mcp.type,
        ...(mcp.url ? { url: mcp.url } : {}),
        ...(mcp.command ? { command: mcp.command } : {}),
        ...(mcp.args ? { args: mcp.args } : {}),
        source: src,
        ownerName: p.displayName,
        configPath: p.rootPath,
        appLevel: false,
        enabled:
          typeof state.mcpEnabledById[id] === "boolean"
            ? state.mcpEnabledById[id]!
            : p.enabled && mcp.enabled,
        removable: false,
      });
    }
  }

  // 4. Un-migrated Codex config.toml (~/.codex/config.toml)
  const codexTomlPath = NodePath.join(home, ".codex", "config.toml");
  if (await pathExists(codexTomlPath)) {
    const raw = await NodeFSP.readFile(codexTomlPath, "utf8").catch(() => "");
    for (const mcp of parseTomlMcpServers(raw)) {
      const id = `codex:config:${normalizeSlug(mcp.name)}`;
      registerMcp({
        id,
        name: mcp.name,
        type: mcp.url ? "http" : "stdio",
        ...(mcp.url ? { url: mcp.url } : {}),
        ...(mcp.command ? { command: mcp.command } : {}),
        ...(mcp.args ? { args: mcp.args } : {}),
        source: "codex",
        ownerName: "Codex config.toml",
        configPath: codexTomlPath,
        appLevel: false,
        enabled: state.mcpEnabledById[id] !== false,
        removable: false,
      });
    }
  }

  // 5. Un-migrated JSON MCP config files (Claude Code, Claude Desktop, Gemini, Kimi, OpenCode)
  const jsonSources: ReadonlyArray<{
    readonly file: string;
    readonly source: T3GlobalMcpSource;
    readonly owner: string;
  }> = [
    { file: NodePath.join(home, ".claude.json"), source: "claude", owner: "Claude Code" },
    {
      file: NodePath.join(home, ".config", "Claude", "claude_desktop_config.json"),
      source: "claude-app",
      owner: "Claude Desktop",
    },
    {
      file: NodePath.join(home, ".gemini", "settings.json"),
      source: "gemini",
      owner: "Gemini CLI",
    },
    { file: NodePath.join(home, ".kimi", "mcp.json"), source: "kimi", owner: "Kimi Code" },
    {
      file: NodePath.join(home, ".config", "opencode", "opencode.json"),
      source: "opencode",
      owner: "OpenCode",
    },
  ];

  const registerJsonMcpMap = (
    mcpMap: Record<string, unknown>,
    source: T3GlobalMcpSource,
    owner: string,
    file: string,
  ) => {
    for (const [name, rawDef] of Object.entries(mcpMap)) {
      if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
      const def = rawDef as Record<string, unknown>;
      const url = typeof def.url === "string" && def.url.trim() ? def.url.trim() : undefined;
      let command: string | undefined;
      let args: string[] | undefined;
      if (Array.isArray(def.command)) {
        const parts = def.command.filter((p): p is string => typeof p === "string" && p.length > 0);
        command = parts[0];
        args = parts.slice(1);
      } else if (typeof def.command === "string" && def.command.trim()) {
        command = def.command.trim();
        args = Array.isArray(def.args)
          ? def.args.filter((a): a is string => typeof a === "string")
          : undefined;
      }
      if (!url && !command) continue;
      const id = `${source}:${normalizeSlug(owner)}:${normalizeSlug(name)}`;
      const rawType = typeof def.type === "string" ? def.type.toLowerCase() : "";
      const type: T3GlobalMcpRecord["type"] =
        rawType === "sse"
          ? "sse"
          : rawType === "streamable-http"
            ? "streamable-http"
            : rawType === "http" || url
              ? "http"
              : "stdio";
      registerMcp({
        id,
        name,
        type,
        ...(url ? { url } : {}),
        ...(command ? { command } : {}),
        ...(args ? { args } : {}),
        source,
        ownerName: owner,
        configPath: file,
        appLevel: false,
        enabled: state.mcpEnabledById[id] !== false,
        removable: false,
      });
    }
  };

  for (const js of jsonSources) {
    const parsed = await readJsonSafe(js.file);
    if (!parsed) continue;
    if (parsed.mcpServers && typeof parsed.mcpServers === "object") {
      registerJsonMcpMap(
        parsed.mcpServers as Record<string, unknown>,
        js.source,
        js.owner,
        js.file,
      );
    }
    if (parsed.mcp && typeof parsed.mcp === "object") {
      registerJsonMcpMap(parsed.mcp as Record<string, unknown>, js.source, js.owner, js.file);
    }
    if (js.source === "claude" && parsed.projects && typeof parsed.projects === "object") {
      for (const [projPath, projRaw] of Object.entries(
        parsed.projects as Record<string, unknown>,
      )) {
        if (!projRaw || typeof projRaw !== "object") continue;
        const proj = projRaw as Record<string, unknown>;
        if (proj.mcpServers && typeof proj.mcpServers === "object") {
          registerJsonMcpMap(
            proj.mcpServers as Record<string, unknown>,
            "claude",
            `Claude (${NodePath.basename(projPath) || "project"})`,
            js.file,
          );
        }
      }
    }
  }

  const mcps = Array.from(byId.values()).sort((a, b) => {
    if (a.appLevel !== b.appLevel) return a.appLevel ? -1 : 1;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const sourceCounts: Record<string, number> = {};
  for (const m of mcps) {
    sourceCounts[m.source] = (sourceCounts[m.source] ?? 0) + 1;
  }

  return {
    mcps,
    totalCount: mcps.length,
    enabledCount: mcps.filter((m) => m.enabled).length,
    sourceCounts,
  };
}

export async function setGlobalMcpEnabled(
  baseDir: string,
  mcpId: string,
  enabled: boolean,
): Promise<T3GlobalMcpsResponse> {
  const appStore = await loadAppMcpStore(baseDir);
  let updatedAppStore = false;
  const now = new Date().toISOString();
  const nextServers = appStore.servers.map((s) => {
    if (s.id === mcpId) {
      updatedAppStore = true;
      return { ...s, enabled, updatedAt: now };
    }
    return s;
  });
  if (updatedAppStore) {
    await saveAppMcpStore(baseDir, {
      ...appStore,
      servers: nextServers,
    });
  }
  const state = await loadState(baseDir);
  state.mcpEnabledById[mcpId] = enabled;
  await saveState(baseDir, state);
  return listAllGlobalMcps(baseDir);
}

function normalizeCleanStringMap(
  input: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!input) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    const key = k.trim();
    if (!key) continue;
    out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function upsertAppMcpServer(
  baseDir: string,
  input: UpsertAppMcpInput,
): Promise<T3GlobalMcpsResponse> {
  const name = input.name.trim();
  if (!name) throw new Error("MCP server name is required.");
  const key = sanitizeMcpServerKey(name).toLowerCase();
  if (!key) throw new Error("MCP server name must contain letters or numbers.");
  if (key === "t3-code" || key === "t3-code-direct" || key === "t3_code") {
    throw new Error(`'${name}' is a reserved built-in MCP server name.`);
  }

  const rawTransport = input.transport ?? input.type ?? (input.command ? "stdio" : "http");
  const transport: T3AppMcpTransport =
    rawTransport === "sse" ? "sse" : rawTransport === "stdio" ? "stdio" : "http";

  const url = input.url?.trim() || undefined;
  const command = input.command?.trim() || undefined;

  if (transport !== "stdio" && !url) {
    throw new Error("Endpoint URL is required for HTTP / SSE MCP servers.");
  }
  if (transport !== "stdio" && url && !/^https?:\/\//i.test(url)) {
    throw new Error("Endpoint URL must start with http:// or https://.");
  }
  if (transport === "stdio" && !command) {
    throw new Error("Command is required for Local Stdio MCP servers.");
  }

  const appStore = await loadAppMcpStore(baseDir);
  const existing =
    (input.id ? appStore.servers.find((s) => s.id === input.id) : undefined) ??
    appStore.servers.find((s) => sanitizeMcpServerKey(s.name).toLowerCase() === key);

  const id = existing?.id ?? `app:${key}`;
  const now = new Date().toISOString();
  const authType: T3AppMcpAuthType = input.authType ?? existing?.authType ?? "none";

  const bearerToken =
    authType === "bearer" ? input.bearerToken?.trim() || existing?.bearerToken : undefined;
  const bearerTokenEnvVar =
    authType === "env-bearer"
      ? input.bearerTokenEnvVar?.trim() || existing?.bearerTokenEnvVar
      : undefined;
  const apiKeyHeader =
    authType === "api-key"
      ? input.apiKeyHeader?.trim() || existing?.apiKeyHeader || "X-API-Key"
      : undefined;
  const apiKeyValue =
    authType === "api-key" ? input.apiKeyValue?.trim() || existing?.apiKeyValue : undefined;

  const headers =
    input.headers !== undefined ? normalizeCleanStringMap(input.headers) : existing?.headers;
  const headersHelper =
    input.headersHelper !== undefined
      ? input.headersHelper.trim() || undefined
      : existing?.headersHelper;
  const env = input.env !== undefined ? normalizeCleanStringMap(input.env) : existing?.env;
  const args =
    input.args !== undefined
      ? input.args.map((a) => a.trim()).filter((a) => a.length > 0)
      : existing?.args;
  const oauthScopes =
    input.oauthScopes !== undefined
      ? input.oauthScopes.map((s) => s.trim()).filter((s) => s.length > 0)
      : existing?.oauthScopes;

  const record: T3AppMcpServerRecord = {
    id,
    name,
    ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    transport,
    ...(transport !== "stdio" && url ? { url } : {}),
    authType: transport === "stdio" ? "none" : authType,
    ...(bearerToken ? { bearerToken } : {}),
    ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
    ...(apiKeyHeader ? { apiKeyHeader } : {}),
    ...(apiKeyValue ? { apiKeyValue } : {}),
    ...(headers ? { headers } : {}),
    ...(headersHelper ? { headersHelper } : {}),
    ...(authType === "oauth" && input.oauthClientId?.trim()
      ? { oauthClientId: input.oauthClientId.trim() }
      : {}),
    ...(authType === "oauth" && oauthScopes && oauthScopes.length > 0 ? { oauthScopes } : {}),
    ...(transport === "stdio" && command ? { command } : {}),
    ...(transport === "stdio" && args && args.length > 0 ? { args } : {}),
    ...(transport === "stdio" && input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
    ...(transport === "stdio" && env ? { env } : {}),
    ...(typeof input.timeoutMs === "number" &&
    Number.isFinite(input.timeoutMs) &&
    input.timeoutMs > 0
      ? { timeoutMs: Math.round(input.timeoutMs) }
      : existing?.timeoutMs
        ? { timeoutMs: existing.timeoutMs }
        : {}),
    origin: existing?.origin ?? "t3-custom",
    originDetail: existing?.originDetail ?? "T3 Custom",
    enabled: input.enabled ?? existing?.enabled ?? true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  const nextServers = existing
    ? appStore.servers.map((s) => (s.id === existing.id ? record : s))
    : [...appStore.servers, record];

  await saveAppMcpStore(baseDir, {
    ...appStore,
    servers: nextServers,
  });

  const state = await loadState(baseDir);
  state.mcpEnabledById[id] = record.enabled;
  await saveState(baseDir, state);

  return listAllGlobalMcps(baseDir);
}

export async function addCustomMcpServer(
  baseDir: string,
  input: UpsertAppMcpInput,
): Promise<T3GlobalMcpsResponse> {
  return upsertAppMcpServer(baseDir, input);
}

export async function removeCustomMcpServer(
  baseDir: string,
  mcpId: string,
): Promise<T3GlobalMcpsResponse> {
  const appStore = await loadAppMcpStore(baseDir);
  const filtered = appStore.servers.filter((s) => s.id !== mcpId);
  if (filtered.length !== appStore.servers.length) {
    await saveAppMcpStore(baseDir, {
      ...appStore,
      servers: filtered,
    });
  }
  const state = await loadState(baseDir);
  state.customMcpServers = state.customMcpServers.filter((m) => m.id !== mcpId);
  delete state.mcpEnabledById[mcpId];
  await saveState(baseDir, state);
  return listAllGlobalMcps(baseDir);
}

async function resolveExecutableAsync(cmd: string): Promise<string | null> {
  if (!cmd) return null;
  if (NodePath.isAbsolute(cmd)) {
    try {
      await NodeFSP.access(cmd, 0o1);
      return cmd;
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, cmd);
    try {
      await NodeFSP.access(candidate, 0o1);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export async function testAppMcpConnection(
  baseDir: string,
  input: UpsertAppMcpInput,
): Promise<TestMcpResult> {
  const started = Date.now();
  const appStore = await loadAppMcpStore(baseDir);
  const existing = input.id ? appStore.servers.find((s) => s.id === input.id) : undefined;

  const rawTransport =
    input.transport ?? input.type ?? existing?.transport ?? (input.command ? "stdio" : "http");
  const transport: T3AppMcpTransport =
    rawTransport === "sse" ? "sse" : rawTransport === "stdio" ? "stdio" : "http";

  if (transport === "stdio") {
    const command = input.command?.trim() || existing?.command || "";
    if (!command) {
      return { ok: false, latencyMs: Date.now() - started, message: "Command is required." };
    }
    const resolvedBin = await resolveExecutableAsync(command);
    if (!resolvedBin) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: `Executable '${command}' was not found in PATH.`,
      };
    }
    const cwd = input.cwd?.trim() || existing?.cwd;
    if (cwd && !(await pathExists(cwd))) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: `Working directory '${cwd}' does not exist.`,
      };
    }
    return {
      ok: true,
      latencyMs: Date.now() - started,
      message: `Executable verified: ${resolvedBin}`,
    };
  }

  const url = input.url?.trim() || existing?.url || "";
  if (!url || !/^https?:\/\//i.test(url)) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: "A valid http:// or https:// endpoint URL is required.",
    };
  }

  const authType: T3AppMcpAuthType = input.authType ?? existing?.authType ?? "none";
  const mergedRecord: T3AppMcpServerRecord = {
    id: existing?.id ?? "test",
    name: input.name?.trim() || existing?.name || "test",
    transport,
    url,
    authType,
    ...(input.bearerToken?.trim() || existing?.bearerToken
      ? { bearerToken: input.bearerToken?.trim() || existing?.bearerToken }
      : {}),
    ...(input.bearerTokenEnvVar?.trim() || existing?.bearerTokenEnvVar
      ? { bearerTokenEnvVar: input.bearerTokenEnvVar?.trim() || existing?.bearerTokenEnvVar }
      : {}),
    ...(input.apiKeyHeader?.trim() || existing?.apiKeyHeader
      ? { apiKeyHeader: input.apiKeyHeader?.trim() || existing?.apiKeyHeader }
      : {}),
    ...(input.apiKeyValue?.trim() || existing?.apiKeyValue
      ? { apiKeyValue: input.apiKeyValue?.trim() || existing?.apiKeyValue }
      : {}),
    ...((input.headers ?? existing?.headers)
      ? { headers: input.headers ?? existing?.headers }
      : {}),
    ...(input.headersHelper?.trim() || existing?.headersHelper
      ? { headersHelper: input.headersHelper?.trim() || existing?.headersHelper }
      : {}),
    origin: existing?.origin ?? "t3-custom",
    enabled: true,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const resolvedHeaders = resolveHeadersForAppMcpSync(mergedRecord);
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), 6000);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...resolvedHeaders,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t3-code", version: "1.0.0" },
        },
      }),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        needsAuth: true,
        status: response.status,
        latencyMs,
        message: `Endpoint reachable (HTTP ${response.status}). Requires authentication (OAuth / Bearer / API Key).`,
      };
    }

    if (response.status === 405 && transport === "sse") {
      // Legacy GET-only SSE endpoint check
      const getController = new AbortController();
      const getTimer = setTimeout(() => getController.abort(), 3000);
      try {
        const getRes = await fetch(url, {
          method: "GET",
          headers: { accept: "text/event-stream", ...resolvedHeaders },
          signal: getController.signal,
        });
        getController.abort();
        const totalMs = Date.now() - started;
        if (getRes.ok) {
          return {
            ok: true,
            status: getRes.status,
            latencyMs: totalMs,
            message: `SSE endpoint reachable (HTTP ${getRes.status}).`,
          };
        }
        if (getRes.status === 401 || getRes.status === 403) {
          return {
            ok: false,
            needsAuth: true,
            status: getRes.status,
            latencyMs: totalMs,
            message: `SSE endpoint reachable (HTTP ${getRes.status}). Requires authentication.`,
          };
        }
      } finally {
        clearTimeout(getTimer);
      }
    }

    if (response.ok) {
      let serverInfo: string | undefined;
      try {
        const text = await response.text();
        const jsonCandidate = text.startsWith("data:")
          ? text
              .split(/\r?\n/)
              .find((l) => l.startsWith("data:"))
              ?.slice(5)
              .trim()
          : text.trim();
        if (jsonCandidate) {
          const parsed = JSON.parse(jsonCandidate) as {
            result?: { serverInfo?: { name?: string; version?: string } };
          };
          const info = parsed?.result?.serverInfo;
          if (info?.name) {
            serverInfo = info.version ? `${info.name} v${info.version}` : info.name;
          }
        }
      } catch {
        // ignore body parse failures on streaming responses
      }
      return {
        ok: true,
        status: response.status,
        latencyMs,
        message: serverInfo
          ? `Connected to ${serverInfo} (HTTP ${response.status})`
          : `Connected (HTTP ${response.status})`,
        ...(serverInfo ? { serverInfo } : {}),
      };
    }

    return {
      ok: false,
      status: response.status,
      latencyMs,
      message: `Endpoint returned HTTP ${response.status} ${response.statusText || ""}`.trim(),
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const msg =
      err instanceof Error && err.name === "AbortError"
        ? "Connection timed out after 6s."
        : err instanceof Error
          ? err.message
          : String(err);
    return { ok: false, latencyMs, message: msg };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findMentionedPlugins(
  prompt: string,
  enabledPlugins: ReadonlyArray<T3PluginRecord>,
): T3PluginRecord[] {
  const matched: T3PluginRecord[] = [];
  const lowerPrompt = prompt.toLowerCase();
  for (const plugin of enabledPlugins) {
    const tokens = new Set<string>([
      plugin.slug.toLowerCase(),
      plugin.displayName.toLowerCase(),
      plugin.displayName.toLowerCase().replace(/\s+/g, "-"),
    ]);
    let hit = false;
    for (const token of tokens) {
      if (!token) continue;
      if (!lowerPrompt.includes(`@${token}`)) continue;
      const pattern = new RegExp(
        `(?:^|[\\s(\\[{"'])@${escapeRegex(token)}(?=$|[\\s.,;:!?)\\]}"'])`,
        "i",
      );
      if (pattern.test(prompt)) {
        hit = true;
        break;
      }
    }
    if (hit) matched.push(plugin);
  }
  return matched;
}

export async function enrichPromptWithActivePlugins(
  baseDir: string,
  prompt: string,
): Promise<string> {
  if (!prompt) {
    return prompt;
  }

  const sections: string[] = [];
  let remainingBytes = MAX_TOTAL_INJECTED_BYTES;
  const injectedSkillPaths = new Set<string>();
  const hasExplicitMention = prompt.includes("@") || prompt.includes("$");

  // 1. Mentioned Plugins (@PluginName)
  if (prompt.includes("@")) {
    const entries = await scanAllPluginEntries(baseDir);
    const enabledPlugins = entries.filter((e) => e.record.enabled).map((e) => e.record);
    const mentioned = findMentionedPlugins(prompt, enabledPlugins);

    for (const plugin of mentioned) {
      const lines: string[] = [
        `## Plugin: ${plugin.displayName} (@${plugin.slug})`,
        `Description: ${plugin.longDescription}`,
        `Plugin Directory: ${plugin.rootPath}`,
      ];
      if (plugin.mcpServers.length > 0) {
        lines.push("MCP Servers:");
        for (const mcp of plugin.mcpServers) {
          const target =
            mcp.url ?? (mcp.command ? `${mcp.command} ${(mcp.args ?? []).join(" ")}`.trim() : "");
          lines.push(`- ${mcp.name} (${mcp.type}): ${target}`);
        }
      }
      if (plugin.skills.length > 0) {
        lines.push("Skills:");
        for (const skill of plugin.skills) {
          lines.push(`- ${skill.name}: ${skill.shortDescription} (file: ${skill.path})`);
        }
        for (const skill of plugin.skills.slice(0, 3)) {
          if (remainingBytes <= 1024) break;
          try {
            const content = await NodeFSP.readFile(skill.path, "utf8");
            const slice = content.slice(0, Math.min(MAX_INJECTED_SKILL_BYTES, remainingBytes));
            remainingBytes -= slice.length;
            injectedSkillPaths.add(skill.path);
            lines.push(`\n### Skill Instructions: ${skill.name}\n${slice}`);
            if (content.length > slice.length) {
              lines.push(`\n[Truncated: read full instructions from ${skill.path}]`);
            }
          } catch {
            // ignore
          }
        }
      }
      sections.push(lines.join("\n"));
    }

    // 2. Mentioned MCP servers (@mcp:name)
    if (/@mcp:/i.test(prompt)) {
      const { mcps } = await listAllGlobalMcps(baseDir);
      for (const mcp of mcps) {
        if (!mcp.enabled) continue;
        const mPat = new RegExp(
          `(?:^|[\\s(\\[{"'])@mcp:${escapeRegex(mcp.name)}(?=$|[\\s.,;:!?)\\]}"'])`,
          "i",
        );
        if (mPat.test(prompt)) {
          const target =
            mcp.url ?? (mcp.command ? `${mcp.command} ${(mcp.args ?? []).join(" ")}`.trim() : "");
          sections.push(
            `## MCP Server: ${mcp.name}\nType: ${mcp.type}\nTarget: ${target}\nSource: ${mcp.ownerName}`,
          );
        }
      }
    }
  }

  // 3. Mentioned Global Skills ($skill-name)
  if (prompt.includes("$") && remainingBytes > 1024) {
    const { skills } = await listAllGlobalSkills(baseDir);
    const lowerPrompt = prompt.toLowerCase();
    for (const skill of skills) {
      if (!skill.enabled || injectedSkillPaths.has(skill.path)) continue;
      if (!lowerPrompt.includes(`$${skill.name.toLowerCase()}`)) continue;
      const sPattern = new RegExp(
        `(?:^|[\\s(\\[{"'])\\$${escapeRegex(skill.name)}(?=$|[\\s.,;:!?)\\]}"'])`,
        "i",
      );
      if (!sPattern.test(prompt)) continue;
      try {
        const content = await NodeFSP.readFile(skill.path, "utf8");
        const slice = content.slice(0, Math.min(MAX_INJECTED_SKILL_BYTES, remainingBytes));
        remainingBytes -= slice.length;
        injectedSkillPaths.add(skill.path);
        sections.push(
          `## Skill: $${skill.name} (${skill.ownerName})\nFile: ${skill.path}\n\n${slice}${
            content.length > slice.length
              ? `\n\n[Truncated: read full instructions from ${skill.path}]`
              : ""
          }`,
        );
      } catch {
        // ignore
      }
      if (remainingBytes <= 1024) break;
    }
  }

  if (sections.length > 0) {
    return `<t3_active_plugins>\nThe user invoked the following enabled T3 Code plugins, skills, or MCP servers. Follow their instructions and use their referenced files/tools as needed:\n\n${sections.join("\n\n---\n\n")}\n</t3_active_plugins>\n\n${prompt}`;
  }

  // 4. Universal T3 App-level plugin discovery across ALL providers:
  // When no explicit @/$ mention was given (and not running under unit tests),
  // expose a compact index of enabled T3 App plugins whose slug or skill name is relevant,
  // or a lightweight directory pointer so any provider can read their SKILL.md files on demand.
  if (!hasExplicitMention && !process.env.VITEST) {
    const entries = await scanAllPluginEntries(baseDir);
    const enabledAppPlugins = entries
      .map((e) => e.record)
      .filter(
        (p) =>
          p.enabled &&
          p.skills.length > 0 &&
          (p.source === "t3-app" || p.source === "t3-local" || p.source === "t3-store"),
      );
    if (enabledAppPlugins.length > 0) {
      const lowerPrompt = prompt.toLowerCase();
      const matched = enabledAppPlugins.filter((p) => {
        if (p.slug.length >= 3 && lowerPrompt.includes(p.slug.toLowerCase())) return true;
        return p.skills.some(
          (s) => s.name.length >= 3 && lowerPrompt.includes(s.name.toLowerCase()),
        );
      });
      if (matched.length > 0) {
        const lines: string[] = [
          "Relevant enabled T3 Code App-level plugins (read their SKILL.md if applicable):",
        ];
        for (const p of matched.slice(0, 6)) {
          const skillRefs = p.skills
            .slice(0, 4)
            .map((s) => `${s.name} (${s.path})`)
            .join(", ");
          lines.push(`- ${p.displayName} (@${p.slug}): ${skillRefs}`);
        }
        return `<t3_app_plugins>\n${lines.join("\n")}\n</t3_app_plugins>\n\n${prompt}`;
      }
    }
  }

  return prompt;
}
