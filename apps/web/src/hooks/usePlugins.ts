import { useCallback, useEffect, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironmentId } from "../state/environments";
import type {
  CreatePluginInput,
  T3GlobalMcpsResponse,
  T3GlobalSkillsResponse,
  T3MigrationResult,
  T3PluginsCatalogResponse,
  T3StoreQueryResponse,
  T3StoreSource,
  TestMcpResult,
  UpsertAppMcpInput,
} from "./pluginTypes";

export * from "./pluginTypes";

const listeners = new Set<() => void>();
let cachedCatalog: T3PluginsCatalogResponse | null = null;
let cachedBaseUrl: string | null = null;

function notifyAll() {
  for (const listener of listeners) {
    listener();
  }
}

export function resolvePluginApiUrl(httpBaseUrl: string | null, pathname: string): string {
  if (/^https?:\/\//i.test(pathname)) return pathname;
  const base = (httpBaseUrl ?? window.location.origin).replace(/\/+$/, "");
  const cleanPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${base}${cleanPath}`;
}

function canFetchFromBase(httpBaseUrl: string | null): boolean {
  if (httpBaseUrl && /^https?:\/\//i.test(httpBaseUrl)) return true;
  return /^https?:$/i.test(window.location.protocol);
}

function usePluginBaseUrl(environmentId?: EnvironmentId | null): string | null {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const requestedBaseUrl = useEnvironmentHttpBaseUrl(environmentId ?? null);
  const primaryBaseUrl = useEnvironmentHttpBaseUrl(primaryEnvironmentId);
  return requestedBaseUrl ?? primaryBaseUrl;
}

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(body.error ?? `Request failed (${response.status})`);
  }
  return body;
}

export function usePluginsCatalog(environmentId?: EnvironmentId | null) {
  const httpBaseUrl = usePluginBaseUrl(environmentId);
  const [catalog, setCatalog] = useState<T3PluginsCatalogResponse | null>(
    cachedBaseUrl === httpBaseUrl ? cachedCatalog : null,
  );
  const [isLoading, setIsLoading] = useState<boolean>(catalog === null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onUpdate = () => {
      if (cachedCatalog && cachedBaseUrl === httpBaseUrl) setCatalog(cachedCatalog);
    };
    listeners.add(onUpdate);
    return () => {
      listeners.delete(onUpdate);
    };
  }, [httpBaseUrl]);

  const applyCatalog = useCallback(
    (next: T3PluginsCatalogResponse) => {
      cachedCatalog = next;
      cachedBaseUrl = httpBaseUrl;
      setCatalog(next);
      notifyAll();
      return next;
    },
    [httpBaseUrl],
  );

  const refresh = useCallback(async () => {
    if (!canFetchFromBase(httpBaseUrl)) return;
    setIsLoading(true);
    setError(null);
    try {
      applyCatalog(
        await jsonRequest<T3PluginsCatalogResponse>(resolvePluginApiUrl(httpBaseUrl, "/api/plugins")),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
    }
  }, [applyCatalog, httpBaseUrl]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const togglePlugin = useCallback(
    async (pluginId: string, enabled: boolean) =>
      applyCatalog(
        await jsonRequest<T3PluginsCatalogResponse>(
          resolvePluginApiUrl(httpBaseUrl, `/api/plugins/${encodeURIComponent(pluginId)}/toggle`),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ enabled }),
          },
        ),
      ),
    [applyCatalog, httpBaseUrl],
  );

  const syncFromCodex = useCallback(async () => {
    const result = await jsonRequest<T3MigrationResult>(
      resolvePluginApiUrl(httpBaseUrl, "/api/plugins/migrate-all"),
      { method: "POST" },
    );
    applyCatalog(result.catalog);
    return result;
  }, [applyCatalog, httpBaseUrl]);

  const migrateAllToT3App = syncFromCodex;

  const installLocalPlugin = useCallback(
    async (directoryPath: string) => {
      const result = await jsonRequest<{
        installedPluginId: string;
        catalog: T3PluginsCatalogResponse;
      }>(resolvePluginApiUrl(httpBaseUrl, "/api/plugins/install-local"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ directoryPath }),
      });
      applyCatalog(result.catalog);
      return result;
    },
    [applyCatalog, httpBaseUrl],
  );

  const createPlugin = useCallback(
    async (input: CreatePluginInput) => {
      const result = await jsonRequest<{ pluginId: string; catalog: T3PluginsCatalogResponse }>(
        resolvePluginApiUrl(httpBaseUrl, "/api/plugins/create"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        },
      );
      applyCatalog(result.catalog);
      return result;
    },
    [applyCatalog, httpBaseUrl],
  );

  const removePlugin = useCallback(
    async (pluginId: string) =>
      applyCatalog(
        await jsonRequest<T3PluginsCatalogResponse>(
          resolvePluginApiUrl(httpBaseUrl, `/api/plugins/${encodeURIComponent(pluginId)}`),
          { method: "DELETE" },
        ),
      ),
    [applyCatalog, httpBaseUrl],
  );

  const readSkillContent = useCallback(
    async (pluginId: string, skillName: string) => {
      const data = await jsonRequest<{ content: string }>(
        resolvePluginApiUrl(
          httpBaseUrl,
          `/api/plugins/${encodeURIComponent(pluginId)}/skill/${encodeURIComponent(skillName)}`,
        ),
      );
      return data.content;
    },
    [httpBaseUrl],
  );

  return {
    httpBaseUrl,
    catalog,
    plugins: catalog?.plugins ?? [],
    isLoading,
    error,
    refresh,
    togglePlugin,
    syncFromCodex,
    migrateAllToT3App,
    installLocalPlugin,
    createPlugin,
    removePlugin,
    readSkillContent,
  };
}

export function usePluginStore(
  environmentId: EnvironmentId | null | undefined,
  params: {
    readonly query: string;
    readonly store: "all" | T3StoreSource;
    readonly category: string;
    readonly hasSkillsOnly: boolean;
    readonly page: number;
    readonly pageSize?: number;
    readonly enabled?: boolean;
  },
) {
  const httpBaseUrl = usePluginBaseUrl(environmentId);
  const [data, setData] = useState<T3StoreQueryResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const queryStore = useCallback(async () => {
    if (params.enabled === false || !canFetchFromBase(httpBaseUrl)) return;
    setIsLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (params.query.trim()) qs.set("q", params.query.trim());
      if (params.store !== "all") qs.set("store", params.store);
      if (params.category && params.category !== "all") qs.set("category", params.category);
      if (params.hasSkillsOnly) qs.set("hasSkills", "1");
      qs.set("page", String(params.page));
      qs.set("pageSize", String(params.pageSize ?? 36));
      setData(
        await jsonRequest<T3StoreQueryResponse>(
          resolvePluginApiUrl(httpBaseUrl, `/api/plugins/store?${qs.toString()}`),
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
    }
  }, [
    httpBaseUrl,
    params.category,
    params.enabled,
    params.hasSkillsOnly,
    params.page,
    params.pageSize,
    params.query,
    params.store,
  ]);

  useEffect(() => {
    const timer = window.setTimeout(() => void queryStore(), 120);
    return () => window.clearTimeout(timer);
  }, [queryStore]);

  const installStorePlugin = useCallback(
    async (storeId: string) => {
      const result = await jsonRequest<{
        installedSlug: string;
        displayName: string;
        catalog: T3PluginsCatalogResponse;
      }>(resolvePluginApiUrl(httpBaseUrl, "/api/plugins/store/install"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ storeId }),
      });
      cachedCatalog = result.catalog;
      cachedBaseUrl = httpBaseUrl;
      notifyAll();
      void queryStore();
      return result;
    },
    [httpBaseUrl, queryStore],
  );

  return { httpBaseUrl, data, isLoading, error, refresh: queryStore, installStorePlugin };
}

export function useGlobalSkills(environmentId?: EnvironmentId | null, enabled = true) {
  const httpBaseUrl = usePluginBaseUrl(environmentId);
  const [data, setData] = useState<T3GlobalSkillsResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!enabled || !canFetchFromBase(httpBaseUrl)) return;
    setIsLoading(true);
    setError(null);
    try {
      setData(
        await jsonRequest<T3GlobalSkillsResponse>(resolvePluginApiUrl(httpBaseUrl, "/api/skills")),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
    }
  }, [enabled, httpBaseUrl]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const toggleSkill = useCallback(
    async (skillId: string, nextEnabled: boolean) => {
      const next = await jsonRequest<T3GlobalSkillsResponse>(
        resolvePluginApiUrl(httpBaseUrl, `/api/skills/${encodeURIComponent(skillId)}/toggle`),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: nextEnabled }),
        },
      );
      setData(next);
      return next;
    },
    [httpBaseUrl],
  );

  const readSkillContent = useCallback(
    async (skillId: string) =>
      (
        await jsonRequest<{ content: string }>(
          resolvePluginApiUrl(httpBaseUrl, `/api/skills/${encodeURIComponent(skillId)}/content`),
        )
      ).content,
    [httpBaseUrl],
  );

  const createSkill = useCallback(
    async (input: { name: string; description: string; instructions: string }) => {
      const result = await jsonRequest<{ skillId: string; response: T3GlobalSkillsResponse }>(
        resolvePluginApiUrl(httpBaseUrl, "/api/skills/create"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        },
      );
      setData(result.response);
      return result;
    },
    [httpBaseUrl],
  );

  const removeSkill = useCallback(
    async (skillId: string) => {
      const next = await jsonRequest<T3GlobalSkillsResponse>(
        resolvePluginApiUrl(httpBaseUrl, `/api/skills/${encodeURIComponent(skillId)}`),
        { method: "DELETE" },
      );
      setData(next);
      return next;
    },
    [httpBaseUrl],
  );

  return {
    data,
    skills: data?.skills ?? [],
    isLoading,
    error,
    refresh,
    toggleSkill,
    readSkillContent,
    createSkill,
    removeSkill,
  };
}

export function useGlobalMcpServers(environmentId?: EnvironmentId | null, enabled = true) {
  const httpBaseUrl = usePluginBaseUrl(environmentId);
  const [data, setData] = useState<T3GlobalMcpsResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!enabled || !canFetchFromBase(httpBaseUrl)) return;
    setIsLoading(true);
    setError(null);
    try {
      setData(
        await jsonRequest<T3GlobalMcpsResponse>(resolvePluginApiUrl(httpBaseUrl, "/api/mcps")),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
    }
  }, [enabled, httpBaseUrl]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const toggleMcp = useCallback(
    async (mcpId: string, nextEnabled: boolean) => {
      const next = await jsonRequest<T3GlobalMcpsResponse>(
        resolvePluginApiUrl(httpBaseUrl, `/api/mcps/${encodeURIComponent(mcpId)}/toggle`),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: nextEnabled }),
        },
      );
      setData(next);
      return next;
    },
    [httpBaseUrl],
  );

  const addMcp = useCallback(
    async (input: UpsertAppMcpInput) => {
      const next = await jsonRequest<T3GlobalMcpsResponse>(
        resolvePluginApiUrl(httpBaseUrl, "/api/mcps/upsert"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        },
      );
      setData(next);
      return next;
    },
    [httpBaseUrl],
  );

  const upsertMcp = addMcp;

  const testMcp = useCallback(
    async (input: UpsertAppMcpInput) =>
      jsonRequest<TestMcpResult>(resolvePluginApiUrl(httpBaseUrl, "/api/mcps/test"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }),
    [httpBaseUrl],
  );

  const migrateMcps = useCallback(async () => {
    const result = await jsonRequest<T3MigrationResult>(
      resolvePluginApiUrl(httpBaseUrl, "/api/mcps/migrate"),
      { method: "POST" },
    );
    setData(result.mcps);
    cachedCatalog = result.catalog;
    cachedBaseUrl = httpBaseUrl;
    notifyAll();
    return result;
  }, [httpBaseUrl]);

  const removeMcp = useCallback(
    async (mcpId: string) => {
      const next = await jsonRequest<T3GlobalMcpsResponse>(
        resolvePluginApiUrl(httpBaseUrl, `/api/mcps/${encodeURIComponent(mcpId)}`),
        { method: "DELETE" },
      );
      setData(next);
      return next;
    },
    [httpBaseUrl],
  );

  return {
    data,
    mcps: data?.mcps ?? [],
    isLoading,
    error,
    refresh,
    toggleMcp,
    addMcp,
    upsertMcp,
    testMcp,
    migrateMcps,
    removeMcp,
  };
}
