// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-date -- Plain async plugin store installer outside any Effect runtime: runs the install command, downloads plugin icons, and stages installs in timestamped temp directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

export type T3StoreSource = "codex-store" | "claude-store";

export interface T3StoreSkillSummary {
  readonly name: string;
  readonly description: string;
}

export interface T3StorePluginItem {
  readonly storeId: string;
  readonly slug: string;
  readonly displayName: string;
  readonly shortDescription: string;
  readonly longDescription: string;
  readonly developerName: string;
  readonly category: string;
  readonly version: string;
  readonly store: T3StoreSource;
  readonly iconUrl?: string | undefined;
  readonly websiteUrl?: string | undefined;
  readonly repositoryUrl?: string | undefined;
  readonly brandColor?: string | undefined;
  readonly keywords: ReadonlyArray<string>;
  readonly capabilities: ReadonlyArray<string>;
  readonly defaultPrompts: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<T3StoreSkillSummary>;
  readonly installed?: boolean | undefined;
}

export interface T3StoreQueryResponse {
  readonly items: ReadonlyArray<T3StorePluginItem>;
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly totalPages: number;
  readonly storeCounts: {
    readonly all: number;
    readonly codex: number;
    readonly claude: number;
  };
  readonly categories: ReadonlyArray<{ readonly name: string; readonly count: number }>;
}

interface IndexedStoreEntry {
  readonly item: T3StorePluginItem;
  readonly searchHaystack: string;
  readonly localSourceDir?: string | undefined;
  readonly gitSubdir?: string | undefined;
}

let cachedIndexPromise: Promise<IndexedStoreEntry[]> | null = null;

function getRealHomeDir(): string {
  return process.env.T3CODE_REAL_HOME || NodeOS.homedir();
}

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch {
    return false;
  }
}

async function findCodexCatalogFiles(): Promise<string[]> {
  const dir = NodePath.join(getRealHomeDir(), ".codex", "cache", "remote_plugin_catalog");
  if (!(await pathExists(dir))) return [];
  try {
    const files = await NodeFSP.readdir(dir);
    return files.filter((f) => f.endsWith(".json")).map((f) => NodePath.join(dir, f));
  } catch {
    return [];
  }
}

