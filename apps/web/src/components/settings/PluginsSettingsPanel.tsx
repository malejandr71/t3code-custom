import { useLocation } from "@tanstack/react-router";
import {
  BlocksIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderPlusIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  SparklesIcon,
  StoreIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  resolvePluginApiUrl,
  useGlobalMcpServers,
  useGlobalSkills,
  usePluginsCatalog,
  type T3PluginRecord,
  type T3PluginSource,
} from "../../hooks/usePlugins";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { CreatePluginDialog } from "./CreatePluginDialog";
import { GlobalMcpsTab, GlobalSkillsTab } from "./PluginsSkillsMcpTabs";
import { PluginsStoreTab } from "./PluginsStoreTab";
import { SettingsPageContainer } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

type MainTab = "installed" | "store" | "skills" | "mcps";

function sourceLabel(source: T3PluginSource): string {
  switch (source) {
    case "t3-app":
      return "T3 App";
    case "codex-bundled":
      return "Codex";
    case "codex-runtime":
      return "Codex Runtime";
    case "codex-curated":
      return "Codex Curated";
    case "gemini-plugin":
      return "Gemini / AGY";
    case "claude-plugin":
      return "Claude Code";
    case "claude-official":
      return "Claude Official";
    case "claude-app":
      return "Claude App";
    case "t3-store":
      return "Store";
    case "t3-local":
      return "Local";
  }
}

export function PluginAvatar({
  plugin,
  httpBaseUrl,
  size = "md",
}: {
  readonly plugin: T3PluginRecord;
  readonly httpBaseUrl: string | null;
  readonly size?: "sm" | "md" | "lg";
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const dim =
    size === "sm" ? "size-6 text-xs" : size === "lg" ? "size-11 text-base" : "size-9 text-sm";

  if (plugin.hasIcon && plugin.iconUrl && !imgFailed) {
    return (
      <div
        className={cn(
          "flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted/60 ring-1 ring-black/8 dark:ring-white/10",
          dim,
        )}
      >
        <img
          src={resolvePluginApiUrl(httpBaseUrl, plugin.iconUrl)}
          alt={plugin.displayName}
          className="size-full object-contain p-1"
          onError={() => setImgFailed(true)}
        />
      </div>
    );
  }

  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-center rounded-lg font-semibold text-white ring-1 ring-black/10 dark:ring-white/10",
        dim,
      )}
      style={{ backgroundColor: plugin.brandColor || "#4f46e5" }}
    >
      {plugin.displayName.slice(0, 2).toUpperCase()}
    </div>
  );
}

