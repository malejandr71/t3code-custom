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
