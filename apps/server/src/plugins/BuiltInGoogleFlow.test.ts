// oxlint-disable effecttsgo/node-builtin-import -- Spawns the embedded Python scripts against a mock HTTP MCP daemon.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { ensureBuiltInGoogleFlowInstalled } from "./BuiltInGoogleFlow.ts";

const SCRIPTS_DIR = NodePath.resolve(import.meta.dirname, "../../../../scripts/t3code-fork");
const MCP_SERVER = NodePath.join(SCRIPTS_DIR, "gflow_mcp_server.py");
const ACP_BRIDGE = NodePath.join(SCRIPTS_DIR, "gflow_acp.py");
const DIRECTOR = NodePath.join(SCRIPTS_DIR, "gflow_director.py");
const PYTHON = process.env.PYTHON ?? "python3";

interface RpcMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: { readonly name?: string };
  readonly result?: {
    readonly tools?: ReadonlyArray<{ readonly name: string }>;
    readonly content?: ReadonlyArray<{ readonly text: string }>;
    readonly isError?: boolean;
  };
}

interface ToolOutcome {
  readonly isError: boolean;
  readonly payload: Record<string, unknown>;
}

interface MockDaemon {
  readonly url: string;
  readonly calls: Map<string, number>;
  readonly close: () => Promise<void>;
}

const TOOL_RESULTS: Record<string, unknown> = {
  gflow_list_models: { image: { models: [], aspects: [] }, video: { models: [], aspects: [] } },
  gflow_get_credits: { profiles: [{ profile: "p1", credits: 100 }] },
  gflow_auth_status: { status: "authenticated", profile: "p1", user_email: "p1@example.com" },
};

const DAEMON_TOOLS = [
  {
    name: "gflow_generate_video",
    inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
  },
  { name: "gflow_list_models", inputSchema: { type: "object", properties: {} } },
  { name: "gflow_custom_probe", inputSchema: { type: "object", properties: {} } },
  { name: "gflow_custom_probe", inputSchema: { type: "object", properties: {} } },
];

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

async function startMockDaemon(): Promise<MockDaemon> {
  const calls = new Map<string, number>();
  let useSse = false;
  const server = NodeHttp.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const msg = JSON.parse(body || "{}") as RpcMessage;
      const method = msg.method ?? "";
      bump(calls, method === "tools/call" ? `call:${msg.params?.name ?? ""}` : method);
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const reply = (result: unknown): void => {
        const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
        // Alternate plain JSON and SSE framing so both response paths are exercised.
        useSse = !useSse;
        if (useSse) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Mcp-Session-Id": "mock-session",
          });
          res.end(`event: message\ndata: ${payload}\n\n`);
        } else {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Mcp-Session-Id": "mock-session",
          });
          res.end(payload);
        }
      };
      if (method === "initialize") {
        reply({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-gflow", version: "0" },
        });
        return;
      }
      if (method === "tools/list") {
        reply({ tools: DAEMON_TOOLS });
        return;
      }
      if (method === "tools/call") {
        const name = msg.params?.name ?? "";
        if (name === "gflow_generate_video") {
          // Never answer: simulates a generation that was submitted and then timed out mid-flight.
          return;
        }
        const data = TOOL_RESULTS[name] ?? { ok: true };
        reply({
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
          isError: false,
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "not found" },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as NodeNet.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function unusedPortUrl(): Promise<string> {
  const server = NodeHttp.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as NodeNet.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/mcp`;
}

class StdioMcp {
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, (msg: RpcMessage) => void>();
  private readonly child: NodeChildProcess.ChildProcessWithoutNullStreams;
  stderr = "";

  constructor(env: NodeJS.ProcessEnv, launcher?: string) {
    this.child = launcher
      ? NodeChildProcess.spawn(launcher, [], { env, stdio: "pipe" })
      : NodeChildProcess.spawn(PYTHON, ["-I", "-u", MCP_SERVER], { env, stdio: "pipe" });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf("\n");
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as RpcMessage;
          if (msg.id !== undefined) {
            this.pending.get(msg.id)?.(msg);
            this.pending.delete(msg.id);
          }
        }
        nl = this.buffer.indexOf("\n");
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
  }

  request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<RpcMessage> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, effecttsgo/global-timers -- Deadline so a hung Python child fails with its stderr instead of stalling the run.
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${method}; stderr:\n${this.stderr}`)),
        timeoutMs,
      );
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const msg = await this.request("tools/call", { name, arguments: args });
    const text = msg.result?.content?.[0]?.text ?? "{}";
    return {
      isError: Boolean(msg.result?.isError),
      payload: JSON.parse(text) as Record<string, unknown>,
    };
  }

  close(): void {
    this.child.stdin.end();
    this.child.kill();
  }
}

