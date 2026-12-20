// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-date -- Standalone ACP worker process outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const DEFAULT_NVIDIA_BUILD_BASE_URL = "https://integrate.api.nvidia.com/v1";

export interface NvidiaBuildModelEntry {
  readonly slug: string;
  readonly name: string;
  readonly shortName: string;
  readonly ownedBy?: string;
  readonly contextWindow?: number;
  readonly supportsTools: boolean;
  readonly supportsThinking: boolean;
  readonly supportsVision: boolean;
  readonly supportedEndpoints?: ReadonlyArray<string>;
  readonly isDefault?: boolean;
}

export interface NvidiaBuildCatalogResult {
  readonly models: ReadonlyArray<NvidiaBuildModelEntry>;
  readonly nonChatModels: ReadonlyArray<NvidiaBuildModelEntry>;
  readonly source: "live" | "cache" | "fallback";
  readonly authRejected: boolean;
  readonly errorMessage?: string;
}

interface RawNvidiaModel {
  readonly id?: unknown;
  readonly owned_by?: unknown;
  readonly context_window?: unknown;
  readonly model_type?: unknown;
  readonly supports_tools?: unknown;
  readonly supports_thinking?: unknown;
  readonly supported_endpoints?: unknown;
}

const PREFERRED_DEFAULT_SLUGS: ReadonlyArray<string> = [
  "nvidia/nemotron-3.5-super-vl-120b-a12b",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
  "qwen/qwen4-35b-a3b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "poolside/laguna-xs-2.1",
  "moonshotai/kimi-k3.1-pro",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "z-ai/glm-5.3-flash",
  "minimaxai/minimax-m3.1-flash",
];

export const FALLBACK_NVIDIA_BUILD_MODELS: ReadonlyArray<NvidiaBuildModelEntry> = [
  {
    slug: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    name: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    shortName: "nemotron-3.5-super-vl-120b-a12b",
    ownedBy: "nvidia",
    supportsTools: true,
    supportsThinking: true,
    supportsVision: true,
    isDefault: true,
  },
  {
    slug: "nvidia/nemotron-3.5-lightning-30b-a3b",
    name: "nvidia/nemotron-3.5-lightning-30b-a3b",
    shortName: "nemotron-3.5-lightning-30b-a3b",
    ownedBy: "nvidia",
    supportsTools: true,
    supportsThinking: true,
    supportsVision: false,
  },
  {
    slug: "qwen/qwen4-35b-a3b",
    name: "qwen/qwen4-35b-a3b",
    shortName: "qwen4-35b-a3b",
    ownedBy: "qwen",
    contextWindow: 1048576,
    supportsTools: true,
    supportsThinking: true,
    supportsVision: true,
  },
  {
    slug: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    name: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
    shortName: "nemotron-3-nano-omni-30b-a3b-reasoning",
    ownedBy: "nvidia",
    supportsTools: true,
    supportsThinking: true,
    supportsVision: false,
  },
  {
    slug: "poolside/laguna-xs-2.1",
    name: "poolside/laguna-xs-2.1",
    shortName: "laguna-xs-2.1",
    ownedBy: "poolside",
    supportsTools: true,
    supportsThinking: false,
    supportsVision: false,
  },
  {
    slug: "moonshotai/kimi-k3.1-pro",
    name: "moonshotai/kimi-k3.1-pro",
    shortName: "kimi-k3.1-pro",
    ownedBy: "moonshotai",
    contextWindow: 1048576,
    supportsTools: true,
    supportsThinking: true,
    supportsVision: true,
  },
];

export function normalizeNvidiaBaseUrl(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return DEFAULT_NVIDIA_BUILD_BASE_URL;
  return trimmed.replace(/\/+$/, "");
}

function shortModelLabel(id: string): string {
  const slash = id.indexOf("/");
  if (slash === -1) return id;
  const tail = id.slice(slash + 1).trim();
  return tail || id;
}

export function isLikelyNonChatModel(
  entry: Pick<NvidiaBuildModelEntry, "slug" | "supportedEndpoints"> & {
    readonly modelType?: string;
  },
): boolean {
  if (
    entry.supportedEndpoints &&
    entry.supportedEndpoints.length > 0 &&
    !entry.supportedEndpoints.includes("/v1/chat/completions")
  ) {
    return true;
  }
  const modelType = entry.modelType?.toLowerCase() ?? "";
  if (modelType === "embedding" || modelType === "rerank" || modelType === "decision") {
    return true;
  }
  const lower = entry.slug.toLowerCase();
  return (
    lower.includes("embed") ||
    lower.includes("nvclip") ||
    lower.includes("rerank") ||
    lower.includes("nemoretriever") ||
    lower.includes("gliner") ||
    lower.includes("video-detector") ||
    lower.includes("decision") ||
    lower.includes("decider")
  );
}

