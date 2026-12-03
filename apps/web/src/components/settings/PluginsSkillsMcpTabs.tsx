import type { EnvironmentId } from "@t3tools/contracts";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  KeyRoundIcon,
  LayersIcon,
  Loader2Icon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  SparklesIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  useGlobalMcpServers,
  useGlobalSkills,
  type T3GlobalMcpRecord,
  type T3GlobalMcpSource,
  type T3GlobalSkillSource,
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
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { CreateMcpDialog } from "./CreateMcpDialog";

function skillSourceLabel(source: T3GlobalSkillSource): string {
  switch (source) {
    case "t3-local":
      return "T3 Custom";
    case "t3-plugin":
      return "T3 Plugin";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude Code";
    case "claude-app":
      return "Claude App";
    case "gemini":
      return "Gemini / AGY";
    case "agents":
      return "Shared Agents";
    case "projects":
      return "Projects";
  }
}

function mcpSourceLabel(source: T3GlobalMcpSource): string {
  switch (source) {
    case "t3-app":
      return "T3 App";
    case "t3-custom":
      return "T3 Custom";
    case "t3-plugin":
      return "T3 Plugin";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude Code";
    case "claude-app":
      return "Claude App";
    case "gemini":
      return "Gemini / AGY";
    case "opencode":
      return "OpenCode";
    case "kimi":
      return "Kimi Code";
  }
}

function mcpAuthBadgeLabel(mcp: T3GlobalMcpRecord): string | null {
  if (mcp.headersHelper) return "Headers Helper";
  switch (mcp.authType) {
    case "bearer":
      return "Bearer Token";
    case "env-bearer":
      return mcp.bearerTokenEnvVar ? `$${mcp.bearerTokenEnvVar}` : "Env Bearer";
    case "api-key":
      return mcp.apiKeyHeader ? `API Key (${mcp.apiKeyHeader})` : "API Key";
    case "headers":
      return `Headers (${mcp.headerKeys?.length ?? 1})`;
    case "oauth":
      return "OAuth";
    default:
      return null;
  }
}

