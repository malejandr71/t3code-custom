import { PlusIcon, ServerIcon, SparklesIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import type { CreatePluginInput } from "../../hooks/usePlugins";
import { cn } from "../../lib/utils";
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
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

const CATEGORIES = [
  "Productivity",
  "Developer Tools",
  "Engineering",
  "Security",
  "Research",
  "Business & Operations",
  "Creativity",
  "Communication",
];

const BRAND_COLORS = [
  "#6366f1",
  "#2563eb",
  "#0ea5e9",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#ec4899",
  "#8b5cf6",
];

interface SkillDraft {
  name: string;
  description: string;
  instructions: string;
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function CreatePluginDialog({
  open,
  onOpenChange,
  onCreate,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreate: (input: CreatePluginInput) => Promise<{ pluginId: string }>;
}) {
  const [displayName, setDisplayName] = useState("");
  const [customSlug, setCustomSlug] = useState("");
  const [category, setCategory] = useState("Productivity");
  const [brandColor, setBrandColor] = useState("#6366f1");
  const [shortDescription, setShortDescription] = useState("");
  const [longDescription, setLongDescription] = useState("");
  const [promptsText, setPromptsText] = useState("");
  const [skills, setSkills] = useState<SkillDraft[]>([
    { name: "", description: "", instructions: "" },
  ]);
  const [mcpMode, setMcpMode] = useState<"none" | "http" | "streamable-http" | "stdio">("none");
  const [mcpName, setMcpName] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgsText, setMcpArgsText] = useState("");
  const [isCreating, setIsCreating] = useState(false);

  const effectiveSlug = customSlug.trim() ? slugify(customSlug) : slugify(displayName);

  const resetForm = () => {
    setDisplayName("");
    setCustomSlug("");
    setCategory("Productivity");
    setBrandColor("#6366f1");
    setShortDescription("");
    setLongDescription("");
    setPromptsText("");
    setSkills([{ name: "", description: "", instructions: "" }]);
    setMcpMode("none");
    setMcpName("");
    setMcpUrl("");
    setMcpCommand("");
    setMcpArgsText("");
  };

  const handleSubmit = async () => {
    if (!displayName.trim()) {
      toastManager.add({ title: "Plugin name is required", type: "error" });
      return;
    }
    setIsCreating(true);
    try {
      const cleanedSkills = skills
        .filter((s) => s.name.trim() || s.instructions.trim() || s.description.trim())
        .map((s) => ({
          name: s.name.trim() || effectiveSlug || "main-skill",
          description: s.description.trim() || shortDescription.trim() || `${displayName} skill`,
          instructions:
            s.instructions.trim() ||
            `# ${s.name.trim() || displayName}\n\n${s.description.trim() || shortDescription.trim()}`,
        }));

      const defaultPrompts = promptsText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      const mcpServer =
        mcpMode !== "none" && mcpName.trim()
          ? {
              name: mcpName.trim(),
              type: mcpMode,
              ...(mcpMode !== "stdio" ? { url: mcpUrl.trim() } : {}),
              ...(mcpMode === "stdio"
                ? {
                    command: mcpCommand.trim(),
                    args: mcpArgsText
                      .split(/\s+/)
                      .map((a) => a.trim())
                      .filter(Boolean),
                  }
                : {}),
            }
          : undefined;

      const result = await onCreate({
        displayName: displayName.trim(),
        slug: effectiveSlug,
        shortDescription: shortDescription.trim() || `${displayName.trim()} custom plugin`,
        longDescription: longDescription.trim() || shortDescription.trim(),
        category,
        brandColor,
        defaultPrompts,
        skills: cleanedSkills,
        ...(mcpServer ? { mcpServer } : {}),
      });

      toastManager.add({
        title: `Created @${result.pluginId}`,
        description: "Saved to ~/.t3/plugins/local and enabled for all providers.",
        type: "success",
      });
      resetForm();
      onOpenChange(false);
    } catch (err) {
      toastManager.add({
        title: "Could not create plugin",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Create Plugin</DialogTitle>
          <DialogDescription>
            Build a custom Codex-compatible plugin with skills (<code>SKILL.md</code>) and optional
            MCP server. Saved to <code>~/.t3/plugins/local</code> and ready immediately via{" "}
            <code>@{effectiveSlug || "my-plugin"}</code>.
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex flex-col gap-5">
            {/* Identity */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">Display Name *</label>
                <Input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="e.g. Deploy Helper"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">
                  Mention Slug (<code>@{effectiveSlug || "slug"}</code>)
                </label>
                <Input
                  value={customSlug}
                  onChange={(e) => setCustomSlug(e.target.value)}
                  placeholder={effectiveSlug || "deploy-helper"}
                />
              </div>
            </div>

            {/* Category & Color */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">Category</label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
                >
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-foreground">Accent Color</label>
                <div className="flex items-center gap-2 pt-1.5">
                  {BRAND_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      onClick={() => setBrandColor(color)}
                      className={cn(
                        "size-6 cursor-pointer rounded-full transition-transform",
                        brandColor === color && "scale-110 ring-2 ring-foreground ring-offset-2 ring-offset-background",
                      )}
                      style={{ backgroundColor: color }}
                      aria-label={`Color ${color}`}
                    />
                  ))}
                </div>
              </div>
            </div>

            {/* Descriptions */}
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Short Description</label>
              <Input
                value={shortDescription}
                onChange={(e) => setShortDescription(e.target.value)}
                placeholder="One-line summary shown in the plugin picker"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">Long Description</label>
              <Textarea
                value={longDescription}
                onChange={(e) => setLongDescription(e.target.value)}
                placeholder="Detailed description of when and how agents should use this plugin..."
                rows={2}
              />
            </div>

            {/* Skills Builder */}
            <div className="space-y-2.5 rounded-xl border border-border/60 bg-muted/20 p-3.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <SparklesIcon className="size-3.5 text-primary" />
                  <span>Bundled Skills (SKILL.md)</span>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    setSkills((prev) => [...prev, { name: "", description: "", instructions: "" }])
                  }
                >
                  <PlusIcon className="size-3" />
                  <span>Add Skill</span>
                </Button>
              </div>

              {skills.map((skill, index) => (
                <div
                  key={index}
                  className="space-y-2 rounded-lg border border-border/50 bg-card p-3"
                >
                  <div className="flex items-center gap-2">
                    <Input
                      value={skill.name}
                      onChange={(e) =>
                        setSkills((prev) =>
                          prev.map((s, i) => (i === index ? { ...s, name: e.target.value } : s)),
                        )
                      }
                      placeholder={
                        index === 0
                          ? `Skill name (default: ${effectiveSlug || "main-skill"})`
                          : "Skill name (e.g. audit-perf)"
                      }
                      className="h-8 text-xs"
                    />
                    {skills.length > 1 ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        onClick={() => setSkills((prev) => prev.filter((_, i) => i !== index))}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                  <Input
                    value={skill.description}
                    onChange={(e) =>
                      setSkills((prev) =>
                        prev.map((s, i) =>
                          i === index ? { ...s, description: e.target.value } : s,
                        ),
                      )
                    }
                    placeholder="When should the agent trigger this skill?"
                    className="h-8 text-xs"
                  />
                  <Textarea
                    value={skill.instructions}
                    onChange={(e) =>
                      setSkills((prev) =>
                        prev.map((s, i) =>
                          i === index ? { ...s, instructions: e.target.value } : s,
                        ),
                      )
                    }
                    placeholder="# Instructions&#10;Write markdown instructions, rules, commands, or workflows for the agent..."
                    rows={4}
                    className="font-mono text-xs"
                  />
                </div>
              ))}
            </div>

            {/* Optional MCP Server */}
            <div className="space-y-2.5 rounded-xl border border-border/60 bg-muted/20 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <ServerIcon className="size-3.5 text-primary" />
                  <span>MCP Server (Optional)</span>
                </div>
                <div className="flex items-center gap-1 rounded-lg bg-muted/70 p-0.5">
                  {(["none", "http", "streamable-http", "stdio"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setMcpMode(mode)}
                      className={cn(
                        "cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                        mcpMode === mode
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {mode}
                    </button>
                  ))}
                </div>
              </div>

              {mcpMode !== "none" ? (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <Input
                    value={mcpName}
                    onChange={(e) => setMcpName(e.target.value)}
                    placeholder="Server name (e.g. my-api)"
                    className="h-8 text-xs"
                  />
                  {mcpMode === "stdio" ? (
                    <>
                      <Input
                        value={mcpCommand}
                        onChange={(e) => setMcpCommand(e.target.value)}
                        placeholder="Command (e.g. npx)"
                        className="h-8 text-xs"
                      />
                      <Input
                        value={mcpArgsText}
                        onChange={(e) => setMcpArgsText(e.target.value)}
                        placeholder="Args separated by space (e.g. -y @modelcontextprotocol/server-github)"
                        className="h-8 text-xs sm:col-span-2"
                      />
                    </>
                  ) : (
                    <Input
                      value={mcpUrl}
                      onChange={(e) => setMcpUrl(e.target.value)}
                      placeholder="https://mcp.example.com/mcp"
                      className="h-8 text-xs"
                    />
                  )}
                </div>
              ) : null}
            </div>

            {/* Starter Prompts */}
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground">
                Starter Prompts (one per line, optional)
              </label>
              <Textarea
                value={promptsText}
                onChange={(e) => setPromptsText(e.target.value)}
                placeholder="Audit this project&#10;Generate deployment checklist"
                rows={2}
                className="text-xs"
              />
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button size="sm" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={!displayName.trim() || isCreating}
            onClick={() => void handleSubmit()}
          >
            {isCreating ? "Creating..." : "Create Plugin"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
