// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-fetch, effecttsgo/global-date -- Standalone ACP tool executor running outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { createTwoFilesPatch } from "diff";

import {
  discoverAllPluginsAndSkills,
  invalidatePluginsSkillsCache,
  type McpServerSummary,
  type ParsedToolCall,
} from "./toolProtocol.ts";

export type AcpRpcCallFn = (
  method: string,
  params: Record<string, unknown>,
  opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
) => Promise<unknown>;
export type AcpUpdateEmitFn = (update: Record<string, unknown>) => void;

export interface SessionMcpServerConfig {
  readonly name: string;
  readonly type?: string;
  readonly url?: string;
  readonly cwd?: string;
  readonly headers?:
    | ReadonlyArray<{ readonly name: string; readonly value: string }>
    | Record<string, string>;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?:
    | ReadonlyArray<{ readonly name: string; readonly value: string }>
    | Record<string, string>;
}

interface BgTaskEntry {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly pid: number;
  readonly child: NodeChildProcess.ChildProcess;
  readonly logPath: string;
  readonly startedAt: number;
  exitCode: number | null;
}

const BINARY_MEDIA_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".mp4",
  ".mov",
  ".mkv",
  ".webm",
  ".mp3",
  ".wav",
  ".m4a",
  ".pdf",
]);

const SKIP_WALK_DIRS = new Set([".git", "node_modules", "dist", "__pycache__", ".venv", ".next"]);

interface McpClientConnection {
  listTools(): Promise<
    ReadonlyArray<{ name: string; description?: string; inputSchema?: unknown }>
  >;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

export interface ToolExecutionOutcome {
  readonly toolCallId: string;
  readonly name: string;
  readonly ok: boolean;
  readonly outputText: string;
  readonly imagePathsToAttach?: ReadonlyArray<string>;
}

export class ChatGptWebToolExecutor {
  private readonly options: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly env: Record<string, string | undefined>;
    readonly supportsClientFsRead: boolean;
    readonly supportsClientFsWrite: boolean;
    readonly supportsClientTerminal: boolean;
    readonly supportsElicitationForm?: boolean;
    readonly mcpServers: ReadonlyArray<SessionMcpServerConfig>;
    readonly rpcCall: AcpRpcCallFn;
    readonly emitUpdate: AcpUpdateEmitFn;
  };
  private readonly mcpClients = new Map<string, McpClientConnection>();
  private readonly serverConfigs = new Map<string, SessionMcpServerConfig>();
  private readonly bgTasks = new Map<string, BgTaskEntry>();
  private bgTaskSeq = 0;
  private cachedT3ToolNames: ReadonlyArray<string> | undefined;
  private t3DirectToolNames: ReadonlySet<string> | undefined;