export function GlobalSkillsTab({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const {
    data,
    skills,
    isLoading,
    error,
    refresh,
    toggleSkill,
    readSkillContent,
    createSkill,
    removeSkill,
  } = useGlobalSkills(environmentId, true);

  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [contentById, setContentById] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newInstructions, setNewInstructions] = useState("");
  const [isCreating, setIsCreating] = useState(false);

  const sources = useMemo(() => {
    const entries = Object.entries(data?.sourceCounts ?? {}).sort((a, b) => b[1] - a[1]);
    return entries;
  }, [data?.sourceCounts]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills.filter((s) => {
      if (sourceFilter !== "all" && s.source !== sourceFilter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.ownerName.toLowerCase().includes(q)
      );
    });
  }, [skills, query, sourceFilter]);

  const handleExpand = async (skillId: string) => {
    if (expandedId === skillId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(skillId);
    if (contentById[skillId]) return;
    try {
      const content = await readSkillContent(skillId);
      setContentById((prev) => ({ ...prev, [skillId]: content }));
    } catch {
      setContentById((prev) => ({ ...prev, [skillId]: "Could not read SKILL.md" }));
    }
  };

  const handleCreateSkill = async () => {
    if (!newName.trim()) return;
    setIsCreating(true);
    try {
      await createSkill({
        name: newName.trim(),
        description: newDesc.trim() || `${newName.trim()} skill`,
        instructions: newInstructions.trim() || `# ${newName.trim()}\n\n${newDesc.trim()}`,
      });
      toastManager.add({
        title: `Created $${newName.trim()}`,
        description: "Saved to ~/.t3/skills and enabled across all providers.",
        type: "success",
      });
      setNewName("");
      setNewDesc("");
      setNewInstructions("");
      setCreateOpen(false);
    } catch (err) {
      toastManager.add({
        title: "Failed to create skill",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative min-w-56 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search all ${data?.totalCount ?? 0} skills ($name, owner, description)...`}
            className="pl-8"
          />
        </div>
        <Button size="sm" onClick={() => setCreateOpen(true)}>
          <PlusIcon className="size-3.5" />
          <span>Create Skill</span>
        </Button>
      </div>

      {/* Source Pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setSourceFilter("all")}
          className={cn(
            "cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
            sourceFilter === "all"
              ? "bg-primary text-primary-foreground"
              : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          All ({data?.totalCount ?? 0})
        </button>
        {sources.map(([src, count]) => (
          <button
            key={src}
            type="button"
            onClick={() => setSourceFilter(src)}
            className={cn(
              "cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
              sourceFilter === src
                ? "bg-primary text-primary-foreground"
                : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {skillSourceLabel(src as T3GlobalSkillSource)} ({count})
          </button>
        ))}
      </div>

      {error ? (
        <div className="flex items-center justify-between rounded-xl border border-destructive/30 bg-destructive/8 px-4 py-3 text-sm text-destructive-foreground">
          <span>{error}</span>
          <Button size="xs" variant="outline" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      ) : null}

      {isLoading && skills.length === 0 ? (
        <div className="space-y-2">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={idx} className="h-16 animate-pulse rounded-xl bg-muted/40" />
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {filtered.slice(0, 150).map((skill) => {
            const isOpen = expandedId === skill.id;
            return (
              <div
                key={skill.id}
                className={cn(
                  "rounded-xl bg-card ring-1 ring-black/6 dark:bg-white/3 dark:ring-white/8",
                  !skill.enabled && "opacity-70",
                )}
              >
                <div className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                  <button
                    type="button"
                    onClick={() => void handleExpand(skill.id)}
                    className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-left"
                  >
                    {isOpen ? (
                      <ChevronDownIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <SparklesIcon className="size-3.5 text-primary" />
                        <span className="text-sm font-semibold text-foreground">${skill.name}</span>
                        <Badge variant="outline" size="sm">
                          {skillSourceLabel(skill.source)}
                        </Badge>
                        <span className="text-xs text-muted-foreground">· {skill.ownerName}</span>
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                        {skill.shortDescription}
                      </p>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      title={`Copy $${skill.name}`}
                      onClick={() => {
                        void navigator.clipboard.writeText(`$${skill.name}`);
                        toastManager.add({ title: `Copied $${skill.name}`, type: "success" });
                      }}
                    >
                      <CopyIcon className="size-3.5" />
                    </Button>
                    {skill.removable ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        onClick={async () => {
                          await removeSkill(skill.id);
                          toastManager.add({ title: `Removed $${skill.name}`, type: "success" });
                        }}
                      >
                        <Trash2Icon className="size-3.5 text-destructive" />
                      </Button>
                    ) : null}
                    <Switch
                      size="sm"
                      checked={skill.enabled}
                      disabled={busyId === skill.id}
                      onCheckedChange={async (checked) => {
                        setBusyId(skill.id);
                        try {
                          await toggleSkill(skill.id, checked);
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    />
                  </div>
                </div>

                {isOpen ? (
                  <div className="border-t border-border/50 bg-muted/30 p-3">
                    <div className="mb-2 text-[11px] text-muted-foreground">
                      <code>{skill.path}</code>
                    </div>
                    <pre className="max-h-72 overflow-auto rounded-lg bg-background/70 p-3 font-mono text-[11px] whitespace-pre-wrap text-foreground/90">
                      {contentById[skill.id] ?? "Loading SKILL.md..."}
                    </pre>
                  </div>
                ) : null}
              </div>
            );
          })}
          {filtered.length > 150 ? (
            <p className="py-2 text-center text-xs text-muted-foreground">
              Showing first 150 of {filtered.length} matching skills — use search to narrow down.
            </p>
          ) : null}
        </div>
      )}

      {/* Create Standalone Skill Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Create Skill</DialogTitle>
            <DialogDescription>
              Creates a reusable <code>SKILL.md</code> under <code>~/.t3/skills</code> usable via{" "}
              <code>${newName.trim() || "my-skill"}</code> in any provider.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <Input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Skill name (e.g. code-review-ar)"
              />
              <Input
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="Short description"
              />
              <Textarea
                value={newInstructions}
                onChange={(e) => setNewInstructions(e.target.value)}
                placeholder="# Instructions&#10;Write the exact instructions for the agent..."
                rows={6}
                className="font-mono text-xs"
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!newName.trim() || isCreating}
              onClick={() => void handleCreateSkill()}
            >
              {isCreating ? "Creating..." : "Create Skill"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}

export function GlobalMcpsTab({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const {
    data,
    mcps,
    isLoading,
    error,
    refresh,
    toggleMcp,
    upsertMcp,
    testMcp,
    migrateMcps,
    removeMcp,
  } = useGlobalMcpServers(environmentId, true);

  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [isMigrating, setIsMigrating] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingMcp, setEditingMcp] = useState<T3GlobalMcpRecord | null>(null);

  const sources = useMemo(
    () => Object.entries(data?.sourceCounts ?? {}).sort((a, b) => b[1] - a[1]),
    [data?.sourceCounts],
  );

  const appLevelEnabledCount = useMemo(
    () => mcps.filter((m) => m.appLevel && m.enabled).length,
    [mcps],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mcps.filter((m) => {
      if (sourceFilter !== "all" && m.source !== sourceFilter) return false;
      if (!q) return true;
      return (
        m.name.toLowerCase().includes(q) ||
        (m.description ?? "").toLowerCase().includes(q) ||
        m.ownerName.toLowerCase().includes(q) ||
        (m.url ?? "").toLowerCase().includes(q) ||
        (m.command ?? "").toLowerCase().includes(q)
      );
    });
  }, [mcps, query, sourceFilter]);

  const handleMigrateAll = async () => {
    setIsMigrating(true);
    try {
      const result = await migrateMcps();
      toastManager.add({
        title: "Migrated to T3 Code App level",
        description: `${result.totalAppMcpsCount} MCP server(s) & ${result.totalAppPluginsCount} plugin(s) are now managed at T3 App level across all providers.`,
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: "Migration failed",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setIsMigrating(false);
    }
  };

  const handleQuickTest = async (mcp: T3GlobalMcpRecord) => {
    setTestingId(mcp.id);
    try {
      const res = await testMcp({
        id: mcp.id,
        name: mcp.name,
        transport: mcp.type === "sse" ? "sse" : mcp.type === "stdio" ? "stdio" : "http",
        ...(mcp.url ? { url: mcp.url } : {}),
        ...(mcp.command ? { command: mcp.command } : {}),
        ...(mcp.args ? { args: mcp.args } : {}),
        ...(mcp.cwd ? { cwd: mcp.cwd } : {}),
      });
      toastManager.add({
        title: res.ok
          ? `${mcp.name} connected (${res.latencyMs}ms)`
          : res.needsAuth
            ? `${mcp.name} reachable · Needs Auth`
            : `${mcp.name} check failed`,
        description: res.message,
        type: res.ok ? "success" : res.needsAuth ? "info" : "error",
      });
    } catch (err) {
      toastManager.add({
        title: `Could not test ${mcp.name}`,
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* App-Level Info Banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/20 bg-primary/5 px-3.5 py-2.5 text-xs">
        <div className="flex items-center gap-2 text-foreground/90">
          <LayersIcon className="size-4 shrink-0 text-primary" />
          <span>
            <strong>{appLevelEnabledCount} active T3 App MCP server(s)</strong> automatically
            injected into <strong>all providers</strong> (Claude, Codex, Kimi, ZCode, OpenCode,
            Antigravity).
          </span>
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={isMigrating}
          onClick={() => void handleMigrateAll()}
        >
          <RefreshCwIcon className={cn("size-3", isMigrating && "animate-spin")} />
          <span>{isMigrating ? "Migrating..." : "Migrate from Providers"}</span>
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative min-w-56 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search all ${data?.totalCount ?? 0} MCP servers (name, endpoint URL, command)...`}
            className="pl-8"
          />
        </div>
        <Button
          size="sm"
          onClick={() => {
            setEditingMcp(null);
            setDialogOpen(true);
          }}
        >
          <PlusIcon className="size-3.5" />
          <span>Add Custom MCP</span>
        </Button>
      </div>

      {/* Source Filter */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setSourceFilter("all")}
          className={cn(
            "cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
            sourceFilter === "all"
              ? "bg-primary text-primary-foreground"
              : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          All ({data?.totalCount ?? 0})
        </button>
        {sources.map(([src, count]) => (
          <button
            key={src}
            type="button"
            onClick={() => setSourceFilter(src)}
            className={cn(
              "cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
              sourceFilter === src
                ? "bg-primary text-primary-foreground"
                : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {mcpSourceLabel(src as T3GlobalMcpSource)} ({count})
          </button>
        ))}
      </div>

      {error ? (
        <div className="flex items-center justify-between rounded-xl border border-destructive/30 bg-destructive/8 px-4 py-3 text-sm text-destructive-foreground">
          <span>{error}</span>
          <Button size="xs" variant="outline" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      ) : null}

      {isLoading && mcps.length === 0 ? (
        <div className="space-y-2">
          {Array.from({ length: 5 }).map((_, idx) => (
            <div key={idx} className="h-20 animate-pulse rounded-xl bg-muted/40" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {filtered.map((mcp) => {
            const target =
              mcp.url ?? `${mcp.command ?? ""} ${(mcp.args ?? []).join(" ")}`.trim();
            const authLabel = mcpAuthBadgeLabel(mcp);
            return (
              <div
                key={mcp.id}
                className={cn(
                  "flex flex-col justify-between gap-2.5 rounded-xl bg-card p-3.5 ring-1 ring-black/6 dark:bg-white/3 dark:ring-white/8",
                  !mcp.enabled && "opacity-70",
                )}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/12 text-primary">
                      <ServerIcon className="size-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold text-foreground">{mcp.name}</span>
                        <Badge variant="outline" size="sm">
                          {mcp.type.toUpperCase()}
                        </Badge>
                        {authLabel ? (
                          <Badge variant="secondary" size="sm" className="gap-1">
                            <KeyRoundIcon className="size-2.5" />
                            <span>{authLabel}</span>
                          </Badge>
                        ) : null}
                      </div>
                      <p
                        className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground"
                        title={target}
                      >
                        {target}
                      </p>
                      {mcp.description ? (
                        <p className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground/85">
                          {mcp.description}
                        </p>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      title="Test connection"
                      disabled={testingId === mcp.id}
                      onClick={() => void handleQuickTest(mcp)}
                    >
                      {testingId === mcp.id ? (
                        <Loader2Icon className="size-3.5 animate-spin" />
                      ) : (
                        <ZapIcon className="size-3.5 text-muted-foreground" />
                      )}
                    </Button>
                    {mcp.appLevel ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title="Edit MCP server"
                        onClick={() => {
                          setEditingMcp(mcp);
                          setDialogOpen(true);
                        }}
                      >
                        <PencilIcon className="size-3.5 text-muted-foreground" />
                      </Button>
                    ) : null}
                    {mcp.removable ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title="Remove MCP server"
                        onClick={async () => {
                          await removeMcp(mcp.id);
                          toastManager.add({ title: `Removed ${mcp.name}`, type: "success" });
                        }}
                      >
                        <Trash2Icon className="size-3.5 text-destructive" />
                      </Button>
                    ) : null}
                    <Switch
                      size="sm"
                      checked={mcp.enabled}
                      disabled={busyId === mcp.id}
                      onCheckedChange={async (checked) => {
                        setBusyId(mcp.id);
                        try {
                          await toggleMcp(mcp.id, checked);
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {mcp.appLevel ? (
                      <Badge variant="default" size="sm" className="gap-1">
                        <ArrowUpRightIcon className="size-2.5" />
                        <span>All Providers</span>
                      </Badge>
                    ) : (
                      <Badge variant="secondary" size="sm">
                        {mcpSourceLabel(mcp.source)}
                      </Badge>
                    )}
                    <span className="truncate">{mcp.ownerName}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(`@mcp:${mcp.name}`);
                      toastManager.add({ title: `Copied @mcp:${mcp.name}`, type: "success" });
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] hover:bg-muted"
                  >
                    <CopyIcon className="size-2.5" />
                    <span>@mcp:{mcp.name}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Codex-style Create / Edit Custom MCP Server Dialog */}
      <CreateMcpDialog
        open={dialogOpen}
        onOpenChange={(nextOpen) => {
          setDialogOpen(nextOpen);
          if (!nextOpen) setEditingMcp(null);
        }}
        initialMcp={editingMcp}
        onSave={upsertMcp}
        onTest={testMcp}
      />
    </div>
  );
}