async function buildStoreIndex(): Promise<IndexedStoreEntry[]> {
  const entries: IndexedStoreEntry[] = [];
  const seenStoreIds = new Set<string>();

  // 1. Codex / ChatGPT Remote Plugin Store Catalog (~16,140 plugins)
  const codexCatalogFiles = await findCodexCatalogFiles();
  for (const catalogFile of codexCatalogFiles) {
    try {
      const raw = await NodeFSP.readFile(catalogFile, "utf8");
      const parsed = JSON.parse(raw) as { plugins?: unknown[] };
      const plugins = Array.isArray(parsed.plugins) ? parsed.plugins : [];
      for (const rawPlugin of plugins) {
        if (!rawPlugin || typeof rawPlugin !== "object") continue;
        const p = rawPlugin as Record<string, unknown>;
        if (p.status !== "AVAILABLE" || p.discoverability !== "LISTED") continue;
        const release =
          p.release && typeof p.release === "object"
            ? (p.release as Record<string, unknown>)
            : null;
        if (!release) continue;
        const iface =
          release.interface && typeof release.interface === "object"
            ? (release.interface as Record<string, unknown>)
            : {};

        const rawId = typeof p.id === "string" ? p.id : "";
        const rawName = typeof p.name === "string" ? p.name : "";
        const displayName =
          (typeof release.display_name === "string" && release.display_name.trim()) ||
          rawName ||
          rawId;
        if (!displayName) continue;

        const storeId = `codex:${rawId || rawName}`;
        if (seenStoreIds.has(storeId)) continue;
        seenStoreIds.add(storeId);

        const slug =
          rawName && !rawName.startsWith("app-")
            ? normalizeSlug(rawName)
            : normalizeSlug(displayName) || normalizeSlug(rawName || rawId);

        const shortDescription =
          (typeof iface.short_description === "string" && iface.short_description.trim()) ||
          (typeof release.description === "string" && release.description.trim().slice(0, 140)) ||
          "Codex Store plugin";

        const longDescription =
          (typeof iface.long_description === "string" && iface.long_description.trim()) ||
          (typeof release.description === "string" && release.description.trim()) ||
          shortDescription;

        const developerName =
          (typeof iface.developer_name === "string" && iface.developer_name.trim()) ||
          (typeof p.creator_name === "string" && p.creator_name.trim()) ||
          "Codex Store";

        const category = (typeof iface.category === "string" && iface.category.trim()) || "Other";

        const version = (typeof release.version === "string" && release.version.trim()) || "1.0.0";

        const iconUrl =
          (typeof iface.composer_icon_url === "string" && iface.composer_icon_url.trim()) ||
          (typeof iface.logo_url === "string" && iface.logo_url.trim()) ||
          undefined;

        const websiteUrl =
          (typeof iface.website_url === "string" && iface.website_url.trim()) || undefined;

        const brandColor =
          (typeof iface.brand_color === "string" && iface.brand_color.trim()) || undefined;

        const keywords = Array.isArray(release.keywords)
          ? release.keywords.filter((k): k is string => typeof k === "string").slice(0, 12)
          : [];

        const capabilities = Array.isArray(iface.capabilities)
          ? iface.capabilities.filter((c): c is string => typeof c === "string").slice(0, 8)
          : [];

        const rawPrompts = Array.isArray(iface.default_prompts)
          ? iface.default_prompts
          : Array.isArray(iface.default_prompt)
            ? iface.default_prompt
            : typeof iface.default_prompt === "string"
              ? [iface.default_prompt]
              : [];
        const defaultPrompts = rawPrompts
          .filter((pr): pr is string => typeof pr === "string" && pr.trim().length > 0)
          .slice(0, 5);

        const skills: T3StoreSkillSummary[] = [];
        if (Array.isArray(release.skills)) {
          for (const rs of release.skills) {
            if (!rs || typeof rs !== "object") continue;
            const s = rs as Record<string, unknown>;
            const sName = typeof s.name === "string" ? s.name.trim() : "";
            if (!sName) continue;
            const sDesc =
              typeof s.description === "string" ? s.description.trim().slice(0, 260) : "";
            skills.push({ name: sName, description: sDesc });
          }
        }

        const item: T3StorePluginItem = {
          storeId,
          slug,
          displayName,
          shortDescription,
          longDescription,
          developerName,
          category,
          version,
          store: "codex-store",
          ...(iconUrl ? { iconUrl } : {}),
          ...(websiteUrl ? { websiteUrl } : {}),
          ...(brandColor ? { brandColor } : {}),
          keywords,
          capabilities,
          defaultPrompts,
          skills,
        };

        const searchHaystack = [
          displayName,
          slug,
          shortDescription,
          developerName,
          category,
          ...keywords,
          ...skills.map((s) => s.name),
        ]
          .join(" ")
          .toLowerCase();

        entries.push({ item, searchHaystack });
      }
    } catch {
      // ignore corrupt catalog file
    }
  }

  // 2. Claude Code Official Marketplaces (~/.claude/plugins/marketplaces/*/.claude-plugin/marketplace.json)
  const seenClaudeSlugs = new Set<string>();
  const mpRoot = NodePath.join(getRealHomeDir(), ".claude", "plugins", "marketplaces");
  if (await pathExists(mpRoot)) {
    const mpDirs = await NodeFSP.readdir(mpRoot, { withFileTypes: true }).catch(() => []);
    for (const mp of mpDirs) {
      if (!mp.isDirectory() || mp.name.startsWith(".")) continue;
      const mpDir = NodePath.join(mpRoot, mp.name);
      const mpFile = NodePath.join(mpDir, ".claude-plugin", "marketplace.json");
      if (!(await pathExists(mpFile))) continue;
      try {
        const raw = await NodeFSP.readFile(mpFile, "utf8");
        const parsed = JSON.parse(raw) as { plugins?: unknown[] };
        const plugins = Array.isArray(parsed.plugins) ? parsed.plugins : [];
        for (const rawPlug of plugins) {
          if (!rawPlug || typeof rawPlug !== "object") continue;
          const p = rawPlug as Record<string, unknown>;
          const rawName = typeof p.name === "string" ? p.name.trim() : "";
          if (!rawName) continue;
          const slug = normalizeSlug(rawName);
          if (!slug) continue;
          const storeId = `claude-mp:${mp.name}:${slug}`;
          if (seenStoreIds.has(storeId)) continue;
          seenStoreIds.add(storeId);
          seenClaudeSlugs.add(slug);

          const displayName =
            (typeof p.displayName === "string" && p.displayName.trim()) ||
            rawName
              .split(/[-_]+/)
              .filter(Boolean)
              .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
              .join(" ");

          const desc =
            (typeof p.description === "string" && p.description.trim()) ||
            "Claude Official Marketplace plugin";

          const authorObj =
            p.author && typeof p.author === "object"
              ? (p.author as Record<string, unknown>)
              : undefined;
          const developerName =
            (typeof authorObj?.name === "string" && authorObj.name.trim()) ||
            (typeof p.author === "string" && p.author.trim()) ||
            "Claude Official";

          const rawCat = typeof p.category === "string" ? p.category.trim() : "";
          const category = rawCat
            ? rawCat.charAt(0).toUpperCase() + rawCat.slice(1)
            : "Developer Tools";

          const version = (typeof p.version === "string" && p.version.trim()) || "1.0.0";

          let localSourceDir: string | undefined;
          let repositoryUrl: string | undefined;
          let gitSubdir: string | undefined;
          if (typeof p.source === "string" && p.source.trim()) {
            const candidate = NodePath.resolve(mpDir, p.source.trim());
            if (candidate.startsWith(mpDir) && (await pathExists(candidate))) {
              localSourceDir = candidate;
            }
          } else if (p.source && typeof p.source === "object") {
            const srcObj = p.source as Record<string, unknown>;
            if (typeof srcObj.url === "string" && srcObj.url.trim()) {
              repositoryUrl = srcObj.url.trim();
            }
            if (typeof srcObj.path === "string" && srcObj.path.trim()) {
              gitSubdir = srcObj.path.trim().replace(/^\/+/, "");
            }
          }

          const websiteUrl =
            (typeof p.homepage === "string" && p.homepage.trim()) || repositoryUrl || undefined;

          const item: T3StorePluginItem = {
            storeId,
            slug,
            displayName,
            shortDescription: desc.slice(0, 140),
            longDescription: desc,
            developerName,
            category,
            version,
            store: "claude-store",
            brandColor: "#d97757",
            ...(websiteUrl ? { websiteUrl } : {}),
            ...(repositoryUrl ? { repositoryUrl } : {}),
            keywords: ["claude", "claude-official", mp.name, ...(rawCat ? [rawCat] : [])],
            capabilities: [],
            defaultPrompts: [],
            skills: [],
          };

          const searchHaystack = [
            displayName,
            slug,
            desc,
            developerName,
            category,
            "claude official",
            repositoryUrl ?? "",
          ]
            .join(" ")
            .toLowerCase();

          entries.push({
            item,
            searchHaystack,
            ...(localSourceDir ? { localSourceDir } : {}),
            ...(gitSubdir ? { gitSubdir } : {}),
          });
        }
      } catch {
        // ignore corrupt marketplace.json
      }
    }
  }

  // 3. Claude Plugin Store Directory (~3,785 plugins)
  const claudeDirFile = NodePath.join(
    getRealHomeDir(),
    ".claude",
    "plugins",
    "plugin-directory-cache-v2.json",
  );
  if (await pathExists(claudeDirFile)) {
    try {
      const raw = await NodeFSP.readFile(claudeDirFile, "utf8");
      const parsed = JSON.parse(raw) as { listings?: unknown[] };
      const listings = Array.isArray(parsed.listings) ? parsed.listings : [];
      for (const rawListing of listings) {
        if (!rawListing || typeof rawListing !== "object") continue;
        const l = rawListing as Record<string, unknown>;
        const rawId = typeof l.id === "string" ? l.id : "";
        const displayName = typeof l.name === "string" ? l.name.trim() : "";
        if (!displayName) continue;

        const slug = normalizeSlug(displayName) || normalizeSlug(rawId);
        if (seenClaudeSlugs.has(slug)) continue;

        const storeId = `claude:${rawId || slug}`;
        if (seenStoreIds.has(storeId)) continue;
        seenStoreIds.add(storeId);
        seenClaudeSlugs.add(slug);
        const summary =
          (typeof l.summary === "string" && l.summary.trim()) || "Claude Directory plugin";
        const release =
          l.release && typeof l.release === "object" ? (l.release as Record<string, unknown>) : {};
        const version = (typeof release.version === "string" && release.version.trim()) || "1.0.0";
        const source =
          l.source && typeof l.source === "object" ? (l.source as Record<string, unknown>) : {};
        const repo =
          source.repository && typeof source.repository === "object"
            ? (source.repository as Record<string, unknown>)
            : {};
        const repositoryUrl =
          typeof repo.url === "string" && repo.url.trim() ? repo.url.trim() : undefined;
        const links =
          l.links && typeof l.links === "object" ? (l.links as Record<string, unknown>) : {};
        const websiteUrl =
          (typeof links.homepage === "string" && links.homepage.trim()) ||
          repositoryUrl ||
          undefined;

        let developerName = "Claude Directory";
        if (repositoryUrl) {
          const m = /github\.com\/([^/]+)\//i.exec(repositoryUrl);
          if (m?.[1]) developerName = m[1];
        }

        const item: T3StorePluginItem = {
          storeId,
          slug,
          displayName,
          shortDescription: summary.slice(0, 140),
          longDescription: summary,
          developerName,
          category: "Developer Tools",
          version,
          store: "claude-store",
          ...(websiteUrl ? { websiteUrl } : {}),
          ...(repositoryUrl ? { repositoryUrl } : {}),
          keywords: Array.isArray(l.surfaces)
            ? l.surfaces.filter((s): s is string => typeof s === "string")
            : [],
          capabilities: [],
          defaultPrompts: [],
          skills: [],
        };

        const searchHaystack = [displayName, slug, summary, developerName, repositoryUrl ?? ""]
          .join(" ")
          .toLowerCase();

        entries.push({ item, searchHaystack });
      }
    } catch {
      // ignore
    }
  }

  // Sort: well-known & featured plugins with skills/icons first, then richer metadata, then alphabetically
  const FEATURED_SLUGS = new Set([
    "github",
    "figma",
    "linear",
    "notion",
    "slack",
    "atlassian",
    "supabase",
    "cloudflare",
    "clerk",
    "vercel",
    "stripe",
    "sentry",
    "postman",
    "openseo",
    "mobbin",
    "gmail",
    "google-drive",
    "google-calendar",
    "superpowers",
    "frontend-design",
  ]);
  entries.sort((a, b) => {
    const aFeatured = FEATURED_SLUGS.has(a.item.slug) ? 10 : 0;
    const bFeatured = FEATURED_SLUGS.has(b.item.slug) ? 10 : 0;
    const aScore =
      aFeatured +
      (a.item.skills.length > 0 ? 4 : 0) +
      (a.item.iconUrl ? 2 : 0) +
      (a.item.defaultPrompts.length > 0 ? 1 : 0);
    const bScore =
      bFeatured +
      (b.item.skills.length > 0 ? 4 : 0) +
      (b.item.iconUrl ? 2 : 0) +
      (b.item.defaultPrompts.length > 0 ? 1 : 0);
    if (aScore !== bScore) return bScore - aScore;
    return a.item.displayName.localeCompare(b.item.displayName);
  });

  return entries;
}

