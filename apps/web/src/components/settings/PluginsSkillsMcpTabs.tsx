import type { EnvironmentId } from "@t3tools/contracts";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  useGlobalMcpServers,
  useGlobalSkills,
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
  const { data, mcps, isLoading, error, refresh, toggleMcp, addMcp, removeMcp } =
    useGlobalMcpServers(environmentId, true);

  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpType, setMcpType] = useState<"http" | "streamable-http" | "stdio">("http");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgsText, setMcpArgsText] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const sources = useMemo(
    () => Object.entries(data?.sourceCounts ?? {}).sort((a, b) => b[1] - a[1]),
    [data?.sourceCounts],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mcps.filter((m) => {
      if (sourceFilter !== "all" && m.source !== sourceFilter) return false;
      if (!q) return true;
      return (
        m.name.toLowerCase().includes(q) ||
        m.ownerName.toLowerCase().includes(q) ||
        (m.url ?? "").toLowerCase().includes(q) ||
        (m.command ?? "").toLowerCase().includes(q)
      );
    });
  }, [mcps, query, sourceFilter]);

  const handleAddMcp = async () => {
    if (!mcpName.trim()) return;
    setIsSaving(true);
    try {
      await addMcp({
        name: mcpName.trim(),
        type: mcpType,
        ...(mcpType !== "stdio" ? { url: mcpUrl.trim() } : {}),
        ...(mcpType === "stdio"
          ? {
              command: mcpCommand.trim(),
              args: mcpArgsText
                .split(/\s+/)
                .map((a) => a.trim())
                .filter(Boolean),
            }
          : {}),
      });
      toastManager.add({
        title: `Added MCP server "${mcpName.trim()}"`,
        type: "success",
      });
      setMcpName("");
      setMcpUrl("");
      setMcpCommand("");
      setMcpArgsText("");
      setAddOpen(false);
    } catch (err) {
      toastManager.add({
        title: "Could not add MCP server",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setIsSaving(false);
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
            placeholder={`Search all ${data?.totalCount ?? 0} MCP servers (name, URL, command)...`}
            className="pl-8"
          />
        </div>
        <Button size="sm" onClick={() => setAddOpen(true)}>
          <PlusIcon className="size-3.5" />
          <span>Add MCP Server</span>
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
                          {mcp.type}
                        </Badge>
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                        {target}
                      </p>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {mcp.removable ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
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
                  <div className="flex items-center gap-1.5">
                    <Badge variant="secondary" size="sm">
                      {mcpSourceLabel(mcp.source)}
                    </Badge>
                    <span className="truncate">{mcp.ownerName}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(`@mcp:${mcp.name}`);
                      toastManager.add({ title: `Copied @mcp:${mcp.name}`, type: "success" });
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] hover:bg-muted"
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

      {/* Add Custom MCP Server Dialog */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Add MCP Server</DialogTitle>
            <DialogDescription>
              Connect an HTTP, Streamable-HTTP, or Stdio MCP server directly to T3 Code.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <Input
                value={mcpName}
                onChange={(e) => setMcpName(e.target.value)}
                placeholder="Server name (e.g. linear, stripe, local-db)"
              />
              <div className="flex items-center gap-1 rounded-lg bg-muted/60 p-1">
                {(["http", "streamable-http", "stdio"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setMcpType(t)}
                    className={cn(
                      "flex-1 cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                      mcpType === t
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {t}
                  </button>
                ))}
              </div>
              {mcpType === "stdio" ? (
                <>
                  <Input
                    value={mcpCommand}
                    onChange={(e) => setMcpCommand(e.target.value)}
                    placeholder="Command (e.g. npx)"
                  />
                  <Input
                    value={mcpArgsText}
                    onChange={(e) => setMcpArgsText(e.target.value)}
                    placeholder="Arguments separated by space (e.g. -y @modelcontextprotocol/server-filesystem .)"
                  />
                </>
              ) : (
                <Input
                  value={mcpUrl}
                  onChange={(e) => setMcpUrl(e.target.value)}
                  placeholder="https://mcp.example.com/mcp"
                />
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setAddOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!mcpName.trim() || isSaving}
              onClick={() => void handleAddMcp()}
            >
              {isSaving ? "Adding..." : "Add MCP Server"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