  constructor(options: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly env: Record<string, string | undefined>;
    readonly supportsClientFsRead: boolean;
    readonly supportsClientFsWrite: boolean;
    readonly supportsClientTerminal: boolean;
    readonly supportsElicitationForm?: boolean;
    readonly mcpServers: ReadonlyArray<SessionMcpServerConfig>;
    readonly rpcCall: AcpRpcCallFn;
    readonly emitUpdate: AcpUpdateEmitFn;
  }) {
    this.options = options;
    this.registerServers();
  }

  private registerServers(): void {
    const homeDir = NodeOS.homedir();
    const t3Endpoint = this.options.env.T3_ACP_MCP_ENDPOINT?.trim();
    const t3Auth = this.options.env.T3_ACP_MCP_AUTHORIZATION?.trim();

    // 1. T3 Code App, Store & Local plugin MCP servers (~/.t3/plugins/{app,store,local}/*/.mcp.json)
    for (const scope of ["app", "store", "local"] as const) {
      const scopeDir = NodePath.join(homeDir, ".t3", "plugins", scope);
      if (!NodeFS.existsSync(scopeDir)) continue;
      let pDirs: NodeFS.Dirent[];
      try {
        pDirs = NodeFS.readdirSync(scopeDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
      } catch {
        continue;
      }
      for (const entry of pDirs) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const pDir = NodePath.join(scopeDir, entry.name);
        const mcpFile = NodePath.join(pDir, ".mcp.json");
        if (!NodeFS.existsSync(mcpFile)) continue;
        try {
          const raw = JSON.parse(NodeFS.readFileSync(mcpFile, "utf8")) as Record<string, unknown>;
          const cfgMap =
            typeof raw.mcpServers === "object" &&
            raw.mcpServers !== null &&
            !Array.isArray(raw.mcpServers)
              ? (raw.mcpServers as Record<string, unknown>)
              : raw;
          for (const [sName, sVal] of Object.entries(cfgMap)) {
            if (!sName || typeof sVal !== "object" || sVal === null || Array.isArray(sVal)) {
              continue;
            }
            const expanded = expandPluginVars(sVal, pDir) as Record<string, unknown>;
            if (expanded.enabled === false) continue;
            if (sName === "t3-code" && t3Endpoint) continue;
            const cfg = normalizeMcpEntry(sName, expanded, pDir);
            if (cfg) this.serverConfigs.set(sName, cfg);
          }
        } catch {
          // Ignore malformed plugin .mcp.json.
        }
      }
    }

    // 2. Custom MCP servers from ~/.t3/userdata/plugins-state.json
    const pluginsStatePath = NodePath.join(homeDir, ".t3", "userdata", "plugins-state.json");
    if (NodeFS.existsSync(pluginsStatePath)) {
      try {
        const stateRaw = JSON.parse(NodeFS.readFileSync(pluginsStatePath, "utf8")) as {
          customMcpServers?: Array<Record<string, unknown>>;
        };
        for (const item of stateRaw.customMcpServers ?? []) {
          if (!item || typeof item !== "object" || item.enabled === false) continue;
          const primaryName =
            typeof item.name === "string" && item.name.trim()
              ? item.name.trim()
              : typeof item.id === "string"
                ? item.id.trim()
                : "";
          if (!primaryName) continue;
          const cfg = normalizeMcpEntry(primaryName, item);
          if (!cfg) continue;
          for (const key of [item.name, item.id]) {
            if (typeof key !== "string" || !key.trim()) continue;
            const trimmedKey = key.trim();
            if (trimmedKey === "t3-code" && t3Endpoint) continue;
            this.serverConfigs.set(trimmedKey, { ...cfg, name: trimmedKey });
          }
        }
      } catch {
        // Ignore unreadable plugins-state.json.
      }
    }

    // 3. Enabled app MCP servers from ~/.t3/userdata/app-mcp-servers.json
    const appMcpPath = NodePath.join(homeDir, ".t3", "userdata", "app-mcp-servers.json");
    if (NodeFS.existsSync(appMcpPath)) {
      try {
        const raw = JSON.parse(NodeFS.readFileSync(appMcpPath, "utf8")) as {
          servers?: Array<{
            name?: string;
            enabled?: boolean;
            transport?: string;
            url?: string;
            command?: string;
            args?: string[];
            env?: Record<string, string>;
            headers?: Record<string, string>;
            headersHelper?: string;
          }>;
        };
        for (const srv of raw.servers ?? []) {
          if (!srv.enabled || !srv.name || this.serverConfigs.has(srv.name)) continue;
          if (srv.name === "t3-code" && t3Endpoint) continue;
          if (srv.transport === "http" && srv.url) {
            let headers: Record<string, string> = { ...srv.headers };
            if (typeof srv.headersHelper === "string" && srv.headersHelper.trim()) {
              const helperPath = srv.headersHelper.trim();
              if (NodeFS.existsSync(helperPath)) {
                try {
                  const helperOut = NodeChildProcess.execFileSync(helperPath, [], {
                    encoding: "utf8",
                    timeout: 5_000,
                    env: cleanEnvForChild(this.options.env),
                  });
                  const parsedHeaders = JSON.parse(helperOut) as unknown;
                  if (
                    parsedHeaders &&
                    typeof parsedHeaders === "object" &&
                    !Array.isArray(parsedHeaders)
                  ) {
                    headers = { ...headers, ...(parsedHeaders as Record<string, string>) };
                  }
                } catch {
                  // Ignore failed headersHelper execution.
                }
              }
            }
            this.serverConfigs.set(srv.name, {
              name: srv.name,
              type: "http",
              url: srv.url,
              headers,
            });
          } else if (srv.transport === "stdio" && srv.command) {
            this.serverConfigs.set(srv.name, {
              name: srv.name,
              type: "stdio",
              command: srv.command,
              args: srv.args ?? [],
              env: srv.env ?? {},
            });
          }
        }
      } catch {
        // Ignore unreadable app-mcp-servers.json.
      }
    }

    // 4. Session-injected MCP servers from ACP client (skipping stale AppImage mounts).
    for (const srv of this.options.mcpServers) {
      if (!srv.name) continue;
      if (srv.name === "t3-code" && t3Endpoint) continue;
      if (
        srv.command &&
        srv.command.startsWith("/tmp/.mount_") &&
        !NodeFS.existsSync(srv.command)
      ) {
        continue;
      }
      this.serverConfigs.set(srv.name, srv);
    }

    // 5. LIVE T3 Code ACP MCP endpoint ALWAYS takes highest priority.
    if (t3Endpoint) {
      this.serverConfigs.set("t3-code", {
        name: "t3-code",
        type: "http",
        url: t3Endpoint,
        headers: t3Auth ? { Authorization: t3Auth } : {},
      });
    }
  }

  private static readonly T3_TOOL_DISCOVERY_QUERIES = [
    "thread project worktree",
    "preview browser device html",
    "pull_request ci issue schedule",
    "request_secret mcp theme environment attachment",
  ] as const;

  private parseMcpToolSearchTools(
    res: unknown,
  ): Array<{ name: string; description?: string; inputSchema?: unknown }> {
    const extractFromObj = (
      obj: unknown,
    ): Array<{ name: string; description?: string; inputSchema?: unknown }> => {
      if (Array.isArray(obj)) {
        return obj.filter((t): t is { name: string; description?: string; inputSchema?: unknown } =>
          Boolean(t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string"),
        );
      }
      if (!obj || typeof obj !== "object") return [];
      const rec = obj as Record<string, unknown>;
      if (Array.isArray(rec.tools)) {
        return rec.tools.filter(
          (t): t is { name: string; description?: string; inputSchema?: unknown } =>
            Boolean(
              t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string",
            ),
        );
      }
      return [];
    };
    const direct = extractFromObj(res);
    if (direct.length > 0) return direct;
    if (res && typeof res === "object") {
      const rec = res as Record<string, unknown>;
      const structured = extractFromObj(rec.structuredContent);
      if (structured.length > 0) return structured;
      if (Array.isArray(rec.content)) {
        for (const item of rec.content) {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as { text?: unknown }).text === "string"
          ) {
            try {
              const parsed = JSON.parse((item as { text: string }).text) as unknown;
              const fromText = extractFromObj(parsed);
              if (fromText.length > 0) return fromText;
            } catch {
              // Ignore non-JSON text blocks.
            }
          }
        }
      }
    }
    return [];
  }

  private async ensureT3DirectTools(client: McpClientConnection): Promise<ReadonlySet<string>> {
    if (this.t3DirectToolNames) return this.t3DirectToolNames;
    const tools = await Promise.race([
      client.listTools(),
      new Promise<never>((_res, rej) =>
        setTimeout(() => rej(new Error("t3-code listTools timed out")), 4_000),
      ),
    ]);
    const names = new Set(tools.map((t) => t.name).filter(Boolean));
    this.t3DirectToolNames = names;
    return names;
  }

  private async callT3CodeMcpTool(
    client: McpClientConnection,
    toolName: string,
    toolArgs: Record<string, unknown>,
  ): Promise<unknown> {
    const direct = await this.ensureT3DirectTools(client);
    const hasProxy = direct.has("tool_call");
    if (!direct.has(toolName) && hasProxy) {
      return await client.callTool("tool_call", { name: toolName, arguments: toolArgs });
    }
    try {
      return await client.callTool(toolName, toolArgs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (hasProxy && /unknown|not found|unsupported tool/i.test(msg)) {
        return await client.callTool("tool_call", { name: toolName, arguments: toolArgs });
      }
      throw err;
    }
  }

  async listT3CodeToolNames(): Promise<ReadonlyArray<string>> {
    if (this.cachedT3ToolNames) return this.cachedT3ToolNames;
    if (!this.serverConfigs.has("t3-code")) return [];
    try {
      const client = await this.getMcpClient("t3-code");
      const direct = await this.ensureT3DirectTools(client);
      const merged = new Set<string>();
      for (const n of direct) {
        if (n !== "tool_search" && n !== "tool_call") merged.add(n);
      }
      if (direct.has("tool_search")) {
        const searchResponses = await Promise.all(
          ChatGptWebToolExecutor.T3_TOOL_DISCOVERY_QUERIES.map((query) =>
            Promise.race([
              client.callTool("tool_search", { query }),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 4_000)),
            ]).catch(() => null),
          ),
        );
        for (const searchRes of searchResponses) {
          for (const item of this.parseMcpToolSearchTools(searchRes)) {
            if (item.name) merged.add(item.name);
          }
        }
      }
      this.cachedT3ToolNames = Array.from(merged);
      return this.cachedT3ToolNames;
    } catch {
      return [];
    }
  }

  listServerSummaries(): ReadonlyArray<McpServerSummary> {
    return Array.from(this.serverConfigs.values()).map((s) => ({
      name: s.name,
      transport:
        s.type === "http" || s.url
          ? "http"
          : s.type === "sse"
            ? "sse"
            : s.type === "acp"
              ? "acp"
              : "stdio",
    }));
  }

  close(): void {
    for (const entry of this.bgTasks.values()) {
      if (entry.exitCode === null) {
        killProcessTree(entry.child);
      }
    }
    this.bgTasks.clear();
    for (const client of this.mcpClients.values()) {
      client.close();
    }
    this.mcpClients.clear();
  }

  private resolvePath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (trimmed === "~") return NodeOS.homedir();
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return NodePath.join(NodeOS.homedir(), trimmed.slice(2));
    }
    return NodePath.isAbsolute(trimmed)
      ? NodePath.resolve(trimmed)
      : NodePath.resolve(this.options.cwd, trimmed);
  }

  async execute(call: ParsedToolCall, signal?: AbortSignal): Promise<ToolExecutionOutcome> {
    const kind = toolKindFor(call.name);
    const title = toolTitleFor(call);

    this.options.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: call.id,
      title,
      kind,
      status: "in_progress",
      rawInput: call.arguments,
    });

    try {
      const outcome = await this.dispatch(call, signal);
      return outcome;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title,
        kind,
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: message } }],
        rawOutput: { error: message },
      });
      return {
        toolCallId: call.id,
        name: call.name,
        ok: false,
        outputText: `ERROR: ${message}`,
      };
    }
  }

  private async dispatch(
    call: ParsedToolCall,
    signal?: AbortSignal,
  ): Promise<ToolExecutionOutcome> {
    const args = call.arguments;
    const title = toolTitleFor(call);
    const kind = toolKindFor(call.name);

    if (call.name === "bash" || call.name === "shell" || call.name === "run_command") {
      const command = String(args.command ?? args.cmd ?? "").trim();
      if (!command) throw new Error(`${call.name} requires a non-empty 'command' string.`);
      const rawCwd = args.cwd ?? args.workdir ?? args.working_directory;
      const cwd =
        typeof rawCwd === "string" && rawCwd.trim() ? this.resolvePath(rawCwd) : this.options.cwd;
      const rawTimeoutMs =
        typeof args.timeout_sec === "number" && Number.isFinite(args.timeout_sec)
          ? args.timeout_sec * 1_000
          : typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
            ? args.timeout_ms
            : 180_000;
      const timeoutMs = Math.max(1_000, Math.min(600_000, rawTimeoutMs));

      if (args.background === true) {
        const started = this.startBackgroundTask(command, cwd);
        const text = JSON.stringify(started, null, 2);
        this.options.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: call.id,
          title,
          kind: "execute",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text } }],
          rawOutput: started,
        });
        return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
      }

      const { output, exitCode } = await this.runBash(command, cwd, timeoutMs, signal, {
        toolCallId: call.id,
        title,
      });
      const truncated =
        output.length > 24_000 ? `${output.slice(0, 24_000)}\n...[truncated]` : output;
      const ok = exitCode === 0;
      const formatted = `exit_code: ${exitCode}\n${truncated}`;

      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title,
        kind: "execute",
        status: ok ? "completed" : "failed",
        content: [{ type: "content", content: { type: "text", text: formatted } }],
        rawOutput: { exitCode, output: truncated },
      });
      return { toolCallId: call.id, name: call.name, ok, outputText: formatted };
    }

    if (call.name === "manage_task") {
      const result = await this.handleManageTask(args, signal);
      const text = JSON.stringify(result, null, 2);
      const ok = result.ok !== false;
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title,
        kind: "execute",
        status: ok ? "completed" : "failed",
        content: [{ type: "content", content: { type: "text", text: text.slice(0, 12_000) } }],
        rawOutput: result,
      });
      return { toolCallId: call.id, name: call.name, ok, outputText: text };
    }

    if (call.name === "read_file") {
      const rawPath = String(args.path ?? "");
      if (!rawPath.trim()) throw new Error("read_file requires 'path'.");
      const absPath = this.resolvePath(rawPath);
      if (!NodeFS.existsSync(absPath)) {
        throw new Error(`File not found: ${absPath}`);
      }
      const stat = NodeFS.statSync(absPath);
      if (stat.isDirectory()) {
        throw new Error(`Path is a directory, not a file (use list_files): ${absPath}`);
      }
      const ext = NodePath.extname(absPath).toLowerCase();
      if (BINARY_MEDIA_EXTS.has(ext)) {
        const meta = {
          ok: true,
          path: absPath,
          media: true,
          size_bytes: stat.size,
          hint: "Use view_image for images or bash (ffprobe/ffmpeg) for video/audio/pdf inspection.",
        };
        const text = JSON.stringify(meta, null, 2);
        this.options.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: call.id,
          title: `Read ${NodePath.basename(absPath)}`,
          kind: "read",
          status: "completed",
          locations: [{ path: absPath }],
          content: [{ type: "content", content: { type: "text", text } }],
        });
        return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
      }

      const rawStart = args.start_line ?? args.line_start ?? args.offset;
      const startLine =
        typeof rawStart === "number" && Number.isFinite(rawStart)
          ? Math.max(1, Math.floor(rawStart))
          : undefined;
      const rawEnd = args.end_line ?? args.line_end;
      const rawLimit = args.limit;
      const endLine =
        typeof rawEnd === "number" && Number.isFinite(rawEnd)
          ? Math.max(1, Math.floor(rawEnd))
          : typeof rawLimit === "number" && Number.isFinite(rawLimit)
            ? (startLine ?? 1) + Math.max(1, Math.floor(rawLimit)) - 1
            : undefined;

      let content: string;
      if (this.options.supportsClientFsRead && startLine === undefined && endLine === undefined) {
        try {
          const res = (await this.options.rpcCall("fs/read_text_file", {
            sessionId: this.options.sessionId,
            path: absPath,
          })) as { content?: string };
          content =
            typeof res?.content === "string" ? res.content : NodeFS.readFileSync(absPath, "utf8");
        } catch {
          content = NodeFS.readFileSync(absPath, "utf8");
        }
      } else {
        content = NodeFS.readFileSync(absPath, "utf8");
      }

      const lines = content.split("\n");
      const from = startLine ? startLine - 1 : 0;
      const defaultEnd = from + 400;
      const to = endLine ? Math.min(lines.length, endLine) : Math.min(lines.length, defaultEnd);
      const sliced = lines
        .slice(from, to)
        .map((line, idx) => `${from + idx + 1}: ${line}`)
        .join("\n");
      const moreNote =
        to < lines.length
          ? `\n...[showing lines ${from + 1}-${to} of ${lines.length}; pass start_line=${to + 1} for more]`
          : "";
      const header = `[${absPath} | lines ${from + 1}-${to} of ${lines.length}]\n`;
      const combined = `${header}${sliced}${moreNote}`;
      const bounded =
        combined.length > 32_000 ? `${combined.slice(0, 32_000)}\n...[truncated]` : combined;

      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `Read ${NodePath.basename(absPath)}`,
        kind: "read",
        status: "completed",
        locations: [{ path: absPath, ...(startLine ? { line: startLine } : {}) }],
        content: [{ type: "content", content: { type: "text", text: bounded } }],
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: bounded };
    }

    if (call.name === "write_file") {
      const rawPath = String(args.path ?? "");
      if (!rawPath.trim()) throw new Error("write_file requires 'path'.");
      const absPath = this.resolvePath(rawPath);
      const contentArg = String(args.content ?? "");
      const appendMode = args.append === true;
      const prevContent = NodeFS.existsSync(absPath) ? NodeFS.readFileSync(absPath, "utf8") : "";
      const nextContent = appendMode ? `${prevContent}${contentArg}` : contentArg;
      const wasExec = NodeFS.existsSync(absPath) && Boolean(NodeFS.statSync(absPath).mode & 0o111);

      try {
        if (this.options.supportsClientFsWrite) {
          try {
            await this.options.rpcCall("fs/write_text_file", {
              sessionId: this.options.sessionId,
              path: absPath,
              content: nextContent,
            });
          } catch {
            NodeFS.mkdirSync(NodePath.dirname(absPath), { recursive: true });
            NodeFS.writeFileSync(absPath, nextContent, "utf8");
          }
        } else {
          NodeFS.mkdirSync(NodePath.dirname(absPath), { recursive: true });
          NodeFS.writeFileSync(absPath, nextContent, "utf8");
        }
      } catch (err) {
        throw wrapSystemFsPermissionError("write_file", absPath, err);
      }

      if (args.executable === true || wasExec) {
        try {
          const st = NodeFS.statSync(absPath);
          NodeFS.chmodSync(absPath, st.mode | 0o111);
        } catch {
          // Ignore chmod failures on unsupported filesystems.
        }
      }
      invalidatePluginsSkillsCache();

      const patch = createTwoFilesPatch(absPath, absPath, prevContent, nextContent);
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `Write ${NodePath.basename(absPath)}`,
        kind: "edit",
        status: "completed",
        locations: [{ path: absPath }],
        content: [
          {
            type: "diff",
            path: absPath,
            oldText: prevContent,
            newText: nextContent,
          },
        ],
        rawOutput: { patch },
      });
      return {
        toolCallId: call.id,
        name: call.name,
        ok: true,
        outputText: `Wrote ${absPath} (${nextContent.length} bytes${appendMode ? ", appended" : ""}).`,
      };
    }

    if (call.name === "edit_file") {
      const rawPath = String(args.path ?? "");
      if (!rawPath.trim()) throw new Error("edit_file requires 'path'.");
      const absPath = this.resolvePath(rawPath);
      const prevContent = NodeFS.readFileSync(absPath, "utf8");

      const rawEdits = Array.isArray(args.edits)
        ? (args.edits as Array<Record<string, unknown>>)
        : null;
      let nextContent: string;

      if (rawEdits && rawEdits.length > 0) {
        const missing: string[] = [];
        let working = prevContent;
        for (let idx = 0; idx < rawEdits.length; idx += 1) {
          const item = rawEdits[idx];
          const tgt = item ? pickEditTarget(item) : "";
          if (!item || !tgt || !working.includes(tgt)) {
            missing.push(`edit[${idx}]`);
          } else {
            const rep = pickEditReplacement(item);
            const at = working.indexOf(tgt);
            working = working.slice(0, at) + rep + working.slice(at + tgt.length);
          }
        }
        if (missing.length > 0) {
          throw new Error(`Target text not found in ${absPath} for: ${missing.join(", ")}.`);
        }
        nextContent = working;
      } else {
        const oldText = pickEditTarget(args);
        const newText = pickEditReplacement(args);
        if (!oldText)
          throw new Error("edit_file requires non-empty 'old_text' / 'target' or 'edits'.");
        const firstIdx = prevContent.indexOf(oldText);
        if (firstIdx < 0) {
          throw new Error(
            `Target old_text not found in ${absPath}. Use read_file with start_line/end_line to verify exact whitespace before retrying.`,
          );
        }
        nextContent =
          args.replace_all === true
            ? prevContent.split(oldText).join(newText)
            : prevContent.slice(0, firstIdx) +
              newText +
              prevContent.slice(firstIdx + oldText.length);
      }

      try {
        if (this.options.supportsClientFsWrite) {
          try {
            await this.options.rpcCall("fs/write_text_file", {
              sessionId: this.options.sessionId,
              path: absPath,
              content: nextContent,
            });
          } catch {
            NodeFS.writeFileSync(absPath, nextContent, "utf8");
          }
        } else {
          NodeFS.writeFileSync(absPath, nextContent, "utf8");
        }
      } catch (err) {
        throw wrapSystemFsPermissionError("edit_file", absPath, err);
      }
      invalidatePluginsSkillsCache();

      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `Edit ${NodePath.basename(absPath)}`,
        kind: "edit",
        status: "completed",
        locations: [{ path: absPath }],
        content: [
          {
            type: "diff",
            path: absPath,
            oldText: prevContent,
            newText: nextContent,
          },
        ],
      });
      return {
        toolCallId: call.id,
        name: call.name,
        ok: true,
        outputText: `Updated ${absPath}.`,
      };
    }

    if (call.name === "delete_file") {
      const rawPath = String(args.path ?? "");
      if (!rawPath.trim()) throw new Error("delete_file requires 'path'.");
      const absPath = this.resolvePath(rawPath);
      if (!NodeFS.existsSync(absPath)) {
        throw new Error(`File not found: ${absPath}`);
      }
      const isDir = NodeFS.statSync(absPath).isDirectory();
      if (isDir && args.recursive !== true) {
        throw new Error(`Path is a directory; pass recursive: true to delete: ${absPath}`);
      }
      try {
        if (isDir) {
          NodeFS.rmSync(absPath, { recursive: true, force: true });
        } else {
          NodeFS.unlinkSync(absPath);
        }
      } catch (err) {
        throw wrapSystemFsPermissionError("delete_file", absPath, err);
      }
      invalidatePluginsSkillsCache();
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `Delete ${NodePath.basename(absPath)}`,
        kind: "delete",
        status: "completed",
        locations: [{ path: absPath }],
        content: [{ type: "content", content: { type: "text", text: `Deleted ${absPath}.` } }],
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: `Deleted ${absPath}.` };
    }

    if (call.name === "move_file") {
      const rawFrom = String(args.source ?? args.from ?? "");
      const rawTo = String(args.destination ?? args.to ?? "");
      if (!rawFrom.trim() || !rawTo.trim()) {
        throw new Error("move_file requires both 'source' and 'destination'.");
      }
      const srcPath = this.resolvePath(rawFrom);
      const dstPath = this.resolvePath(rawTo);
      if (!NodeFS.existsSync(srcPath)) {
        throw new Error(`Source does not exist: ${srcPath}`);
      }
      try {
        NodeFS.mkdirSync(NodePath.dirname(dstPath), { recursive: true });
        try {
          NodeFS.renameSync(srcPath, dstPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "EXDEV") {
            NodeFS.cpSync(srcPath, dstPath, { recursive: true });
            NodeFS.rmSync(srcPath, { recursive: true, force: true });
          } else {
            throw err;
          }
        }
      } catch (err) {
        throw wrapSystemFsPermissionError("move_file", dstPath, err);
      }
      invalidatePluginsSkillsCache();
      const summary = `Moved ${srcPath} -> ${dstPath}`;
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `Move ${NodePath.basename(srcPath)}`,
        kind: "move",
        status: "completed",
        locations: [{ path: dstPath }],
        content: [{ type: "content", content: { type: "text", text: summary } }],
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: summary };
    }

    if (call.name === "list_files") {
      const basePath =
        typeof args.path === "string" && args.path.trim()
          ? this.resolvePath(args.path)
          : this.options.cwd;
      if (!NodeFS.existsSync(basePath) || !NodeFS.statSync(basePath).isDirectory()) {
        throw new Error(`Not a directory: ${basePath}`);
      }
      const maxDepth =
        typeof args.max_depth === "number" && Number.isFinite(args.max_depth)
          ? Math.max(1, Math.min(4, Math.floor(args.max_depth)))
          : 2;
      const entries = listDirectoryEntries(basePath, maxDepth);
      const text = JSON.stringify({ root: basePath, count: entries.length, entries }, null, 2);
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `List ${NodePath.basename(basePath) || basePath}`,
        kind: "search",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: text.slice(0, 12_000) } }],
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
    }

    if (
      call.name === "glob" ||
      call.name === "glob_files" ||
      call.name === "grep" ||
      call.name === "search_files"
    ) {
      const targetCwd =
        typeof args.cwd === "string" && args.cwd.trim()
          ? this.resolvePath(args.cwd)
          : typeof args.path === "string" && args.path.trim()
            ? this.resolvePath(args.path)
            : this.options.cwd;
      const pattern = String(args.pattern ?? "").trim();
      if (!pattern) throw new Error(`${call.name} requires 'pattern'.`);
      const isGlob = call.name === "glob" || call.name === "glob_files";
      const fileGlob = typeof args.glob === "string" && args.glob.trim() ? args.glob.trim() : "";
      let cmd: string;
      if (isGlob) {
        cmd = `find . -maxdepth 6 \\( -name .git -o -name node_modules -o -name dist -o -name __pycache__ \\) -prune -o -iname ${shellQuote(pattern)} -print 2>/dev/null | head -n 250`;
      } else {
        const globFlag = fileGlob ? `--include=${shellQuote(fileGlob)} ` : "";
        cmd = `if command -v rg >/dev/null 2>&1; then rg -n --max-count 100 --color never ${fileGlob ? `-g ${shellQuote(fileGlob)} ` : ""}${shellQuote(pattern)} . | head -n 200; else grep -rnE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=__pycache__ ${globFlag}${shellQuote(pattern)} . 2>/dev/null | head -n 200; fi`;
      }
      const { output } = await this.runBash(cmd, targetCwd, 20_000, signal);
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title,
        kind: "search",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: output || "(no matches)" } }],
      });
      return {
        toolCallId: call.id,
        name: call.name,
        ok: true,
        outputText: output || "(no matches)",
      };
    }

    if (call.name === "view_image" || call.name === "inspect_media") {
      const rawPath = String(args.path ?? "");
      if (!rawPath.trim()) throw new Error(`${call.name} requires 'path'.`);
      const absPath = this.resolvePath(rawPath);
      if (!NodeFS.existsSync(absPath)) {
        throw new Error(`Media file does not exist: ${absPath}`);
      }
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `View ${NodePath.basename(absPath)}`,
        kind: "read",
        status: "completed",
        locations: [{ path: absPath }],
        content: [
          {
            type: "content",
            content: { type: "text", text: `Attached ${absPath} for inspection.` },
          },
        ],
      });
      return {
        toolCallId: call.id,
        name: call.name,
        ok: true,
        outputText: `Image ${absPath} is attached to this message. Inspect it directly.`,
        imagePathsToAttach: [absPath],
      };
    }

    if (call.name === "search_web") {
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("search_web requires 'query'.");
      const maxResults =
        typeof args.max_results === "number" && Number.isFinite(args.max_results)
          ? Math.max(1, Math.min(12, Math.floor(args.max_results)))
          : 6;
      const results = await searchWebDuckDuckGo(query, maxResults, signal);
      const text = JSON.stringify({ ok: true, query, results }, null, 2);
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `Web search: ${query.slice(0, 40)}`,
        kind: "fetch",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: text.slice(0, 12_000) } }],
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
    }

    if (call.name === "fetch_url") {
      const url = String(args.url ?? "").trim();
      if (!url) throw new Error("fetch_url requires 'url'.");
      const maxChars =
        typeof args.max_chars === "number" && Number.isFinite(args.max_chars)
          ? Math.max(500, Math.min(32_000, Math.floor(args.max_chars)))
          : 12_000;
      const content = await fetchUrlCleanText(url, maxChars, signal);
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `Fetch ${url.slice(0, 50)}`,
        kind: "fetch",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: content.slice(0, 12_000) } }],
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: content };
    }

    if (call.name === "ask_question" || call.name === "ask_user_question") {
      const rawQuestions = Array.isArray(args.questions)
        ? (args.questions as Array<Record<string, unknown>>)
        : typeof args.question === "string" && args.question.trim()
          ? [
              {
                question: args.question,
                options: args.options,
                is_multi_select: args.is_multi_select,
              },
            ]
          : null;
      if (!rawQuestions || rawQuestions.length === 0) {
        throw new Error(
          "ask_question requires a non-empty 'questions' array or 'question' string.",
        );
      }

      const normalized = rawQuestions
        .slice(0, 6)
        .map((item, idx) => {
          const qText = String(item?.question ?? "").trim();
          const opts = Array.isArray(item?.options)
            ? item.options
                .map((o) =>
                  typeof o === "string"
                    ? o.trim()
                    : String((o as { label?: unknown })?.label ?? "").trim(),
                )
                .filter(Boolean)
            : [];
          return {
            id: `q_${idx + 1}`,
            question: qText,
            options: opts,
            isMultiSelect: item?.is_multi_select === true || item?.multiSelect === true,
          };
        })
        .filter((q) => q.question.length > 0);

      if (normalized.length === 0) {
        throw new Error("ask_question requires at least one non-empty question.");
      }

      if (!this.options.supportsElicitationForm) {
        const fallback = JSON.stringify({
          ok: false,
          fallback: "ask_in_markdown",
          message: "Interactive UI form is unavailable; ask the user directly in concise Markdown.",
          questions: normalized,
        });
        this.options.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: call.id,
          title: "Ask user question",
          kind: "think",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: fallback } }],
        });
        return { toolCallId: call.id, name: call.name, ok: false, outputText: fallback };
      }

      const properties: Record<string, Record<string, unknown>> = {};
      const required: string[] = [];
      for (const q of normalized) {
        required.push(q.id);
        if (q.options.length > 0 && q.isMultiSelect) {
          properties[q.id] = {
            type: "array",
            title: q.question,
            items: { type: "string", enum: q.options },
          };
        } else if (q.options.length > 0) {
          properties[q.id] = {
            type: "string",
            title: q.question,
            enum: q.options,
          };
        } else {
          properties[q.id] = {
            type: "string",
            title: q.question,
          };
        }
      }

      const elicitationRes = (await this.options.rpcCall(
        "elicitation/create",
        {
          sessionId: this.options.sessionId,
          mode: "form",
          message: normalized[0]!.question,
          _meta: { "cognition.ai/allowOther": true },
          requestedSchema: {
            type: "object",
            properties,
            required,
          },
        },
        { timeoutMs: 30 * 60_000, ...(signal ? { signal } : {}) },
      )) as { action?: string; content?: Record<string, unknown> } | null;

      const action = elicitationRes?.action ?? "cancel";
      const content = elicitationRes?.content ?? {};
      const answers = normalized.map((q) => ({
        question: q.question,
        answer: content[q.id] ?? null,
      }));
      const outObj = { ok: action === "accept", action, answers };
      const text = JSON.stringify(outObj, null, 2);

      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `Question: ${normalized[0]!.question.slice(0, 48)}`,
        kind: "think",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text } }],
        rawOutput: outObj,
      });
      return { toolCallId: call.id, name: call.name, ok: action === "accept", outputText: text };
    }

    if (call.name === "propose_plan" || call.name === "exit_plan_mode") {
      const markdown = String(args.markdown ?? args.plan ?? args.content ?? "").trim();
      if (!markdown) {
        throw new Error(`${call.name} requires a non-empty 'markdown' plan string.`);
      }
      const planTitle =
        typeof args.title === "string" && args.title.trim()
          ? args.title.trim()
          : "Proposed implementation plan";
      this.options.emitUpdate({
        sessionUpdate: "plan_update",
        plan: {
          type: "markdown",
          planId: "proposed-plan-1",
          content: markdown,
        },
      });
      const text = JSON.stringify({
        ok: true,
        published: true,
        title: planTitle,
        chars: markdown.length,
      });
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: planTitle,
        kind: "think",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text } }],
        rawOutput: { title: planTitle, chars: markdown.length },
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
    }

    if (call.name === "update_plan") {
      const rawSteps = Array.isArray(args.steps)
        ? (args.steps as Array<Record<string, unknown>>)
        : null;
      if (!rawSteps) throw new Error("update_plan requires a 'steps' array.");
      const statusMap: Readonly<Record<string, string>> = {
        pending: "pending",
        in_progress: "in_progress",
        done: "completed",
        completed: "completed",
        skipped: "completed",
        failed: "completed",
      };
      const entries = rawSteps
        .slice(0, 16)
        .map((item) => {
          const content = String(item?.title ?? item?.content ?? "").trim();
          const rawStatus = String(item?.status ?? "pending")
            .trim()
            .toLowerCase();
          return {
            content,
            priority: String(item?.priority ?? "medium"),
            status: statusMap[rawStatus] ?? "pending",
          };
        })
        .filter((e) => e.content.length > 0);
      if (entries.length > 0) {
        this.options.emitUpdate({ sessionUpdate: "plan", entries });
      }
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: "Update plan checklist",
        kind: "think",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "text", text: `Updated plan (${entries.length} steps).` },
          },
        ],
      });
      return {
        toolCallId: call.id,
        name: call.name,
        ok: true,
        outputText: JSON.stringify({ ok: true, count: entries.length }),
      };
    }

    if (call.name === "search_plugins_skills") {
      const idx = discoverAllPluginsAndSkills(this.options.cwd);
      const q = String(args.query ?? "")
        .trim()
        .toLowerCase();
      const cap =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(5, Math.min(60, Math.floor(args.limit)))
          : 25;
      let outObj: Record<string, unknown>;
      if (!q) {
        outObj = {
          ok: true,
          pluginCount: idx.pluginCount,
          skillCount: idx.skillCount,
          plugins: idx.plugins.slice(0, cap),
        };
      } else {
        const toks = q.split(/[\s,/_\-@]+/).filter(Boolean);
        const matchesQuery = (hay: string) =>
          hay.includes(q) || toks.every((tok) => hay.includes(tok));
        const plugins = idx.plugins
          .filter((p) =>
            matchesQuery(`${p.name} ${p.description} ${p.mcpServers.join(" ")}`.toLowerCase()),
          )
          .slice(0, cap);
        const skills = idx.skills
          .filter((s) =>
            matchesQuery(`${s.name} ${s.plugin ?? ""} ${s.description} ${s.path}`.toLowerCase()),
          )
          .slice(0, cap);
        outObj = { ok: true, query: q, plugins, skills };
      }
      const text = JSON.stringify(outObj, null, 2);
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: q ? `Search plugins: ${q.slice(0, 35)}` : "List plugins & skills",
        kind: "search",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: text.slice(0, 14_000) } }],
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
    }

    if (call.name === "t3_code_tool") {
      if (!this.serverConfigs.has("t3-code")) {
        throw new Error("T3 Code MCP endpoint (T3_ACP_MCP_ENDPOINT) is not configured.");
      }
      const client = await this.getMcpClient("t3-code");
      const toolName = String(args.tool_name ?? args.tool ?? "list").trim();
      if (!toolName || toolName.toLowerCase() === "list") {
        const filter = String(args.filter ?? "")
          .trim()
          .toLowerCase();
        const directTools = await client.listTools();
        const directSet = new Set(directTools.map((t) => t.name).filter(Boolean));
        this.t3DirectToolNames = directSet;
        const combinedMap = new Map<
          string,
          { name: string; description?: string; inputSchema?: unknown }
        >();
        for (const t of directTools) {
          if (t.name && t.name !== "tool_search" && t.name !== "tool_call") {
            combinedMap.set(t.name, t);
          }
        }
        if (directSet.has("tool_search")) {
          const queries = filter ? [filter] : [...ChatGptWebToolExecutor.T3_TOOL_DISCOVERY_QUERIES];
          const searchResponses = await Promise.all(
            queries.map((query) => client.callTool("tool_search", { query }).catch(() => null)),
          );
          for (const searchRes of searchResponses) {
            for (const t of this.parseMcpToolSearchTools(searchRes)) {
              if (t.name && !combinedMap.has(t.name)) {
                combinedMap.set(t.name, t);
              }
            }
          }
        }
        const filtered = Array.from(combinedMap.values())
          .filter(
            (t) =>
              !filter ||
              t.name.toLowerCase().includes(filter) ||
              (t.description ?? "").toLowerCase().includes(filter),
          )
          .slice(0, 60)
          .map((t) => ({
            name: t.name,
            description: (t.description ?? "").slice(0, 220),
            ...(filter && t.inputSchema ? { inputSchema: t.inputSchema } : {}),
          }));
        const text = JSON.stringify({ ok: true, total: filtered.length, tools: filtered }, null, 2);
        this.options.emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: call.id,
          title: filter ? `T3 tools: ${filter}` : "List T3 tools",
          kind: "other",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: text.slice(0, 14_000) } }],
        });
        return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
      }
      const toolArgs =
        typeof args.arguments === "object" &&
        args.arguments !== null &&
        !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {};
      const res = await this.callT3CodeMcpTool(client, toolName, toolArgs);
      const text = typeof res === "string" ? res : JSON.stringify(res, null, 2);
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `t3-code:${toolName}`,
        kind: "other",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: text.slice(0, 16_000) } }],
        rawOutput: res,
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
    }

    if (call.name === "mcp_list" || call.name === "mcp_list_tools") {
      const targetServer =
        typeof args.server === "string" && args.server.trim() ? args.server.trim() : undefined;
      const names = targetServer ? [targetServer] : Array.from(this.serverConfigs.keys());
      const result: Record<string, unknown> = {};
      for (const name of names) {
        try {
          const client = await this.getMcpClient(name);
          const tools = await client.listTools();
          result[name] = tools.map((t) => ({ name: t.name, description: t.description }));
        } catch (err) {
          result[name] = { error: err instanceof Error ? err.message : String(err) };
        }
      }
      const text = JSON.stringify(result, null, 2);
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title,
        kind: "other",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: text.slice(0, 12_000) } }],
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
    }

    if (call.name === "mcp_call" || call.name === "mcp_call_tool") {
      const server = String(args.server ?? "").trim() || "t3-code";
      const tool = String(args.tool ?? args.tool_name ?? args.name ?? "").trim();
      const toolArgs =
        typeof args.arguments === "object" &&
        args.arguments !== null &&
        !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {};
      if (!tool) throw new Error(`${call.name} requires 'tool' / 'tool_name'.`);

      const client = await this.getMcpClient(server);
      const res = await client.callTool(tool, toolArgs);
      const text = typeof res === "string" ? res : JSON.stringify(res, null, 2);

      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `MCP ${server}:${tool}`,
        kind: "other",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: text.slice(0, 16_000) } }],
        rawOutput: res,
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
    }

    // Direct convenience: if ChatGPT calls a T3 MCP tool directly by name, forward to t3-code MCP.
    if (this.serverConfigs.has("t3-code")) {
      const client = await this.getMcpClient("t3-code");
      const res = await this.callT3CodeMcpTool(client, call.name, args);
      const text = typeof res === "string" ? res : JSON.stringify(res, null, 2);
      this.options.emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        title: `t3-code:${call.name}`,
        kind,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: text.slice(0, 16_000) } }],
        rawOutput: res,
      });
      return { toolCallId: call.id, name: call.name, ok: true, outputText: text };
    }

    throw new Error(`Unknown tool '${call.name}'.`);
  }

  private startBackgroundTask(command: string, cwd: string): Record<string, unknown> {
    this.bgTaskSeq += 1;
    const taskId = `bg_${this.bgTaskSeq}`;
    const logPath = NodePath.join(NodeOS.tmpdir(), `t3-cgpt-bgtask-${taskId}-${Date.now()}.log`);
    const logFd = NodeFS.openSync(logPath, "a+", 0o600);
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn("/bin/bash", ["-lc", command], {
        cwd,
        env: cleanEnvForChild(this.options.env),
        detached: true,
        stdio: ["pipe", logFd, logFd],
      });
    } finally {
      NodeFS.closeSync(logFd);
    }

    const entry: BgTaskEntry = {
      id: taskId,
      command,
      cwd,
      pid: child.pid ?? 0,
      child,
      logPath,
      startedAt: Date.now(),
      exitCode: null,
    };
    child.on("close", (code) => {
      entry.exitCode = code ?? 1;
    });
    this.bgTasks.set(taskId, entry);
    return {
      ok: true,
      task_id: taskId,
      pid: entry.pid,
      log_path: logPath,
      status: "running",
      stdin_enabled: true,
    };
  }

  private async handleManageTask(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const action = String(args.action ?? "list")
      .trim()
      .toLowerCase();
    const taskId = String(args.task_id ?? "").trim();

    if (action === "list") {
      const tasks = Array.from(this.bgTasks.values()).map((t) => ({
        task_id: t.id,
        pid: t.pid,
        command: t.command.slice(0, 100),
        status: t.exitCode === null ? "running" : `exited(${t.exitCode})`,
        elapsed_sec: Number(((Date.now() - t.startedAt) / 1000).toFixed(1)),
        log_path: t.logPath,
      }));
      return { ok: true, tasks };
    }

    const entry = this.bgTasks.get(taskId);
    if (!entry) {
      return { ok: false, error: `Unknown task_id: ${taskId}` };
    }

    if (action === "kill") {
      killProcessTree(entry.child);
      return { ok: true, task_id: taskId, status: "killed" };
    }

    if (action === "send_input") {
      if (entry.exitCode !== null) {
        return { ok: false, error: `Task ${taskId} already exited (${entry.exitCode}).` };
      }
      if (!entry.child.stdin || !entry.child.stdin.writable) {
        return { ok: false, error: `Task ${taskId} does not have a writable stdin pipe.` };
      }
      entry.child.stdin.write(String(args.input ?? ""));
      const waitMs = Math.min(5_000, Math.max(300, Number(args.wait_sec ?? 0.5) * 1_000));
      await waitForDuration(waitMs, signal);
    } else if (action === "status") {
      const waitSec = Number(args.wait_sec ?? 0);
      if (Number.isFinite(waitSec) && waitSec > 0 && entry.exitCode === null) {
        const deadline = Date.now() + Math.min(30_000, waitSec * 1_000);
        while (Date.now() < deadline && entry.exitCode === null && !signal?.aborted) {
          await waitForDuration(150, signal);
        }
      }
    } else {
      return { ok: false, error: `Unknown manage_task action: ${action}` };
    }

    let logTail = "";
    try {
      logTail = NodeFS.readFileSync(entry.logPath, "utf8").slice(-10_000);
    } catch {
      // Ignore unreadable log file.
    }
    return {
      ok: true,
      task_id: taskId,
      status: entry.exitCode === null ? "running" : "exited",
      exit_code: entry.exitCode,
      elapsed_sec: Number(((Date.now() - entry.startedAt) / 1000).toFixed(1)),
      log_tail: logTail,
    };
  }

  private async runBash(
    command: string,
    cwd: string,
    timeoutMs: number,
    signal?: AbortSignal,
    meta?: { readonly toolCallId: string; readonly title: string },
  ): Promise<{ output: string; exitCode: number }> {
    const runClientTerminal = async (): Promise<{ output: string; exitCode: number }> => {
      const extraPathPrefix = buildExtraPathPrefix();
      const wrappedCmd = extraPathPrefix
        ? `export PATH=${shellQuote(extraPathPrefix)}:"$PATH"; ${command}`
        : command;
      const createTerminal = () =>
        this.options.rpcCall("terminal/create", {
          sessionId: this.options.sessionId,
          command: "/bin/bash",
          args: ["-lc", wrappedCmd],
          cwd,
        }) as Promise<{ terminalId?: string }>;

      const created = await createTerminal().catch(async (error: unknown) => {
        if (!(error instanceof Error) || !error.message.includes("requires approval")) throw error;

        const permission = (await this.options.rpcCall(
          "session/request_permission",
          {
            sessionId: this.options.sessionId,
            toolCall: {
              toolCallId: meta?.toolCallId ?? `tc_perm_${Date.now()}`,
              title: meta?.title ?? command.slice(0, 80),
              kind: "execute",
              rawInput: { command, cwd },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
          signal ? { signal } : undefined,
        )) as { outcome?: { outcome?: string; optionId?: string } };
        if (
          permission.outcome?.outcome !== "selected" ||
          permission.outcome.optionId !== "allow_once"
        ) {
          throw error;
        }
        return await createTerminal();
      });
      const terminalId = created?.terminalId;
      if (!terminalId) {
        throw new Error("Client terminal did not return terminalId.");
      }
      try {
        const waitPromise = this.options.rpcCall("terminal/wait_for_exit", {
          sessionId: this.options.sessionId,
          terminalId,
        }) as Promise<{ exitCode?: number }>;

        const exitRes = await raceTimeoutAndAbort(waitPromise, timeoutMs, signal, async () => {
          await this.options
            .rpcCall("terminal/kill", {
              sessionId: this.options.sessionId,
              terminalId,
            })
            .catch(() => {});
        });

        const outRes = (await this.options.rpcCall("terminal/output", {
          sessionId: this.options.sessionId,
          terminalId,
        })) as { output?: string };

        return {
          output: outRes?.output ?? "",
          exitCode: typeof exitRes?.exitCode === "number" ? exitRes.exitCode : 0,
        };
      } finally {
        await this.options
          .rpcCall("terminal/release", {
            sessionId: this.options.sessionId,
            terminalId,
          })
          .catch(() => {});
      }
    };

    if (this.options.supportsClientTerminal) {
      // A client terminal may already have executed the command when an RPC fails.
      return await runClientTerminal();
    }

    return await new Promise((resolve, reject) => {
      const child = NodeChildProcess.spawn("/bin/bash", ["-lc", command], {
        cwd,
        env: cleanEnvForChild(this.options.env),
      });
      const chunks: string[] = [];
      let killed = false;
      const timer = setTimeout(() => {
        killed = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      const onAbort = () => {
        killed = true;
        child.kill("SIGKILL");
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (d: Buffer) => chunks.push(d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => chunks.push(d.toString("utf8")));
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      child.once("error", (error) => {
        cleanup();
        reject(error);
      });
      child.once("close", (code) => {
        cleanup();
        const raw = chunks.join("");
        resolve({
          output: killed && code === null ? `${raw}\n[command timed out or cancelled]` : raw,
          exitCode: code ?? (killed ? 124 : 1),
        });
      });
    });
  }

  private resolveServerName(requested: string): string {
    if (this.serverConfigs.has(requested)) return requested;
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const targetNorm = norm(requested);
    for (const key of this.serverConfigs.keys()) {
      if (key.toLowerCase() === requested.toLowerCase() || norm(key) === targetNorm) {
        return key;
      }
    }
    const suffixMatches = Array.from(this.serverConfigs.keys()).filter((key) =>
      norm(key).endsWith(targetNorm),
    );
    if (suffixMatches.length === 1) {
      return suffixMatches[0]!;
    }
    return requested;
  }

  private async getMcpClient(serverName: string): Promise<McpClientConnection> {
    const resolvedName = this.resolveServerName(serverName);
    const existing = this.mcpClients.get(resolvedName);
    if (existing) return existing;

    const cfg = this.serverConfigs.get(resolvedName);
    if (!cfg) {
      throw new Error(
        `MCP server '${serverName}' is not configured. Available: ${Array.from(this.serverConfigs.keys()).join(", ")}`,
      );
    }

    let client: McpClientConnection;
    if (cfg.url) {
      client = createHttpMcpClient(cfg);
    } else if (cfg.command) {
      client = await createStdioMcpClient(cfg, this.options.env);
    } else {
      throw new Error(`MCP server '${resolvedName}' has no supported HTTP or stdio transport.`);
    }

    this.mcpClients.set(resolvedName, client);
    return client;
  }
}

function createHttpMcpClient(cfg: SessionMcpServerConfig): McpClientConnection {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (Array.isArray(cfg.headers)) {
    for (const h of cfg.headers) headers[h.name] = h.value;
  } else if (cfg.headers && typeof cfg.headers === "object") {
    for (const [k, v] of Object.entries(cfg.headers as Record<string, string>)) headers[k] = v;
  }

  let mcpSessionId: string | undefined;
  let initialized = false;
  let nextId = 1;

  const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const id = nextId++;
    const res = await fetch(cfg.url!, {
      method: "POST",
      headers: {
        ...headers,
        ...(mcpSessionId ? { "mcp-session-id": mcpSessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) mcpSessionId = sid;
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const payload = parseMcpHttpPayload(text, id);
    if (payload.error) {
      throw new Error(payload.error.message ?? JSON.stringify(payload.error));
    }
    return payload.result;
  };

  const ensureInit = async () => {
    if (initialized) return;
    await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "t3-chatgpt-web", version: "1.0.0" },
    });
    initialized = true;
  };

  return {
    async listTools() {
      await ensureInit();
      const res = (await rpc("tools/list", {})) as {
        tools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
      };
      return res?.tools ?? [];
    },
    async callTool(name, args) {
      await ensureInit();
      return await rpc("tools/call", { name, arguments: args });
    },
    close() {},
  };
}

function parseMcpHttpPayload(
  raw: string,
  expectedId: number,
): { result?: unknown; error?: { message?: string } } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as { result?: unknown; error?: { message?: string } };
  }
  const blocks = trimmed.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const obj = JSON.parse(data) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (obj.id === expectedId || obj.result !== undefined || obj.error !== undefined) {
        return obj;
      }
    } catch {
      // Ignore non-JSON SSE lines.
    }
  }
  throw new Error(`Unparseable MCP response: ${trimmed.slice(0, 200)}`);
}