let tmpDir = "";
let fakeBinDir = "";
let markerFile = "";

function scriptEnv(daemonUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GFLOW_DAEMON_TOKEN;
  delete env.GFLOW_CLI_DAEMON_TOKEN;
  return {
    ...env,
    PATH: `${fakeBinDir}${NodePath.delimiter}${process.env.PATH ?? ""}`,
    HOME: NodePath.join(tmpDir, "home"),
    T3CODE_HOME: NodePath.join(tmpDir, "t3"),
    GFLOW_DAEMON_URL: daemonUrl,
    GFLOW_DAEMON_VIDEO_DEADLINE_SEC: "2",
    GFLOW_DAEMON_CONNECT_TIMEOUT_SEC: "2",
    GFLOW_CLI_TELEMETRY: "0",
  };
}

beforeAll(() => {
  tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "gflow-flow-test-"));
  fakeBinDir = NodePath.join(tmpDir, "bin");
  markerFile = NodePath.join(tmpDir, "gflow-cli-invoked.log");
  NodeFS.mkdirSync(fakeBinDir, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(tmpDir, "home"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(fakeBinDir, "gflow"),
    `#!/bin/sh\necho "$@" >> "${markerFile}"\nif [ "$1 $2" = "auth list" ]; then echo '[{"name":"p1"},{"name":"p2"}]'; exit; fi\necho '{"image":{"models":[]},"video":{"models":[]}}'\n`,
    { mode: 0o755 },
  );
});

afterAll(() => {
  NodeFS.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  NodeFS.rmSync(markerFile, { force: true });
});

describe("Google Flow embedded scripts", () => {
  it("compile with python3 -I -m py_compile", () => {
    expect(() =>
      NodeChildProcess.execFileSync(
        PYTHON,
        [
          "-I",
          "-X",
          `pycache_prefix=${NodePath.join(tmpDir, "pycache")}`,
          "-m",
          "py_compile",
          MCP_SERVER,
          ACP_BRIDGE,
          DIRECTOR,
        ],
        { stdio: "pipe" },
      ),
    ).not.toThrow();
  });

  it("embeds the current script sources in BuiltInGoogleFlow.ts", () => {
    const ts = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "BuiltInGoogleFlow.ts"),
      "utf8",
    );
    for (const [constName, file] of [
      ["GFLOW_MCP_SERVER_PY", MCP_SERVER],
      ["GFLOW_ACP_PY", ACP_BRIDGE],
      ["GFLOW_DIRECTOR_PY", DIRECTOR],
    ] as const) {
      const prefix = `const ${constName} = `;
      const line = ts.split("\n").find((l) => l.startsWith(prefix));
      expect(line, constName).toBeDefined();
      const literal = line!.slice(prefix.length, line!.endsWith(";") ? -1 : undefined);
      expect(JSON.parse(literal) as string).toBe(NodeFS.readFileSync(file, "utf8"));
    }
  });

  it("installs a launcher that exposes the Director tools without preinstalled files", async () => {
    const freshT3Base = NodePath.join(tmpDir, "clean-install");
    await ensureBuiltInGoogleFlowInstalled(freshT3Base);
    const launcher = NodePath.join(
      freshT3Base,
      "plugins",
      "local",
      "google-flow",
      "scripts",
      "launch-gflow-mcp",
    );
    const daemon = await startMockDaemon();
    const client = new StdioMcp(scriptEnv(daemon.url), launcher);
    try {
      const result = await client.request("tools/list");
      const names = result.result?.tools?.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "flow_vision_ask",
          "flow_last_frame",
          "flow_generate_video",
          "gflow_generate_video",
        ]),
      );
    } finally {
      client.close();
      await daemon.close();
    }
  });
});

