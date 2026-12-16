import {
  AlertCircleIcon,
  CheckCircle2Icon,
  Code2Icon,
  GlobeIcon,
  KeyRoundIcon,
  Loader2Icon,
  PlusIcon,
  RadioIcon,
  TerminalIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import type {
  T3AppMcpAuthType,
  T3AppMcpTransport,
  T3GlobalMcpRecord,
  TestMcpResult,
  UpsertAppMcpInput,
} from "../../hooks/usePlugins";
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

type ConnectionMode = "http" | "sse" | "stdio" | "import";

interface KeyValRow {
  key: string;
  value: string;
}

const AUTH_OPTIONS: ReadonlyArray<{
  readonly id: T3AppMcpAuthType;
  readonly label: string;
  readonly hint: string;
}> = [
  { id: "none", label: "No Auth", hint: "Public or local endpoint" },
  { id: "bearer", label: "Bearer Token", hint: "Authorization: Bearer <token>" },
  { id: "env-bearer", label: "Bearer Env Var", hint: "Codex style: read token from $ENV_VAR" },
  { id: "api-key", label: "API Key Header", hint: "Custom header (e.g. X-API-Key)" },
  { id: "headers", label: "Custom Headers", hint: "Arbitrary HTTP key/value headers" },
  { id: "oauth", label: "OAuth 2.0", hint: "Remote OAuth / sign-in flow" },
];

function splitShellArgs(raw: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        i += 1;
        current += raw[i]!;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        result.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) result.push(current);
  return result;
}

interface ParsedImportDraft {
  name: string;
  transport: T3AppMcpTransport;
  url?: string;
  authType?: T3AppMcpAuthType;
  bearerToken?: string;
  bearerTokenEnvVar?: string;
  apiKeyHeader?: string;
  apiKeyValue?: string;
  headers?: KeyValRow[];
  headersHelper?: string;
  command?: string;
  argsText?: string;
  cwd?: string;
  env?: KeyValRow[];
}

