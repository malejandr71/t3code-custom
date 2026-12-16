import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  BlocksIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  SparklesIcon,
  StoreIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  useGlobalMcpServers,
  useGlobalSkills,
  usePluginsCatalog,
} from "../../hooks/usePlugins";
import { cn } from "../../lib/utils";
import { PluginAvatar } from "../settings/PluginsSettingsPanel";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerControl } from "./ComposerControl";

type PickerTab = "plugins" | "skills" | "mcps";

export function ComposerPluginsButton({
  environmentId,
  size = "sm",
  disabled = false,
  onInsertPluginMention,
}: {
  readonly environmentId: EnvironmentId;
  readonly size?: "xs" | "sm";
  readonly disabled?: boolean;
  readonly onInsertPluginMention: (mention: string) => void;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PickerTab>("plugins");
  const [query, setQuery] = useState("");

  const { plugins, httpBaseUrl } = usePluginsCatalog(environmentId);
  const { skills } = useGlobalSkills(environmentId, open && tab === "skills");
  const { mcps } = useGlobalMcpServers(environmentId, open && tab === "mcps");

  const enabledPlugins = useMemo(() => plugins.filter((p) => p.enabled), [plugins]);
  const enabledSkills = useMemo(() => skills.filter((s) => s.enabled), [skills]);
  const enabledMcps = useMemo(() => mcps.filter((m) => m.enabled), [mcps]);

  const q = query.trim().toLowerCase();

  const filteredPlugins = useMemo(() => {
    if (!q) return enabledPlugins;
    return enabledPlugins.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) ||
        p.slug.toLowerCase().includes(q) ||
        p.shortDescription.toLowerCase().includes(q),
    );
  }, [enabledPlugins, q]);

  const filteredSkills = useMemo(() => {
    if (!q) return enabledSkills.slice(0, 60);
    return enabledSkills
      .filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.ownerName.toLowerCase().includes(q) ||
          s.shortDescription.toLowerCase().includes(q),
      )
      .slice(0, 60);
  }, [enabledSkills, q]);

  const filteredMcps = useMemo(() => {
    if (!q) return enabledMcps;
    return enabledMcps.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.ownerName.toLowerCase().includes(q) ||
        (m.url ?? "").toLowerCase().includes(q),
    );
  }, [enabledMcps, q]);

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) setQuery("");
      }}
    >
      <PopoverTrigger
        render={
          <ComposerControl
            type="button"
            size={size}
            disabled={disabled}
            aria-label="Plugins, Skills & MCPs"
            className="shrink-0 gap-1.5"
          />
        }
      >
        <BlocksIcon className="size-3.5 shrink-0" />
        <span data-composer-control-label className="hidden sm:inline">
          Plugins
        </span>
        {enabledPlugins.length > 0 ? (
          <span className="rounded-full bg-primary/15 px-1.5 text-[10px] font-medium text-primary">
            {enabledPlugins.length}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" width="lg" padding="none" className="overflow-hidden">
        <div className="flex flex-col">
          {/* Tabs */}
          <div className="flex items-center gap-1 border-b border-border/60 bg-muted/30 p-1.5">
            {(
              [
                { id: "plugins", label: "Plugins", icon: BlocksIcon, count: enabledPlugins.length },
                { id: "skills", label: "Skills", icon: SparklesIcon, count: enabledSkills.length },
                { id: "mcps", label: "MCPs", icon: ServerIcon, count: enabledMcps.length },
              ] as const
            ).map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={cn(
                    "flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                    tab === t.id
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" />
                  <span>{t.label}</span>
                  {t.count > 0 ? (
                    <Badge variant="secondary" size="sm">
                      {t.count}
                    </Badge>
                  ) : null}
                </button>
              );
            })}
          </div>

          {/* Search */}
          <div className="border-b border-border/50 p-2">
            <div className="relative">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={
                  tab === "plugins"
                    ? "Filter plugins (@Plugin)..."
                    : tab === "skills"
                      ? "Filter skills ($skill)..."
                      : "Filter MCP servers (@mcp:name)..."
                }
                className="h-7 pl-8 text-xs"
              />
            </div>
          </div>

          {/* List */}
          <div className="max-h-72 overflow-y-auto p-1.5">
            {tab === "plugins" ? (
              filteredPlugins.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                  No enabled plugins match.
                </div>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {filteredPlugins.map((plugin) => (
                    <button
                      key={plugin.id}
                      type="button"
                      onClick={() => {
                        const token = plugin.displayName.includes(" ")
                          ? `@${plugin.slug}`
                          : `@${plugin.displayName}`;
                        onInsertPluginMention(`${token} `);
                        setOpen(false);
                      }}
                      className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent"
                    >
                      <PluginAvatar plugin={plugin} httpBaseUrl={httpBaseUrl} size="sm" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {plugin.displayName}
                          </span>
                          {plugin.skills.length > 0 ? (
                            <span className="inline-flex items-center gap-0.5 text-[10px] text-muted-foreground">
                              <SparklesIcon className="size-2.5" />
                              {plugin.skills.length}
                            </span>
                          ) : null}
                        </div>
                        <p className="truncate text-[11px] text-muted-foreground">
                          {plugin.shortDescription}
                        </p>
                      </div>
                    </button>
                  ))}
                </div>
              )
            ) : tab === "skills" ? (
              filteredSkills.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                  No matching skills found.
                </div>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {filteredSkills.map((skill) => (
                    <button
                      key={skill.id}
                      type="button"
                      onClick={() => {
                        onInsertPluginMention(`$${skill.name} `);
                        setOpen(false);
                      }}
                      className="flex w-full cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent"
                    >
                      <SparklesIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            ${skill.name}
                          </span>
                          <span className="truncate text-[10px] text-muted-foreground">
                            {skill.ownerName}
                          </span>
                        </div>
                        <p className="truncate text-[11px] text-muted-foreground">
                          {skill.shortDescription}
                        </p>
                      </div>
                    </button>
                  ))}
                </div>
              )
            ) : filteredMcps.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                No enabled MCP servers match.
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                {filteredMcps.map((mcp) => (
                  <button
                    key={mcp.id}
                    type="button"
                    onClick={() => {
                      onInsertPluginMention(`@mcp:${mcp.name} `);
                      setOpen(false);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent"
                  >
                    <ServerIcon className="size-3.5 shrink-0 text-primary" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {mcp.name}
                        </span>
                        <Badge variant="outline" size="sm">
                          {mcp.type}
                        </Badge>
                      </div>
                      <p className="truncate font-mono text-[10px] text-muted-foreground">
                        {mcp.url ?? mcp.command}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Footer shortcuts */}
          <div className="grid grid-cols-2 gap-1 border-t border-border/60 p-1.5">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                void navigate({ to: "/settings/plugins", hash: "store" });
              }}
              className="flex cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <StoreIcon className="size-3.5" />
              <span>Plugin Store</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                void navigate({ to: "/settings/plugins", hash: "create" });
              }}
              className="flex cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-primary/10"
            >
              <PlusIcon className="size-3.5" />
              <span>Create Plugin</span>
            </button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