async function createStdioMcpClient(
  cfg: SessionMcpServerConfig,
  baseEnv: Record<string, string | undefined>,
): Promise<McpClientConnection> {
  const env = cleanEnvForChild(baseEnv);
  if (Array.isArray(cfg.env)) {
    for (const e of cfg.env) env[e.name] = e.value;
  } else if (cfg.env && typeof cfg.env === "object") {
    for (const [k, v] of Object.entries(cfg.env as Record<string, string>)) env[k] = v;
  }

  const child: NodeChildProcess.ChildProcessWithoutNullStreams = NodeChildProcess.spawn(
    cfg.command!,
    [...(cfg.args ?? [])],
    {
      env,
      ...(cfg.cwd && NodeFS.existsSync(cfg.cwd) ? { cwd: cfg.cwd } : {}),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  let nextId = 1;
  let initialized = false;

  const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === "number") {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
          else entry.resolve(msg.result);
        }
      }
    } catch {
      // Ignore non-JSON stdout noise.
    }
  });

  child.on("exit", (code) => {
    for (const entry of pending.values()) {
      entry.reject(new Error(`MCP server '${cfg.name}' exited (${code ?? "signal"}).`));
    }
    pending.clear();
  });

  const rpc = (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP server '${cfg.name}' timed out calling ${method}.`));
      }, 60_000);
      pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const ensureInit = async () => {
    if (initialized) return;
    await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "t3-chatgpt-web", version: "1.0.0" },
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
    );
    initialized = true;
  };

  return {
    async listTools() {
      await ensureInit();
      const res = (await rpc("tools/list", {})) as {
        tools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
      };
      return res?.tools ?? [];
    },
    async callTool(name, args) {
      await ensureInit();
      return await rpc("tools/call", { name, arguments: args });
    },
    close() {
      rl.close();
      child.kill();
    },
  };
}

function expandPluginVars(val: unknown, pluginDir: string): unknown {
  if (typeof val === "string") {
    return val
      .replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginDir)
      .replaceAll("${PLUGIN_ROOT}", pluginDir)
      .replaceAll("$CLAUDE_PLUGIN_ROOT", pluginDir);
  }
  if (Array.isArray(val)) return val.map((item) => expandPluginVars(item, pluginDir));
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = expandPluginVars(v, pluginDir);
    }
    return out;
  }
  return val;
}

function normalizeMcpEntry(
  name: string,
  raw: Record<string, unknown>,
  cwd?: string,
): SessionMcpServerConfig | null {
  if (typeof raw.url === "string" && raw.url.trim()) {
    return {
      name,
      type: typeof raw.type === "string" ? raw.type : "http",
      url: raw.url.trim(),
      ...(raw.headers && typeof raw.headers === "object"
        ? {
            headers: raw.headers as
              | Record<string, string>
              | ReadonlyArray<{ readonly name: string; readonly value: string }>,
          }
        : {}),
    };
  }
  if (typeof raw.command === "string" && raw.command.trim()) {
    return {
      name,
      type: "stdio",
      command: raw.command.trim(),
      args: Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : [],
      ...(raw.env && typeof raw.env === "object"
        ? {
            env: raw.env as
              | Record<string, string>
              | ReadonlyArray<{ readonly name: string; readonly value: string }>,
          }
        : {}),
      ...(cwd ? { cwd } : {}),
    };
  }
  return null;
}

function wrapSystemFsPermissionError(toolName: string, absPath: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  if (code === "EACCES" || code === "EPERM" || /EACCES|EPERM|permission denied/i.test(msg)) {
    return new Error(
      `${toolName} permission denied for ${absPath}. This path requires elevated privileges: use bash with \`sudo -n\` or request sudo password via t3_code_tool({"tool_name":"request_secret","arguments":{"label":"sudo password","delivery":"file"}}) and run \`sudo -S -p '' ... < "$file"\`.`,
    );
  }
  return err instanceof Error ? err : new Error(msg);
}

