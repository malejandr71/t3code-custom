// oxlint-disable effecttsgo/node-builtin-import -- Standalone ChatGPT Web ACP integration and fixture tests.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { describe, it } from "vite-plus/test";

import { hasAuthenticatedStorageState, writeSessionState } from "./browserEngine.ts";
import { modelsForCapabilities, resolveChatGptWebModelTarget } from "./modelCatalog.ts";
import {
  buildAgentSystemEnvelope,
  extractStreamableProse,
  looksLikeInabilityRefusal,
  parseAssistantTurnOutput,
} from "./toolProtocol.ts";

describe("chatgptWeb.modelCatalog", () => {
  it("filters catalog based on Sol and Pro account capabilities", () => {
    const solModels = modelsForCapabilities({ solAvailable: true, proAvailable: true });
    NodeAssert.ok(solModels.some((m) => m.slug === "chatgpt-web/gpt-6.2-sol"));
    NodeAssert.ok(solModels.some((m) => m.slug === "chatgpt-web/gpt-6-pro"));
    NodeAssert.ok(!solModels.some((m) => m.slug === "chatgpt-web/luna"));

    const noProModels = modelsForCapabilities({ solAvailable: true, proAvailable: false });
    NodeAssert.ok(!noProModels.some((m) => m.slug === "chatgpt-web/gpt-6-pro"));

    const lunaModels = modelsForCapabilities({ solAvailable: false, proAvailable: false });
    NodeAssert.deepEqual(
      lunaModels.map((m) => m.slug),
      ["chatgpt-web/luna"],
    );
  });

  it("resolves target family, variant, and effort across web models", () => {
    NodeAssert.deepEqual(resolveChatGptWebModelTarget("chatgpt-web/gpt-6.2-sol", "xhigh"), {
      slug: "chatgpt-web/gpt-6.2-sol",
      family: "6.2",
      variant: "sol",
      defaultEffort: "xhigh",
    });
    NodeAssert.deepEqual(resolveChatGptWebModelTarget("chatgpt-web/gpt-6-pro", "low"), {
      slug: "chatgpt-web/gpt-6-pro",
      family: "6",
      variant: "astra",
      defaultEffort: "max",
      fixedEffort: "max",
    });
    NodeAssert.deepEqual(resolveChatGptWebModelTarget("chatgpt-web/gpt-5.6-instant", "high"), {
      slug: "chatgpt-web/gpt-5.6-instant",
      family: "5.6",
      variant: "instant",
      defaultEffort: "low",
      fixedEffort: "low",
    });
    NodeAssert.deepEqual(resolveChatGptWebModelTarget("chatgpt-web/luna", "low"), {
      slug: "chatgpt-web/luna",
      family: "luna",
      variant: "luna",
      defaultEffort: "low",
    });
  });
});

describe("chatgptWeb.toolProtocol", () => {
  it("builds full autonomous capability prompt with anti-refusal, sudo, and MCP guidance", () => {
    const prompt = buildAgentSystemEnvelope({
      cwd: "/tmp/project",
      mcpServers: [{ name: "t3-code", transport: "http" }],
      skills: [{ name: "sample", description: "Sample skill", path: "/tmp/SKILL.md" }],
    });
    for (const token of [
      "STRICT ANTI-REFUSAL RULE",
      "bash",
      "sudo",
      "request_secret",
      "read_file",
      "write_file",
      "edit_file",
      "view_image",
      "mcp_call",
      "t3-code (http)",
      "sample: /tmp/SKILL.md",
    ]) {
      NodeAssert.ok(prompt.includes(token), `Expected envelope to include ${token}`);
    }
  });

  it("parses raw, fenced, and batched <t3_tool_call> tags plus <think> blocks", () => {
    const raw = [
      "<think>Planning next reads</think>",
      "Checking two files.",
      "<t3_tool_call>",
      '{"name": "read_file", "arguments": {"path": "a.txt"}}',
      "</t3_tool_call>",
      "```xml",
      "<t3_tool_call>",
      '{"name": "bash", "arguments": {"command": "ls -la"}}',
      "</t3_tool_call>",
      "```",
    ].join("\n");

    const parsed = parseAssistantTurnOutput(raw);
    NodeAssert.equal(parsed.thoughtText, "Planning next reads");
    NodeAssert.equal(parsed.visibleText, "Checking two files.");
    NodeAssert.equal(parsed.toolCalls.length, 2);
    NodeAssert.equal(parsed.toolCalls[0]?.name, "read_file");
    NodeAssert.deepEqual(parsed.toolCalls[0]?.arguments, { path: "a.txt" });
    NodeAssert.equal(parsed.toolCalls[1]?.name, "bash");
    NodeAssert.deepEqual(parsed.toolCalls[1]?.arguments, { command: "ls -la" });
  });

  it("withholds partial <t3_ prefixes while streaming prose cleanly", () => {
    NodeAssert.equal(extractStreamableProse("Hello world\n<t3_tool"), "Hello world\n");
    NodeAssert.equal(
      extractStreamableProse("Done.\n<t3_tool_call>\n{}\n</t3_tool_call>\nAll set."),
      "Done.\n\nAll set.",
    );
  });

  it("detects inability refusal phrases for corrective retry", () => {
    NodeAssert.equal(
      looksLikeInabilityRefusal("Sorry, I cannot access your local files or terminal."),
      true,
    );
    NodeAssert.equal(looksLikeInabilityRefusal("Here is the updated file."), false);
  });
});