export async function getStoreIndex(): Promise<IndexedStoreEntry[]> {
  if (!cachedIndexPromise) {
    cachedIndexPromise = buildStoreIndex();
  }
  return cachedIndexPromise;
}

export async function queryStoreCatalog(input: {
  readonly query?: string | undefined;
  readonly store?: "all" | T3StoreSource | undefined;
  readonly category?: string | undefined;
  readonly hasSkillsOnly?: boolean | undefined;
  readonly page?: number | undefined;
  readonly pageSize?: number | undefined;
  readonly installedSlugs: ReadonlySet<string>;
}): Promise<T3StoreQueryResponse> {
  const index = await getStoreIndex();

  let codexCount = 0;
  let claudeCount = 0;
  const categoryMap = new Map<string, number>();

  for (const entry of index) {
    if (entry.item.store === "codex-store") codexCount += 1;
    else claudeCount += 1;
    if (!input.store || input.store === "all" || entry.item.store === input.store) {
      categoryMap.set(entry.item.category, (categoryMap.get(entry.item.category) ?? 0) + 1);
    }
  }

  const q = (input.query ?? "").trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const storeFilter = input.store ?? "all";
  const categoryFilter = input.category && input.category !== "all" ? input.category : null;
  const hasSkillsOnly = input.hasSkillsOnly === true;

  const matched: T3StorePluginItem[] = [];
  for (const entry of index) {
    const item = entry.item;
    if (storeFilter !== "all" && item.store !== storeFilter) continue;
    if (categoryFilter && item.category !== categoryFilter) continue;
    if (hasSkillsOnly && item.skills.length === 0) continue;
    if (terms.length > 0) {
      let ok = true;
      for (const term of terms) {
        if (!entry.searchHaystack.includes(term)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }
    matched.push(item);
  }

  const pageSize = Math.min(Math.max(input.pageSize ?? 36, 1), 100);
  const total = matched.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(input.page ?? 1, 1), totalPages);
  const start = (page - 1) * pageSize;
  const pageItems = matched.slice(start, start + pageSize).map((item) => ({
    ...item,
    installed: input.installedSlugs.has(item.slug),
  }));

  const categories = Array.from(categoryMap.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  return {
    items: pageItems,
    total,
    page,
    pageSize,
    totalPages,
    storeCounts: {
      all: index.length,
      codex: codexCount,
      claude: claudeCount,
    },
    categories,
  };
}

async function tryDownloadIcon(url: string, destFile: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return false;
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > 2 * 1024 * 1024) return false;
    await NodeFSP.mkdir(NodePath.dirname(destFile), { recursive: true });
    await NodeFSP.writeFile(destFile, buf);
    return true;
  } catch {
    return false;
  }
}