function pickEditTarget(obj: Record<string, unknown>): string {
  for (const key of ["old_text", "target", "old_string", "old_str"]) {
    if (obj[key] !== undefined && obj[key] !== null) return String(obj[key]);
  }
  return "";
}

function pickEditReplacement(obj: Record<string, unknown>): string {
  for (const key of ["new_text", "replacement", "new_string", "new_str"]) {
    if (obj[key] !== undefined && obj[key] !== null) return String(obj[key]);
  }
  return "";
}

function listDirectoryEntries(basePath: string, maxDepth: number): string[] {
  const entries: string[] = [];
  const walk = (dirPath: string, depth: number) => {
    if (depth > maxDepth || entries.length >= 300) return;
    let children: NodeFS.Dirent[];
    try {
      children = NodeFS.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        return aDir !== bDir ? aDir - bDir : a.name.localeCompare(b.name);
      });
    } catch {
      return;
    }
    for (const child of children) {
      if (SKIP_WALK_DIRS.has(child.name)) continue;
      const full = NodePath.join(dirPath, child.name);
      const rel = NodePath.relative(basePath, full);
      entries.push(`${rel}${child.isDirectory() ? "/" : ""}`);
      if (entries.length >= 300) return;
      if (child.isDirectory() && depth < maxDepth) {
        walk(full, depth + 1);
      }
    }
  };
  walk(basePath, 1);
  return entries;
}