describe("gflow_mcp_server.py with a Streamable HTTP daemon", () => {
  let daemon: MockDaemon;

  beforeAll(async () => {
    daemon = await startMockDaemon();
  });

  afterAll(async () => {
    await daemon.close();
  });

  beforeEach(() => {
    daemon.calls.clear();
  });

  it("lists local flow_* tools plus deduplicated daemon gflow_* tools", async () => {
    const mcp = new StdioMcp(scriptEnv(daemon.url));
    try {
      const msg = await mcp.request("tools/list");
      const names = (msg.result?.tools ?? []).map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "flow_accounts_status",
          "flow_models",
          "flow_generate_video",
          "flow_extract_frames",
          "flow_edit_local_video",
          "flow_login",
          "gflow_generate_video",
          "gflow_list_models",
          "gflow_custom_probe",
        ]),
      );
      expect(new Set(names).size).toBe(names.length);
      expect(NodeFS.existsSync(markerFile)).toBe(false);
    } finally {
      mcp.close();
    }
  });

  it("caches models, credits and auth status instead of re-querying the daemon", async () => {
    const mcp = new StdioMcp(scriptEnv(daemon.url));
    try {
      for (let i = 0; i < 2; i++) {
        const models = await mcp.callTool("flow_models", { profile: "p1" });
        expect(models.isError).toBe(false);
        expect(models.payload.via).toBe("daemon");
        const accounts = await mcp.callTool("flow_accounts_status", { include_credits: i > 0 });
        expect(accounts.isError).toBe(false);
        expect(accounts.payload.signed_in_count).toBe(2);
      }
      expect(daemon.calls.get("call:gflow_list_models")).toBe(1);
      expect(daemon.calls.get("call:gflow_get_credits")).toBe(1);
      expect(daemon.calls.get("call:gflow_auth_status")).toBe(2);
      expect(NodeFS.readFileSync(markerFile, "utf8").trim()).toBe("auth list --json");
    } finally {
      mcp.close();
    }
  });

  it("returns an in-flight error on a mid-flight video timeout and never falls back to the CLI", async () => {
    const mcp = new StdioMcp(scriptEnv(daemon.url));
    try {
      const out = await mcp.callTool("flow_generate_video", {
        prompt: "a cat on a skateboard",
        profile: "p1",
      });
      expect(out.isError).toBe(true);
      expect(out.payload.in_flight).toBe(true);
      expect(String(out.payload.error)).toContain("NOT retried via the gflow CLI");
      expect(daemon.calls.get("call:gflow_generate_video")).toBe(1);
      expect(NodeFS.existsSync(markerFile)).toBe(false);
    } finally {
      mcp.close();
    }
  });
});

describe("gflow_mcp_server.py with the daemon unreachable", () => {
  it("falls back to the CLI for read-only calls only", async () => {
    const mcp = new StdioMcp(scriptEnv(await unusedPortUrl()));
    try {
      const spend = await mcp.callTool("gflow_generate_video", { prompt: "a cat" });
      expect(spend.isError).toBe(true);
      expect(String(spend.payload.error)).toContain("nothing was submitted");
      expect(NodeFS.existsSync(markerFile)).toBe(false);

      const models = await mcp.callTool("flow_models", { profile: "p1" });
      expect(models.payload.via).toBe("cli");
      expect(NodeFS.existsSync(markerFile)).toBe(true);
    } finally {
      mcp.close();
    }
  });
});