export async function installPluginFromStore(
  baseDir: string,
  storeId: string,
): Promise<{ readonly installedSlug: string; readonly displayName: string }> {
  const index = await getStoreIndex();
  const found = index.find((e) => e.item.storeId === storeId);
  if (!found) {
    throw new Error(`Store plugin '${storeId}' was not found in the catalog.`);
  }
  const item = found.item;
  const destDir = NodePath.join(baseDir, "plugins", "store", item.slug);
  await NodeFSP.mkdir(NodePath.dirname(destDir), { recursive: true });

  // Fast path: local official Claude marketplace directory on disk
  if (found.localSourceDir && (await pathExists(found.localSourceDir))) {
    await NodeFSP.rm(destDir, { recursive: true, force: true });
    await NodeFSP.cp(found.localSourceDir, destDir, {
      recursive: true,
      force: true,
      filter: (src) =>
        NodePath.basename(src) !== ".git" && NodePath.basename(src) !== "node_modules",
    });
    return { installedSlug: item.slug, displayName: item.displayName };
  }

  // For Claude Store plugins backed by a public GitHub repo, try shallow git clone first
  if (
    item.store === "claude-store" &&
    item.repositoryUrl &&
    /^https:\/\/github\.com\//i.test(item.repositoryUrl)
  ) {
    const tmpClone = `${destDir}.tmp-${Date.now()}`;
    try {
      await execFileAsync("/usr/bin/git", ["clone", "--depth", "1", item.repositoryUrl, tmpClone], {
        timeout: 25_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      const sourceRoot = found.gitSubdir ? NodePath.join(tmpClone, found.gitSubdir) : tmpClone;
      if (!(await pathExists(sourceRoot))) {
        throw new Error(`Subdirectory '${found.gitSubdir}' not found in repository`);
      }
      await NodeFSP.rm(destDir, { recursive: true, force: true });
      if (found.gitSubdir) {
        await NodeFSP.cp(sourceRoot, destDir, { recursive: true, force: true });
        await NodeFSP.rm(tmpClone, { recursive: true, force: true }).catch(() => {});
      } else {
        await NodeFSP.rm(NodePath.join(tmpClone, ".git"), { recursive: true, force: true }).catch(
          () => {},
        );
        await NodeFSP.rename(tmpClone, destDir);
      }
      // Ensure .codex-plugin/plugin.json or .claude-plugin/plugin.json exists so metadata is complete
      const manifestPath = NodePath.join(destDir, ".codex-plugin", "plugin.json");
      if (
        !(await pathExists(manifestPath)) &&
        !(await pathExists(NodePath.join(destDir, ".claude-plugin", "plugin.json"))) &&
        !(await pathExists(NodePath.join(destDir, "plugin.json")))
      ) {
        await NodeFSP.mkdir(NodePath.dirname(manifestPath), { recursive: true });
        await NodeFSP.writeFile(
          manifestPath,
          `${JSON.stringify(
            {
              name: item.slug,
              version: item.version,
              description: item.longDescription,
              homepage: item.websiteUrl ?? item.repositoryUrl,
              repository: item.repositoryUrl,
              author: { name: item.developerName },
              skills: "./skills/",
              interface: {
                displayName: item.displayName,
                shortDescription: item.shortDescription,
                longDescription: item.longDescription,
                developerName: item.developerName,
                category: item.category,
                websiteURL: item.websiteUrl ?? item.repositoryUrl,
              },
            },
            null,
            2,
          )}\n`,
          "utf8",
        );
      }
      return { installedSlug: item.slug, displayName: item.displayName };
    } catch {
      await NodeFSP.rm(tmpClone, { recursive: true, force: true }).catch(() => {});
      // Fall through to manifest generation below
    }
  }

  // Generate complete T3/Codex plugin directory
  await NodeFSP.rm(destDir, { recursive: true, force: true });
  await NodeFSP.mkdir(NodePath.join(destDir, ".codex-plugin"), { recursive: true });

  let localIconRel: string | undefined;
  if (item.iconUrl) {
    const iconFile = NodePath.join(destDir, "assets", "icon.png");
    if (await tryDownloadIcon(item.iconUrl, iconFile)) {
      localIconRel = "./assets/icon.png";
    }
  }

  const manifest = {
    name: item.slug,
    version: item.version,
    description: item.longDescription,
    author: { name: item.developerName },
    ...(item.websiteUrl ? { homepage: item.websiteUrl } : {}),
    ...(item.repositoryUrl ? { repository: item.repositoryUrl } : {}),
    keywords: item.keywords,
    skills: "./skills/",
    interface: {
      displayName: item.displayName,
      shortDescription: item.shortDescription,
      longDescription: item.longDescription,
      developerName: item.developerName,
      category: item.category,
      capabilities: item.capabilities,
      ...(item.brandColor ? { brandColor: item.brandColor } : {}),
      ...(item.websiteUrl ? { websiteURL: item.websiteUrl } : {}),
      ...(localIconRel ? { composerIcon: localIconRel, logo: localIconRel } : {}),
      ...(item.iconUrl ? { remoteIconUrl: item.iconUrl } : {}),
      defaultPrompt: item.defaultPrompts,
    },
    storeOrigin: {
      store: item.store,
      storeId: item.storeId,
    },
  };

  await NodeFSP.writeFile(
    NodePath.join(destDir, ".codex-plugin", "plugin.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  // Materialize skills into skills/<skill-slug>/SKILL.md
  const skillsToWrite =
    item.skills.length > 0
      ? item.skills
      : [
          {
            name: item.slug,
            description: item.longDescription,
          },
        ];

  for (const skill of skillsToWrite) {
    const skillSlug = normalizeSlug(skill.name) || item.slug;
    const skillDir = NodePath.join(destDir, "skills", skillSlug);
    await NodeFSP.mkdir(skillDir, { recursive: true });
    const safeDesc = skill.description.replace(/\r?\n/g, " ").replace(/"/g, '\\"');
    const md = [
      "---",
      `name: ${skill.name}`,
      `description: "${safeDesc}"`,
      "---",
      "",
      `# ${item.displayName}: ${skill.name}`,
      "",
      skill.description || item.longDescription,
      "",
      ...(item.websiteUrl ? [`Reference: ${item.websiteUrl}`, ""] : []),
      ...(item.defaultPrompts.length > 0
        ? ["## Example Prompts", ...item.defaultPrompts.map((pr) => `- ${pr}`), ""]
        : []),
    ].join("\n");
    await NodeFSP.writeFile(NodePath.join(skillDir, "SKILL.md"), md, "utf8");
  }

  return { installedSlug: item.slug, displayName: item.displayName };
}