function parseImportSnippet(raw: string): ParsedImportDraft {
  const text = raw.trim();
  if (!text) {
    throw new Error("Paste a JSON snippet, an endpoint URL, or a codex/claude mcp add command.");
  }

  // 1. Bare URL
  if (/^https?:\/\/\S+$/i.test(text)) {
    const parsedUrl = new URL(text);
    const hostLabel = parsedUrl.hostname
      .replace(/^(www|mcp|api)\./i, "")
      .split(".")[0]
      ?.replace(/[^a-zA-Z0-9_-]/g, "");
    return {
      name: hostLabel || "custom-mcp",
      transport: /\/sse(\b|\/|\?|$)/i.test(parsedUrl.pathname) ? "sse" : "http",
      url: text,
      authType: "none",
    };
  }

  // 2. JSON object ({ "mcpServers": { ... } } or single server object)
  if (text.startsWith("{")) {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    let name = "custom-mcp";
    let def: Record<string, unknown> = parsed;

    const mapCandidate =
      (parsed.mcpServers && typeof parsed.mcpServers === "object"
        ? (parsed.mcpServers as Record<string, unknown>)
        : undefined) ??
      (parsed.mcp && typeof parsed.mcp === "object"
        ? (parsed.mcp as Record<string, unknown>)
        : undefined);

    if (mapCandidate) {
      const firstEntry = Object.entries(mapCandidate).find(
        ([, val]) => val && typeof val === "object" && !Array.isArray(val),
      );
      if (!firstEntry) {
        throw new Error("No server definition found inside mcpServers.");
      }
      name = firstEntry[0];
      def = firstEntry[1] as Record<string, unknown>;
    } else if (typeof parsed.name === "string" && parsed.name.trim()) {
      name = parsed.name.trim();
    } else if (!parsed.url && !parsed.command) {
      const firstEntry = Object.entries(parsed).find(
        ([, val]) =>
          val &&
          typeof val === "object" &&
          !Array.isArray(val) &&
          ("url" in (val as Record<string, unknown>) ||
            "command" in (val as Record<string, unknown>)),
      );
      if (firstEntry) {
        name = firstEntry[0];
        def = firstEntry[1] as Record<string, unknown>;
      }
    }

    const url = typeof def.url === "string" ? def.url.trim() : undefined;
    let command: string | undefined;
    let args: string[] = [];
    if (Array.isArray(def.command)) {
      const parts = def.command.filter((p): p is string => typeof p === "string" && p.length > 0);
      command = parts[0];
      args = parts.slice(1);
    } else if (typeof def.command === "string") {
      command = def.command.trim();
      if (Array.isArray(def.args)) {
        args = def.args.filter((a): a is string => typeof a === "string");
      }
    }
    if (!url && !command) {
      throw new Error("JSON must contain either a 'url' or a 'command' field.");
    }

    const rawType = typeof def.type === "string" ? def.type.toLowerCase() : "";
    const transport: T3AppMcpTransport =
      rawType === "sse"
        ? "sse"
        : rawType === "stdio" || rawType === "local"
          ? "stdio"
          : url
            ? "http"
            : "stdio";

    const headersObj =
      (def.headers ?? def.http_headers) &&
      typeof (def.headers ?? def.http_headers) === "object" &&
      !Array.isArray(def.headers ?? def.http_headers)
        ? ((def.headers ?? def.http_headers) as Record<string, unknown>)
        : undefined;
    const headerRows: KeyValRow[] = headersObj
      ? Object.entries(headersObj)
          .filter(([, v]) => typeof v === "string")
          .map(([k, v]) => ({ key: k, value: String(v) }))
      : [];

    const envObj =
      (def.env ?? def.environment) &&
      typeof (def.env ?? def.environment) === "object" &&
      !Array.isArray(def.env ?? def.environment)
        ? ((def.env ?? def.environment) as Record<string, unknown>)
        : undefined;
    const envRows: KeyValRow[] = envObj
      ? Object.entries(envObj)
          .filter(([, v]) => typeof v === "string")
          .map(([k, v]) => ({ key: k, value: String(v) }))
      : [];

    const bearerEnv =
      typeof def.bearer_token_env_var === "string" ? def.bearer_token_env_var.trim() : undefined;
    const headersHelper =
      typeof def.headersHelper === "string" ? def.headersHelper.trim() : undefined;

    let authType: T3AppMcpAuthType = "none";
    let bearerToken: string | undefined;
    if (bearerEnv) {
      authType = "env-bearer";
    } else if (headerRows.length === 1 && headerRows[0]!.key.toLowerCase() === "authorization") {
      const val = headerRows[0]!.value.trim();
      if (/^Bearer\s+/i.test(val)) {
        authType = "bearer";
        bearerToken = val.replace(/^Bearer\s+/i, "").trim();
      } else {
        authType = "headers";
      }
    } else if (headerRows.length > 0) {
      authType = "headers";
    }

    return {
      name,
      transport,
      ...(url ? { url } : {}),
      authType,
      ...(bearerToken ? { bearerToken } : {}),
      ...(bearerEnv ? { bearerTokenEnvVar: bearerEnv } : {}),
      ...(headerRows.length > 0 && authType === "headers" ? { headers: headerRows } : {}),
      ...(headersHelper ? { headersHelper } : {}),
      ...(command ? { command } : {}),
      ...(args.length > 0 ? { argsText: args.join(" ") } : {}),
      ...(typeof def.cwd === "string" ? { cwd: def.cwd.trim() } : {}),
      ...(envRows.length > 0 ? { env: envRows } : {}),
    };
  }

  // 3. CLI command: `codex mcp add ...` or `claude mcp add ...`
  const tokens = splitShellArgs(text);
  const addIdx = tokens.findIndex((t) => t === "add");
  if (addIdx >= 0 && tokens.slice(0, addIdx).some((t) => t === "mcp")) {
    const rest = tokens.slice(addIdx + 1);
    let transport: T3AppMcpTransport | undefined;
    let url: string | undefined;
    let bearerEnv: string | undefined;
    const headers: KeyValRow[] = [];
    const env: KeyValRow[] = [];
    const positional: string[] = [];
    let afterDoubleDash = false;
    const cmdTokens: string[] = [];

    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i]!;
      if (afterDoubleDash) {
        cmdTokens.push(tok);
        continue;
      }
      if (tok === "--") {
        afterDoubleDash = true;
        continue;
      }
      if ((tok === "--transport" || tok === "-t") && rest[i + 1]) {
        const t = rest[++i]!.toLowerCase();
        transport = t === "sse" ? "sse" : t === "stdio" ? "stdio" : "http";
        continue;
      }
      if (tok === "--url" && rest[i + 1]) {
        url = rest[++i]!;
        continue;
      }
      if (tok === "--bearer-token-env-var" && rest[i + 1]) {
        bearerEnv = rest[++i]!;
        continue;
      }
      if ((tok === "--header" || tok === "-H") && rest[i + 1]) {
        const pair = rest[++i]!;
        const sep = pair.indexOf(":");
        if (sep > 0) {
          headers.push({ key: pair.slice(0, sep).trim(), value: pair.slice(sep + 1).trim() });
        }
        continue;
      }
      if ((tok === "--env" || tok === "-e") && rest[i + 1]) {
        const pair = rest[++i]!;
        const sep = pair.indexOf("=");
        if (sep > 0) {
          env.push({ key: pair.slice(0, sep).trim(), value: pair.slice(sep + 1) });
        }
        continue;
      }
      if (tok === "--scope" && rest[i + 1]) {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) continue;
      positional.push(tok);
    }

    const name = positional[0] || "custom-mcp";
    if (!url && positional[1] && /^https?:\/\//i.test(positional[1])) {
      url = positional[1];
    }
    const localCmdParts =
      cmdTokens.length > 0 ? cmdTokens : !url && positional.length > 1 ? positional.slice(1) : [];

    if (!url && localCmdParts.length === 0) {
      throw new Error("Could not find a URL or command in the CLI snippet.");
    }

    const finalTransport: T3AppMcpTransport = transport ?? (url ? "http" : "stdio");
    const authType: T3AppMcpAuthType = bearerEnv
      ? "env-bearer"
      : headers.length > 0
        ? "headers"
        : "none";

    return {
      name,
      transport: finalTransport,
      ...(url ? { url } : {}),
      authType,
      ...(bearerEnv ? { bearerTokenEnvVar: bearerEnv } : {}),
      ...(headers.length > 0 ? { headers } : {}),
      ...(localCmdParts[0] ? { command: localCmdParts[0] } : {}),
      ...(localCmdParts.length > 1 ? { argsText: localCmdParts.slice(1).join(" ") } : {}),
      ...(env.length > 0 ? { env } : {}),
    };
  }

  throw new Error(
    "Unrecognized format. Paste an endpoint URL (https://...), a JSON config ({ mcpServers: ... }), or a 'codex mcp add' / 'claude mcp add' command.",
  );
}

