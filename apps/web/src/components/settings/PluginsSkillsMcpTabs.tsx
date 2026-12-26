import type { EnvironmentId, McpGatewayServer } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, Var, msg, useGT, useMessages } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  KeyRoundIcon,
  LayersIcon,
  Loader2Icon,
  LogInIcon,
  LogOutIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  ScrollTextIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  useGlobalMcpServers,
  useGlobalSkills,
  type T3GlobalMcpRecord,
  type T3GlobalMcpSource,
  type T3GlobalSkillSource,
} from "../../hooks/usePlugins";
import { cn } from "../../lib/utils";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { CreateMcpDialog } from "./CreateMcpDialog";

const SKILL_SKELETON_KEYS = ["sk-1", "sk-2", "sk-3", "sk-4", "sk-5", "sk-6"] as const;
const MCP_SKELETON_KEYS = ["mcp-1", "mcp-2", "mcp-3", "mcp-4", "mcp-5"] as const;

function skillSourceLabel(source: T3GlobalSkillSource, resolve: MessageResolver): string {
  switch (source) {
    case "t3-local":
      return resolve(msg("T3 Custom"));
    case "t3-plugin":
      return resolve(msg("T3 Plugin"));
    case "codex":
      return "Codex";
    case "claude":
      return "Claude Code";
    case "claude-app":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- product name, stays English
      return "Claude App";
    case "gemini":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- product name, stays English
      return "Gemini / AGY";
    case "agents":
      return resolve(msg("Shared Agents"));
    case "projects":
      return resolve(msg("Projects"));
  }
}

function mcpSourceLabel(source: T3GlobalMcpSource, resolve: MessageResolver): string {
  switch (source) {
    case "t3-app":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- product name, stays English
      return "T3 App";
    case "t3-custom":
      return resolve(msg("T3 Custom"));
    case "t3-plugin":
      return resolve(msg("T3 Plugin"));
    case "codex":
      return "Codex";
    case "claude":
      return "Claude Code";
    case "claude-app":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- product name, stays English
      return "Claude App";
    case "gemini":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- product name, stays English
      return "Gemini / AGY";
    case "opencode":
      return "OpenCode";
    case "kimi":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- product name, stays English
      return "Kimi Code";
  }
}

