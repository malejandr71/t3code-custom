// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-fetch -- Standalone ACP tool executor running outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { createTwoFilesPatch } from "diff";

import type { McpServerSummary, ParsedToolCall } from "./toolProtocol.ts";

export type AcpRpcCallFn = (method: string, params: Record<string, unknown>) => Promise<unknown>;
export type AcpUpdateEmitFn = (update: Record<string, unknown>) => void;

export interface SessionMcpServerConfig {
  readonly name: string;
  readonly type?: string;
  readonly url?: string;
  readonly headers?:
    | ReadonlyArray<{ readonly name: string; readonly value: string }>
    | Record<string, string>;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?:
    | ReadonlyArray<{ readonly name: string; readonly value: string }>
    | Record<string, string>;
}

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
    readonly mcpServers: ReadonlyArray<SessionMcpServerConfig>;
    readonly rpcCall: AcpRpcCallFn;
    readonly emitUpdate: AcpUpdateEmitFn;
  };
  private readonly mcpClients = new Map<string, McpClientConnection>();
  private readonly serverConfigs = new Map<string, SessionMcpServerConfig>();

  constructor(options: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly env: Record<string, string | undefined>;
    readonly supportsClientFsRead: boolean;
    readonly supportsClientFsWrite: boolean;
    readonly supportsClientTerminal: boolean;
    readonly mcpServers: ReadonlyArray<SessionMcpServerConfig>;
    readonly rpcCall: AcpRpcCallFn;
    readonly emitUpdate: AcpUpdateEmitFn;
  }) {
    this.options = options;
    this.registerServers();
  }

  private registerServers(): void {
    // 1. Register direct T3 Code MCP HTTP endpoint if provided in session env.
    const t3Endpoint = this.options.env.T3_ACP_MCP_ENDPOINT?.trim();
    const t3Auth = this.options.env.T3_ACP_MCP_AUTHORIZATION?.trim();
    if (t3Endpoint) {
      this.serverConfigs.set("t3-code", {
        name: "t3-code",
        type: "http",
        url: t3Endpoint,
        headers: t3Auth ? { Authorization: t3Auth } : {},
      });
    }

    // 2. Register MCP servers explicitly passed by ACP client in session/new.
    for (const srv of this.options.mcpServers) {
      if (!srv.name) continue;
      if (srv.name === "t3-code" && t3Endpoint) continue;
      this.serverConfigs.set(srv.name, srv);
    }

    // 3. Also load enabled app MCP servers from ~/.t3/userdata/app-mcp-servers.json if not already present.
    const appMcpPath = NodePath.join(NodeOS.homedir(), ".t3", "userdata", "app-mcp-servers.json");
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
          }>;
        };
        for (const srv of raw.servers ?? []) {
          if (!srv.enabled || !srv.name || this.serverConfigs.has(srv.name)) continue;
          if (srv.transport === "http" && srv.url) {
            this.serverConfigs.set(srv.name, {
              name: srv.name,
              type: "http",
              url: srv.url,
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

    if (call.name === "bash" || call.name === "shell") {
      const command = String(args.command ?? "").trim();
      if (!command) throw new Error("bash requires a non-empty 'command' string.");
      const cwd =
        typeof args.cwd === "string" && args.cwd.trim()
          ? this.resolvePath(args.cwd)
          : this.options.cwd;
      const timeoutMs =
        typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
          ? Math.max(1_000, Math.min(300_000, args.timeout_ms))
          : 60_000;

      const { output, exitCode } = await this.runBash(command, cwd, timeoutMs, signal);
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

    if (call.name === "read_file") {
      const rawPath = String(args.path ?? "");
      if (!rawPath.trim()) throw new Error("read_file requires 'path'.");
      const absPath = this.resolvePath(rawPath);
      const startLine =
        typeof args.start_line === "number" ? Math.max(1, Math.floor(args.start_line)) : undefined;
      const endLine =
        typeof args.end_line === "number" ? Math.max(1, Math.floor(args.end_line)) : undefined;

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
      const to = endLine ? Math.min(lines.length, endLine) : lines.length;
      const sliced = lines
        .slice(from, to)
        .map((line, idx) => `${from + idx + 1}: ${line}`)
        .join("\n");
      const bounded =
        sliced.length > 32_000 ? `${sliced.slice(0, 32_000)}\n...[truncated]` : sliced;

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
      const nextContent = String(args.content ?? "");
      const prevContent = NodeFS.existsSync(absPath) ? NodeFS.readFileSync(absPath, "utf8") : "";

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
        outputText: `Wrote ${absPath} (${nextContent.length} bytes).`,
      };
    }

    if (call.name === "edit_file") {
      const rawPath = String(args.path ?? "");
      const oldText = String(args.old_text ?? "");
      const newText = String(args.new_text ?? "");
      if (!rawPath.trim()) throw new Error("edit_file requires 'path'.");
      if (!oldText) throw new Error("edit_file requires non-empty 'old_text'.");
      const absPath = this.resolvePath(rawPath);
      const prevContent = NodeFS.readFileSync(absPath, "utf8");
      const firstIdx = prevContent.indexOf(oldText);
      if (firstIdx < 0) {
        throw new Error(`Target old_text not found in ${absPath}.`);
      }
      const nextContent =
        prevContent.slice(0, firstIdx) + newText + prevContent.slice(firstIdx + oldText.length);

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

    if (call.name === "glob" || call.name === "grep") {
      const targetCwd =
        typeof args.cwd === "string" && args.cwd.trim()
          ? this.resolvePath(args.cwd)
          : typeof args.path === "string" && args.path.trim()
            ? this.resolvePath(args.path)
            : this.options.cwd;
      const pattern = String(args.pattern ?? "").trim();
      if (!pattern) throw new Error(`${call.name} requires 'pattern'.`);
      const cmd =
        call.name === "glob"
          ? `find . -maxdepth 6 -iname ${shellQuote(pattern)} 2>/dev/null | head -n 200`
          : `grep -rn --exclude-dir=node_modules --exclude-dir=.git -E ${shellQuote(pattern)} . 2>/dev/null | head -n 200`;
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

    if (call.name === "view_image") {
      const rawPath = String(args.path ?? "");
      if (!rawPath.trim()) throw new Error("view_image requires 'path'.");
      const absPath = this.resolvePath(rawPath);
      if (!NodeFS.existsSync(absPath)) {
        throw new Error(`Image file does not exist: ${absPath}`);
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
            content: { type: "text", text: `Attached image ${absPath} for inspection.` },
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

    if (call.name === "mcp_list") {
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

    if (call.name === "mcp_call") {
      const server = String(args.server ?? "").trim() || "t3-code";
      const tool = String(args.tool ?? "").trim();
      const toolArgs =
        typeof args.arguments === "object" &&
        args.arguments !== null &&
        !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {};
      if (!tool) throw new Error("mcp_call requires 'tool'.");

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
      const res = await client.callTool(call.name, args);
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

  private async runBash(
    command: string,
    cwd: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ output: string; exitCode: number }> {
    if (this.options.supportsClientTerminal) {
      try {
        const created = (await this.options.rpcCall("terminal/create", {
          sessionId: this.options.sessionId,
          command: "/bin/bash",
          args: ["-lc", command],
          cwd,
        })) as { terminalId?: string };

        const terminalId = created?.terminalId;
        if (terminalId) {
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
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("does not allow") || msg.includes("requires approval")) {
          throw err;
        }
        // Otherwise fall back cleanly to local child_process spawn.
      }
    }

    return await new Promise((resolve) => {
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
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const raw = chunks.join("");
        resolve({
          output: killed && code === null ? `${raw}\n[command timed out or cancelled]` : raw,
          exitCode: code ?? (killed ? 124 : 1),
        });
      });
    });
  }

  private async getMcpClient(serverName: string): Promise<McpClientConnection> {
    const existing = this.mcpClients.get(serverName);
    if (existing) return existing;

    const cfg = this.serverConfigs.get(serverName);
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
      throw new Error(`MCP server '${serverName}' has no supported HTTP or stdio transport.`);
    }

    this.mcpClients.set(serverName, client);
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

function cleanEnvForChild(source: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) out[k] = v;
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
  if (name === "read_file" || name === "view_image") return "read";
  if (name === "write_file" || name === "edit_file") return "edit";
  if (name === "bash" || name === "shell") return "execute";
  if (name === "glob" || name === "grep") return "search";
  return "other";
}

function toolTitleFor(call: ParsedToolCall): string {
  const args = call.arguments;
  if ((call.name === "bash" || call.name === "shell") && typeof args.command === "string") {
    return args.command.slice(0, 80);
  }
  if (typeof args.path === "string") {
    return `${call.name} ${NodePath.basename(args.path)}`;
  }
  if (call.name === "mcp_call") {
    return `mcp:${String(args.server ?? "t3-code")}:${String(args.tool ?? "")}`;
  }
  return call.name;
}