export function CreateMcpDialog({
  open,
  onOpenChange,
  initialMcp,
  onSave,
  onTest,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialMcp?: T3GlobalMcpRecord | null;
  readonly onSave: (input: UpsertAppMcpInput) => Promise<unknown>;
  readonly onTest: (input: UpsertAppMcpInput) => Promise<TestMcpResult>;
}) {
  const isEditing = Boolean(initialMcp);

  const [mode, setMode] = useState<ConnectionMode>("http");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [url, setUrl] = useState("");
  const [authType, setAuthType] = useState<T3AppMcpAuthType>("none");
  const [bearerToken, setBearerToken] = useState("");
  const [bearerTokenEnvVar, setBearerTokenEnvVar] = useState("");
  const [apiKeyHeader, setApiKeyHeader] = useState("X-API-Key");
  const [apiKeyValue, setApiKeyValue] = useState("");
  const [headerRows, setHeaderRows] = useState<KeyValRow[]>([{ key: "", value: "" }]);
  const [headersHelper, setHeadersHelper] = useState("");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthScopesText, setOauthScopesText] = useState("");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [cwd, setCwd] = useState("");
  const [envRows, setEnvRows] = useState<KeyValRow[]>([{ key: "", value: "" }]);
  const [timeoutSec, setTimeoutSec] = useState("");
  const [importSnippet, setImportSnippet] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestMcpResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setTestResult(null);
    setImportSnippet("");
    if (initialMcp) {
      const m: ConnectionMode =
        initialMcp.type === "sse" ? "sse" : initialMcp.type === "stdio" ? "stdio" : "http";
      setMode(m);
      setName(initialMcp.name);
      setDescription(initialMcp.description ?? "");
      setUrl(initialMcp.url ?? "");
      setAuthType(initialMcp.authType ?? "none");
      setBearerToken("");
      setBearerTokenEnvVar(initialMcp.bearerTokenEnvVar ?? "");
      setApiKeyHeader(initialMcp.apiKeyHeader ?? "X-API-Key");
      setApiKeyValue("");
      setHeaderRows(
        initialMcp.headerKeys && initialMcp.headerKeys.length > 0
          ? initialMcp.headerKeys.map((k) => ({ key: k, value: "" }))
          : [{ key: "", value: "" }],
      );
      setHeadersHelper(initialMcp.headersHelper ?? "");
      setOauthClientId(initialMcp.oauthClientId ?? "");
      setOauthScopesText((initialMcp.oauthScopes ?? []).join(" "));
      setCommand(initialMcp.command ?? "");
      setArgsText((initialMcp.args ?? []).join(" "));
      setCwd(initialMcp.cwd ?? "");
      setEnvRows(
        initialMcp.envKeys && initialMcp.envKeys.length > 0
          ? initialMcp.envKeys.map((k) => ({ key: k, value: "" }))
          : [{ key: "", value: "" }],
      );
      setTimeoutSec(initialMcp.timeoutMs ? String(Math.round(initialMcp.timeoutMs / 1000)) : "");
    } else {
      setMode("http");
      setName("");
      setDescription("");
      setUrl("");
      setAuthType("none");
      setBearerToken("");
      setBearerTokenEnvVar("");
      setApiKeyHeader("X-API-Key");
      setApiKeyValue("");
      setHeaderRows([{ key: "", value: "" }]);
      setHeadersHelper("");
      setOauthClientId("");
      setOauthScopesText("");
      setCommand("");
      setArgsText("");
      setCwd("");
      setEnvRows([{ key: "", value: "" }]);
      setTimeoutSec("");
    }
  }, [open, initialMcp]);

  const buildPayload = (): UpsertAppMcpInput => {
    const transport: T3AppMcpTransport =
      mode === "sse" ? "sse" : mode === "stdio" ? "stdio" : "http";
    const cleanedHeaders: Record<string, string> = {};
    for (const row of headerRows) {
      if (row.key.trim() && row.value.trim()) {
        cleanedHeaders[row.key.trim()] = row.value.trim();
      }
    }
    const cleanedEnv: Record<string, string> = {};
    for (const row of envRows) {
      if (row.key.trim() && row.value.length > 0) {
        cleanedEnv[row.key.trim()] = row.value;
      }
    }
    const parsedTimeout = Number(timeoutSec);
    const scopes = oauthScopesText
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    return {
      ...(initialMcp ? { id: initialMcp.id } : {}),
      name: name.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      transport,
      ...(transport !== "stdio" ? { url: url.trim(), authType } : { authType: "none" }),
      ...(authType === "bearer" && bearerToken.trim() ? { bearerToken: bearerToken.trim() } : {}),
      ...(authType === "env-bearer" && bearerTokenEnvVar.trim()
        ? { bearerTokenEnvVar: bearerTokenEnvVar.trim() }
        : {}),
      ...(authType === "api-key"
        ? {
            apiKeyHeader: apiKeyHeader.trim() || "X-API-Key",
            ...(apiKeyValue.trim() ? { apiKeyValue: apiKeyValue.trim() } : {}),
          }
        : {}),
      ...(Object.keys(cleanedHeaders).length > 0 ? { headers: cleanedHeaders } : {}),
      ...(headersHelper.trim() ? { headersHelper: headersHelper.trim() } : {}),
      ...(authType === "oauth" && oauthClientId.trim()
        ? { oauthClientId: oauthClientId.trim() }
        : {}),
      ...(authType === "oauth" && scopes.length > 0 ? { oauthScopes: scopes } : {}),
      ...(transport === "stdio"
        ? {
            command: command.trim(),
            args: splitShellArgs(argsText),
            ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
            ...(Object.keys(cleanedEnv).length > 0 ? { env: cleanedEnv } : {}),
          }
        : {}),
      ...(Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? { timeoutMs: Math.round(parsedTimeout * 1000) }
        : {}),
      enabled: initialMcp ? initialMcp.enabled : true,
    };
  };

  const handleParseImport = () => {
    try {
      const draft = parseImportSnippet(importSnippet);
      setName(draft.name);
      setMode(draft.transport);
      if (draft.url !== undefined) setUrl(draft.url);
      if (draft.authType) setAuthType(draft.authType);
      if (draft.bearerToken) setBearerToken(draft.bearerToken);
      if (draft.bearerTokenEnvVar) setBearerTokenEnvVar(draft.bearerTokenEnvVar);
      if (draft.headers && draft.headers.length > 0) setHeaderRows(draft.headers);
      if (draft.headersHelper) setHeadersHelper(draft.headersHelper);
      if (draft.command) setCommand(draft.command);
      if (draft.argsText !== undefined) setArgsText(draft.argsText);
      if (draft.cwd) setCwd(draft.cwd);
      if (draft.env && draft.env.length > 0) setEnvRows(draft.env);
      setTestResult(null);
      toastManager.add({
        title: `Imported "${draft.name}"`,
        description: `Parsed as ${draft.transport.toUpperCase()}. Review or test connection, then save.`,
        type: "success",
      });
    } catch (err) {
      toastManager.add({
        title: "Could not parse snippet",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    }
  };

  const handleTest = async () => {
    setIsTesting(true);
    setTestResult(null);
    try {
      const res = await onTest(buildPayload());
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleSave = async () => {
    if (!name.trim()) return;
    setIsSaving(true);
    try {
      await onSave(buildPayload());
      toastManager.add({
        title: isEditing ? `Updated "${name.trim()}"` : `Connected "${name.trim()}"`,
        description: "Saved at T3 Code App level — active across all providers.",
        type: "success",
      });
      onOpenChange(false);
    } catch (err) {
      toastManager.add({
        title: "Could not save MCP server",
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setIsSaving(false);
    }
  };

  const canSubmit =
    mode !== "import" &&
    name.trim().length > 0 &&
    (mode === "stdio" ? command.trim().length > 0 : url.trim().length > 0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? `Edit MCP Server · ${initialMcp?.name}` : "Add Custom MCP Server"}
          </DialogTitle>
          <DialogDescription>
            Connect via remote endpoint URL (Streamable HTTP / SSE), local command (Stdio), or
            paste a Codex / Claude JSON or CLI config. Saved at <strong>T3 Code App level</strong>{" "}
            and shared across every provider automatically.
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="flex flex-col gap-4">
            {/* Connection Method Tabs (Codex-style) */}
            <div className="grid grid-cols-2 gap-1 rounded-xl bg-muted/60 p-1 sm:grid-cols-4">
              {(
                [
                  { id: "http" as const, label: "Endpoint URL", icon: GlobeIcon },
                  { id: "sse" as const, label: "SSE Endpoint", icon: RadioIcon },
                  { id: "stdio" as const, label: "Local Stdio", icon: TerminalIcon },
                  { id: "import" as const, label: "Import JSON / CLI", icon: Code2Icon },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                const active = mode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => {
                      setMode(tab.id);
                      setTestResult(null);
                    }}
                    className={cn(
                      "flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-all",
                      active
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3.5" />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>

            {mode === "import" ? (
              <div className="flex flex-col gap-3">
                <p className="text-xs text-muted-foreground">
                  Paste any of the following and click <strong>Parse &amp; Fill Form</strong>:
                </p>
                <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
                  <li>
                    A direct endpoint URL (<code>https://mcp.example.com/mcp</code>)
                  </li>
                  <li>
                    A JSON block (<code>{`{ "mcpServers": { "my-mcp": { "url": "..." } } }`}</code>)
                  </li>
                  <li>
                    A CLI command (<code>codex mcp add my-mcp --url https://...</code> or{" "}
                    <code>claude mcp add --transport http ...</code>)
                  </li>
                </ul>
                <Textarea
                  value={importSnippet}
                  onChange={(e) => setImportSnippet(e.target.value)}
                  placeholder={`{\n  "mcpServers": {\n    "linear": {\n      "url": "https://mcp.linear.app/mcp"\n    }\n  }\n}`}
                  rows={8}
                  className="font-mono text-xs"
                />
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    disabled={!importSnippet.trim()}
                    onClick={handleParseImport}
                  >
                    <Code2Icon className="size-3.5" />
                    <span>Parse &amp; Fill Form</span>
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-3.5">
                {/* Basic Info */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-foreground">Server Name *</label>
                    <Input
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="e.g. github, linear, context7, stripe"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-foreground">
                      Description <span className="text-muted-foreground">(optional)</span>
                    </label>
                    <Input
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="Short note about what this MCP provides"
                    />
                  </div>
                </div>

                {mode === "stdio" ? (
                  <>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-foreground">Command *</label>
                        <Input
                          value={command}
                          onChange={(e) => setCommand(e.target.value)}
                          placeholder="npx, uvx, node, python3, /path/to/bin"
                          className="font-mono text-xs"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-foreground">
                          Working Directory <span className="text-muted-foreground">(optional)</span>
                        </label>
                        <Input
                          value={cwd}
                          onChange={(e) => setCwd(e.target.value)}
                          placeholder="/path/to/project"
                          className="font-mono text-xs"
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">Arguments</label>
                      <Input
                        value={argsText}
                        onChange={(e) => setArgsText(e.target.value)}
                        placeholder="-y @modelcontextprotocol/server-filesystem /home/user"
                        className="font-mono text-xs"
                      />
                    </div>

                    {/* Env Vars Editor */}
                    <div className="space-y-2 rounded-xl border border-border/60 bg-muted/20 p-3">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-foreground">
                          Environment Variables
                        </span>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setEnvRows((prev) => [...prev, { key: "", value: "" }])}
                        >
                          <PlusIcon className="size-3" />
                          <span>Add Var</span>
                        </Button>
                      </div>
                      {envRows.map((row, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <Input
                            value={row.key}
                            onChange={(e) =>
                              setEnvRows((prev) =>
                                prev.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)),
                              )
                            }
                            placeholder="ENV_KEY"
                            className="w-44 font-mono text-xs"
                          />
                          <Input
                            value={row.value}
                            onChange={(e) =>
                              setEnvRows((prev) =>
                                prev.map((r, i) =>
                                  i === idx ? { ...r, value: e.target.value } : r,
                                ),
                              )
                            }
                            type="password"
                            placeholder={
                              isEditing && initialMcp?.envKeys?.includes(row.key)
                                ? "(saved — leave blank to keep)"
                                : "value"
                            }
                            className="flex-1 font-mono text-xs"
                          />
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            onClick={() =>
                              setEnvRows((prev) =>
                                prev.length > 1
                                  ? prev.filter((_, i) => i !== idx)
                                  : [{ key: "", value: "" }],
                              )
                            }
                          >
                            <Trash2Icon className="size-3 text-muted-foreground" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <>
                    {/* Remote Endpoint URL */}
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground">
                        {mode === "sse" ? "SSE Endpoint URL *" : "Streamable HTTP Endpoint URL *"}
                      </label>
                      <Input
                        value={url}
                        onChange={(e) => setUrl(e.target.value)}
                        placeholder={
                          mode === "sse"
                            ? "https://mcp.example.com/sse"
                            : "https://mcp.example.com/mcp"
                        }
                        className="font-mono text-xs"
                      />
                    </div>

                    {/* Codex-style Auth Method Selector */}
                    <div className="space-y-2 rounded-xl border border-border/60 bg-muted/20 p-3">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <KeyRoundIcon className="size-3.5 text-primary" />
                        <span>Authentication Method</span>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                        {AUTH_OPTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setAuthType(opt.id)}
                            className={cn(
                              "flex cursor-pointer flex-col rounded-lg border px-2.5 py-2 text-left transition-all",
                              authType === opt.id
                                ? "border-primary bg-primary/10 text-foreground"
                                : "border-border/60 bg-background/60 text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                            )}
                          >
                            <span className="text-xs font-medium">{opt.label}</span>
                            <span className="mt-0.5 line-clamp-1 text-[10px] opacity-80">
                              {opt.hint}
                            </span>
                          </button>
                        ))}
                      </div>

                      {authType === "bearer" ? (
                        <div className="space-y-1 pt-1">
                          <label className="text-xs font-medium text-foreground">
                            Bearer Token
                          </label>
                          <Input
                            type="password"
                            value={bearerToken}
                            onChange={(e) => setBearerToken(e.target.value)}
                            placeholder={
                              isEditing && initialMcp?.hasSecret
                                ? "Saved token (leave blank to keep existing)"
                                : "Paste token (without 'Bearer ' prefix)"
                            }
                            className="font-mono text-xs"
                          />
                        </div>
                      ) : null}

                      {authType === "env-bearer" ? (
                        <div className="space-y-1 pt-1">
                          <label className="text-xs font-medium text-foreground">
                            Environment Variable Name
                          </label>
                          <Input
                            value={bearerTokenEnvVar}
                            onChange={(e) => setBearerTokenEnvVar(e.target.value)}
                            placeholder="e.g. GITHUB_TOKEN, LINEAR_API_KEY, OPENAI_API_KEY"
                            className="font-mono text-xs"
                          />
                          <p className="text-[11px] text-muted-foreground">
                            Matches Codex&apos;s <code>bearer_token_env_var</code> — reads the token
                            from your shell environment at runtime.
                          </p>
                        </div>
                      ) : null}

                      {authType === "api-key" ? (
                        <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
                          <div className="space-y-1">
                            <label className="text-xs font-medium text-foreground">
                              Header Name
                            </label>
                            <Input
                              value={apiKeyHeader}
                              onChange={(e) => setApiKeyHeader(e.target.value)}
                              placeholder="X-API-Key"
                              className="font-mono text-xs"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="text-xs font-medium text-foreground">API Key</label>
                            <Input
                              type="password"
                              value={apiKeyValue}
                              onChange={(e) => setApiKeyValue(e.target.value)}
                              placeholder={
                                isEditing && initialMcp?.hasSecret
                                  ? "Saved key (leave blank to keep)"
                                  : "sk-..."
                              }
                              className="font-mono text-xs"
                            />
                          </div>
                        </div>
                      ) : null}

                      {authType === "headers" ? (
                        <div className="space-y-2 pt-1">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-medium text-foreground">
                              HTTP Headers
                            </span>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() =>
                                setHeaderRows((prev) => [...prev, { key: "", value: "" }])
                              }
                            >
                              <PlusIcon className="size-3" />
                              <span>Add Header</span>
                            </Button>
                          </div>
                          {headerRows.map((row, idx) => (
                            <div key={idx} className="flex items-center gap-2">
                              <Input
                                value={row.key}
                                onChange={(e) =>
                                  setHeaderRows((prev) =>
                                    prev.map((r, i) =>
                                      i === idx ? { ...r, key: e.target.value } : r,
                                    ),
                                  )
                                }
                                placeholder="Header-Name"
                                className="w-44 font-mono text-xs"
                              />
                              <Input
                                value={row.value}
                                onChange={(e) =>
                                  setHeaderRows((prev) =>
                                    prev.map((r, i) =>
                                      i === idx ? { ...r, value: e.target.value } : r,
                                    ),
                                  )
                                }
                                type="password"
                                placeholder={
                                  isEditing && initialMcp?.headerKeys?.includes(row.key)
                                    ? "(saved — leave blank to keep)"
                                    : "Header value"
                                }
                                className="flex-1 font-mono text-xs"
                              />
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                onClick={() =>
                                  setHeaderRows((prev) =>
                                    prev.length > 1
                                      ? prev.filter((_, i) => i !== idx)
                                      : [{ key: "", value: "" }],
                                  )
                                }
                              >
                                <Trash2Icon className="size-3 text-muted-foreground" />
                              </Button>
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {authType === "oauth" ? (
                        <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
                          <div className="space-y-1">
                            <label className="text-xs font-medium text-foreground">
                              OAuth Client ID{" "}
                              <span className="text-muted-foreground">(optional)</span>
                            </label>
                            <Input
                              value={oauthClientId}
                              onChange={(e) => setOauthClientId(e.target.value)}
                              placeholder="Leave blank for dynamic OAuth"
                              className="font-mono text-xs"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="text-xs font-medium text-foreground">
                              Scopes <span className="text-muted-foreground">(optional)</span>
                            </label>
                            <Input
                              value={oauthScopesText}
                              onChange={(e) => setOauthScopesText(e.target.value)}
                              placeholder="read write"
                              className="font-mono text-xs"
                            />
                          </div>
                        </div>
                      ) : null}

                      {/* Optional Headers Helper + Timeout */}
                      <div className="grid grid-cols-1 gap-2 border-t border-border/50 pt-2 sm:grid-cols-3">
                        <div className="space-y-1 sm:col-span-2">
                          <label className="text-[11px] font-medium text-muted-foreground">
                            Dynamic Headers Helper Command (optional)
                          </label>
                          <Input
                            value={headersHelper}
                            onChange={(e) => setHeadersHelper(e.target.value)}
                            placeholder="/path/to/helper-script (outputs JSON headers)"
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[11px] font-medium text-muted-foreground">
                            Timeout (sec)
                          </label>
                          <Input
                            value={timeoutSec}
                            onChange={(e) => setTimeoutSec(e.target.value)}
                            placeholder="30"
                            className="font-mono text-xs"
                          />
                        </div>
                      </div>
                    </div>
                  </>
                )}

                {/* Test Connection Result Banner */}
                {testResult ? (
                  <div
                    className={cn(
                      "flex items-start gap-2 rounded-xl border px-3 py-2.5 text-xs",
                      testResult.ok
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : testResult.needsAuth
                          ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                          : "border-destructive/30 bg-destructive/10 text-destructive-foreground",
                    )}
                  >
                    {testResult.ok ? (
                      <CheckCircle2Icon className="mt-0.5 size-4 shrink-0" />
                    ) : (
                      <AlertCircleIcon className="mt-0.5 size-4 shrink-0" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">{testResult.message}</div>
                      {testResult.latencyMs > 0 ? (
                        <div className="mt-0.5 opacity-80">Latency: {testResult.latencyMs} ms</div>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </DialogPanel>

        <DialogFooter>
          <div className="flex w-full items-center justify-between gap-2">
            <div>
              {mode !== "import" ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    isTesting || (mode === "stdio" ? !command.trim() : !url.trim())
                  }
                  onClick={() => void handleTest()}
                >
                  {isTesting ? (
                    <Loader2Icon className="size-3.5 animate-spin" />
                  ) : (
                    <ZapIcon className="size-3.5" />
                  )}
                  <span>{isTesting ? "Testing..." : "Test Connection"}</span>
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              {mode !== "import" ? (
                <Button
                  size="sm"
                  disabled={!canSubmit || isSaving}
                  onClick={() => void handleSave()}
                >
                  {isSaving
                    ? "Saving..."
                    : isEditing
                      ? "Save Changes"
                      : "Connect MCP Server"}
                </Button>
              ) : null}
            </div>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