describe("chatgptWeb.browserEngine", () => {
  it("checks session_state.json and ChatGPT auth cookies cleanly", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cw-auth-"));
    try {
      const missingLegacy = NodePath.join(tmpRoot, "no-legacy.json");
      const emptyDir = NodePath.join(tmpRoot, "empty");
      NodeAssert.equal(hasAuthenticatedStorageState(emptyDir, missingLegacy), false);

      const sessionDir = NodePath.join(tmpRoot, "session");
      writeSessionState(sessionDir, { logged_in: true, email: "user@example.com" });
      NodeAssert.equal(hasAuthenticatedStorageState(sessionDir, missingLegacy), true);

      const cookieDir = NodePath.join(tmpRoot, "cookies");
      NodeFS.mkdirSync(cookieDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(cookieDir, "storage-state.json"),
        JSON.stringify({
          cookies: [{ name: "_puid", domain: ".chatgpt.com", value: "abc" }],
        }),
      );
      NodeAssert.equal(hasAuthenticatedStorageState(cookieDir, missingLegacy), true);
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("chatgptWeb.acpServer", () => {
  it("handles initialize, auth gating, session lifecycle, config updates, and logout over stdio", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cw-acp-"));
    const profileDir = NodePath.join(tmpRoot, "profile");
    const serverBin = NodePath.resolve(
      NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "../../bin.ts",
    );

    const spawnAcp = () => {
      const child = NodeChildProcess.spawn(process.execPath, [serverBin, "__chatgpt-web-acp"], {
        env: {
          ...process.env,
          HOME: tmpRoot,
          CHATGPT_WEB_PROFILE_DIR: profileDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      const pending = new Map<
        number,
        { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
      >();
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const msg = JSON.parse(trimmed) as { id?: number };
        if (typeof msg.id === "number") {
          const entry = pending.get(msg.id);
          if (entry) {
            pending.delete(msg.id);
            entry.resolve(msg as Record<string, unknown>);
          }
        }
      });
      child.once("exit", (code) => {
        for (const entry of pending.values()) {
          entry.reject(new Error(`ACP child exited early (${code ?? "signal"})`));
        }
        pending.clear();
      });
      let nextId = 1;
      const call = (method: string, params: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = nextId++;
          pending.set(id, { resolve, reject });
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });
      const close = async () => {
        rl.close();
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
          });
          child.stdin.end();
          await exited;
        }
      };
      return { call, close };
    };

    const client = spawnAcp();
    let secondClient: ReturnType<typeof spawnAcp> | undefined;
    try {
      const init = await client.call("initialize", { protocolVersion: 1 });
      const initResult = init.result as {
        protocolVersion?: number;
        agentCapabilities?: {
          loadSession?: boolean;
          sessionCapabilities?: { resume?: unknown; delete?: unknown };
        };
        authMethods?: Array<{ id: string }>;
      };
      NodeAssert.equal(initResult.protocolVersion, 1);
      NodeAssert.equal(initResult.agentCapabilities?.loadSession, true);
      NodeAssert.ok(initResult.agentCapabilities?.sessionCapabilities?.resume != null);
      NodeAssert.ok(initResult.agentCapabilities?.sessionCapabilities?.delete != null);
      NodeAssert.deepEqual(
        initResult.authMethods?.map((m) => m.id),
        ["chatgpt-browser-signin", "chatgpt-browser-fresh"],
      );

      const unauthSession = await client.call("session/new", { cwd: tmpRoot, mcpServers: [] });
      NodeAssert.equal((unauthSession.error as { code?: number } | undefined)?.code, -32000);

      writeSessionState(profileDir, { logged_in: true, email: "tester@example.com" });
      const newSess = await client.call("session/new", { cwd: tmpRoot, mcpServers: [] });
      const sessResult = newSess.result as {
        sessionId?: string;
        configOptions?: Array<{ id: string; currentValue: string }>;
        modes?: { currentModeId?: string };
      };
      NodeAssert.ok(typeof sessResult.sessionId === "string" && sessResult.sessionId.length > 0);
      NodeAssert.equal(sessResult.modes?.currentModeId, "auto");
      NodeAssert.equal(
        sessResult.configOptions?.find((c) => c.id === "model")?.currentValue,
        "chatgpt-web/gpt-6.2-sol",
      );

      const setModel = await client.call("session/set_config_option", {
        sessionId: sessResult.sessionId,
        configId: "model",
        value: "chatgpt-web/gpt-6-sol",
      });
      const setModelOpts = (
        setModel.result as { configOptions?: Array<{ id: string; currentValue: string }> }
      ).configOptions;
      NodeAssert.equal(
        setModelOpts?.find((c) => c.id === "model")?.currentValue,
        "chatgpt-web/gpt-6-sol",
      );

      const setEffort = await client.call("session/set_config_option", {
        sessionId: sessResult.sessionId,
        configId: "thought_level",
        value: "xhigh",
      });
      const setEffortOpts = (
        setEffort.result as { configOptions?: Array<{ id: string; currentValue: string }> }
      ).configOptions;
      NodeAssert.equal(setEffortOpts?.find((c) => c.id === "thought_level")?.currentValue, "xhigh");

      // Restart ACP worker and verify session/load + session/resume restore persisted settings
      // AND gracefully bind unknown/legacy thread IDs without failing session open.
      await client.close();
      secondClient = spawnAcp();
      await secondClient.call("initialize", { protocolVersion: 1 });

      const loaded = await secondClient.call("session/load", {
        sessionId: sessResult.sessionId,
        cwd: tmpRoot,
        mcpServers: [],
      });
      const loadedResult = loaded.result as {
        configOptions?: Array<{ id: string; currentValue: string }>;
        modes?: { currentModeId?: string };
      };
      NodeAssert.equal(
        loadedResult.configOptions?.find((c) => c.id === "model")?.currentValue,
        "chatgpt-web/gpt-6-sol",
      );
      NodeAssert.equal(
        loadedResult.configOptions?.find((c) => c.id === "thought_level")?.currentValue,
        "xhigh",
      );
      NodeAssert.equal(loadedResult.modes?.currentModeId, "auto");

      const legacyResumed = await secondClient.call("session/resume", {
        sessionId: "01a27fa4-37a5-7b00-9920-317f1f6e60f3",
        cwd: tmpRoot,
        mcpServers: [],
      });
      const legacyResult = legacyResumed.result as {
        configOptions?: Array<{ id: string; currentValue: string }>;
        modes?: { currentModeId?: string };
      };
      NodeAssert.equal(
        legacyResult.configOptions?.find((c) => c.id === "model")?.currentValue,
        "chatgpt-web/gpt-6.2-sol",
      );
      NodeAssert.equal(legacyResult.modes?.currentModeId, "auto");

      const del = await secondClient.call("session/delete", { sessionId: sessResult.sessionId });
      NodeAssert.deepEqual(del.result, {});

      const logout = await secondClient.call("auth/logout", {});
      NodeAssert.deepEqual(logout.result, {});
      NodeAssert.equal(
        hasAuthenticatedStorageState(profileDir, NodePath.join(tmpRoot, "missing")),
        false,
      );
    } finally {
      await client.close();
      if (secondClient) {
        await secondClient.close();
      }
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