function killProcessTree(child: NodeChildProcess.ChildProcess): void {
  const pid = child.pid;
  if (pid && pid > 0) {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fallback to direct kill.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Process already exited.
  }
}

function waitForDuration(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function searchWebDuckDuckGo(
  query: string,
  maxResults: number,
  signal?: AbortSignal,
): Promise<
  ReadonlyArray<{ readonly title: string; readonly url: string; readonly snippet: string }>
> {
  const timeoutSig = AbortSignal.timeout(15_000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    },
    signal: combinedSignal,
  });
  if (!res.ok) {
    throw new Error(`search_web HTTP ${res.status}`);
  }
  const html = await res.text();
  const blocks = html.split(/class="result\b/).slice(1);
  const results: Array<{ readonly title: string; readonly url: string; readonly snippet: string }> =
    [];
  for (const block of blocks) {
    const linkMatch = block.match(
      /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!linkMatch) continue;
    let url = decodeHtmlEntities(linkMatch[1] ?? "");
    const uddgMatch = /[?&]uddg=([^&]+)/.exec(url);
    if (uddgMatch?.[1]) {
      try {
        url = decodeURIComponent(uddgMatch[1]);
      } catch {
        // Keep raw url.
      }
    }
    const title = stripHtmlTags(linkMatch[2] ?? "");
    const snipMatch = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i);
    const snippet = stripHtmlTags(snipMatch?.[1] ?? "");
    if (title || url) {
      results.push({ title, url, snippet });
    }
    if (results.length >= maxResults) break;
  }
  return results;
}