export function PluginsSettingsPanel() {
  const { environment } = useSettingsScope();
  const envId = environment?.environmentId ?? null;
  const hash = useLocation({ select: (loc) => loc.hash });

  const {
    httpBaseUrl,
    catalog,
    plugins,
    isLoading,
    error,
    refresh,
    togglePlugin,
    syncFromCodex,
    installLocalPlugin,
    createPlugin,
    removePlugin,
    readSkillContent,
  } = usePluginsCatalog(envId);

  const { data: skillsData } = useGlobalSkills(envId, true);
  const { data: mcpsData, refresh: refreshMcps } = useGlobalMcpServers(envId, true);

  const [activeTab, setActiveTab] = useState<MainTab>(() =>
    hash === "store"
      ? "store"
      : hash === "skills"
        ? "skills"
        : hash === "mcps"
          ? "mcps"
          : "installed",
  );
  const [createDialogOpen, setCreateDialogOpen] = useState(hash === "create");

  useEffect(() => {
    if (hash === "store") setActiveTab("store");
    else if (hash === "skills") setActiveTab("skills");
    else if (hash === "mcps") setActiveTab("mcps");
    else if (hash === "create") setCreateDialogOpen(true);
  }, [hash]);

  const [search, setSearch] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "enabled" | "disabled">("all");
  const [isSyncing, setIsSyncing] = useState(false);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [activePlugin, setActivePlugin] = useState<T3PluginRecord | null>(null);
  const [expandedSkill, setExpandedSkill] = useState<string | null>(null);
  const [skillContentByKey, setSkillContentByKey] = useState<Record<string, string>>({});
  const [installDialogOpen, setInstallDialogOpen] = useState(false);
  const [localPathDraft, setLocalPathDraft] = useState("");
  const [isInstalling, setIsInstalling] = useState(false);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const p of plugins) {
      if (p.category) set.add(p.category);
    }
    return ["all", ...Array.from(set).sort()];
  }, [plugins]);

  const filteredPlugins = useMemo(() => {
    const q = search.trim().toLowerCase();
    return plugins.filter((plugin) => {
      if (statusFilter === "enabled" && !plugin.enabled) return false;
      if (statusFilter === "disabled" && plugin.enabled) return false;
      if (selectedCategory !== "all" && plugin.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        plugin.displayName.toLowerCase().includes(q) ||
        plugin.slug.toLowerCase().includes(q) ||
        plugin.shortDescription.toLowerCase().includes(q) ||
        plugin.category.toLowerCase().includes(q) ||
        plugin.developerName.toLowerCase().includes(q) ||
        sourceLabel(plugin.source).toLowerCase().includes(q) ||
        plugin.skills.some((s) => s.name.toLowerCase().includes(q)) ||
        plugin.mcpServers.some((m) => m.name.toLowerCase().includes(q))
      );
    });
  }, [plugins, search, selectedCategory, statusFilter]);

  const handleToggle = async (plugin: T3PluginRecord, nextEnabled: boolean) => {
    setBusyPluginId(plugin.id);
    try {
      const updated = await togglePlugin(plugin.id, nextEnabled);
      if (activePlugin?.id === plugin.id) {
        setActivePlugin(updated.plugins.find((p) => p.id === plugin.id) ?? null);
      }
      toastManager.add({
        title: nextEnabled ? `${plugin.displayName} enabled` : `${plugin.displayName} disabled`,
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: "Failed to update plugin",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setBusyPluginId(null);
    }
  };

  const handleSyncFromCodex = async () => {
    setIsSyncing(true);
    try {
      const result = await syncFromCodex();
      void refreshMcps();
      toastManager.add({
        title: "Migrated Plugins & MCPs to T3 App",
        description: `${result.totalAppPluginsCount} plugin(s) & ${result.totalAppMcpsCount} MCP server(s) are now at T3 Code App level across all providers (+${result.migratedPluginsCount} new plugin(s), +${result.migratedMcpsCount} new MCP(s)).`,
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: "Migration failed",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setIsSyncing(false);
    }
  };

  const handleInstallLocal = async () => {
    if (!localPathDraft.trim()) return;
    setIsInstalling(true);
    try {
      const result = await installLocalPlugin(localPathDraft.trim());
      toastManager.add({
        title: "Plugin installed",
        description: `Installed "${result.installedPluginId}" into T3 Code.`,
        type: "success",
      });
      setLocalPathDraft("");
      setInstallDialogOpen(false);
    } catch (err) {
      toastManager.add({
        title: "Install failed",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setIsInstalling(false);
    }
  };

  const handleToggleSkillPreview = async (pluginId: string, skillName: string) => {
    const key = `${pluginId}:${skillName}`;
    if (expandedSkill === key) {
      setExpandedSkill(null);
      return;
    }
    setExpandedSkill(key);
    if (skillContentByKey[key]) return;
    try {
      const content = await readSkillContent(pluginId, skillName);
      setSkillContentByKey((prev) => ({ ...prev, [key]: content }));
    } catch {
      setSkillContentByKey((prev) => ({ ...prev, [key]: "Could not read SKILL.md" }));
    }
  };

  const copyPrompt = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toastManager.add({ title: "Copied to clipboard", description: text, type: "success" });
    } catch {
      toastManager.add({ title: "Could not copy to clipboard", type: "error" });
    }
  };

  return (
    <SettingsPageContainer>
      <div className="flex flex-col gap-5">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <BlocksIcon className="size-5 text-primary" />
              <h1 className="text-lg font-semibold tracking-tight text-foreground">
                Plugins, Store, Skills &amp; MCPs
              </h1>
            </div>
            <p className="text-sm text-muted-foreground">
              Install from the full Codex &amp; Claude Store, manage all skills &amp; MCP servers,
              or build your own plugin — invoke with{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">@Plugin</code>,{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">$skill</code>, or{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">@mcp:name</code>.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="default" onClick={() => setCreateDialogOpen(true)}>
              <PlusIcon className="size-3.5" />
              <span>Create Plugin</span>
            </Button>
            <Button size="sm" variant="outline" onClick={() => setInstallDialogOpen(true)}>
              <FolderPlusIcon className="size-3.5" />
              <span>Import Folder</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={isSyncing}
              onClick={() => void handleSyncFromCodex()}
            >
              <RefreshCwIcon className={cn("size-3.5", isSyncing && "animate-spin")} />
              <span>{isSyncing ? "Migrating..." : "Migrate All → T3 App"}</span>
            </Button>
          </div>
        </div>

        {/* Main 4-Tab Bar */}
        <div className="flex flex-wrap items-center gap-1 rounded-xl bg-muted/60 p-1">
          {(
            [
              {
                id: "installed" as const,
                label: "Installed",
                icon: BlocksIcon,
                badge: catalog ? `${catalog.enabledCount}/${catalog.totalCount}` : undefined,
              },
              {
                id: "store" as const,
                label: "Plugin Store",
                icon: StoreIcon,
                badge: "20k+",
              },
              {
                id: "skills" as const,
                label: "All Skills",
                icon: SparklesIcon,
                badge: skillsData ? String(skillsData.totalCount) : undefined,
              },
              {
                id: "mcps" as const,
                label: "MCP Servers",
                icon: ServerIcon,
                badge: mcpsData ? String(mcpsData.totalCount) : undefined,
              },
            ]
          ).map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold transition-all",
                  isActive
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="size-3.5" />
                <span>{tab.label}</span>
                {tab.badge ? (
                  <Badge variant={isActive ? "default" : "secondary"} size="sm">
                    {tab.badge}
                  </Badge>
                ) : null}
              </button>
            );
          })}
        </div>

        {/* Tab Content */}
        {activeTab === "store" ? (
          <PluginsStoreTab environmentId={envId} onInstalled={() => void refresh()} />
        ) : activeTab === "skills" ? (
          <GlobalSkillsTab environmentId={envId} />
        ) : activeTab === "mcps" ? (
          <GlobalMcpsTab environmentId={envId} />
        ) : (
          <div className="flex flex-col gap-4">
            {/* Search & Filters */}
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-56 flex-1">
                  <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="Search installed plugins, skills, or categories..."
                    className="pl-8"
                  />
                </div>
                <div className="flex items-center gap-1 rounded-lg bg-muted/60 p-1">
                  {(["all", "enabled", "disabled"] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setStatusFilter(tab)}
                      className={cn(
                        "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-colors",
                        statusFilter === tab
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {tab}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {categories.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setSelectedCategory(cat)}
                    className={cn(
                      "cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                      selectedCategory === cat
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    {cat === "all" ? "All Categories" : cat}
                  </button>
                ))}
              </div>
            </div>

            {error ? (
              <div className="flex items-center justify-between rounded-xl border border-destructive/30 bg-destructive/8 px-4 py-3 text-sm text-destructive-foreground">
                <span>{error}</span>
                <Button size="xs" variant="outline" onClick={() => void refresh()}>
                  Retry
                </Button>
              </div>
            ) : null}

            {isLoading && plugins.length === 0 ? (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {Array.from({ length: 6 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="h-28 animate-pulse rounded-xl bg-muted/40 ring-1 ring-black/5 dark:ring-white/6"
                  />
                ))}
              </div>
            ) : filteredPlugins.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
                <BlocksIcon className="mx-auto size-8 text-muted-foreground/60" />
                <p className="mt-2 text-sm font-medium text-foreground">No matching plugins</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Browse the Plugin Store tab to install from 19,925 plugins or create a new one.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {filteredPlugins.map((plugin) => (
                  <div
                    key={plugin.id}
                    onClick={() => {
                      setExpandedSkill(null);
                      setActivePlugin(plugin);
                    }}
                    className={cn(
                      "group relative flex cursor-pointer flex-col justify-between gap-3 rounded-xl bg-card p-3.5 text-left transition-all ring-1 ring-black/6 hover:bg-accent/40 dark:bg-white/3 dark:ring-white/8 dark:hover:bg-white/6",
                      !plugin.enabled && "opacity-75",
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <PluginAvatar plugin={plugin} httpBaseUrl={httpBaseUrl} />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-semibold text-foreground">
                              {plugin.displayName}
                            </span>
                            <Badge
                              variant={plugin.source === "t3-app" ? "default" : "outline"}
                              size="sm"
                            >
                              {sourceLabel(plugin.source)}
                            </Badge>
                            {plugin.originProvider ? (
                              <span className="text-[10px] text-muted-foreground">
                                from {plugin.originProvider}
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                            {plugin.shortDescription}
                          </p>
                        </div>
                      </div>
                      <div
                        onClick={(event) => event.stopPropagation()}
                        className="shrink-0 pt-0.5"
                      >
                        <Switch
                          size="sm"
                          checked={plugin.enabled}
                          disabled={busyPluginId === plugin.id}
                          aria-label={`Toggle ${plugin.displayName}`}
                          onCheckedChange={(checked) => void handleToggle(plugin, checked)}
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="secondary" size="sm">
                          {plugin.category}
                        </Badge>
                        {plugin.skills.length > 0 ? (
                          <span className="inline-flex items-center gap-1">
                            <SparklesIcon className="size-3" />
                            {plugin.skills.length} skill{plugin.skills.length === 1 ? "" : "s"}
                          </span>
                        ) : null}
                        {plugin.mcpServers.length > 0 ? (
                          <span className="inline-flex items-center gap-1">
                            <ServerIcon className="size-3" />
                            {plugin.mcpServers.length} MCP
                          </span>
                        ) : null}
                      </div>
                      <code className="rounded bg-muted/70 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        @{plugin.slug}
                      </code>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Create Plugin Dialog */}
      <CreatePluginDialog
        open={createDialogOpen}
        onOpenChange={setCreateDialogOpen}
        onCreate={createPlugin}
      />

      {/* Plugin Details Dialog */}
      <Dialog open={activePlugin !== null} onOpenChange={(open) => !open && setActivePlugin(null)}>
        {activePlugin ? (
          <DialogPopup className="max-w-2xl">
            <DialogHeader>
              <div className="flex items-start justify-between gap-4 pr-6">
                <div className="flex items-center gap-3">
                  <PluginAvatar plugin={activePlugin} httpBaseUrl={httpBaseUrl} size="lg" />
                  <div>
                    <DialogTitle className="flex items-center gap-2">
                      <span>{activePlugin.displayName}</span>
                      <Badge variant="secondary" size="sm">
                        v{activePlugin.version}
                      </Badge>
                    </DialogTitle>
                    <DialogDescription className="mt-0.5">
                      {activePlugin.developerName} · {activePlugin.category} ·{" "}
                      <code>@{activePlugin.slug}</code>
                    </DialogDescription>
                  </div>
                </div>
                <Switch
                  checked={activePlugin.enabled}
                  disabled={busyPluginId === activePlugin.id}
                  onCheckedChange={(checked) => void handleToggle(activePlugin, checked)}
                />
              </div>
            </DialogHeader>

            <DialogPanel>
              <div className="flex flex-col gap-5">
                <p className="whitespace-pre-line text-sm text-foreground/90">
                  {activePlugin.longDescription}
                </p>

                {activePlugin.defaultPrompts.length > 0 ? (
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Try with @{activePlugin.displayName}
                    </h3>
                    <div className="flex flex-col gap-1.5">
                      {activePlugin.defaultPrompts.map((prompt, idx) => {
                        const mentionPrompt = `@${activePlugin.displayName} ${prompt}`;
                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => void copyPrompt(mentionPrompt)}
                            className="flex cursor-pointer items-center justify-between gap-2 rounded-lg bg-muted/50 px-3 py-2 text-left text-xs text-foreground transition-colors hover:bg-muted"
                          >
                            <span className="truncate">{mentionPrompt}</span>
                            <CopyIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {activePlugin.skills.length > 0 ? (
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Skills ({activePlugin.skills.length})
                    </h3>
                    <div className="flex flex-col gap-1.5">
                      {activePlugin.skills.map((skill) => {
                        const key = `${activePlugin.id}:${skill.name}`;
                        const isOpen = expandedSkill === key;
                        return (
                          <div
                            key={skill.path}
                            className="rounded-lg border border-border/60 bg-card/50"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                void handleToggleSkillPreview(activePlugin.id, skill.name)
                              }
                              className="flex w-full cursor-pointer items-start justify-between gap-2 px-3 py-2 text-left"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                                  <SparklesIcon className="size-3 text-primary" />
                                  <span>${skill.name}</span>
                                </div>
                                <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                                  {skill.shortDescription}
                                </p>
                              </div>
                              {isOpen ? (
                                <ChevronDownIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                              ) : (
                                <ChevronRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                              )}
                            </button>
                            {isOpen ? (
                              <pre className="max-h-60 overflow-auto border-t border-border/50 bg-muted/40 p-3 font-mono text-[11px] whitespace-pre-wrap text-foreground/85">
                                {skillContentByKey[key] ?? "Loading SKILL.md..."}
                              </pre>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {activePlugin.mcpServers.length > 0 ? (
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      MCP Servers ({activePlugin.mcpServers.length})
                    </h3>
                    <div className="flex flex-col gap-1.5">
                      {activePlugin.mcpServers.map((mcp) => (
                        <div
                          key={mcp.name}
                          className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-card/50 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="font-medium text-foreground">{mcp.name}</div>
                            <div className="truncate font-mono text-[11px] text-muted-foreground">
                              {mcp.url ??
                                `${mcp.command ?? ""} ${(mcp.args ?? []).join(" ")}`.trim()}
                            </div>
                          </div>
                          <Badge variant="outline" size="sm">
                            {mcp.type}
                          </Badge>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="rounded-lg bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground">
                  <span className="font-medium text-foreground/80">Location: </span>
                  <code className="break-all">{activePlugin.rootPath}</code>
                </div>
              </div>
            </DialogPanel>

            <DialogFooter>
              <div className="flex w-full items-center justify-between gap-2">
                {activePlugin.removable ? (
                  <Button
                    size="sm"
                    variant="destructive-outline"
                    onClick={async () => {
                      await removePlugin(activePlugin.id);
                      setActivePlugin(null);
                      toastManager.add({
                        title: `Removed ${activePlugin.displayName}`,
                        type: "success",
                      });
                    }}
                  >
                    <Trash2Icon className="size-3.5" />
                    <span>Remove</span>
                  </Button>
                ) : (
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                    <CheckIcon className="size-3.5 text-primary" />
                    {activePlugin.installedInT3 ? "Stored in ~/.t3/plugins" : "Discovered on device"}
                  </span>
                )}
                <Button size="sm" variant="outline" onClick={() => setActivePlugin(null)}>
                  Close
                </Button>
              </div>
            </DialogFooter>
          </DialogPopup>
        ) : null}
      </Dialog>

      {/* Install Local Plugin Dialog */}
      <Dialog open={installDialogOpen} onOpenChange={setInstallDialogOpen}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Import Local Plugin Folder</DialogTitle>
            <DialogDescription>
              Enter the path to a Codex or Agent Plugin folder containing{" "}
              <code>.codex-plugin/plugin.json</code>, <code>plugin.json</code>, or{" "}
              <code>skills/</code>.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input
              value={localPathDraft}
              onChange={(event) => setLocalPathDraft(event.target.value)}
              placeholder="/home/okaab/.gemini/config/plugins/my-plugin"
              onKeyDown={(event) => {
                if (event.key === "Enter") void handleInstallLocal();
              }}
            />
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setInstallDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!localPathDraft.trim() || isInstalling}
              onClick={() => void handleInstallLocal()}
            >
              {isInstalling ? "Importing..." : "Import Plugin"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}
