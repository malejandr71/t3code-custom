import type { EnvironmentId } from "@t3tools/contracts";
import {
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  ExternalLinkIcon,
  SearchIcon,
  SparklesIcon,
  StoreIcon,
} from "lucide-react";
import { useState } from "react";
import {
  usePluginStore,
  type T3StorePluginItem,
  type T3StoreSource,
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
import { toastManager } from "../ui/toast";

function StorePluginIcon({
  item,
  size = "md",
}: {
  readonly item: T3StorePluginItem;
  readonly size?: "md" | "lg";
}) {
  const [failed, setFailed] = useState(false);
  const dim = size === "lg" ? "size-11 text-base" : "size-9 text-sm";

  if (item.iconUrl && !failed) {
    return (
      <div
        className={cn(
          "flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted/60 ring-1 ring-black/8 dark:ring-white/10",
          dim,
        )}
      >
        <img
          src={item.iconUrl}
          alt={item.displayName}
          className="size-full object-contain p-1"
          loading="lazy"
          onError={() => setFailed(true)}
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
      style={{
        backgroundColor:
          item.brandColor || (item.store === "claude-store" ? "#d97706" : "#4f46e5"),
      }}
    >
      {item.displayName.slice(0, 2).toUpperCase()}
    </div>
  );
}

export function PluginsStoreTab({
  environmentId,
  onInstalled,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly onInstalled?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [store, setStore] = useState<"all" | T3StoreSource>("all");
  const [category, setCategory] = useState("all");
  const [hasSkillsOnly, setHasSkillsOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [selectedItem, setSelectedItem] = useState<T3StorePluginItem | null>(null);

  const { data, isLoading, error, refresh, installStorePlugin } = usePluginStore(environmentId, {
    query,
    store,
    category,
    hasSkillsOnly,
    page,
    pageSize: 36,
    enabled: true,
  });

  const handleInstall = async (item: T3StorePluginItem) => {
    setInstallingId(item.storeId);
    try {
      const res = await installStorePlugin(item.storeId);
      toastManager.add({
        title: `Installed ${res.displayName}`,
        description: `Ready to use via @${res.installedSlug} in any provider.`,
        type: "success",
      });
      if (selectedItem?.storeId === item.storeId) {
        setSelectedItem({ ...item, installed: true });
      }
      onInstalled?.();
    } catch (err) {
      toastManager.add({
        title: "Install failed",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setInstallingId(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Store Banner & Source Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-card px-4 py-3 ring-1 ring-black/6 dark:bg-white/3 dark:ring-white/8">
        <div className="flex items-center gap-2.5">
          <StoreIcon className="size-4 text-primary" />
          <div className="text-xs text-muted-foreground">
            <span className="font-semibold text-foreground">
              {data ? data.storeCounts.all.toLocaleString() : "19,900+"} plugins
            </span>{" "}
            available from Codex Store ({data?.storeCounts.codex.toLocaleString() ?? "16,140"}) &amp;
            Claude Directory ({data?.storeCounts.claude.toLocaleString() ?? "3,785"}).
          </div>
        </div>
        <div className="flex items-center gap-1 rounded-lg bg-muted/60 p-1">
          {(
            [
              { id: "all", label: "All Stores" },
              { id: "codex-store", label: "Codex Store" },
              { id: "claude-store", label: "Claude Store" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => {
                setStore(opt.id);
                setCategory("all");
                setPage(1);
              }}
              className={cn(
                "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                store === opt.id
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Search & Filters */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
            placeholder="Search all 19,925 plugins (e.g. Figma, Linear, Notion, Stripe, Slack, SEO)..."
            className="pl-8"
          />
        </div>
        <select
          value={category}
          onChange={(e) => {
            setCategory(e.target.value);
            setPage(1);
          }}
          className="h-9 rounded-lg border border-input bg-background px-3 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring"
        >
          <option value="all">All Categories</option>
          {(data?.categories ?? []).map((cat) => (
            <option key={cat.name} value={cat.name}>
              {cat.name} ({cat.count.toLocaleString()})
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => {
            setHasSkillsOnly((prev) => !prev);
            setPage(1);
          }}
          className={cn(
            "inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors",
            hasSkillsOnly
              ? "border-primary bg-primary/12 text-primary"
              : "border-input bg-background text-muted-foreground hover:text-foreground",
          )}
        >
          <SparklesIcon className="size-3.5" />
          <span>With Skills Only</span>
        </button>
      </div>

      {error ? (
        <div className="flex items-center justify-between rounded-xl border border-destructive/30 bg-destructive/8 px-4 py-3 text-sm text-destructive-foreground">
          <span>{error}</span>
          <Button size="xs" variant="outline" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      ) : null}

      {/* Grid */}
      {isLoading && !data ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {Array.from({ length: 8 }).map((_, idx) => (
            <div
              key={idx}
              className="h-28 animate-pulse rounded-xl bg-muted/40 ring-1 ring-black/5 dark:ring-white/6"
            />
          ))}
        </div>
      ) : !data || data.items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
          <StoreIcon className="mx-auto size-8 text-muted-foreground/60" />
          <p className="mt-2 text-sm font-medium text-foreground">No store plugins match</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Try a different search keyword or clear your category filter.
          </p>
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              Showing{" "}
              <strong className="text-foreground">
                {((data.page - 1) * data.pageSize + 1).toLocaleString()}–
                {Math.min(data.page * data.pageSize, data.total).toLocaleString()}
              </strong>{" "}
              of <strong className="text-foreground">{data.total.toLocaleString()}</strong> plugins
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                disabled={data.page <= 1 || isLoading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeftIcon className="size-3.5" />
                <span>Prev</span>
              </Button>
              <span className="px-1.5 text-xs">
                {data.page} / {data.totalPages.toLocaleString()}
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={data.page >= data.totalPages || isLoading}
                onClick={() => setPage((p) => Math.min(data.totalPages, p + 1))}
              >
                <span>Next</span>
                <ChevronRightIcon className="size-3.5" />
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {data.items.map((item) => {
              const isBusy = installingId === item.storeId;
              return (
                <div
                  key={item.storeId}
                  onClick={() => setSelectedItem(item)}
                  className="group flex cursor-pointer flex-col justify-between gap-3 rounded-xl bg-card p-3.5 text-left transition-all ring-1 ring-black/6 hover:bg-accent/40 dark:bg-white/3 dark:ring-white/8 dark:hover:bg-white/6"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-3">
                      <StorePluginIcon item={item} />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-semibold text-foreground">
                            {item.displayName}
                          </span>
                          <Badge variant="outline" size="sm">
                            {item.store === "codex-store" ? "Codex" : "Claude"}
                          </Badge>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                          {item.shortDescription}
                        </p>
                      </div>
                    </div>

                    <div onClick={(e) => e.stopPropagation()} className="shrink-0">
                      {item.installed ? (
                        <Badge variant="success" size="sm">
                          <CheckCircle2Icon className="size-3" />
                          <span>Installed</span>
                        </Badge>
                      ) : (
                        <Button
                          size="xs"
                          variant="default"
                          disabled={isBusy}
                          onClick={() => void handleInstall(item)}
                        >
                          <DownloadIcon className="size-3" />
                          <span>{isBusy ? "Installing..." : "Install"}</span>
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2 text-[11px] text-muted-foreground">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" size="sm">
                        {item.category}
                      </Badge>
                      {item.skills.length > 0 ? (
                        <span className="inline-flex items-center gap-1">
                          <SparklesIcon className="size-3" />
                          {item.skills.length} skill{item.skills.length === 1 ? "" : "s"}
                        </span>
                      ) : null}
                    </div>
                    <span className="truncate text-[11px]">{item.developerName}</span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Bottom Pagination */}
          {data.totalPages > 1 ? (
            <div className="flex items-center justify-center gap-2 pt-2">
              <Button
                size="sm"
                variant="outline"
                disabled={data.page <= 1 || isLoading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeftIcon className="size-4" />
                <span>Previous</span>
              </Button>
              <span className="text-xs text-muted-foreground">
                Page {data.page} of {data.totalPages.toLocaleString()}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={data.page >= data.totalPages || isLoading}
                onClick={() => setPage((p) => Math.min(data.totalPages, p + 1))}
              >
                <span>Next</span>
                <ChevronRightIcon className="size-4" />
              </Button>
            </div>
          ) : null}
        </>
      )}

      {/* Store Item Details Dialog */}
      <Dialog open={selectedItem !== null} onOpenChange={(open) => !open && setSelectedItem(null)}>
        {selectedItem ? (
          <DialogPopup className="max-w-2xl">
            <DialogHeader>
              <div className="flex items-start justify-between gap-4 pr-6">
                <div className="flex items-center gap-3">
                  <StorePluginIcon item={selectedItem} size="lg" />
                  <div>
                    <DialogTitle className="flex items-center gap-2">
                      <span>{selectedItem.displayName}</span>
                      <Badge variant="secondary" size="sm">
                        v{selectedItem.version}
                      </Badge>
                    </DialogTitle>
                    <DialogDescription className="mt-0.5">
                      {selectedItem.developerName} · {selectedItem.category} ·{" "}
                      <code>@{selectedItem.slug}</code>
                    </DialogDescription>
                  </div>
                </div>
                {selectedItem.installed ? (
                  <Badge variant="success">Installed</Badge>
                ) : (
                  <Button
                    size="sm"
                    disabled={installingId === selectedItem.storeId}
                    onClick={() => void handleInstall(selectedItem)}
                  >
                    <DownloadIcon className="size-3.5" />
                    <span>
                      {installingId === selectedItem.storeId ? "Installing..." : "Install Plugin"}
                    </span>
                  </Button>
                )}
              </div>
            </DialogHeader>

            <DialogPanel>
              <div className="flex flex-col gap-4">
                <p className="whitespace-pre-line text-sm text-foreground/90">
                  {selectedItem.longDescription}
                </p>

                {selectedItem.skills.length > 0 ? (
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Included Skills ({selectedItem.skills.length})
                    </h3>
                    <div className="flex flex-col gap-1.5">
                      {selectedItem.skills.map((sk) => (
                        <div
                          key={sk.name}
                          className="rounded-lg border border-border/60 bg-card/50 px-3 py-2"
                        >
                          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                            <SparklesIcon className="size-3 text-primary" />
                            <span>${sk.name}</span>
                          </div>
                          {sk.description ? (
                            <p className="mt-0.5 text-xs text-muted-foreground">{sk.description}</p>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {selectedItem.defaultPrompts.length > 0 ? (
                  <div className="space-y-1.5">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Example Prompts
                    </h3>
                    <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                      {selectedItem.defaultPrompts.map((pr, i) => (
                        <li key={i}>{pr}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {selectedItem.websiteUrl || selectedItem.repositoryUrl ? (
                  <a
                    href={selectedItem.websiteUrl ?? selectedItem.repositoryUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs text-primary hover:underline"
                  >
                    <ExternalLinkIcon className="size-3.5" />
                    <span>{selectedItem.websiteUrl ?? selectedItem.repositoryUrl}</span>
                  </a>
                ) : null}
              </div>
            </DialogPanel>

            <DialogFooter>
              <Button size="sm" variant="outline" onClick={() => setSelectedItem(null)}>
                Close
              </Button>
            </DialogFooter>
          </DialogPopup>
        ) : null}
      </Dialog>
    </div>
  );
}