export function parseNvidiaModelsPayload(rawJson: unknown): ReadonlyArray<NvidiaBuildModelEntry> {
  return splitNvidiaModelsPayload(rawJson).chatModels;
}

export function splitNvidiaModelsPayload(rawJson: unknown): {
  readonly chatModels: ReadonlyArray<NvidiaBuildModelEntry>;
  readonly nonChatModels: ReadonlyArray<NvidiaBuildModelEntry>;
} {
  if (typeof rawJson !== "object" || rawJson === null) {
    return { chatModels: [], nonChatModels: [] };
  }
  const data = (rawJson as { readonly data?: unknown }).data;
  if (!Array.isArray(data)) {
    return { chatModels: [], nonChatModels: [] };
  }

  const seen = new Set<string>();
  const chatModels: NvidiaBuildModelEntry[] = [];
  const nonChatModels: NvidiaBuildModelEntry[] = [];

  for (const item of data) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item as RawNvidiaModel;
    if (typeof raw.id !== "string") continue;
    const slug = raw.id.trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const ownedBy =
      typeof raw.owned_by === "string" && raw.owned_by.trim()
        ? raw.owned_by.trim()
        : slug.includes("/")
          ? slug.split("/")[0]
          : undefined;
    const contextWindow =
      typeof raw.context_window === "number" && Number.isFinite(raw.context_window)
        ? raw.context_window
        : undefined;
    const supportedEndpoints = Array.isArray(raw.supported_endpoints)
      ? raw.supported_endpoints.filter((ep): ep is string => typeof ep === "string")
      : undefined;
    const modelType = typeof raw.model_type === "string" ? raw.model_type.toLowerCase() : "";
    const nonChat = isLikelyNonChatModel({
      slug,
      ...(supportedEndpoints ? { supportedEndpoints } : {}),
      ...(modelType ? { modelType } : {}),
    });
    const supportsVision = modelType === "vlm" || slug.toLowerCase().includes("-vl");
    const supportsTools =
      typeof raw.supports_tools === "boolean"
        ? raw.supports_tools
        : !nonChat && !/guard|riva-translate|starcoder2|ising-calibration/i.test(slug);
    const supportsThinking =
      typeof raw.supports_thinking === "boolean"
        ? raw.supports_thinking
        : !nonChat && /reason|thinking|r1|kimi|qwen|nemotron|glm/i.test(slug);

    const entry: NvidiaBuildModelEntry = {
      slug,
      name: slug,
      shortName: shortModelLabel(slug),
      ...(ownedBy ? { ownedBy } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      supportsTools,
      supportsThinking,
      supportsVision,
      ...(supportedEndpoints && supportedEndpoints.length > 0 ? { supportedEndpoints } : {}),
    };

    if (nonChat) {
      nonChatModels.push(entry);
    } else {
      chatModels.push(entry);
    }
  }

  return {
    chatModels: sortAndMarkDefaultModels(chatModels),
    nonChatModels: nonChatModels.sort((a, b) => a.slug.localeCompare(b.slug)),
  };
}

function sortAndMarkDefaultModels(
  models: ReadonlyArray<NvidiaBuildModelEntry>,
): ReadonlyArray<NvidiaBuildModelEntry> {
  if (models.length === 0) return [];

  const preferredRank = new Map(PREFERRED_DEFAULT_SLUGS.map((slug, idx) => [slug, idx]));
  const score = (entry: NvidiaBuildModelEntry): number => {
    const pref = preferredRank.get(entry.slug);
    if (pref !== undefined) return pref;
    if (isLikelyNonChatModel(entry)) return 3_000;
    if (entry.supportsTools && entry.supportsThinking) return 1_000;
    if (entry.supportsTools) return 1_500;
    return 2_000;
  };

  const sorted = [...models].sort((a, b) => {
    const diff = score(a) - score(b);
    return diff !== 0 ? diff : a.slug.localeCompare(b.slug);
  });

  const defaultIdx = sorted.findIndex((entry) => !isLikelyNonChatModel(entry));
  const resolvedDefaultIdx = defaultIdx === -1 ? 0 : defaultIdx;

  return sorted.map((entry, idx) =>
    idx === resolvedDefaultIdx ? { ...entry, isDefault: true } : entry,
  );
}

