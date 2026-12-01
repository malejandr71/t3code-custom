import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export type T3PluginSource =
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
  | "t3-custom"
  | "t3-plugin"
  | "codex"
  | "claude"
  | "claude-app"
  | "gemini"
  | "opencode";

export interface T3GlobalMcpRecord {
  readonly id: string;
  readonly name: string;
  readonly type: "http" | "streamable-http" | "stdio" | "unknown";
  readonly url?: string | undefined;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly source: T3GlobalMcpSource;
  readonly ownerName: string;
  readonly configPath: string;
  readonly enabled: boolean;
  readonly removable: boolean;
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
  readonly skills?: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly instructions: string;
  }> | undefined;
  readonly mcpServer?: {
    readonly name: string;
    readonly type: "http" | "streamable-http" | "stdio";
    readonly url?: string | undefined;
    readonly command?: string | undefined;
    readonly args?: ReadonlyArray<string> | undefined;
  } | undefined;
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

const DEFAULT_DISABLED_INTERNAL_SLUGS = new Set([
  "codex-app-tools",
  "unified-computer-use",
]);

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
  return process.env.T3CODE_REAL_HOME || os.homedir();
}

export function getT3PluginsDir(baseDir: string): string {
  return path.join(baseDir, "plugins");
}

export function getT3SkillsDir(baseDir: string): string {
  return path.join(baseDir, "skills");
}