async function fetchUrlCleanText(
  url: string,
  maxChars: number,
  signal?: AbortSignal,
): Promise<string> {
  const timeoutSig = AbortSignal.timeout(20_000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
  const res = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    },
    signal: combinedSignal,
  });
  if (!res.ok) {
    throw new Error(`fetch_url HTTP ${res.status}`);
  }
  const raw = await res.text();
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const cleaned =
    contentType.includes("html") || /^\s*</.test(raw)
      ? raw
          .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
          .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
          .replace(/<[^>]+>/g, " ")
          .replace(/[ \t\r]+/g, " ")
          .replace(/\n{3,}/g, "\n\n")
      : raw;
  const decoded = decodeHtmlEntities(cleaned).trim();
  return decoded.length > maxChars ? `${decoded.slice(0, maxChars)}\n...[truncated]` : decoded;
}

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&nbsp;", " ");
}

function buildExtraPathPrefix(): string {
  const home = NodeOS.homedir();
  const candidates = [
    NodePath.join(home, ".local", "bin"),
    NodePath.join(home, "Android", "Sdk", "platform-tools"),
  ];
  return candidates.filter((dir) => NodeFS.existsSync(dir)).join(NodePath.delimiter);
}

function cleanEnvForChild(source: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) out[k] = v;
  }
  const currentPath = out.PATH ?? "";
  const currentParts = new Set(currentPath.split(NodePath.delimiter).filter(Boolean));
  const missingDirs = buildExtraPathPrefix()
    .split(NodePath.delimiter)
    .filter((d) => d && !currentParts.has(d));
  if (missingDirs.length > 0) {
    out.PATH = currentPath
      ? `${missingDirs.join(NodePath.delimiter)}${NodePath.delimiter}${currentPath}`
      : missingDirs.join(NodePath.delimiter);
  }
  return out;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function raceTimeoutAndAbort<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onCancel: () => Promise<void>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborted = false;
  const abortPromise = new Promise<never>((_res, rej) => {
    timer = setTimeout(() => {
      aborted = true;
      void onCancel();
      rej(new Error(`Command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (signal) {
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          void onCancel();
          rej(new Error("Command aborted."));
        },
        { once: true },
      );
    }
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    void aborted;
  }
}

function toolKindFor(name: string): string {
  if (name === "read_file" || name === "view_image" || name === "inspect_media") return "read";
  if (name === "write_file" || name === "edit_file") return "edit";
  if (name === "delete_file") return "delete";
  if (name === "move_file") return "move";
  if (name === "bash" || name === "shell" || name === "run_command" || name === "manage_task") {
    return "execute";
  }
  if (
    name === "glob" ||
    name === "glob_files" ||
    name === "grep" ||
    name === "search_files" ||
    name === "list_files" ||
    name === "search_plugins_skills"
  ) {
    return "search";
  }
  if (name === "search_web" || name === "fetch_url") return "fetch";
  if (
    name === "update_plan" ||
    name === "ask_question" ||
    name === "ask_user_question" ||
    name === "propose_plan" ||
    name === "exit_plan_mode"
  ) {
    return "think";
  }
  return "other";
}

function toolTitleFor(call: ParsedToolCall): string {
  const args = call.arguments;
  if (
    (call.name === "bash" || call.name === "shell" || call.name === "run_command") &&
    typeof args.command === "string"
  ) {
    return args.command.slice(0, 80);
  }
  if (call.name === "manage_task") {
    return `Task ${String(args.action ?? "list")} ${String(args.task_id ?? "")}`.trim();
  }
  if (typeof args.path === "string") {
    return `${call.name} ${NodePath.basename(args.path)}`;
  }
  if (call.name === "move_file" && typeof args.source === "string") {
    return `move ${NodePath.basename(args.source)}`;
  }
  if (call.name === "t3_code_tool") {
    return `t3-code:${String(args.tool_name ?? "list")}`;
  }
  if (call.name === "mcp_call" || call.name === "mcp_call_tool") {
    return `mcp:${String(args.server ?? "t3-code")}:${String(args.tool ?? args.tool_name ?? "")}`;
  }
  if (call.name === "ask_question" || call.name === "ask_user_question") {
    return "Ask user question";
  }
  if (call.name === "propose_plan" || call.name === "exit_plan_mode") {
    return "Propose plan";
  }
  return call.name;
}