function readModelCache(cacheFile: string | undefined): {
  readonly models: ReadonlyArray<NvidiaBuildModelEntry>;
  readonly nonChatModels: ReadonlyArray<NvidiaBuildModelEntry>;
} | null {
  if (!cacheFile) return null;
  try {
    const raw = JSON.parse(NodeFS.readFileSync(cacheFile, "utf8")) as {
      readonly models?: unknown;
      readonly nonChatModels?: unknown;
    };
    if (!Array.isArray(raw.models) || raw.models.length === 0) return null;
    const isValid = (item: unknown): item is NvidiaBuildModelEntry =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as NvidiaBuildModelEntry).slug === "string" &&
      (item as NvidiaBuildModelEntry).slug.trim().length > 0;

    const rawModels = raw.models.filter(isValid);
    const rawNonChat = Array.isArray(raw.nonChatModels) ? raw.nonChatModels.filter(isValid) : [];
    const models = rawModels.filter((entry) => !isLikelyNonChatModel(entry));
    const nonChatBySlug = new Map<string, NvidiaBuildModelEntry>();
    for (const entry of [...rawModels.filter((e) => isLikelyNonChatModel(e)), ...rawNonChat]) {
      nonChatBySlug.set(entry.slug, entry);
    }
    return models.length > 0
      ? {
          models: sortAndMarkDefaultModels(models),
          nonChatModels: [...nonChatBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug)),
        }
      : null;
  } catch {
    return null;
  }
}

function writeModelCache(
  cacheFile: string | undefined,
  models: ReadonlyArray<NvidiaBuildModelEntry>,
  nonChatModels: ReadonlyArray<NvidiaBuildModelEntry>,
): void {
  if (!cacheFile || models.length === 0) return;
  try {
    NodeFS.mkdirSync(NodePath.dirname(cacheFile), { recursive: true, mode: 0o700 });
    const tmp = `${cacheFile}.tmp-${process.pid}-${Date.now()}`;
    NodeFS.writeFileSync(
      tmp,
      `${JSON.stringify({ updatedAt: new Date().toISOString(), models, nonChatModels }, null, 2)}
`,
      { mode: 0o600 },
    );
    NodeFS.renameSync(tmp, cacheFile);
  } catch {
    // Best-effort model cache write.
  }
}

async function queryModelsEndpoint(
  baseUrl: string,
  apiKey: string | undefined,
): Promise<
  | {
      readonly ok: true;
      readonly models: ReadonlyArray<NvidiaBuildModelEntry>;
      readonly nonChatModels: ReadonlyArray<NvidiaBuildModelEntry>;
    }
  | { readonly ok: false; readonly status: number; readonly message: string }
> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  try {
    const response = await fetch(`${baseUrl}/models`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      return {
        ok: false,
        status: response.status,
        message: `HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      };
    }
    const json = (await response.json()) as unknown;
    const { chatModels, nonChatModels } = splitNvidiaModelsPayload(json);
    if (chatModels.length === 0) {
      return {
        ok: false,
        status: 200,
        message: "Nvidia Build /models returned no chat-compatible models.",
      };
    }
    return { ok: true, models: chatModels, nonChatModels };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function fetchNvidiaBuildModels(input: {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly cacheFile?: string;
}): Promise<NvidiaBuildCatalogResult> {
  const baseUrl = normalizeNvidiaBaseUrl(input.baseUrl);
  const apiKey = input.apiKey?.trim() || undefined;

  const primary = await queryModelsEndpoint(baseUrl, apiKey);
  if (primary.ok) {
    writeModelCache(input.cacheFile, primary.models, primary.nonChatModels);
    return {
      models: primary.models,
      nonChatModels: primary.nonChatModels,
      source: "live",
      authRejected: false,
    };
  }

  const authRejected = Boolean(apiKey && (primary.status === 401 || primary.status === 403));

  // If an invalid API key caused 401/403, try unauthenticated /models so the catalog still populates.
  if (authRejected) {
    const unauthenticated = await queryModelsEndpoint(baseUrl, undefined);
    if (unauthenticated.ok) {
      writeModelCache(input.cacheFile, unauthenticated.models, unauthenticated.nonChatModels);
      return {
        models: unauthenticated.models,
        nonChatModels: unauthenticated.nonChatModels,
        source: "live",
        authRejected: true,
        errorMessage: primary.message,
      };
    }
  }

  const cached = readModelCache(input.cacheFile);
  if (cached) {
    return {
      models: cached.models,
      nonChatModels: cached.nonChatModels,
      source: "cache",
      authRejected,
      errorMessage: primary.message,
    };
  }

  return {
    models: FALLBACK_NVIDIA_BUILD_MODELS,
    nonChatModels: [],
    source: "fallback",
    authRejected,
    errorMessage: primary.message,
  };
}