function getPluginsStatePath(baseDir: string): string {
  return path.join(baseDir, "userdata", "plugins-state.json");
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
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
  const lastSyncedAt =
    typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : undefined;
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
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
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
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isDirectory() && entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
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
  const targetDir = path.join(rootDir, subDir);
  if (!(await pathExists(targetDir))) return [];
  const results: string[] = [];
  async function walk(dir: string, depth: number) {
    if (depth > 2) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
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
    return line.replace(/[*_`[\]]/g, "").trim().slice(0, 180);
  }
  return undefined;
}

async function resolvePluginRootDir(dir: string): Promise<string | null> {
  if (
    (await pathExists(path.join(dir, ".codex-plugin", "plugin.json"))) ||
    (await pathExists(path.join(dir, ".gemini-plugin", "plugin.json"))) ||
    (await pathExists(path.join(dir, ".antigravity-plugin", "plugin.json"))) ||
    (await pathExists(path.join(dir, ".claude-plugin", "plugin.json"))) ||
    (await pathExists(path.join(dir, "plugin.json"))) ||
    (await pathExists(path.join(dir, "skills"))) ||
    (await pathExists(path.join(dir, "commands"))) ||
    (await pathExists(path.join(dir, "agents"))) ||
    (await pathExists(path.join(dir, ".mcp.json"))) ||
    (await pathExists(path.join(dir, "mcp.json")))
  ) {
    return dir;
  }
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const subdirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort()
    .reverse();
  for (const sub of subdirs) {
    const candidate = path.join(dir, sub);
    if (
      (await pathExists(path.join(candidate, ".codex-plugin", "plugin.json"))) ||
      (await pathExists(path.join(candidate, ".claude-plugin", "plugin.json"))) ||
      (await pathExists(path.join(candidate, "plugin.json"))) ||
      (await pathExists(path.join(candidate, "skills"))) ||
      (await pathExists(path.join(candidate, "commands"))) ||
      (await pathExists(path.join(candidate, "agents"))) ||
      (await pathExists(path.join(candidate, ".mcp.json"))) ||
      (await pathExists(path.join(candidate, "mcp.json")))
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
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isDirectory() && entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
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
  return value.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, pluginRoot);
}

async function parseMcpServers(
  pluginRoot: string,
  manifestMcpRef?: unknown,
): Promise<T3PluginMcpServer[]> {
  const candidates: string[] = [];
  if (typeof manifestMcpRef === "string" && manifestMcpRef.trim().length > 0) {
    candidates.push(path.resolve(pluginRoot, manifestMcpRef));
  }
  candidates.push(path.join(pluginRoot, ".mcp.json"));
  candidates.push(path.join(pluginRoot, "mcp.json"));
  candidates.push(...(await findMcpJsonFiles(pluginRoot, 3)));

  const seen = new Set<string>();
  const seenNames = new Set<string>();
  const servers: T3PluginMcpServer[] = [];

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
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
    (await readJsonSafe(path.join(rootPath, ".codex-plugin", "plugin.json"))) ??
    (await readJsonSafe(path.join(rootPath, ".gemini-plugin", "plugin.json"))) ??
    (await readJsonSafe(path.join(rootPath, ".antigravity-plugin", "plugin.json"))) ??
    (await readJsonSafe(path.join(rootPath, ".claude-plugin", "plugin.json"))) ??
    (await readJsonSafe(path.join(rootPath, "plugin.json"))) ??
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

  const version =
    (typeof manifest.version === "string" && manifest.version.trim()) || "1.0.0";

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
    const resolved = path.resolve(rootPath, rel);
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
      raw = await fs.readFile(skillFile, "utf8");
    } catch {
      continue;
    }
    const fm = parseSkillFrontmatter(raw);
    const parentName = path.basename(path.dirname(skillFile));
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
      relativePath: path.relative(rootPath, skillFile),
    });
  }

  // Also load Claude-style commands/*.md and agents/*.md as skills
  for (const kind of ["commands", "agents"] as const) {
    const mdFiles = await findMarkdownInstructionFiles(rootPath, kind);
    for (const mdFile of mdFiles) {
      let raw = "";
      try {
        raw = await fs.readFile(mdFile, "utf8");
      } catch {
        continue;
      }
      const fm = parseSkillFrontmatter(raw);
      const baseName = path.basename(mdFile, path.extname(mdFile));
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
        relativePath: path.relative(rootPath, mdFile),
      });
    }
  }

  const mcpServers = await parseMcpServers(rootPath, manifest.mcpServers);

  const defaultEnabled = !DEFAULT_DISABLED_INTERNAL_SLUGS.has(id);
  const enabled =
    typeof input.state.enabledById[id] === "boolean"
      ? input.state.enabledById[id]!
      : defaultEnabled;

  const hasIcon = iconPath !== undefined || remoteIconUrl !== undefined;
  const iconUrl = iconPath
    ? `/api/plugins/${encodeURIComponent(id)}/icon`
    : remoteIconUrl;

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
      ...(brandColor ? { brandColor } : {}),
      ...(websiteUrl ? { websiteUrl } : {}),
      hasIcon,
      ...(iconUrl ? { iconUrl } : {}),
      enabled,
      installedInT3: input.installedInT3,
      removable: input.source === "t3-local" || input.source === "t3-store",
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
      dir: path.join(home, ".codex", "plugins", "cache", "openai-curated-remote"),
      source: "codex-curated",
      groupDirName: "codex-curated",
    },
    {
      dir: path.join(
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
      dir: path.join(home, ".codex", "plugins", "cache", "openai-bundled"),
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
  const mpRoot = path.join(home, ".claude", "plugins", "marketplaces");
  if (await pathExists(mpRoot)) {
    const marketplaces = await fs.readdir(mpRoot, { withFileTypes: true }).catch(() => []);
    for (const mp of marketplaces) {
      if (!mp.isDirectory() || mp.name.startsWith(".")) continue;
      for (const bucket of ["plugins", "external_plugins"]) {
        const bucketDir = path.join(mpRoot, mp.name, bucket);
        if (!(await pathExists(bucketDir))) continue;
        const plugs = await fs.readdir(bucketDir, { withFileTypes: true }).catch(() => []);
        for (const pl of plugs) {
          if (!pl.isDirectory() || pl.name.startsWith(".")) continue;
          candidates.push({
            dirPath: path.join(bucketDir, pl.name),
            fallbackSlug: pl.name,
            source: "claude-official",
            groupDirName: "claude-official",
          });
        }
      }
    }
  }

  // B. Claude Code installed plugin cache (~/.claude/plugins/cache/<mp>/<plugin>)
  const claudeCacheDir = path.join(home, ".claude", "plugins", "cache");
  if (await pathExists(claudeCacheDir)) {
    const marketplaces = await fs.readdir(claudeCacheDir, { withFileTypes: true }).catch(() => []);
    for (const mp of marketplaces) {
      if (!mp.isDirectory() || mp.name.startsWith(".")) continue;
      const mpDir = path.join(claudeCacheDir, mp.name);
      const plugs = await fs.readdir(mpDir, { withFileTypes: true }).catch(() => []);
      for (const pl of plugs) {
        if (!pl.isDirectory() || pl.name.startsWith(".")) continue;
        candidates.push({
          dirPath: path.join(mpDir, pl.name),
          fallbackSlug: pl.name,
          source: "claude-plugin",
          groupDirName: "claude-code",
        });
      }
    }
  }

  // C. Plugin-structured directories inside ~/.claude/skills (e.g. paradev, superset)
  const claudeSkillsDir = path.join(home, ".claude", "skills");
  if (await pathExists(claudeSkillsDir)) {
    const entries = await fs.readdir(claudeSkillsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "synced") continue;
      const full = path.join(claudeSkillsDir, entry.name);
      if (
        (await pathExists(path.join(full, ".claude-plugin", "plugin.json"))) ||
        (await pathExists(path.join(full, "plugin.json")))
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
  const lamDir = path.join(home, ".config", "Claude", "local-agent-mode-sessions");
  if (await pathExists(lamDir)) {
    const walkLam = async (dir: string, depth: number) => {
      if (depth > 4) return;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith("local_")) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.name === "rpm") {
          const rpmPlugs = await fs.readdir(full, { withFileTypes: true }).catch(() => []);
          for (const rp of rpmPlugs) {
            if (!rp.isDirectory() || rp.name.startsWith(".")) continue;
            candidates.push({
              dirPath: path.join(full, rp.name),
              fallbackSlug: rp.name,
              source: "claude-app",
              groupDirName: "claude-app",
            });
          }
          continue;
        }
        if (
          (await pathExists(path.join(full, ".claude-plugin", "plugin.json"))) &&
          full.includes(`${path.sep}skills-plugin${path.sep}`)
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
  const syncedPlugsDir = path.join(home, ".claude", "plugins", "synced");
  if (await pathExists(syncedPlugsDir)) {
    const buckets = await fs.readdir(syncedPlugsDir, { withFileTypes: true }).catch(() => []);
    for (const bucket of buckets) {
      if (!bucket.isDirectory() || bucket.name.startsWith(".")) continue;
      const bDir = path.join(syncedPlugsDir, bucket.name);
      const plugs = await fs.readdir(bDir, { withFileTypes: true }).catch(() => []);
      for (const pl of plugs) {
        if (!pl.isDirectory() || pl.name.startsWith(".")) continue;
        const full = path.join(bDir, pl.name);
        if (
          (await pathExists(path.join(full, ".claude-plugin", "plugin.json"))) ||
          (await pathExists(path.join(full, "plugin.json")))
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
      (existing.record.installedInT3 ? 4 : 0) +
      (existing.record.hasIcon ? 2 : 0) +
      existing.record.mcpServers.length * 2 +
      existing.record.skills.length;
    const nextScore =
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
    const topEntries = await fs.readdir(t3PluginsDir, { withFileTypes: true }).catch(() => []);
    for (const top of topEntries) {
      if (!top.isDirectory() || top.name.startsWith(".")) continue;
      const topPath = path.join(t3PluginsDir, top.name);
      const sourceForGroup: T3PluginSource =
        top.name === "codex-bundled"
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
        (await pathExists(path.join(topPath, ".codex-plugin", "plugin.json"))) ||
        (await pathExists(path.join(topPath, ".claude-plugin", "plugin.json"))) ||
        (await pathExists(path.join(topPath, "plugin.json")));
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
        const children = await fs.readdir(topPath, { withFileTypes: true }).catch(() => []);
        for (const child of children) {
          if (!child.isDirectory() || child.name.startsWith(".")) continue;
          register(
            await loadPluginFromDirectory({
              dirPath: path.join(topPath, child.name),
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
    const entries = await fs.readdir(src.dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      register(
        await loadPluginFromDirectory({
          dirPath: path.join(src.dir, entry.name),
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
  const geminiPluginsDir = path.join(home, ".gemini", "config", "plugins");
  if (await pathExists(geminiPluginsDir)) {
    const entries = await fs.readdir(geminiPluginsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      register(
        await loadPluginFromDirectory({
          dirPath: path.join(geminiPluginsDir, entry.name),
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
        fallbackSlug: path.basename(customPath),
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

export async function syncCodexPluginsToT3(
  baseDir: string,
): Promise<{ readonly syncedCount: number; readonly catalog: T3PluginsCatalogResponse }> {
  const t3PluginsDir = getT3PluginsDir(baseDir);
  await fs.mkdir(t3PluginsDir, { recursive: true });
  const state = await loadState(baseDir);
  let syncedCount = 0;

  const copyFilter = (srcPath: string): boolean => {
    const base = path.basename(srcPath);
    return (
      base !== ".git" &&
      base !== ".in_use" &&
      base !== ".aside" &&
      base !== ".staging" &&
      base !== ".trash" &&
      base !== "node_modules"
    );
  };

  // 1. Sync Codex & ChatGPT plugins
  for (const src of codexPluginSourceDirs()) {
    if (!(await pathExists(src.dir))) continue;
    const targetGroupDir = path.join(t3PluginsDir, src.groupDirName);
    await fs.mkdir(targetGroupDir, { recursive: true });
    const entries = await fs.readdir(src.dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const resolvedRoot = await resolvePluginRootDir(path.join(src.dir, entry.name));
      if (!resolvedRoot) continue;
      const parsed = await loadPluginFromDirectory({
        dirPath: resolvedRoot,
        fallbackSlug: entry.name,
        source: src.source,
        installedInT3: true,
        state,
      });
      if (!parsed) continue;
      const destDir = path.join(targetGroupDir, parsed.record.id);
      if (!(await pathExists(destDir))) {
        await fs.cp(resolvedRoot, destDir, {
          recursive: true,
          force: true,
          dereference: false,
          errorOnExist: false,
          filter: copyFilter,
        });
        syncedCount += 1;
      }
    }
  }

  // 2. Sync ALL Claude Code (installed + official marketplace) & Claude Desktop App plugins
  for (const candidate of await discoverClaudePluginCandidates()) {
    const resolvedRoot = await resolvePluginRootDir(candidate.dirPath);
    if (!resolvedRoot) continue;
    const parsed = await loadPluginFromDirectory({
      dirPath: resolvedRoot,
      fallbackSlug: candidate.fallbackSlug,
      source: candidate.source,
      installedInT3: true,
      state,
    });
    if (!parsed) continue;
    const targetGroupDir = path.join(t3PluginsDir, candidate.groupDirName);
    await fs.mkdir(targetGroupDir, { recursive: true });
    const destDir = path.join(targetGroupDir, parsed.record.id);
    if (!(await pathExists(destDir))) {
      await fs.cp(resolvedRoot, destDir, {
        recursive: true,
        force: true,
        dereference: false,
        errorOnExist: false,
        filter: copyFilter,
      });
      syncedCount += 1;
    }
  }

  state.lastSyncedAt = new Date().toISOString();
  await saveState(baseDir, state);
  return {
    syncedCount,
    catalog: await listPluginsCatalog(baseDir),
  };
}

export async function installLocalPlugin(
  baseDir: string,
  sourceDirectoryPath: string,
): Promise<{ readonly installedPluginId: string; readonly catalog: T3PluginsCatalogResponse }> {
  const expanded = sourceDirectoryPath.startsWith("~/")
    ? path.join(getRealHomeDir(), sourceDirectoryPath.slice(2))
    : path.resolve(sourceDirectoryPath);
  const resolvedRoot = await resolvePluginRootDir(expanded);
  if (!resolvedRoot) {
    throw new Error(
      `Directory '${expanded}' does not contain a plugin.json, .codex-plugin/plugin.json, or skills/ folder.`,
    );
  }
  const state = await loadState(baseDir);
  const parsed = await loadPluginFromDirectory({
    dirPath: resolvedRoot,
    fallbackSlug: path.basename(expanded),
    source: "t3-local",
    installedInT3: true,
    state,
  });
  if (!parsed) {
    throw new Error(`Could not read plugin metadata from '${expanded}'.`);
  }
  const destDir = path.join(getT3PluginsDir(baseDir), "local", parsed.record.id);
  await fs.mkdir(path.dirname(destDir), { recursive: true });
  await fs.rm(destDir, { recursive: true, force: true });
  await fs.cp(resolvedRoot, destDir, { recursive: true, force: true });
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

  const destDir = path.join(getT3PluginsDir(baseDir), "local", slug);
  await fs.mkdir(path.join(destDir, ".codex-plugin"), { recursive: true });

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

  await fs.writeFile(
    path.join(destDir, ".codex-plugin", "plugin.json"),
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
    const skillDir = path.join(destDir, "skills", skillFolder);
    await fs.mkdir(skillDir, { recursive: true });
    const safeDesc = (skill.description.trim() || shortDescription)
      .replace(/\r?\n/g, " ")
      .replace(/"/g, '\\"');
    const body = skill.instructions.trim() || `# ${skillName}\n\n${skill.description.trim()}`;
    const skillMd = `---\nname: ${skillName}\ndescription: "${safeDesc}"\n---\n\n${body}\n`;
    await fs.writeFile(path.join(skillDir, "SKILL.md"), skillMd, "utf8");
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
    await fs.writeFile(
      path.join(destDir, ".mcp.json"),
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
  for (const group of ["local", "store"]) {
    const dir = path.join(getT3PluginsDir(baseDir), group, pluginId);
    if (await pathExists(dir)) {
      await fs.rm(dir, { recursive: true, force: true });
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
    const bytes = new Uint8Array(await fs.readFile(match.iconPath));
    const ext = path.extname(match.iconPath).toLowerCase();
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
    const content = await fs.readFile(skill.path, "utf8");
    return { skill, content };
  } catch {
    return null;
  }
}

// ============================================================================
// GLOBAL SKILLS REGISTRY (ALL skills across T3, Codex, Claude, Gemini, Agents)
// ============================================================================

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
      const raw = await fs.readFile(file, "utf8").catch(() => "");
      const fm = parseSkillFrontmatter(raw);
      const name = fm.name || path.basename(path.dirname(file));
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
            : p.source === "codex-bundled" || p.source === "codex-runtime" || p.source === "codex-curated"
              ? "codex"
              : "t3-plugin";
    for (const skill of p.skills) {
      const id = `${src}:${p.id}:${normalizeSlug(skill.name)}`;
      const enabled =
        typeof state.skillEnabledById[id] === "boolean"
          ? state.skillEnabledById[id]!
          : p.enabled;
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
    { dir: path.join(home, ".claude", "skills"), source: "claude", owner: "Claude Code Skills" },
    {
      dir: path.join(home, ".config", "Claude", "local-agent-mode-sessions", "skills-plugin"),
      source: "claude-app",
      owner: "Claude Desktop App",
    },
    { dir: path.join(home, ".agents", "skills"), source: "agents", owner: "Shared Agents" },
    { dir: path.join(home, ".codex", "skills"), source: "codex", owner: "Codex Skills" },
    { dir: "/usr/lib/chatgpt/resources/skills", source: "codex", owner: "ChatGPT Built-in" },
    { dir: "/run/media/okaab/Storage/Projects/skills", source: "projects", owner: "Projects" },
  ];

  for (const root of extraRoots) {
    if (!(await pathExists(root.dir))) continue;
    const files = await findSkillFiles(root.dir, 4);
    for (const file of files) {
      const raw = await fs.readFile(file, "utf8").catch(() => "");
      const fm = parseSkillFrontmatter(raw);
      const name = fm.name || path.basename(path.dirname(file));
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
    const content = await fs.readFile(match.path, "utf8");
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
  const dir = path.join(getT3SkillsDir(baseDir), slug);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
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
    const dir = path.join(getT3SkillsDir(baseDir), slug);
    if (await pathExists(dir)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  const state = await loadState(baseDir);
  delete state.skillEnabledById[skillId];
  await saveState(baseDir, state);
  return listAllGlobalSkills(baseDir);
}

// ============================================================================
// GLOBAL MCP SERVERS REGISTRY (ALL MCPs across Codex, Claude, Gemini, Plugins)
// ============================================================================

function parseTomlMcpServers(tomlContent: string): Array<{
  readonly name: string;
  readonly url?: string | undefined;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
}> {
  const servers = new Map<
    string,
    { name: string; url?: string; command?: string; args?: string[] }
  >();
  let currentName: string | null = null;
  let inSubTable = false;

  for (const rawLine of tomlContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch?.[1]) {
      const sec = sectionMatch[1].trim();
      const mcpMatch = /^mcp_servers\.([a-zA-Z0-9_"-]+)(?:\.(.+))?$/.exec(sec);
      if (mcpMatch?.[1]) {
        currentName = mcpMatch[1].replace(/^["']|["']$/g, "");
        inSubTable = Boolean(mcpMatch[2]);
        if (!servers.has(currentName)) {
          servers.set(currentName, { name: currentName });
        }
      } else {
        currentName = null;
        inSubTable = false;
      }
      continue;
    }
    if (!currentName || inSubTable) continue;
    const entry = servers.get(currentName)!;
    const urlMatch = /^url\s*=\s*"([^"]+)"/.exec(line);
    if (urlMatch?.[1]) entry.url = urlMatch[1];
    const cmdMatch = /^command\s*=\s*"([^"]+)"/.exec(line);
    if (cmdMatch?.[1]) entry.command = cmdMatch[1];
    const argsMatch = /^args\s*=\s*\[([^\]]*)\]/.exec(line);
    if (argsMatch?.[1] !== undefined) {
      entry.args = Array.from(argsMatch[1].matchAll(/"([^"]*)"/g)).map((m) => m[1]!);
    }
  }
  return Array.from(servers.values()).filter((s) => s.url || s.command);
}

export async function listAllGlobalMcps(baseDir: string): Promise<T3GlobalMcpsResponse> {
  const state = await loadState(baseDir);
  const home = getRealHomeDir();
  const byId = new Map<string, T3GlobalMcpRecord>();

  const registerMcp = (rec: T3GlobalMcpRecord) => {
    if (!byId.has(rec.id)) {
      byId.set(rec.id, rec);
    }
  };

  // 1. Custom user-added MCP servers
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
      enabled:
        typeof state.mcpEnabledById[custom.id] === "boolean"
          ? state.mcpEnabledById[custom.id]!
          : custom.enabled,
      removable: true,
    });
  }

  // 2. MCP servers from all discovered plugins (T3, Codex, Gemini, Claude Code, Claude App)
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
            : p.source === "codex-bundled" || p.source === "codex-runtime" || p.source === "codex-curated"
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
        enabled:
          typeof state.mcpEnabledById[id] === "boolean"
            ? state.mcpEnabledById[id]!
            : p.enabled && mcp.enabled,
        removable: false,
      });
    }
  }

  // 3. Codex config.toml (~/.codex/config.toml)
  const codexTomlPath = path.join(home, ".codex", "config.toml");
  if (await pathExists(codexTomlPath)) {
    const raw = await fs.readFile(codexTomlPath, "utf8").catch(() => "");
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
        enabled: state.mcpEnabledById[id] !== false,
        removable: false,
      });
    }
  }

  // 4. JSON MCP config files (Claude Code, Claude Desktop, Gemini)
  const jsonSources: ReadonlyArray<{
    readonly file: string;
    readonly source: T3GlobalMcpSource;
    readonly owner: string;
  }> = [
    { file: path.join(home, ".claude.json"), source: "claude", owner: "Claude Code" },
    {
      file: path.join(home, ".config", "Claude", "claude_desktop_config.json"),
      source: "claude-app",
      owner: "Claude Desktop",
    },
    { file: path.join(home, ".gemini", "settings.json"), source: "gemini", owner: "Gemini CLI" },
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
      const command =
        typeof def.command === "string" && def.command.trim() ? def.command.trim() : undefined;
      const args = Array.isArray(def.args)
        ? def.args.filter((a): a is string => typeof a === "string")
        : undefined;
      if (!url && !command) continue;
      const id = `${source}:${normalizeSlug(owner)}:${normalizeSlug(name)}`;
      const rawType = typeof def.type === "string" ? def.type.toLowerCase() : "";
      const type: T3GlobalMcpRecord["type"] =
        rawType === "streamable-http"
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
    // Also inspect project-scoped mcpServers inside ~/.claude.json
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
            `Claude (${path.basename(projPath) || "project"})`,
            js.file,
          );
        }
      }
    }
  }

  const mcps = Array.from(byId.values()).sort((a, b) => {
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
  const state = await loadState(baseDir);
  state.mcpEnabledById[mcpId] = enabled;
  await saveState(baseDir, state);
  return listAllGlobalMcps(baseDir);
}

export async function addCustomMcpServer(
  baseDir: string,
  input: {
    readonly name: string;
    readonly type: "http" | "streamable-http" | "stdio";
    readonly url?: string | undefined;
    readonly command?: string | undefined;
    readonly args?: ReadonlyArray<string> | undefined;
  },
): Promise<T3GlobalMcpsResponse> {
  const name = input.name.trim();
  if (!name) throw new Error("MCP server name is required.");
  const slug = normalizeSlug(name);
  if (!slug) throw new Error("MCP server name must contain letters or numbers.");
  if (input.type !== "stdio" && !input.url?.trim()) {
    throw new Error("MCP server URL is required for HTTP / Streamable-HTTP servers.");
  }
  if (input.type === "stdio" && !input.command?.trim()) {
    throw new Error("Command is required for Stdio MCP servers.");
  }
  const id = `custom:${slug}`;
  const state = await loadState(baseDir);
  state.customMcpServers = [
    ...state.customMcpServers.filter((m) => m.id !== id),
    {
      id,
      name,
      type: input.type,
      ...(input.url?.trim() ? { url: input.url.trim() } : {}),
      ...(input.command?.trim() ? { command: input.command.trim() } : {}),
      ...(input.args ? { args: input.args.filter((a) => a.trim().length > 0) } : {}),
      enabled: true,
    },
  ];
  state.mcpEnabledById[id] = true;
  await saveState(baseDir, state);
  return listAllGlobalMcps(baseDir);
}

export async function removeCustomMcpServer(
  baseDir: string,
  mcpId: string,
): Promise<T3GlobalMcpsResponse> {
  const state = await loadState(baseDir);
  state.customMcpServers = state.customMcpServers.filter((m) => m.id !== mcpId);
  delete state.mcpEnabledById[mcpId];
  await saveState(baseDir, state);
  return listAllGlobalMcps(baseDir);
}

// ============================================================================
// PROMPT ENRICHMENT FOR ACTIVE PLUGINS, SKILLS ($skill), AND MCPs (@mcp:name)
// ============================================================================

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
  if (!prompt || (!prompt.includes("@") && !prompt.includes("$"))) {
    return prompt;
  }

  const sections: string[] = [];
  let remainingBytes = MAX_TOTAL_INJECTED_BYTES;
  const injectedSkillPaths = new Set<string>();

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
            const content = await fs.readFile(skill.path, "utf8");
            const slice = content.slice(0, Math.min(MAX_INJECTED_SKILL_BYTES, remainingBytes));
            remainingBytes -= slice.length;
            injectedSkillPaths.add(skill.path);
            lines.push(`\n### Skill Instructions: ${skill.name}\n${slice}`);
            if (content.length > slice.length) {
              lines.push(`\n[Truncated — read full instructions from ${skill.path}]`);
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
        const content = await fs.readFile(skill.path, "utf8");
        const slice = content.slice(0, Math.min(MAX_INJECTED_SKILL_BYTES, remainingBytes));
        remainingBytes -= slice.length;
        injectedSkillPaths.add(skill.path);
        sections.push(
          `## Skill: $${skill.name} (${skill.ownerName})\nFile: ${skill.path}\n\n${slice}${
            content.length > slice.length ? `\n\n[Truncated — read full instructions from ${skill.path}]` : ""
          }`,
        );
      } catch {
        // ignore
      }
      if (remainingBytes <= 1024) break;
    }
  }

  if (sections.length === 0) return prompt;

  return `<t3_active_plugins>\nThe user invoked the following enabled T3 Code plugins, skills, or MCP servers. Follow their instructions and use their referenced files/tools as needed:\n\n${sections.join("\n\n---\n\n")}\n</t3_active_plugins>\n\n${prompt}`;
}