function mcpAuthBadgeLabel(mcp: T3GlobalMcpRecord, resolve: MessageResolver): string | null {
  if (mcp.headersHelper) return resolve(msg("Headers Helper"));
  switch (mcp.authType) {
    case "bearer":
      return resolve(msg("Bearer Token"));
    case "env-bearer":
      return mcp.bearerTokenEnvVar ? `$${mcp.bearerTokenEnvVar}` : resolve(msg("Env Bearer"));
    case "api-key":
      return mcp.apiKeyHeader
        ? resolve(msg`API Key (${{ header: mcp.apiKeyHeader }})`)
        : resolve(msg("API Key"));
    case "headers":
      return resolve(msg`Headers (${{ count: mcp.headerKeys?.length ?? 1 }})`);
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
  const gt = useGT();
  const m = useMessages();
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

  const sources = Object.entries(data?.sourceCounts ?? {}).sort((a, b) => b[1] - a[1]);

  const q = query.trim().toLowerCase();
  const filtered = skills.filter((s) => {
    if (sourceFilter !== "all" && s.source !== sourceFilter) return false;
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      s.ownerName.toLowerCase().includes(q)
    );
  });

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
        title: gt`Created $${{ name: newName.trim() }}`,
        description: gt`Saved to ${{ path: "~/.t3/skills" }} and enabled across all providers.`,
        type: "success",
      });
      setNewName("");
      setNewDesc("");
      setNewInstructions("");
      setCreateOpen(false);
    } catch (err) {
      toastManager.add({
        title: gt`Failed to create skill`,
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    }
    setIsCreating(false);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <InputGroup className="min-w-56 flex-1">
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={gt`Search all ${{ count: data?.totalCount ?? 0 }} skills ($name, owner, description)...`}
          />
        </InputGroup>
        <Button size="sm" onClick={() => setCreateOpen(true)}>
          <PlusIcon className="size-3.5" />
          <span>
            <T>Create Skill</T>
          </span>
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
          <T>
            All (<Var>{data?.totalCount ?? 0}</Var>)
          </T>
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
            {skillSourceLabel(src as T3GlobalSkillSource, m)} ({count})
          </button>
        ))}
      </div>

      {error ? (
        <div className="flex items-center justify-between rounded-xl border border-destructive/30 bg-destructive/8 px-4 py-3 text-sm text-destructive-foreground">
          <span>{error}</span>
          <Button size="xs" variant="outline" onClick={() => void refresh()}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}

      {isLoading && skills.length === 0 ? (
        <div className="space-y-2">
          {SKILL_SKELETON_KEYS.map((skeletonKey) => (
            <div key={skeletonKey} className="h-16 animate-pulse rounded-xl bg-muted/40" />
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
                        <ScrollTextIcon className="size-3.5 text-primary" />
                        <span className="text-sm font-semibold text-foreground">${skill.name}</span>
                        <Badge variant="outline" size="sm">
                          {skillSourceLabel(skill.source, m)}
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
                      title={gt`Copy $${{ name: skill.name }}`}
                      onClick={() => {
                        void navigator.clipboard.writeText(`$${skill.name}`);
                        toastManager.add({
                          title: gt`Copied $${{ name: skill.name }}`,
                          type: "success",
                        });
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
                          toastManager.add({
                            title: gt`Removed $${{ name: skill.name }}`,
                            type: "success",
                          });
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
                        } catch (err) {
                          toastManager.add({
                            title: gt`Failed to update skill`,
                            description: err instanceof Error ? err.message : String(err),
                            type: "error",
                          });
                        }
                        setBusyId(null);
                      }}
                    />
                  </div>
                </div>

                {isOpen ? (
                  <div className="border-t border-border/50 bg-muted/30 p-3">
                    <div className="mb-2 text-2xs text-muted-foreground">
                      <code>{skill.path}</code>
                    </div>
                    <pre className="max-h-72 overflow-auto rounded-lg bg-background/70 p-3 font-mono text-2xs whitespace-pre-wrap text-foreground/90">
                      {contentById[skill.id] ?? "Loading SKILL.md..."}
                    </pre>
                  </div>
                ) : null}
              </div>
            );
          })}
          {filtered.length > 150 ? (
            <p className="py-2 text-center text-xs text-muted-foreground">
              <T>
                Showing first 150 of <Var>{filtered.length}</Var> matching skills. Use search to
                narrow down.
              </T>
            </p>
          ) : null}
        </div>
      )}

      {/* Create Standalone Skill Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>Create Skill</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Creates a reusable <code>SKILL.md</code> under <code>~/.t3/skills</code> usable via{" "}
                <code>
                  $<Var>{newName.trim() || "my-skill"}</Var>
                </code>{" "}
                in any provider.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <Input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={gt`Skill name (e.g. code-review-ar)`}
              />
              <Input
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder={gt`Short description`}
              />
              <Textarea
                value={newInstructions}
                onChange={(e) => setNewInstructions(e.target.value)}
                placeholder="# Instructions&#10;Write the exact instructions for the agent..."
                rows={6}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setCreateOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button
              size="sm"
              disabled={!newName.trim() || isCreating}
              onClick={() => void handleCreateSkill()}
            >
              {isCreating ? gt`Creating...` : gt`Create Skill`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}

export function GlobalMcpsTab({ environmentId }: { readonly environmentId: EnvironmentId | null }) {
  const m = useMessages();
  const gt = useGT();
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

  const settings = useAtomValue(
    environmentId
      ? serverEnvironment.settingsValueAtom(environmentId)
      : serverEnvironment.settingsValueAtom("" as EnvironmentId),
  );
  const gatewayQuery = useEnvironmentQuery(
    environmentId ? serverEnvironment.mcpGatewayServers({ environmentId, input: {} }) : null,
    m,
  );
  const gatewaySignInStart = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, {
    reportFailure: false,
  });
  const gatewaySignInComplete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const gatewaySignOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, {
    reportFailure: false,
  });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [signingOutName, setSigningOutName] = useState<string | null>(null);
  const [signInTarget, setSignInTarget] = useState<{
    readonly serverName: string;
    readonly url: string;
    readonly appMcpId?: string;
    readonly nonce: number;
  } | null>(null);
  const startedSignInNonce = useRef(0);
  const [isMigrating, setIsMigrating] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingMcp, setEditingMcp] = useState<T3GlobalMcpRecord | null>(null);

  const byName = new Map<string, McpGatewayServer>();
  const byUrl = new Map<string, McpGatewayServer>();
  for (const srv of gatewayQuery.data?.servers ?? []) {
    byName.set(srv.name.toLowerCase(), srv);
    const cfg = settings?.mcpServers?.[srv.name];
    if (cfg?.transport.type === "http") {
      byUrl.set(cfg.transport.url.trim().toLowerCase().replace(/\/+$/, ""), srv);
    }
  }
  const gatewayByKey = { byName, byUrl };

  const signInFlow = useMcpSignInDialog(
    environmentId && signInTarget
      ? {
          server: signInTarget.serverName,
          start: async () => {
            // Ensure gateway is enabled & this HTTP server is registered in settings.json so T3's
            // local callback OAuth flow owns the token and injects it across all providers.
            const patch: Record<string, unknown> = {};
            if (settings?.mcpGatewayEnabled !== true) {
              patch.mcpGatewayEnabled = true;
            }
            if (!settings?.mcpServers?.[signInTarget.serverName]) {
              patch.mcpServers = {
                [signInTarget.serverName]: {
                  enabled: true,
                  transport: { type: "http", url: signInTarget.url, headers: [] },
                },
              };
            }
            if (Object.keys(patch).length > 0) {
              const saved = await updateSettings({
                environmentId,
                input: { patch: patch as never },
              });
              if (saved._tag === "Failure") {
                return { ok: false, message: formatEnvironmentQueryError(saved.cause, m) };
              }
            }
            // Prevent raw unauthenticated duplicate from app-mcp-servers.json
            if (signInTarget.appMcpId) {
              await toggleMcp(signInTarget.appMcpId, false).catch(() => {});
            }
            const result = await gatewaySignInStart({
              environmentId,
              input: { server: signInTarget.serverName },
            });
            return result._tag === "Failure"
              ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
              : { ok: true, value: result.value.authorizationUrl };
          },
          complete: async (callbackUrl) => {
            const result = await gatewaySignInComplete({
              environmentId,
              input: { server: signInTarget.serverName, callbackUrl },
            });
            if (result._tag === "Success") {
              gatewayQuery.refresh();
              void refresh();
            }
            return result._tag === "Failure"
              ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
              : { ok: true, value: result.value };
          },
        }
      : null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the external MCP OAuth sign-in after the hook renders with the new target, because begin() reads that render's target
  useEffect(() => {
    if (!signInTarget || signInTarget.nonce === startedSignInNonce.current) return;
    startedSignInNonce.current = signInTarget.nonce;
    void signInFlow.begin();
  }, [signInTarget, signInFlow]);

  const handleStartOAuth = (
    mcp: T3GlobalMcpRecord,
    matchedGateway: McpGatewayServer | undefined,
  ) => {
    if (!environmentId || !mcp.url) return;
    const serverName = matchedGateway?.name ?? mcp.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    setSignInTarget({
      serverName,
      url: mcp.url,
      ...(mcp.appLevel && mcp.enabled ? { appMcpId: mcp.id } : {}),
      nonce: startedSignInNonce.current + 1,
    });
  };

  const handleSignOutOAuth = async (serverName: string) => {
    if (!environmentId) return;
    setSigningOutName(serverName);
    try {
      const res = await gatewaySignOut({ environmentId, input: { server: serverName } });
      if (res._tag === "Failure") {
        toastManager.add({
          type: "error",
          title: gt`Couldn't sign out of ${{ serverName }}`,
          description: formatEnvironmentQueryError(res.cause, m),
        });
      } else {
        toastManager.add({ type: "success", title: gt`Signed out of ${{ serverName }}` });
        gatewayQuery.refresh();
      }
    } catch (err) {
      toastManager.add({
        title: gt`Couldn't sign out of ${{ serverName }}`,
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    }
    setSigningOutName(null);
  };

  const sources = Object.entries(data?.sourceCounts ?? {}).sort((a, b) => b[1] - a[1]);

  const appLevelEnabledCount = mcps.filter((m) => m.appLevel && m.enabled).length;

  const q = query.trim().toLowerCase();
  const filtered = mcps.filter((m) => {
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

  const handleMigrateAll = async () => {
    setIsMigrating(true);
    try {
      const result = await migrateMcps();
      toastManager.add({
        title: gt`Migrated to T3 Code App level`,
        description: gt`Now managed at T3 App level across all providers. MCP servers: ${{ mcps: result.totalAppMcpsCount }}. Plugins: ${{ plugins: result.totalAppPluginsCount }}.`,
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: gt`Migration failed`,
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    }
    setIsMigrating(false);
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
          ? gt`${{ name: mcp.name }} connected (${{ latency: res.latencyMs }}ms)`
          : res.needsAuth
            ? gt`${{ name: mcp.name }} reachable · Needs Auth`
            : gt`${{ name: mcp.name }} check failed`,
        description: res.message,
        type: res.ok ? "success" : res.needsAuth ? "info" : "error",
      });
    } catch (err) {
      toastManager.add({
        title: gt`Could not test ${{ name: mcp.name }}`,
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    }
    setTestingId(null);
  };

  return (
    <div className="flex flex-col gap-4">
      {/* App-Level Info Banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/20 bg-primary/5 px-3.5 py-2.5 text-xs">
        <div className="flex items-center gap-2 text-foreground/90">
          <LayersIcon className="size-4 shrink-0 text-primary" />
          <span>
            <T>
              <strong>
                <Var>{appLevelEnabledCount}</Var> active T3 App MCP server(s)
              </strong>{" "}
              automatically injected into <strong>all providers</strong> (Claude, Codex, Kimi,
              ZCode, OpenCode, Antigravity).
            </T>
          </span>
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={isMigrating}
          onClick={() => void handleMigrateAll()}
        >
          <RefreshCwIcon className={cn("size-3", isMigrating && "animate-spin")} />
          <span>{isMigrating ? gt`Migrating...` : gt`Migrate from Providers`}</span>
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <InputGroup className="min-w-56 flex-1">
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={gt`Search all ${{ count: data?.totalCount ?? 0 }} MCP servers (name, endpoint URL, command)...`}
          />
        </InputGroup>
        <Button
          size="sm"
          onClick={() => {
            setEditingMcp(null);
            setDialogOpen(true);
          }}
        >
          <PlusIcon className="size-3.5" />
          <span>
            <T>Add Custom MCP</T>
          </span>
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
          <T>
            All (<Var>{data?.totalCount ?? 0}</Var>)
          </T>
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
            {mcpSourceLabel(src as T3GlobalMcpSource, m)} ({count})
          </button>
        ))}
      </div>

      {error ? (
        <div className="flex items-center justify-between rounded-xl border border-destructive/30 bg-destructive/8 px-4 py-3 text-sm text-destructive-foreground">
          <span>{error}</span>
          <Button size="xs" variant="outline" onClick={() => void refresh()}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}

      {isLoading && mcps.length === 0 ? (
        <div className="space-y-2">
          {MCP_SKELETON_KEYS.map((skeletonKey) => (
            <div key={skeletonKey} className="h-20 animate-pulse rounded-xl bg-muted/40" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {filtered.map((mcp) => {
            const target = mcp.url ?? `${mcp.command ?? ""} ${(mcp.args ?? []).join(" ")}`.trim();
            const authLabel = mcpAuthBadgeLabel(mcp, m);
            const normalizedUrl = mcp.url?.trim().toLowerCase().replace(/\/+$/, "");
            const matchedGateway =
              gatewayByKey.byName.get(mcp.name.toLowerCase()) ??
              (normalizedUrl ? gatewayByKey.byUrl.get(normalizedUrl) : undefined);
            const isGatewaySignedIn = matchedGateway?.signIn === "signed-in";
            const isRemoteHttp =
              mcp.type !== "stdio" &&
              typeof mcp.url === "string" &&
              /^https?:\/\//i.test(mcp.url) &&
              !mcp.url.includes("${") &&
              !mcp.url.includes("mcp.example.com");
            const effectiveEnabled = mcp.enabled || isGatewaySignedIn;
            return (
              <div
                key={mcp.id}
                className={cn(
                  "flex flex-col justify-between gap-2.5 rounded-xl bg-card p-3.5 ring-1 ring-black/6 dark:bg-white/3 dark:ring-white/8",
                  !effectiveEnabled && "opacity-70",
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
                        {isGatewaySignedIn ? (
                          <Badge variant="success" size="sm">
                            <CheckCircle2Icon className="size-2.5" />
                            <span>
                              <T>Signed in</T>
                            </span>
                          </Badge>
                        ) : authLabel ? (
                          <Badge variant="secondary" size="sm">
                            <KeyRoundIcon className="size-2.5" />
                            <span>{authLabel}</span>
                          </Badge>
                        ) : null}
                      </div>
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <p className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
                              {target}
                            </p>
                          }
                        />
                        <TooltipPopup>{target}</TooltipPopup>
                      </Tooltip>
                      {mcp.description ? (
                        <p className="mt-0.5 line-clamp-1 text-2xs text-muted-foreground/85">
                          {mcp.description}
                        </p>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {environmentId && isRemoteHttp ? (
                      isGatewaySignedIn && matchedGateway ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={signingOutName === matchedGateway.name}
                          onClick={() => void handleSignOutOAuth(matchedGateway.name)}
                        >
                          <LogOutIcon className="size-3" />
                          <span>
                            {signingOutName === matchedGateway.name
                              ? gt`Signing out…`
                              : gt`Sign out`}
                          </span>
                        </Button>
                      ) : (
                        <Button
                          size="xs"
                          variant="default"
                          onClick={() => handleStartOAuth(mcp, matchedGateway)}
                        >
                          <LogInIcon className="size-3" />
                          <span>
                            <T>Sign in</T>
                          </span>
                        </Button>
                      )
                    ) : null}
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      title={gt`Test connection`}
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
                        title={gt`Edit MCP server`}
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
                        title={gt`Remove MCP server`}
                        onClick={async () => {
                          await removeMcp(mcp.id);
                          toastManager.add({
                            title: gt`Removed ${{ name: mcp.name }}`,
                            type: "success",
                          });
                        }}
                      >
                        <Trash2Icon className="size-3.5 text-destructive" />
                      </Button>
                    ) : null}
                    <Switch
                      size="sm"
                      checked={effectiveEnabled}
                      disabled={busyId === mcp.id}
                      onCheckedChange={async (checked) => {
                        setBusyId(mcp.id);
                        try {
                          if (
                            matchedGateway &&
                            environmentId &&
                            settings?.mcpServers?.[matchedGateway.name]
                          ) {
                            await updateSettings({
                              environmentId,
                              input: {
                                patch: {
                                  mcpServers: {
                                    [matchedGateway.name]: {
                                      ...settings.mcpServers[matchedGateway.name]!,
                                      enabled: checked,
                                    },
                                  },
                                },
                              },
                            });
                            gatewayQuery.refresh();
                          } else {
                            await toggleMcp(mcp.id, checked);
                          }
                        } catch (err) {
                          toastManager.add({
                            title: gt`Failed to update MCP server`,
                            description: err instanceof Error ? err.message : String(err),
                            type: "error",
                          });
                        }
                        setBusyId(null);
                      }}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2 text-2xs text-muted-foreground">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {mcp.appLevel ? (
                      <Badge variant="default" size="sm">
                        <ArrowUpRightIcon className="size-2.5" />
                        <span>
                          <T>All Providers</T>
                        </span>
                      </Badge>
                    ) : (
                      <Badge variant="secondary" size="sm">
                        {mcpSourceLabel(mcp.source, m)}
                      </Badge>
                    )}
                    <span className="truncate">{mcp.ownerName}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(`@mcp:${mcp.name}`);
                      toastManager.add({
                        title: gt`Copied ${{ mention: `@mcp:${mcp.name}` }}`,
                        type: "success",
                      });
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 font-mono text-3xs hover:bg-muted"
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
      {signInFlow.dialog}
    </div>
  );
}
