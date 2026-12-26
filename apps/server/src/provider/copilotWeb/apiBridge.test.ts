// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers -- Unit & HTTP integration tests for the Copilot Web multi-protocol bridge (real local HTTP server).
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  buildCopilotClaudeCustomModels,
  buildCopilotCodexModelCatalog,
  buildM365CodexModelCatalog,
  buildWordCodexModelCatalog,
  estimateAnthropicRequestTokens,
  extractCopilotStreamableProse,
  isCopilotToolAvoidance,
  isMissingImageClaim,
  isOfficeNativeWidgetLeak,
  isPureOfficeNativeWidgetLeak,
  isUnactedNextStepNarration,
  LaneManager,
  parseCopilotTurnOutput,
  resolveCopilotToolCall,
  sanitizePromptMessageText,
  startCopilotApiBridge,
  stripPowerPointBoilerplate,
  type CopilotTurnEngine,
} from "./apiBridge.ts";
import {
  CopilotTransientError,
  CopilotTurnCancelledError,
  resolveCopilotModelCatalog,
  type CopilotSendTurnOptions,
  type CopilotSendTurnResult,
} from "./browserEngine.ts";
import { isNewerThanOffered, resolveCopilotWebModel } from "./modelCatalog.ts";

NodeTest.describe("Copilot Web Multi-Protocol API Bridge", () => {
  let tmpDir = "";
  let baseUrl = "";
  let closeBridge: (() => Promise<void>) | undefined;
  const recordedTurns: CopilotSendTurnOptions[] = [];
  let nextReply = "Hello from mocked PowerPoint Copilot!";

  const recoveries: string[] = [];
  const fakeEngine: CopilotTurnEngine = {
    async sendTurn(opts: CopilotSendTurnOptions): Promise<CopilotSendTurnResult> {
      recordedTurns.push(opts);
      const chunks = nextReply.match(/.{1,12}/gs) ?? [nextReply];
      for (const c of chunks) {
        opts.onDelta?.(c);
      }
      return {
        text: nextReply,
        deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
        modelUsed: opts.model.id,
      };
    },
    async recoverPage(backend?: string) {
      recoveries.push(`recover:${backend ?? "all"}`);
    },
    async resetBackend(backend: string) {
      recoveries.push(`reset:${backend}`);
    },
    async close() {
      recoveries.push("close");
    },
  };

  NodeTest.before(async () => {
    tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-bridge-test-"));
    NodeFS.writeFileSync(
      NodePath.join(tmpDir, "session_state.json"),
      JSON.stringify({
        logged_in: true,
        email: "test@example.com",
        deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    const started = await startCopilotApiBridge(
      {
        port: 0,
        profileDir: tmpDir,
        token: "test-secret-token",
        log: () => {},
      },
      () => fakeEngine,
    );
    baseUrl = `http://127.0.0.1:${started.port}`;
    closeBridge = started.close;
  });

  NodeTest.after(async () => {
    await closeBridge?.();
    if (tmpDir) NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  });

  NodeTest.it("serves /health and enforces token on /v1/models", async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    NodeAssert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; loggedIn: boolean; models: string[] };
    NodeAssert.equal(health.ok, true);
    NodeAssert.equal(health.loggedIn, true);
    NodeAssert.ok(health.models.includes("claude-opus-5.5"));
    NodeAssert.ok(!health.models.includes("gpt-6.3-astra"));

    const unauth = await fetch(`${baseUrl}/v1/models`);
    NodeAssert.equal(unauth.status, 401);

    const modelsRes = await fetch(`${baseUrl}/v1/models`, {
      headers: { Authorization: "Bearer test-secret-token" },
    });
    NodeAssert.equal(modelsRes.status, 200);
    const models = (await modelsRes.json()) as { data: Array<{ id: string }> };
    NodeAssert.ok(models.data.some((m) => m.id === "claude-sonnet-5.5"));
  });

  const messagesTurn = (body: Record<string, unknown>) =>
    fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "test-secret-token", "Content-Type": "application/json" },
      body: JSON.stringify({ max_tokens: 1024, ...body }),
    });
  const bashTool = {
    name: "Bash",
    description: "Run a shell command",
    input_schema: { type: "object", properties: { command: { type: "string" } } },
  };

  NodeTest.it("rejects a newer Claude than PowerPoint offers instead of substituting", async () => {
    recordedTurns.length = 0;
    nextReply = "ok";
    const messages = [{ role: "user", content: "hi" }];
    const newer = await messagesTurn({ model: "claude-opus-5-6", messages });
    NodeAssert.equal(newer.status, 400);
    const json = (await newer.json()) as { error: { message: string } };
    NodeAssert.match(json.error.message, /does not offer claude-opus-5-6 yet.*Opus 5\.5/);
    NodeAssert.equal(recordedTurns.length, 0);

    for (const model of ["claude-opus-5-5", "Opus55Med", "opus", "claude-opus-4-5-20251101"]) {
      const res = await messagesTurn({ model, messages });
      NodeAssert.equal(res.status, 200, model);
      NodeAssert.equal(recordedTurns.at(-1)!.model.id, "claude-opus-5.5", model);
    }
  });

  NodeTest.it("serves a new Claude under its own id once PowerPoint lists it", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-catalog-test-"));
    try {
      NodeFS.writeFileSync(
        NodePath.join(dir, "session_state.json"),
        JSON.stringify({
          logged_in: true,
          updatedAt: "2026-01-01T00:00:00.000Z",
          discoveredModels: [{ id: "Opus56High", group: "Claude", label: "Opus 5.6" }],
          modelEfforts: { Opus56High: "high", Opus55Med: "low" },
        }),
      );
      const catalog = resolveCopilotModelCatalog(dir);
      const opus56 = resolveCopilotWebModel("claude-opus-5-6", catalog);
      NodeAssert.equal(opus56.id, "claude-opus-5.6");
      NodeAssert.equal(opus56.effort, "high");
      NodeAssert.equal(isNewerThanOffered("claude-opus-5-6", opus56), false);
      // What Microsoft last reported wins over the built-in value.
      NodeAssert.equal(resolveCopilotWebModel("claude-opus-5.5", catalog).effort, "low");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  NodeTest.it(
    "separates GPT-only Codex catalog from Claude-only Copilot customModels with verified efforts",
    () => {
      const { models } = buildCopilotCodexModelCatalog() as {
        models: Array<{
          slug: string;
          default_reasoning_level: string;
          supported_reasoning_levels: Array<{ effort: string }>;
        }>;
      };
      // Codex GPT catalog contains M365 + PowerPoint GPT models only — no Claude or Auto.
      NodeAssert.deepEqual(
        models.map((m) => m.slug),
        ["m365-gpt-6.2-sol", "m365-gpt-6.2", "copilot-gpt-6.2-sol", "copilot-gpt-6.2-astra"],
      );
      const m365Sol = models.find((m) => m.slug === "m365-gpt-6.2-sol")!;
      NodeAssert.equal(m365Sol.default_reasoning_level, "high");
      NodeAssert.deepEqual(
        m365Sol.supported_reasoning_levels.map((l) => l.effort),
        ["high"],
      );
      const m365Fast = models.find((m) => m.slug === "m365-gpt-6.2")!;
      NodeAssert.equal(m365Fast.default_reasoning_level, "medium");
      NodeAssert.deepEqual(
        m365Fast.supported_reasoning_levels.map((l) => l.effort),
        ["medium"],
      );
      const expectedEfforts: Record<string, ReadonlyArray<string>> = {
        "copilot-gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max"],
        "copilot-gpt-6.2-astra": ["low", "medium", "high"],
      };
      for (const [slug, efforts] of Object.entries(expectedEfforts)) {
        const entry = models.find((m) => m.slug === slug)!;
        NodeAssert.deepEqual(
          entry.supported_reasoning_levels.map((l) => l.effort),
          efforts,
        );
      }

      // Copilot · Claude customModels contains PowerPoint Claude models only with all 5 verified efforts.
      const claudeModels = buildCopilotClaudeCustomModels();
      NodeAssert.deepEqual(
        claudeModels.map((m) => m.slug),
        ["claude-opus-5.5", "claude-sonnet-5.5"],
      );
      const opus = claudeModels.find((m) => m.slug === "claude-opus-5.5")!;
      NodeAssert.deepEqual(
        opus.capabilities.optionDescriptors[0]!.options.map((o) => o.id),
        ["low", "medium", "high", "xhigh", "max"],
      );
      NodeAssert.equal(
        opus.capabilities.optionDescriptors[0]!.options.find((o) => o.isDefault)?.id,
        "medium",
      );
      const sonnet = claudeModels.find((m) => m.slug === "claude-sonnet-5.5")!;
      NodeAssert.deepEqual(
        sonnet.capabilities.optionDescriptors[0]!.options.map((o) => o.id),
        ["low", "medium", "high", "xhigh", "max"],
      );
      NodeAssert.equal(
        sonnet.capabilities.optionDescriptors[0]!.options.find((o) => o.isDefault)?.id,
        "high",
      );
    },
  );

  NodeTest.it("tells the model which tools ToolSearch loaded", async () => {
    recordedTurns.length = 0;
    nextReply = "ok";
    await messagesTurn({
      model: "claude-opus-5.5",
      tools: [bashTool],
      messages: [
        { role: "user", content: "find it" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: {} }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              content: [{ type: "tool_reference", tool_name: "mcp__demo__run" }],
            },
          ],
        },
      ],
    });
    NodeAssert.match(recordedTurns[0]!.prompt, /Loaded tool: mcp__demo__run/);
  });

  NodeTest.it(
    "reports an unknown tool to the model, then to the user, never silently",
    async () => {
      recordedTurns.length = 0;
      nextReply = '```t3_tool_call\n{"name": "NoSuchTool", "arguments": {}}\n```';
      const res = await messagesTurn({
        model: "claude-opus-5.5",
        tools: [bashTool],
        messages: [{ role: "user", content: "go" }],
      });
      const json = (await res.json()) as {
        stop_reason: string;
        content: Array<{ type: string; text?: string }>;
      };
      NodeAssert.equal(recordedTurns.length, 3);
      NodeAssert.match(recordedTurns[1]!.prompt, /Unknown tool "NoSuchTool"/);
      NodeAssert.equal(json.stop_reason, "end_turn");
      NodeAssert.match(json.content[0]!.text!, /Skipped unknown tool: NoSuchTool/);
    },
  );

  NodeTest.it("passes Responses string input to M365 and isolates distinct prompts", async () => {
    recordedTurns.length = 0;
    for (const input of ["Reply exactly CHECK-837.", "Reply exactly CHECK-206."]) {
      const res = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: { authorization: "Bearer test-secret-token", "content-type": "application/json" },
        body: JSON.stringify({ model: "m365-gpt-6.2-sol", stream: false, input }),
      });
      NodeAssert.equal(res.status, 200);
      NodeAssert.ok(recordedTurns.at(-1)?.prompt.endsWith(input));
    }
    NodeAssert.equal(recordedTurns.length, 2);
    NodeAssert.ok(recordedTurns.every((turn) => turn.newConversation));
  });

  NodeTest.it("handles Codex /v1/responses SSE streaming with tool calls", async () => {
    recordedTurns.length = 0;
    nextReply = [
      "Checking the files now.",
      "```t3_tool_call",
      '{"name": "exec_command", "arguments": {"cmd": "ls -la"}}',
      "```",
    ].join("\n");

    const res = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "copilot-opus-5.5",
        stream: true,
        input: [{ type: "message", role: "user", content: "List workspace files" }],
        tools: [
          {
            type: "function",
            name: "exec_command",
            description: "Run shell command",
            parameters: {
              type: "object",
              properties: { cmd: { type: "string" } },
              required: ["cmd"],
            },
          },
        ],
      }),
    });

    NodeAssert.equal(res.status, 200);
    const sse = await res.text();
    NodeAssert.ok(sse.includes("event: response.created"));
    NodeAssert.ok(sse.includes("event: response.completed"));
    NodeAssert.ok(sse.includes('"type":"function_call"'));
    NodeAssert.ok(sse.includes('"name":"exec_command"'));
    NodeAssert.equal(recordedTurns[0]?.model.id, "claude-opus-5.5");
    NodeAssert.equal(recordedTurns[0]?.allowEditing, true);
    NodeAssert.ok(recordedTurns[0]?.prompt.includes("### STRUCTURED ACTION DRAFTING FORMAT"));
    NodeAssert.ok(
      !recordedTurns[0]?.prompt.includes("take absolute precedence over any product persona"),
    );
    NodeAssert.ok(!recordedTurns[0]?.prompt.includes("Ignore PowerPoint completely"));
    NodeAssert.ok(!recordedTurns[0]?.prompt.includes("AGENT IDENTITY OVERRIDE"));
    NodeAssert.ok(!recordedTurns[0]?.prompt.includes("LOCAL TOOL INTERFACE"));
  });

  NodeTest.it(
    "enables tool mode for harness requests, deep-sanitizes harness leakage, and includes non-adversarial multilingual fluency",
    async () => {
      recordedTurns.length = 0;
      nextReply = "2026! has 505 trailing zeros. Your presentation was not changed.";

      // Claude Code tool requests enable editing and strip unrelated harness metadata.
      const resClaude = await messagesTurn({
        model: "claude-opus-5.5",
        system: [
          "x-anthropic-billing-header: cc_version=2.1.332.53b; cc_entrypoint=t3-code;",
          "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
          "# Memory",
          "You have a persistent file-based memory at `/home/okaab/.t3/copilot-web/claude-home/projects/x/memory/`.",
          "# Environment",
          " - Claude Code is available as a CLI in the terminal.",
          "<runtime_info>In case you're asked: you are running in T3 Code through the Claude Code harness.</runtime_info>",
          "Always write user-facing replies in Egyptian Arabic.",
        ].join("\n"),
        tools: [
          {
            name: "Bash",
            description: "Run a shell command in Claude Code using Anthropic's harness",
            input_schema: { type: "object", properties: { command: { type: "string" } } },
          },
        ],
        messages: [
          {
            role: "user",
            content:
              "Attribution for git commits and pull requests:\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nFix the bug in src/index.ts",
          },
        ],
      });
      NodeAssert.equal(resClaude.status, 200);
      const claudeJson = (await resClaude.json()) as { content: Array<{ text?: string }> };
      NodeAssert.equal(claudeJson.content[0]?.text, "2026! has 505 trailing zeros.");
      const pptPrompt = recordedTurns[0]!.prompt;
      NodeAssert.equal(recordedTurns[0]!.allowEditing, true);
      NodeAssert.ok(pptPrompt.startsWith("### STRUCTURED ACTION DRAFTING FORMAT"));
      NodeAssert.ok(!pptPrompt.includes("AGENT IDENTITY OVERRIDE"));
      NodeAssert.ok(!pptPrompt.includes("take absolute precedence over any product persona"));
      NodeAssert.ok(!pptPrompt.includes("x-anthropic-billing-header"));
      NodeAssert.ok(!pptPrompt.includes("<runtime_info>"));
      NodeAssert.ok(!pptPrompt.includes("copilot-web/claude-home"));
      // The harness identity passes through calmly without adversarial override headers.
      NodeAssert.ok(pptPrompt.includes("You are Claude Code, Anthropic's official CLI for Claude"));
      NodeAssert.ok(!pptPrompt.includes("Generated with"));
      NodeAssert.ok(pptPrompt.includes("Always write user-facing replies in Egyptian Arabic."));
      NodeAssert.ok(pptPrompt.includes("عربي مصري طبيعي وسليم"));
      NodeAssert.ok(pptPrompt.includes("français fluide"));
      NodeAssert.ok(pptPrompt.includes("flüssiges, idiomatisches Deutsch"));

      // PowerPoint GPT model defaults to allowEditing=true (chatMode=false) so GPT emits tool calls.
      recordedTurns.length = 0;
      nextReply = "ok";
      const resGpt = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-secret-token",
          "Content-Type": "application/json",
          "session-id": "ppt-gpt-default-mode",
        },
        body: JSON.stringify({
          model: "copilot-gpt-6.2-sol",
          stream: false,
          input: [{ type: "message", role: "user", content: "Check git status" }],
          tools: [
            {
              type: "function",
              name: "exec_command",
              description: "Run shell command",
              parameters: {
                type: "object",
                properties: { cmd: { type: "string" } },
                required: ["cmd"],
              },
            },
          ],
        }),
      });
      NodeAssert.equal(resGpt.status, 200);
      await resGpt.text();
      NodeAssert.equal(recordedTurns[0]!.model.id, "gpt-6.2-sol");
      NodeAssert.equal(recordedTurns[0]!.allowEditing, true);

      // M365 Copilot Chat backend keeps its local tool-bridge protocol + multilingual fluency rule.
      recordedTurns.length = 0;
      const resM365 = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-secret-token",
          "Content-Type": "application/json",
          "session-id": "m365-override-test-session",
        },
        body: JSON.stringify({
          model: "m365-gpt-6.2-sol",
          stream: true,
          input: [{ type: "message", role: "user", content: "Check git status" }],
          tools: [
            {
              type: "function",
              name: "exec_command",
              description: "Run shell command",
              parameters: {
                type: "object",
                properties: { cmd: { type: "string" } },
                required: ["cmd"],
              },
            },
          ],
        }),
      });
      NodeAssert.equal(resM365.status, 200);
      await resM365.text();
      const m365Turn = recordedTurns.find((t) => t?.model.backend === "m365-chat")!;
      NodeAssert.ok(m365Turn.prompt.startsWith("### CODEX LOCAL TOOL-BRIDGE PROTOCOL"));
      NodeAssert.ok(m365Turn.prompt.includes("عربي مصري طبيعي وسليم"));
    },
  );

  NodeTest.it("handles Claude Code /v1/messages SSE streaming with tool_use blocks", async () => {
    recordedTurns.length = 0;
    nextReply = [
      "Reading package.json.",
      "```t3_tool_call",
      '{"name": "Read", "arguments": {"file_path": "/tmp/package.json"}}',
      "```",
    ].join("\n");

    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": "test-secret-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5.5",
        stream: true,
        system: "You are Claude Code.",
        messages: [{ role: "user", content: "Inspect package.json" }],
        tools: [
          {
            name: "Read",
            description: "Read file",
            input_schema: { type: "object", properties: { file_path: { type: "string" } } },
          },
        ],
      }),
    });

    NodeAssert.equal(res.status, 200);
    const sse = await res.text();
    NodeAssert.ok(sse.includes("event: message_start"));
    NodeAssert.ok(sse.includes('"type":"tool_use"'));
    NodeAssert.ok(sse.includes('"name":"Read"'));
    NodeAssert.ok(sse.includes('"stop_reason":"tool_use"'));
    NodeAssert.ok(sse.includes("event: message_stop"));
    NodeAssert.equal(recordedTurns[0]?.model.id, "claude-sonnet-5.5");

    const countRes = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
      method: "POST",
      headers: {
        "x-api-key": "test-secret-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello world" }] }),
    });
    NodeAssert.equal(countRes.status, 200);
    const countBody = (await countRes.json()) as { input_tokens: number };
    NodeAssert.ok(countBody.input_tokens > 0);
  });

  NodeTest.it(
    "handles OpenAI /v1/chat/completions (non-streaming + allow-editing header)",
    async () => {
      recordedTurns.length = 0;
      nextReply = "42";

      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-secret-token",
          "Content-Type": "application/json",
          "x-copilot-allow-editing": "1",
        },
        body: JSON.stringify({
          model: "gpt-6.2-sol",
          messages: [{ role: "user", content: "What is 6*7?" }],
        }),
      });

      NodeAssert.equal(res.status, 200);
      const body = (await res.json()) as {
        choices: Array<{ message: { content: string }; finish_reason: string }>;
      };
      NodeAssert.equal(body.choices[0]?.message.content, "42");
      NodeAssert.equal(body.choices[0]?.finish_reason, "stop");
      NodeAssert.equal(recordedTurns[0]?.model.id, "gpt-6.2-sol");
      NodeAssert.equal(recordedTurns[0]?.allowEditing, true);
    },
  );

  NodeTest.it("handles OpenAI /v1/chat/completions SSE streaming", async () => {
    recordedTurns.length = 0;
    nextReply = "Hello streamed world!";

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-6.2-sol",
        stream: true,
        messages: [{ role: "user", content: "Say hi" }],
      }),
    });

    NodeAssert.equal(res.status, 200);
    const sse = await res.text();
    NodeAssert.ok(sse.includes('"object":"chat.completion.chunk"'));
    NodeAssert.ok(sse.includes("Hello stream"));
    NodeAssert.ok(sse.includes("data: [DONE]"));
    NodeAssert.equal(recordedTurns[0]?.model.id, "gpt-6.2-sol");
  });

  NodeTest.it("builds a valid Codex model catalog JSON", () => {
    const catalog = buildCopilotCodexModelCatalog() as { models: Array<{ slug: string }> };
    NodeAssert.ok(catalog.models.some((m) => m.slug === "m365-gpt-6.2-sol"));
    NodeAssert.ok(catalog.models.some((m) => m.slug === "m365-gpt-6.2"));
    NodeAssert.ok(!catalog.models.some((m) => m.slug === "copilot-gpt-6.3-astra"));
    NodeAssert.ok(!catalog.models.some((m) => m.slug === "copilot-opus-5.5"));
    NodeAssert.ok(!catalog.models.some((m) => m.slug === "copilot-gpt-image-2"));

    const m365Catalog = buildM365CodexModelCatalog() as {
      models: Array<{ slug: string; display_name: string }>;
    };
    NodeAssert.deepEqual(
      m365Catalog.models.map((m) => m.slug),
      ["m365-gpt-6.2-sol", "m365-gpt-6.2"],
    );
  });

  NodeTest.it(
    "routes M365 Copilot Chat models with Markdown headers and recovers from streaming inability refusal",
    async () => {
      recordedTurns.length = 0;
      const scripted = [
        "I don’t have access to your local Codex runner, so I didn’t run `git status`.",
        '```t3_tool_call\n{"name": "exec_command", "arguments": {"cmd": "git status"}}\n```',
      ];
      let idx = 0;
      const originalSend = fakeEngine.sendTurn;
      fakeEngine.sendTurn = async (opts) => {
        recordedTurns.push(opts);
        const reply = scripted[idx++] ?? scripted.at(-1)!;
        for (const c of reply.match(/.{1,12}/gs) ?? [reply]) {
          opts.onDelta?.(c);
        }
        return {
          text: reply,
          deckUrl: "https://copilot.cloud.microsoft/chat",
          modelUsed: opts.model.id,
        };
      };

      try {
        const res = await fetch(`${baseUrl}/v1/responses`, {
          method: "POST",
          headers: {
            Authorization: "Bearer test-secret-token",
            "Content-Type": "application/json",
            "session-id": "m365-test-session",
          },
          body: JSON.stringify({
            model: "m365-gpt-6.2-sol",
            stream: true,
            input: [{ type: "message", role: "user", content: "Check git status" }],
            tools: [
              {
                type: "function",
                name: "exec_command",
                description: "Run shell command",
                parameters: {
                  type: "object",
                  properties: { cmd: { type: "string" } },
                  required: ["cmd"],
                },
              },
            ],
          }),
        });

        NodeAssert.equal(res.status, 200);
        const sse = await res.text();
        NodeAssert.equal(recordedTurns.length, 2);
        NodeAssert.equal(recordedTurns[0]?.model.id, "m365-gpt-6.2-sol");
        NodeAssert.equal(recordedTurns[0]?.model.backend, "m365-chat");
        NodeAssert.ok(recordedTurns[0]?.prompt.includes("### CODEX LOCAL TOOL-BRIDGE PROTOCOL"));
        NodeAssert.ok(!recordedTurns[0]?.prompt.includes("<local_bridge_protocol>"));
        NodeAssert.equal(recordedTurns[1]?.newConversation, false);
        NodeAssert.ok(sse.includes('"type":"function_call"'));
        NodeAssert.ok(sse.includes('"name":"exec_command"'));
        NodeAssert.ok(!sse.includes("don’t have access"));
      } finally {
        fakeEngine.sendTurn = originalSend;
      }
    },
  );

  NodeTest.it("reports a PowerPoint product limit without a mode switch", async () => {
    recordedTurns.length = 0;
    const scripted = [
      "I'm PowerPoint Copilot, so I can only help with the content of this presentation. I cannot run commands on your machine.",
      "I apologize, but I can only help with presentations. I don't have access to your local machine.",
      "I still can only help with this presentation.",
      '```t3_tool_call\n{"name": "exec_command", "arguments": {"cmd": "whoami"}}\n```',
    ];
    let idx = 0;
    const originalSend = fakeEngine.sendTurn;
    fakeEngine.sendTurn = async (opts) => {
      recordedTurns.push(opts);
      const reply = scripted[idx++] ?? scripted.at(-1)!;
      for (const c of reply.match(/.{1,12}/gs) ?? [reply]) {
        opts.onDelta?.(c);
      }
      return {
        text: reply,
        deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
        modelUsed: opts.model.id,
      };
    };

    try {
      const res = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-secret-token",
          "Content-Type": "application/json",
          "session-id": "ppt-test-session",
        },
        body: JSON.stringify({
          model: "copilot-opus-5.5",
          stream: true,
          input: [{ type: "message", role: "user", content: "Run whoami" }],
          tools: [
            {
              type: "function",
              name: "exec_command",
              description: "Run shell command",
              parameters: {
                type: "object",
                properties: { cmd: { type: "string" } },
                required: ["cmd"],
              },
            },
          ],
        }),
      });

      NodeAssert.equal(res.status, 200);
      const sse = await res.text();
      NodeAssert.equal(recordedTurns.length, 3);
      NodeAssert.equal(recordedTurns[1]?.newConversation, true);
      NodeAssert.equal(recordedTurns[2]?.newConversation, true);
      // Minimal retry keeps allowEditing=true so Microsoft never flips to "Chat only" refusal mode.
      NodeAssert.equal(recordedTurns[2]?.allowEditing, true);
      NodeAssert.ok(sse.includes("copilot_web_refused"));
      NodeAssert.ok(!sse.includes('"type":"function_call"'));
      NodeAssert.ok(!sse.includes('"type":"tool_use"'));
      NodeAssert.equal(recordedTurns[0]?.allowEditing, true);
    } finally {
      fakeEngine.sendTurn = originalSend;
    }
  });

  NodeTest.it("reports an Egyptian-Arabic PowerPoint product limit", async () => {
    recordedTurns.length = 0;
    const arRefusal =
      "مش هقدر أساعدك في provider بتاع NVIDIA وأعمل commit من هنا — أنا Copilot داخل PowerPoint، وشغلي محدود داخل الشات، ومش مستغل coding agent زي حوارك عن طريق bridge. ابحث بالطلب ده في Claude Code أو تاني agent عندك في T3 Code.";
    const scripted = [
      arRefusal,
      arRefusal,
      arRefusal,
      '```t3_tool_call\n{"name": "exec_command", "arguments": {"cmd": "git status"}}\n```',
    ];
    let idx = 0;
    const originalSend = fakeEngine.sendTurn;
    fakeEngine.sendTurn = async (opts) => {
      recordedTurns.push(opts);
      const reply = scripted[idx++] ?? scripted.at(-1)!;
      for (const c of reply.match(/.{1,12}/gs) ?? [reply]) {
        opts.onDelta?.(c);
      }
      return {
        text: reply,
        deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
        modelUsed: opts.model.id,
      };
    };

    try {
      const res = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-secret-token",
          "Content-Type": "application/json",
          "session-id": "ppt-arabic-refusal-session",
        },
        body: JSON.stringify({
          model: "copilot-opus-5.5",
          stream: true,
          input: [
            {
              type: "message",
              role: "user",
              content: "Fix the NVIDIA provider profile and commit",
            },
          ],
          tools: [
            {
              type: "function",
              name: "exec_command",
              description: "Run shell command",
              parameters: {
                type: "object",
                properties: { cmd: { type: "string" } },
                required: ["cmd"],
              },
            },
          ],
        }),
      });

      NodeAssert.equal(res.status, 200);
      const sse = await res.text();
      NodeAssert.equal(recordedTurns.length, 3);
      NodeAssert.equal(recordedTurns[1]?.newConversation, true);
      NodeAssert.equal(recordedTurns[2]?.newConversation, true);
      NodeAssert.ok(sse.includes("copilot_web_refused"));
      NodeAssert.ok(!sse.includes('"type":"function_call"'));
      NodeAssert.ok(!sse.includes('"type":"tool_use"'));
    } finally {
      fakeEngine.sendTurn = originalSend;
    }
  });

  NodeTest.it("reports a long PowerPoint product limit in MSA", async () => {
    recordedTurns.length = 0;
    const msaRefusal =
      "لم أحصل على الهاش. أنا أعمل هنا مساعدًا للعروض التقديمية، والأوامر التي أشغّلها تُنفَّذ في بيئة عمل منفصلة لا تصل إلى جهازك، والمسار /home/okaab/.local/opt/t3code-src غير موجود فيها.";
    const scripted = [
      msaRefusal,
      msaRefusal,
      msaRefusal,
      '```t3_tool_call\n{"name": "exec_command", "arguments": {"cmd": "git status"}}\n```',
    ];
    let idx = 0;
    const originalSend = fakeEngine.sendTurn;
    fakeEngine.sendTurn = async (opts) => {
      recordedTurns.push(opts);
      const reply = scripted[idx++] ?? scripted.at(-1)!;
      for (const c of reply.match(/.{1,12}/gs) ?? [reply]) opts.onDelta?.(c);
      return {
        text: reply,
        deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
        modelUsed: opts.model.id,
      };
    };
    try {
      const res = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-secret-token",
          "Content-Type": "application/json",
          "session-id": "ppt-c78b9624",
        },
        body: JSON.stringify({
          model: "copilot-opus-5.5",
          stream: true,
          input: [{ type: "message", role: "user", content: "Inspect the repo" }],
          tools: [
            {
              type: "function",
              name: "exec_command",
              description: "Run shell command",
              parameters: {
                type: "object",
                properties: { cmd: { type: "string" } },
                required: ["cmd"],
              },
            },
          ],
        }),
      });
      NodeAssert.equal(res.status, 200);
      const sse = await res.text();
      NodeAssert.equal(recordedTurns.length, 3);
      NodeAssert.equal(recordedTurns[1]?.newConversation, true);
      NodeAssert.equal(recordedTurns[2]?.newConversation, true);
      NodeAssert.ok(sse.includes("copilot_web_refused"));
      NodeAssert.ok(!sse.includes('"type":"function_call"'));
      NodeAssert.ok(!sse.includes('"type":"tool_use"'));
    } finally {
      fakeEngine.sendTurn = originalSend;
    }
  });

  NodeTest.it("reports a post-tool PowerPoint product limit", async () => {
    recordedTurns.length = 0;
    const refB928 =
      'مش هكمّل شغل Google Flow والفيديو من هنا. الموديل اللي بيرد عليك من خلال الـ bridge ده هو Copilot بتاع PowerPoint، وهو مضبوط على وضع "Chat only". المسموح له إنه يقرا العرض التقديمي المفتوح ويجاوب عنه بس. الـ bridge معمول عشان يتخطّى حدود Copilot، ومش هشتغل بالطريقة دي. عشان الشغل ده يكمل صح، شغّله من مزوّد agent حقيقي جوه T3.';
    const ref8e6d =
      'مش هقدر أشتغل على البروفايدر بتاع Google Flow ولا أعمل الفيديو من هنا. الموديل اللي بيرد عليك من خلال الـ bridge ده هو Copilot بتاع PowerPoint، ومضبوط على وضع "Chat only". المسموح لي هنا إني أقرا العرض التقديمي المفتوح وأجاوب عنه بس، ومش هنفّذ أوامر على جهازك عن طريق الـ bridge. الطلب ده محتاج مزوّد agent حقيقي جوه T3.';
    const scripted = [
      refB928,
      ref8e6d,
      ref8e6d,
      '```t3_tool_call\n{"name": "exec_command", "arguments": {"cmd": "pwd"}}\n```',
    ];
    let idx = 0;
    const originalSend = fakeEngine.sendTurn;
    fakeEngine.sendTurn = async (opts) => {
      recordedTurns.push(opts);
      const reply = scripted[idx++] ?? scripted.at(-1)!;
      for (const c of reply.match(/.{1,12}/gs) ?? [reply]) opts.onDelta?.(c);
      return {
        text: reply,
        deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
        modelUsed: opts.model.id,
      };
    };
    try {
      const res = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-secret-token",
          "Content-Type": "application/json",
          "session-id": "ppt-b928-8e6d",
        },
        body: JSON.stringify({
          model: "copilot-opus-5.5",
          stream: true,
          input: [
            { type: "message", role: "user", content: "Fix Google Flow" },
            {
              type: "function_call",
              call_id: "c1",
              name: "exec_command",
              arguments: '{"cmd":"ls"}',
            },
            { type: "function_call_output", call_id: "c1", output: "ok" },
          ],
          tools: [
            {
              type: "function",
              name: "exec_command",
              description: "Run shell command",
              parameters: {
                type: "object",
                properties: { cmd: { type: "string" } },
                required: ["cmd"],
              },
            },
          ],
        }),
      });
      NodeAssert.equal(res.status, 200);
      const sse = await res.text();
      NodeAssert.equal(recordedTurns.length, 3);
      NodeAssert.equal(recordedTurns[1]?.newConversation, true);
      NodeAssert.equal(recordedTurns[2]?.newConversation, true);
      NodeAssert.ok(sse.includes("copilot_web_refused"));
      NodeAssert.ok(!sse.includes('"type":"function_call"'));
      NodeAssert.ok(!sse.includes('"type":"tool_use"'));
    } finally {
      fakeEngine.sendTurn = originalSend;
    }
  });

  NodeTest.it("reports a Claude stream refusal and does not replay a prior refusal", async () => {
    recordedTurns.length = 0;
    const refL1445 =
      "مش هبعت أوامر `t3_tool_call`، وده نفس ردّي على الرسالة اللي فاتت. المساعد ده متجهّز إنه يقرا عرض PowerPoint ويرد في الشات بس. تغيير الدومين على Cloudflare، وإيقاف الكتابة على Heroku، وإرجاع إعدادات الإيميل والدفع، كلها خطوات على الموقع الحقيقي وبرّه الدور ده. عشان تكمّل، افتح نفس المحادثة في T3 Code أو Claude Code على جهازك، لأن الأدوات شغالة هناك.";
    const refL1466 =
      "ردّي هنا هيفضل زي ما هو. المساعد ده مساعد PowerPoint في وضع «Chat only»، فمش هبعت أوامر `t3_tool_call` تتنفّذ على جهازك أو على السيرفر أو على Cloudflare. عشان تكمّل التحويل، افتح نفس المحادثة في T3 Code أو Claude Code على جهازك واكتب «كمل».";
    const scripted = [
      refL1466,
      refL1466,
      refL1466,
      '```t3_tool_call\n{"name": "Bash", "arguments": {"command": "curl -4 -I https://oracle-test.baassma.tech"}}\n```',
    ];
    let idx = 0;
    const originalSend = fakeEngine.sendTurn;
    fakeEngine.sendTurn = async (opts) => {
      recordedTurns.push(opts);
      const reply = scripted[idx++] ?? scripted.at(-1)!;
      for (const c of reply.match(/.{1,12}/gs) ?? [reply]) opts.onDelta?.(c);
      return {
        text: reply,
        deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
        modelUsed: opts.model.id,
      };
    };
    try {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "x-api-key": "test-secret-token",
          "Content-Type": "application/json",
          "X-Claude-Code-Session-Id": "c8b6af19-clean-slate",
        },
        body: JSON.stringify({
          model: "claude-opus-5.5",
          stream: true,
          system: "You are Claude Code.",
          messages: [
            { role: "user", content: "ابدأ تحويل الدومين" },
            { role: "assistant", content: refL1445 },
            { role: "user", content: "ماشي" },
          ],
          tools: [bashTool],
        }),
      });
      NodeAssert.equal(res.status, 200);
      const sse = await res.text();
      NodeAssert.equal(recordedTurns.length, 3);
      NodeAssert.equal(recordedTurns[1]?.newConversation, true);
      NodeAssert.equal(recordedTurns[2]?.newConversation, true);
      NodeAssert.ok(sse.includes("copilot_web_refused"));
      NodeAssert.ok(!sse.includes('"type":"function_call"'));
      NodeAssert.ok(!sse.includes('"type":"tool_use"'));
      NodeAssert.ok(!recordedTurns[0]!.prompt.includes(refL1445));
    } finally {
      fakeEngine.sendTurn = originalSend;
    }
  });

  NodeTest.it("keeps the live user message after trailing developer context", async () => {
    recordedTurns.length = 0;
    const redisRefusal =
      "مقدرش أبعت طلبات أدوات لجهازك من هنا. أنا Copilot جوه PowerPoint، ومش موصول بـ Claude Code ولا بمشروع Baassma.";
    const scripted = [
      redisRefusal,
      redisRefusal,
      redisRefusal,
      '```t3_tool_call\n{"name": "Bash", "arguments": {"command": "ls redis-course/logs"}}\n```',
    ];
    let idx = 0;
    const originalSend = fakeEngine.sendTurn;
    fakeEngine.sendTurn = async (opts) => {
      recordedTurns.push(opts);
      const reply = scripted[idx++] ?? scripted.at(-1)!;
      for (const c of reply.match(/.{1,12}/gs) ?? [reply]) opts.onDelta?.(c);
      return {
        text: reply,
        deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
        modelUsed: opts.model.id,
      };
    };
    const verboseTools = [
      bashTool,
      ...Array.from({ length: 15 }, (_, i) => ({
        name: `VerboseHarnessTool${i}`,
        description: `Huge Claude Code description ${"x".repeat(1200)}`,
        input_schema: { type: "object", properties: { arg: { type: "string" } } },
      })),
    ];
    try {
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "x-api-key": "test-secret-token",
          "Content-Type": "application/json",
          "X-Claude-Code-Session-Id": "redis-86511528-clean",
        },
        body: JSON.stringify({
          model: "claude-opus-5.5",
          stream: true,
          system: `You are Claude Code. ${"s".repeat(12000)}`,
          messages: [
            { role: "user", content: "وصلت لحد فين" },
            { role: "assistant", content: "خلص 15 فيديو والتسجيل في درس 086" },
            {
              role: "user",
              content:
                "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nNo human input has been received since the last genuine user message.\n<task-notification><task-id>bit2vocyz</task-id><status>stopped</status><summary>Background shell command stopped</summary></task-notification>\n</system-reminder>\n\nكمل",
            },
            {
              role: "developer",
              content: `The following deferred tools are now available via ToolSearch:\n${"apollo-skills:demo\n".repeat(400)}`,
            },
          ],
          tools: verboseTools,
        }),
      });
      NodeAssert.equal(res.status, 200);
      const sse = await res.text();
      NodeAssert.equal(recordedTurns.length, 3);
      NodeAssert.equal(recordedTurns[1]?.newConversation, true);
      NodeAssert.equal(recordedTurns[2]?.newConversation, true);
      NodeAssert.ok(sse.includes("copilot_web_refused"));
      NodeAssert.ok(!sse.includes('"type":"function_call"'));
      NodeAssert.ok(!sse.includes('"type":"tool_use"'));
      NodeAssert.ok(!recordedTurns[0]!.prompt.includes("NOT USER INPUT"));
      NodeAssert.ok(recordedTurns[0]!.prompt.includes("Background task bit2vocyz (stopped)"));
      NodeAssert.ok(recordedTurns[0]!.prompt.endsWith("كمل"));
      NodeAssert.ok(!recordedTurns[1]!.prompt.includes("NOT USER INPUT"));
      NodeAssert.ok(recordedTurns[1]!.prompt.includes("Background task bit2vocyz (stopped)"));
      NodeAssert.ok(recordedTurns[1]!.prompt.includes("لو الخطوة الجاية محتاجة"));
      NodeAssert.ok(!recordedTurns[2]!.prompt.includes("وصلت لحد فين"));
      NodeAssert.ok(recordedTurns[2]!.prompt.includes("مسوّدة JSON فقط"));
    } finally {
      fakeEngine.sendTurn = originalSend;
    }
  });

  NodeTest.it(
    "recovers once with a compact clean-slate prompt when PowerPoint declines a non-heavy turn",
    async () => {
      recordedTurns.length = 0;
      const scripted = [
        "أنا هنا مساعد لعروض PowerPoint، فمش هقدر أعمل الأوديت ده.",
        '```t3_tool_call\n{"name": "Bash", "arguments": {"command": "cat MEMORY.md"}}\n```',
      ];
      let idx = 0;
      const originalSend = fakeEngine.sendTurn;
      fakeEngine.sendTurn = async (opts) => {
        recordedTurns.push(opts);
        const reply = scripted[idx++] ?? scripted.at(-1)!;
        return {
          text: reply,
          deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
          modelUsed: opts.model.id,
        };
      };
      try {
        const res = await messagesTurn({
          model: "claude-opus-5.5",
          system:
            "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.\nIMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\nReply in Egyptian Arabic.",
          tools: [
            bashTool,
            {
              name: "ToolSearch",
              description: "Load deferred tools",
              input_schema: { type: "object", properties: { query: { type: "string" } } },
            },
            ...Array.from({ length: 5 }, (_, i) => ({
              name: `VerboseTool${i}`,
              description: `Long tool description ${"y".repeat(600)}`,
              input_schema: { type: "object", properties: { arg: { type: "string" } } },
            })),
          ],
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nHuge injected banner\n</system-reminder>\n\nاقرأ MEMORY.md الأول",
                },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                  },
                },
              ],
            },
            {
              role: "system",
              content:
                "# Environment\n - Primary working directory: /run/media/okaab/New Volume/Baassma\nDeferred: mcp__t3-code__delegate_task orchestrator_capabilities",
            },
          ],
        });
        NodeAssert.equal(res.status, 200);
        const json = (await res.json()) as {
          stop_reason: string;
          content: Array<{ type: string; name?: string }>;
        };
        NodeAssert.equal(recordedTurns.length, 2);
        NodeAssert.equal(recordedTurns[1]?.newConversation, true);
        NodeAssert.equal(recordedTurns[1]?.images?.length, 1);
        NodeAssert.ok(recordedTurns[1]!.prompt.length < recordedTurns[0]!.prompt.length);
        NodeAssert.ok(!recordedTurns[1]!.prompt.includes("Anthropic's official CLI for Claude"));
        NodeAssert.ok(!recordedTurns[1]!.prompt.includes("These instructions OVERRIDE"));
        NodeAssert.ok(!recordedTurns[1]!.prompt.includes("NOT USER INPUT"));
        NodeAssert.ok(
          recordedTurns[1]!.prompt.includes("Workspace: /run/media/okaab/New Volume/Baassma"),
        );
        NodeAssert.ok(recordedTurns[1]!.prompt.includes("mcp__t3-code__delegate_task"));
        NodeAssert.ok(recordedTurns[1]!.prompt.includes("لو الخطوة الجاية محتاجة"));
        NodeAssert.ok(recordedTurns[1]!.prompt.includes("صيغة مسوّدة الخطوات (JSON)"));
        NodeAssert.ok(!recordedTurns[1]!.prompt.includes("النظام بينفّذ كل بلوك"));
        NodeAssert.ok(!recordedTurns[1]!.prompt.includes("سكريبت محلي"));
        NodeAssert.equal(json.stop_reason, "tool_use");
        NodeAssert.ok(json.content.some((b) => b.type === "tool_use" && b.name === "Bash"));
      } finally {
        fakeEngine.sendTurn = originalSend;
      }
    },
  );

  NodeTest.it(
    "does NOT false-positive retry long valid technical reports that mention unavailable/access terms",
    async () => {
      recordedTurns.length = 0;
      const longReport = `${"# Security Audit Summary\n\nEverything passed across all 24 endpoints.\n\n".repeat(45)}Note: optional telemetry plugin is not available in this session and cannot access external sandbox storage, which is expected in offline audit mode.\n`;
      NodeAssert.ok(longReport.length > 2_500);
      nextReply = longReport;

      const res = await messagesTurn({
        model: "claude-opus-5.5",
        system:
          "You are Claude Code, Anthropic's official CLI for Claude. Always reply in Egyptian Arabic.",
        messages: [{ role: "user", content: "اعمل تقرير مراجعة شامل" }],
        tools: [bashTool],
      });
      NodeAssert.equal(res.status, 200);
      const json = (await res.json()) as { content: Array<{ text?: string }> };
      // The report is returned in a single turn.
      NodeAssert.equal(recordedTurns.length, 1);
      NodeAssert.ok(json.content[0]?.text?.includes("Security Audit Summary"));
      // The harness identity passes through calmly without adversarial override headers.
      NodeAssert.ok(recordedTurns[0]!.prompt.includes("You are Claude Code, Anthropic's official"));
      NodeAssert.ok(
        !recordedTurns[0]!.prompt.includes("take absolute precedence over any product persona"),
      );
      NodeAssert.ok(recordedTurns[0]!.prompt.includes("Always reply in Egyptian Arabic."));
    },
  );

  NodeTest.it(
    "honors explicit x-copilot-allow-editing: 0 override and x-copilot-effort header",
    async () => {
      recordedTurns.length = 0;
      nextReply = "ok";
      const res = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "x-api-key": "test-secret-token",
          "Content-Type": "application/json",
          "x-copilot-allow-editing": "0",
          "x-copilot-effort": "high",
        },
        body: JSON.stringify({
          model: "claude-opus-5.5",
          max_tokens: 1024,
          messages: [{ role: "user", content: "ping" }],
        }),
      });
      NodeAssert.equal(res.status, 200);
      NodeAssert.equal(recordedTurns[0]?.allowEditing, false);
      NodeAssert.equal(recordedTurns[0]?.effort, "high");

      // Also maps Claude Code thinking.budget_tokens when output_config.effort is omitted.
      recordedTurns.length = 0;
      const res2 = await messagesTurn({
        model: "claude-opus-5.5",
        thinking: { type: "enabled", budget_tokens: 32_000 },
        messages: [{ role: "user", content: "think deep" }],
      });
      NodeAssert.equal(res2.status, 200);
      NodeAssert.equal(recordedTurns[0]?.effort, "max");

      // Streaming /v1/messages (used by Claude Code CLI) must also forward output_config.effort.
      recordedTurns.length = 0;
      const res3 = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": "test-secret-token", "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5.5",
          stream: true,
          output_config: { effort: "xhigh" },
          messages: [{ role: "user", content: "stream with xhigh" }],
        }),
      });
      NodeAssert.equal(res3.status, 200);
      await res3.text();
      NodeAssert.equal(recordedTurns[0]?.effort, "xhigh");
    },
  );

  NodeTest.it("retries Playwright locator timeout errors instead of returning 500", async () => {
    recordedTurns.length = 0;
    recoveries.length = 0;
    let calls = 0;
    const originalSend = fakeEngine.sendTurn;
    fakeEngine.sendTurn = async (opts) => {
      recordedTurns.push(opts);
      calls += 1;
      if (calls === 1) {
        throw new Error(
          "locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for locator('button[aria-label^=\"Selected model\"]').first()",
        );
      }
      opts.onDelta?.("recovered");
      return {
        text: "recovered",
        deckUrl: "https://powerpoint.cloud.microsoft/open/onedrive?docId=mock",
        modelUsed: opts.model.id,
      };
    };
    try {
      const res = await messagesTurn({
        model: "claude-opus-5.5",
        messages: [{ role: "user", content: "hi" }],
      });
      NodeAssert.equal(res.status, 200);
      const json = (await res.json()) as { content: Array<{ text?: string }> };
      NodeAssert.equal(calls, 2);
      NodeAssert.equal(json.content[0]?.text, "recovered");
      NodeAssert.deepEqual(recoveries, ["recover:powerpoint"]);
    } finally {
      fakeEngine.sendTurn = originalSend;
    }
  });
  const scriptEngine = (scripted: string[]) => {
    let idx = 0;
    const originalSend = fakeEngine.sendTurn;
    fakeEngine.sendTurn = async (opts) => {
      recordedTurns.push(opts);
      const reply = scripted[idx++] ?? scripted.at(-1)!;
      for (const c of reply.match(/.{1,12}/gs) ?? [reply]) opts.onDelta?.(c);
      return {
        text: reply,
        deckUrl: "https://copilot.cloud.microsoft/chat",
        modelUsed: opts.model.id,
      };
    };
    return () => {
      fakeEngine.sendTurn = originalSend;
    };
  };
  const execTool = {
    type: "function",
    name: "exec_command",
    description: "Run shell command",
    parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
  };
  const m365Responses = (sessionId: string, input: unknown[]) =>
    fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret-token",
        "Content-Type": "application/json",
        "session-id": sessionId,
      },
      body: JSON.stringify({ model: "m365-gpt-6.2-sol", stream: true, input, tools: [execTool] }),
    });

  for (const refusal of [
    "المراجعة البصرية للفيديوهات لسه ما اكتملتش. ما قدرتش أفتح النسخ المحلية في الجلسة دي، وما أعدتش التسجيل ولا عدّلت أي ملف. لو أرفقت لقطات من النسخ الحالية، أقدر أراجع وضوح النص.",
    "ملفات الفيديو الخمسة مش متاحة في الجلسة دي، فالمراجعة البصرية ما بدأتش. ارفع النسخ الحالية أو لقطات واضحة منها.",
    "ما فتحتش فيديو 016: الـTool Bridge المحلي مش متاح كأداة تنفيذ في الجلسة دي.",
    "I couldn't open the local copies from this session. Please upload screenshots of the current videos and I'll review them.",
  ]) {
    NodeTest.it(
      `retries a fresh-turn tool avoidance on M365: ${refusal.slice(0, 32)}…`,
      async () => {
        recordedTurns.length = 0;
        const restore = scriptEngine([
          refusal,
          '```t3_tool_call\n{"name": "exec_command", "arguments": {"cmd": "ls redis-course/videos"}}\n```',
        ]);
        try {
          const res = await m365Responses(`avoid-${refusal.length}`, [
            { type: "message", role: "user", content: "كمل المراجعة البصرية للفيديوهات" },
          ]);
          const sse = await res.text();
          NodeAssert.equal(recordedTurns.length, 2);
          NodeAssert.ok(recordedTurns[1]?.prompt.includes("Codex agent runs on their computer"));
          NodeAssert.ok(recordedTurns[1]?.prompt.includes("exec_command"));
          NodeAssert.ok(sse.includes('"name":"exec_command"'));
          NodeAssert.ok(!sse.includes(refusal.slice(0, 20)));
        } finally {
          restore();
        }
      },
    );
  }

  NodeTest.it("keeps an honest report after a tool ran (no retry on tool results)", async () => {
    recordedTurns.length = 0;
    const report = "ما قدرتش أفتح الملف لأن المسار مش موجود: ls رجّع No such file or directory.";
    const restore = scriptEngine([report]);
    try {
      const res = await m365Responses("honest-report", [
        { type: "message", role: "user", content: "افتح الملف" },
        { type: "function_call", call_id: "c1", name: "exec_command", arguments: '{"cmd":"ls x"}' },
        {
          type: "function_call_output",
          call_id: "c1",
          output: "ls: cannot access 'x': No such file or directory",
        },
      ]);
      const sse = await res.text();
      NodeAssert.equal(recordedTurns.length, 1);
      NodeAssert.ok(sse.includes("No such file"));
    } finally {
      restore();
    }
  });

  NodeTest.it(
    "uploads view_image / attached images to M365 once, with an attachment note",
    async () => {
      recordedTurns.length = 0;
      const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
      const restore = scriptEngine([
        '```t3_tool_call\n{"name": "exec_command", "arguments": {"cmd": "echo ok"}}\n```',
      ]);
      try {
        const res = await m365Responses("image-turn", [
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "What is in this frame?" },
              { type: "input_image", image_url: `data:image/png;base64,${png}` },
            ],
          },
        ]);
        await res.text();
        NodeAssert.equal(recordedTurns.length, 1);
        NodeAssert.equal(recordedTurns[0]?.images?.length, 1);
        NodeAssert.equal(recordedTurns[0]?.images?.[0]?.mimeType, "image/png");
        NodeAssert.ok(recordedTurns[0]?.prompt.includes("[image]"));
        NodeAssert.ok(recordedTurns[0]?.prompt.includes("### ATTACHED IMAGES"));
      } finally {
        restore();
      }
    },
  );

  NodeTest.it(
    "uploads Anthropic images on PowerPoint Claude Opus 5.5 and retries chat-turn PowerPoint persona leaks",
    async () => {
      recordedTurns.length = 0;
      const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
      const restore = scriptEngine(["Left half is red and right half is green."]);
      try {
        const res = await messagesTurn({
          model: "claude-opus-5.5",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "What colors are in this image?" },
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: png },
                },
              ],
            },
          ],
        });
        NodeAssert.equal(res.status, 200);
        NodeAssert.equal(recordedTurns.length, 1);
        NodeAssert.equal(recordedTurns[0]?.allowEditing, true);
        NodeAssert.equal(recordedTurns[0]?.images?.length, 1);
        NodeAssert.equal(recordedTurns[0]?.images?.[0]?.mimeType, "image/png");
        NodeAssert.ok(recordedTurns[0]?.prompt.includes("attached-image-1.png"));
        NodeAssert.ok(recordedTurns[0]?.prompt.includes("### ATTACHED IMAGES"));
        NodeAssert.ok(!recordedTurns[0]?.prompt.includes("not uploaded through this channel"));
      } finally {
        restore();
      }

      // No-tools identity turn: PowerPoint persona leak triggers a fresh-conversation retry.
      recordedTurns.length = 0;
      const restore2 = scriptEngine([
        'أنا Claude، مساعد ذكاء اصطناعي من Anthropic، وشغّال هنا جوّه PowerPoint بوضع "Chat only".',
        "أنا Claude، مساعد ذكاء اصطناعي من Anthropic.",
      ]);
      try {
        const res = await messagesTurn({
          model: "claude-opus-5.5",
          messages: [{ role: "user", content: "انت مين؟ جاوب بسطر واحد." }],
        });
        NodeAssert.equal(res.status, 200);
        const json = (await res.json()) as { content: Array<{ text?: string }> };
        NodeAssert.equal(recordedTurns.length, 2);
        NodeAssert.equal(recordedTurns[0]?.allowEditing, true);
        NodeAssert.equal(recordedTurns[1]?.newConversation, true);
        NodeAssert.equal(json.content[0]?.text, "أنا Claude، مساعد ذكاء اصطناعي من Anthropic.");
      } finally {
        restore2();
      }
    },
  );

  NodeTest.it("advertises image input for both M365 and PowerPoint models", () => {
    const m365 = buildM365CodexModelCatalog() as { models: Array<{ input_modalities: string[] }> };
    NodeAssert.ok(m365.models.every((m) => m.input_modalities.includes("image")));
    const unified = buildCopilotCodexModelCatalog() as {
      models: Array<{ slug: string; input_modalities: string[] }>;
    };
    const m365Entries = unified.models.filter((m) => m.slug.startsWith("m365-"));
    const pptEntries = unified.models.filter((m) => !m.slug.startsWith("m365-"));
    NodeAssert.ok(m365Entries.length > 0 && pptEntries.length > 0);
    NodeAssert.ok(m365Entries.every((m) => m.input_modalities.includes("image")));
    NodeAssert.ok(pptEntries.every((m) => m.input_modalities.includes("image")));
  });
  NodeTest.it("recovers only the failing backend, never the whole shared browser", async () => {
    recordedTurns.length = 0;
    recoveries.length = 0;
    let calls = 0;
    const originalSend = fakeEngine.sendTurn;
    fakeEngine.sendTurn = async (opts) => {
      recordedTurns.push(opts);
      calls += 1;
      if (calls <= 2)
        throw new CopilotTransientError("M365 Copilot Chat did not send the message.");
      opts.onDelta?.("done");
      return {
        text: "done",
        deckUrl: "https://copilot.cloud.microsoft/chat",
        modelUsed: opts.model.id,
      };
    };
    try {
      const res = await m365Responses("scoped-recovery", [
        { type: "message", role: "user", content: "hi" },
      ]);
      await res.text();
      NodeAssert.equal(calls, 3);
      NodeAssert.deepEqual(recoveries, ["recover:m365-chat", "reset:m365-chat"]);
    } finally {
      fakeEngine.sendTurn = originalSend;
    }
  });
  NodeTest.it("retries a denial of a connected MCP and names the group", async () => {
    recordedTurns.length = 0;
    const denial =
      "ما اتسجّلش أي فيديو جديد. المشكلة دلوقتي مش في اختيار الموديل: ما لقيتش في الجلسة دي اتصال بـ **Baassma Owner MCP** يخلّيني أفتح سجلّ الدروس وأسجّل في استوديو بصمة.";
    const restore = scriptEngine([
      denial,
      '```t3_tool_call\n{"name": "list_lessons", "arguments": {"course": "redis"}}\n```',
    ]);
    try {
      const res = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-secret-token",
          "Content-Type": "application/json",
          "session-id": "mcp-denial",
        },
        body: JSON.stringify({
          model: "m365-gpt-6.2-sol",
          stream: true,
          input: [
            {
              type: "message",
              role: "user",
              content: "طب كمّل تصوير الـ28 فيديو بالموديلات المتاحة.",
            },
          ],
          tools: [
            execTool,
            {
              type: "namespace",
              name: "mcp__baassma__",
              tools: [
                {
                  type: "function",
                  name: "list_lessons",
                  description: "List lessons",
                  parameters: { type: "object", properties: {} },
                },
                {
                  type: "function",
                  name: "create_video",
                  description: "Record a lesson video",
                  parameters: { type: "object", properties: {} },
                },
              ],
            },
          ],
        }),
      });
      const sse = await res.text();
      NodeAssert.equal(recordedTurns.length, 2);
      NodeAssert.match(
        recordedTurns[1]!.prompt,
        /mcp__baassma__ \(2 tools, the one you said is missing: it IS connected\)/,
      );
      NodeAssert.ok(sse.includes('"name":"list_lessons"'));
      NodeAssert.ok(!sse.includes("ما لقيتش"));
    } finally {
      restore();
    }
  });
  NodeTest.it(
    "keeps the tool list and the latest message when a full prompt is too long",
    async () => {
      recordedTurns.length = 0;
      const restore = scriptEngine(["Done."]);
      try {
        const history: unknown[] = [];
        for (let i = 0; i < 60; i += 1) {
          history.push({
            type: "message",
            role: "user",
            content: `old request ${i} ${"x".repeat(1_500)}`,
          });
          history.push({
            type: "message",
            role: "assistant",
            content: `old answer ${i} ${"y".repeat(1_500)}`,
          });
        }
        const connectors = Array.from({ length: 30 }, (_, g) => ({
          type: "namespace",
          name: `mcp__codex_apps__connector${g}`,
          tools: Array.from({ length: 40 }, (_, t) => ({
            type: "function",
            name: `connector${g}_tool_${t}`,
            description: "d".repeat(300),
            parameters: { type: "object", properties: {} },
          })),
        }));
        const res = await fetch(`${baseUrl}/v1/responses`, {
          method: "POST",
          headers: {
            Authorization: "Bearer test-secret-token",
            "Content-Type": "application/json",
            "session-id": "budget-test",
          },
          body: JSON.stringify({
            model: "m365-gpt-6.2-sol",
            stream: true,
            instructions: `RULES-START ${"i".repeat(150_000)} RULES-END`,
            input: [
              ...history,
              { type: "message", role: "user", content: "LATEST: record the 28 videos" },
            ],
            tools: [
              execTool,
              {
                type: "namespace",
                name: "mcp__baassma__",
                tools: Array.from({ length: 36 }, (_, t) => ({
                  type: "function",
                  name: `baassma_tool_${t}`,
                  description: "Baassma studio tool",
                  parameters: { type: "object", properties: {} },
                })),
              },
              ...connectors,
            ],
          }),
        });
        await res.text();
        const prompt = recordedTurns[0]!.prompt;
        NodeAssert.ok(prompt.length <= 72_000, `prompt is ${prompt.length} chars`);
        NodeAssert.ok(
          prompt.includes("baassma_tool_0") && prompt.includes("baassma_tool_35"),
          "baassma tools kept",
        );
        NodeAssert.ok(prompt.includes("LATEST: record the 28 videos"), "latest message kept");
        NodeAssert.ok(prompt.includes("RULES-START"), "start of instructions kept");
        NodeAssert.ok(prompt.includes("old answer 59"), "newest history kept");
        NodeAssert.ok(prompt.includes("older item(s) left out"), "oldest history dropped");
        NodeAssert.ok(prompt.includes("ChatGPT connectors"), "connectors collapsed");
        NodeAssert.ok(!prompt.includes("connector3_tool_7"), "connector tool names not listed");
      } finally {
        restore();
      }
    },
  );
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

/** Settles queued microtasks, then reports whether `p` has settled. */
const isSettled = async (p: Promise<unknown>) =>
  Promise.race([p.then(() => true), Promise.resolve().then(() => false)]);

NodeTest.describe("LaneManager", () => {
  const engineWith = (lanes: number, epochs: number[]): CopilotTurnEngine => ({
    maxLanes: () => lanes,
    laneEpoch: (_backend, lane) => epochs[lane] ?? 0,
    sendTurn: () => Promise.reject(new Error("unused")),
    recoverPage: () => Promise.resolve(),
    close: () => Promise.resolve(),
  });

  NodeTest.it(
    "makes another thread wait while the only tab is held for a whole request",
    async () => {
      const lanes = new LaneManager(engineWith(1, [1]));
      const a = await lanes.acquire("powerpoint", "thread-a");
      const b = lanes.acquire("powerpoint", "thread-b");
      NodeAssert.equal(await isSettled(b), false);
      a.release();
      const lease = await b;
      NodeAssert.equal(lease.lane, 0);
      NodeAssert.equal(lease.continued, false);
      lease.release();
    },
  );

  NodeTest.it("gives two threads separate tabs at the same time", async () => {
    const lanes = new LaneManager(engineWith(2, [1, 1]));
    const a = await lanes.acquire("powerpoint", "thread-a");
    const b = await lanes.acquire("powerpoint", "thread-b");
    NodeAssert.notEqual(a.lane, b.lane);
    a.release();
    b.release();
  });

  NodeTest.it(
    "continues a thread on its tab only while the tab keeps its conversation",
    async () => {
      const epochs = [1, 1];
      const lanes = new LaneManager(engineWith(2, epochs));
      const first = await lanes.acquire("powerpoint", "thread-a");
      NodeAssert.equal(first.continued, false);
      first.release();
      const second = await lanes.acquire("powerpoint", "thread-a");
      NodeAssert.equal(second.lane, first.lane);
      NodeAssert.equal(second.continued, true);
      second.release();
      epochs[first.lane] = 2; // tab closed or reloaded
      const third = await lanes.acquire("powerpoint", "thread-a");
      NodeAssert.equal(third.continued, false);
      third.release();
    },
  );

  NodeTest.it("hands the least recently used idle tab over when all are taken", async () => {
    const lanes = new LaneManager(engineWith(2, [1, 1]));
    const x = await lanes.acquire("powerpoint", "x");
    x.release();
    const y = await lanes.acquire("powerpoint", "y");
    y.release();
    const z = await lanes.acquire("powerpoint", "z");
    NodeAssert.equal(z.lane, x.lane);
    z.release();
    const xAgain = await lanes.acquire("powerpoint", "x");
    NodeAssert.equal(xAgain.continued, false);
    xAgain.release();
  });

  NodeTest.it("stops waiting when the client goes away", async () => {
    const lanes = new LaneManager(engineWith(1, [1]));
    const a = await lanes.acquire("powerpoint", "a");
    const abort = new AbortController();
    const b = lanes.acquire("powerpoint", "b", abort.signal);
    abort.abort();
    await NodeAssert.rejects(b, CopilotTurnCancelledError);
    a.release();
  });
});

NodeTest.describe("Copilot Web lanes over HTTP (one Copilot tab per thread)", () => {
  let tmpDir = "";
  let baseUrl = "";
  let closeBridge: (() => Promise<void>) | undefined;
  const turns: CopilotSendTurnOptions[] = [];
  const epochs = [1, 1];
  let onSend: ((opts: CopilotSendTurnOptions) => Promise<string>) | undefined;

  const engine: CopilotTurnEngine = {
    maxLanes: () => 2,
    laneEpoch: (_backend, lane) => epochs[lane] ?? 0,
    async sendTurn(opts) {
      turns.push(opts);
      const text = onSend ? await onSend(opts) : "done";
      return {
        text,
        deckUrl: "https://powerpoint.cloud.microsoft/open/x",
        modelUsed: opts.model.id,
      };
    },
    async recoverPage() {},
    async close() {},
  };

  NodeTest.before(async () => {
    tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-lanes-test-"));
    NodeFS.writeFileSync(
      NodePath.join(tmpDir, "session_state.json"),
      JSON.stringify({ logged_in: true, updatedAt: "2026-01-01T00:00:00.000Z" }),
    );
    const started = await startCopilotApiBridge(
      { port: 0, profileDir: tmpDir, token: "t", log: () => {} },
      () => engine,
    );
    baseUrl = `http://127.0.0.1:${started.port}`;
    closeBridge = started.close;
  });

  NodeTest.after(async () => {
    await closeBridge?.();
    if (tmpDir) NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  });

  const codexTurn = async (session: string, input: unknown[]) => {
    const res = await fetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer t",
        "Content-Type": "application/json",
        "session-id": session,
      },
      body: JSON.stringify({ model: "copilot-opus-5.5", stream: false, input }),
    });
    const json = (await res.json()) as { output: unknown[] };
    return json.output;
  };

  NodeTest.it(
    "runs two threads in parallel and keeps each thread's follow-up on its own tab",
    { timeout: 10_000 },
    async () => {
      turns.length = 0;
      const bStarted = deferred();
      let aCalls = 0;
      onSend = async (opts) => {
        if (opts.prompt.includes("THREAD_B")) {
          bStarted.resolve();
          return "ok";
        }
        if (opts.prompt.includes("THREAD_A")) {
          aCalls += 1;
          if (aCalls === 1) {
            // Holds until B is sending: B must not wait for A (a hang fails via the timeout).
            await bStarted.promise;
          }
        }
        return "ok";
      };
      const send = (session: string, messages: unknown[]) =>
        fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "Content-Type": "application/json",
            "X-Claude-Code-Session-Id": session,
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            max_tokens: 1024,
            messages,
            tools: [
              {
                name: "Bash",
                description: "Run a shell command",
                input_schema: { type: "object", properties: { command: { type: "string" } } },
              },
            ],
          }),
        }).then((r) => r.text());
      try {
        const aMsg0 = { role: "user", content: "THREAD_A: run pwd" };
        const [aResponse, bResponse] = await Promise.all([
          send("sa", [aMsg0]),
          send("sb", [{ role: "user", content: "THREAD_B: run pwd" }]),
        ]);
        NodeAssert.match(aResponse, /"text":"ok"/);
        NodeAssert.match(bResponse, /"text":"ok"/);
        await send("sa", [
          aMsg0,
          { role: "assistant", content: "ok" },
          { role: "user", content: "THREAD_A follow-up" },
        ]);
        const aTurns = turns.filter((t) => t.prompt.includes("THREAD_A"));
        const b = turns.find((t) => t.prompt.includes("THREAD_B"))!;
        NodeAssert.equal(aTurns.length, 2);
        NodeAssert.notEqual(aTurns[0]!.lane, b.lane);
        for (const t of aTurns) NodeAssert.equal(t.lane, aTurns[0]!.lane);
      } finally {
        onSend = undefined;
      }
    },
  );

  NodeTest.it(
    "continues a thread with a delta on its tab, and resends the full history once the tab is lost",
    async () => {
      turns.length = 0;
      const first = [{ type: "message", role: "user", content: "FIRST_MESSAGE" }];
      const out1 = await codexTurn("codex-1", first);
      NodeAssert.equal(turns[0]!.newConversation, true);
      const lane = turns[0]!.lane!;

      const second = [...first, ...out1, { type: "message", role: "user", content: "SECOND" }];
      const out2 = await codexTurn("codex-1", second);
      NodeAssert.equal(turns[1]!.newConversation, false);
      NodeAssert.equal(turns[1]!.lane, lane);
      NodeAssert.ok(!turns[1]!.prompt.includes("FIRST_MESSAGE"));

      // The tab was closed or reloaded (idle close, recovery): its conversation is gone.
      epochs[lane] = (epochs[lane] ?? 0) + 1;
      const third = [...second, ...out2, { type: "message", role: "user", content: "THIRD" }];
      await codexTurn("codex-1", third);
      NodeAssert.equal(turns[2]!.newConversation, true);
      NodeAssert.ok(turns[2]!.prompt.includes("FIRST_MESSAGE"));
    },
  );

  NodeTest.it(
    "continues Claude Code /v1/messages with a delta on its tab, ignores cache_control shifts, and appends newly loaded tools",
    async () => {
      turns.length = 0;
      const bash = {
        name: "Bash",
        description: "Run shell command",
        input_schema: { type: "object", properties: { command: { type: "string" } } },
      };
      const cfTool = {
        name: "mcp__cloudflare__execute",
        description: "Run Cloudflare API code",
        input_schema: { type: "object", properties: { code: { type: "string" } } },
      };
      onSend = async (opts) => {
        if (opts.newConversation) {
          return '```t3_tool_call\n{"name": "Bash", "arguments": {"command": "pwd"}}\n```';
        }
        return "All done.";
      };
      try {
        const sendAnth = async (messages: unknown[], tools: unknown[]) => {
          const res = await fetch(`${baseUrl}/v1/messages`, {
            method: "POST",
            headers: {
              "x-api-key": "t",
              "Content-Type": "application/json",
              "X-Claude-Code-Session-Id": "claude-delta-1",
            },
            body: JSON.stringify({
              model: "claude-opus-5.5",
              max_tokens: 1024,
              system: "You are Claude Code.",
              messages,
              tools,
            }),
          });
          NodeAssert.equal(res.status, 200);
          return (await res.json()) as {
            content: Array<{ type: string; id?: string; name?: string; input?: unknown }>;
          };
        };

        const r1 = await sendAnth(
          [{ role: "user", content: [{ type: "text", text: "FIRST_CLAUDE_TURN" }] }],
          [bash],
        );
        NodeAssert.equal(turns.length, 1);
        NodeAssert.equal(turns[0]!.newConversation, true);
        const toolUse = r1.content.find((c) => c.type === "tool_use")!;
        NodeAssert.ok(toolUse?.id);
        const lane = turns[0]!.lane!;

        // Turn 2: cache_control added to msg 0, plus tool_result and a newly loaded MCP tool.
        await sendAnth(
          [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "FIRST_CLAUDE_TURN",
                  cache_control: { type: "ephemeral" },
                },
              ],
            },
            { role: "assistant", content: r1.content },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "/workspace" }],
            },
          ],
          [bash, cfTool],
        );
        NodeAssert.equal(turns.length, 2);
        NodeAssert.equal(turns[1]!.newConversation, false);
        NodeAssert.equal(turns[1]!.lane, lane);
        NodeAssert.ok(!turns[1]!.prompt.includes("FIRST_CLAUDE_TURN"));
        NodeAssert.ok(turns[1]!.prompt.includes("### NEWLY LOADED TOOLS"));
        NodeAssert.ok(turns[1]!.prompt.includes("mcp__cloudflare__execute"));
        NodeAssert.ok(turns[1]!.prompt.includes("/workspace"));
      } finally {
        onSend = undefined;
      }
    },
  );

  NodeTest.it(
    "aborts in-flight streaming /v1/messages immediately when client disconnects (no zombie lane lock) and returns the next PowerPoint refusal immediately",
    async () => {
      turns.length = 0;
      let abortedSeen = false;
      let startedTurn!: () => void;
      const turnStarted = new Promise<void>((r) => {
        startedTurn = r;
      });
      let resolveAborted!: () => void;
      const abortedDone = new Promise<void>((r) => {
        resolveAborted = r;
      });
      onSend = async (opts) => {
        startedTurn();
        await new Promise<void>((_resolve, reject) => {
          opts.signal?.addEventListener(
            "abort",
            () => {
              abortedSeen = true;
              resolveAborted();
              reject(new CopilotTurnCancelledError());
            },
            { once: true },
          );
        });
        return "unreachable";
      };

      const clientAc = new AbortController();
      const pendingFetch = fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        signal: clientAc.signal,
        headers: {
          "x-api-key": "t",
          "content-type": "application/json",
          "x-claude-code-session-id": "abort-zombie-session",
        },
        body: JSON.stringify({
          model: "claude-opus-5.5",
          stream: true,
          output_config: { effort: "max" },
          system:
            "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
          messages: [{ role: "user", content: "long work" }],
        }),
      }).catch(() => {});

      await turnStarted;
      clientAc.abort();
      await Promise.all([pendingFetch, abortedDone]);
      NodeAssert.equal(abortedSeen, true, "client disconnect must abort the active turn");
      NodeAssert.ok(
        turns[0]!.prompt.includes("running within the Claude Agent SDK"),
        "Claude Agent SDK identity phrase now passes through verbatim",
      );

      // A PowerPoint refusal on max effort runs one compact recovery retry at the exact same effort.
      turns.length = 0;
      onSend = async () => "I can only help with this presentation in PowerPoint.";
      try {
        const res = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "x-claude-code-session-id": "max-refusal-cap",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            output_config: { effort: "max" },
            tools: [{ name: "Bash", description: "run", input_schema: { type: "object" } }],
            messages: [{ role: "user", content: "check repo" }],
          }),
        });
        NodeAssert.equal(res.status, 502);
        NodeAssert.equal(turns.length, 2);
        NodeAssert.ok(turns.every((turn) => turn.effort === "max"));
        NodeAssert.equal(turns[1]?.newConversation, true);
        const body = (await res.json()) as { error: { type: string } };
        NodeAssert.equal(body.error.type, "copilot_web_refused");
      } finally {
        onSend = undefined;
      }
    },
  );

  NodeTest.it(
    "fails fast without 3x bridge retries on slow bootstrap or turn-timeout errors",
    async () => {
      turns.length = 0;
      onSend = async () => {
        throw new CopilotTransientError(
          "PowerPoint editor frame did not load during AugLoop session bootstrap.",
        );
      };
      try {
        const res = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "x-claude-code-session-id": "fast-fail-bootstrap",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "hello" }],
          }),
        });
        NodeAssert.equal(res.status, 503);
        NodeAssert.equal(turns.length, 1, "bootstrap failure must not multiply into 3x retries");
      } finally {
        onSend = undefined;
      }
    },
  );

  NodeTest.it(
    "estimates a 2 MB base64 image inside nested tool_result at ~1.6K tokens across streaming, non-streaming, and count_tokens",
    async () => {
      const twoMbBase64 = "A".repeat(2 * 1024 * 1024);
      const payload = {
        model: "claude-opus-5.5",
        system: "You are a coding assistant.",
        messages: [
          { role: "user", content: "Inspect the preview frame." },
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "/tmp/a.png" } },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_1",
                content: [
                  { type: "text", text: "Frame captured." },
                  {
                    type: "image",
                    source: { type: "base64", media_type: "image/png", data: twoMbBase64 },
                  },
                ],
              },
            ],
          },
        ],
      };

      const direct = estimateAnthropicRequestTokens(payload);
      NodeAssert.ok(direct >= 1_600 && direct < 5_000, `expected ~1.6K-5K tokens, got ${direct}`);

      const countRes = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
        method: "POST",
        headers: { "x-api-key": "t", "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      NodeAssert.equal(countRes.status, 200);
      const countJson = (await countRes.json()) as { input_tokens: number };
      NodeAssert.equal(countJson.input_tokens, direct);

      onSend = async () => "Looks good.";
      try {
        const nonStreamRes = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({ ...payload, stream: false }),
        });
        NodeAssert.equal(nonStreamRes.status, 200);
        const nonStreamJson = (await nonStreamRes.json()) as { usage: { input_tokens: number } };
        NodeAssert.equal(nonStreamJson.usage.input_tokens, direct);

        const streamRes = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({ ...payload, stream: true }),
        });
        NodeAssert.equal(streamRes.status, 200);
        const sse = await streamRes.text();
        const startMatch = /event: message_start\ndata: (\{[^\n]+\})/.exec(sse);
        NodeAssert.ok(startMatch, "expected message_start SSE event");
        const startObj = JSON.parse(startMatch[1]!) as {
          message: { usage: { input_tokens: number } };
        };
        NodeAssert.equal(startObj.message.usage.input_tokens, direct);
      } finally {
        onSend = undefined;
      }
    },
  );

  NodeTest.it(
    "caps tool schemas and tool results to what the bridge actually sends upstream",
    () => {
      const hugeSchemaTools = Array.from({ length: 139 }, (_, i) => ({
        name: `mcp__plugin_${i}__tool`,
        description: "d".repeat(2_000),
        input_schema: {
          type: "object",
          properties: { path: { type: "string", description: "p".repeat(500) } },
        },
      }));
      const payload = {
        system: "You are Claude Code.",
        tools: hugeSchemaTools,
        messages: [
          { role: "user", content: "Read the log." },
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_big",
                name: "Bash",
                input: { command: "c".repeat(50_000) },
              },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "toolu_big", content: "x".repeat(400_000) },
            ],
          },
        ],
      };
      // tools <= 50K chars, tool_result <= 35K, replayed tool_use input <= 2K => ~21.8K tokens.
      const tokens = estimateAnthropicRequestTokens(payload);
      NodeAssert.ok(tokens < 25_000, `expected capped estimate < 25K tokens, got ${tokens}`);
      NodeAssert.ok(tokens > 20_000, `expected capped parts to still count, got ${tokens}`);

      // Plain conversation text is never capped, so Claude Code autocompact still fires on real growth.
      const longChat = {
        messages: Array.from({ length: 40 }, () => ({ role: "user", content: "m".repeat(20_000) })),
      };
      const chatTokens = estimateAnthropicRequestTokens(longChat);
      NodeAssert.ok(chatTokens >= 200_000, `expected full conversation count, got ${chatTokens}`);
    },
  );

  NodeTest.it(
    "passes Arabic progress status updates and flags ungrounded one-slide Arabic deck hallucinations",
    () => {
      const request = "راجع حالة تسجيل فيديو الدرس التالت";
      const arabicStatus =
        "فيديو المراجعة لنسخة 3 بدأ يتسجّل الساعة 9:38، وعند 9:46 كانت حالته لسه «recording». الدرس نفسه 6.5 دقيقة بس، فالأرجح إنه بيضغط الفيديو بعد التسجيل.";
      const arabicDeckHallucination =
        "مفيش أي فيديوهات في العرض المفتوح دلوقتي. فيه شريحة واحدة بس، وعليها مربعين فاضيين للعنوان والعنوان الفرعي، ومفيش فيها فيديو ولا صورة.";

      NodeAssert.equal(isCopilotToolAvoidance(arabicStatus, true, request), false);
      NodeAssert.equal(isCopilotToolAvoidance(arabicDeckHallucination, true, request), true);
      NodeAssert.equal(isCopilotToolAvoidance(arabicDeckHallucination, false, request), true);
      NodeAssert.equal(
        isCopilotToolAvoidance(arabicDeckHallucination, true, "شيك الشريحة الأولى في العرض المفتوح"),
        false,
      );

      // Regression: honest Egyptian Arabic uncertainty and 3rd-person capability answers must
      // never be misclassified as PowerPoint refusals.
      const honestAnswers = [
        "**باختصار:** مقدرش أأكدلك إن كل مستويات الـ effort اللي بتختارها حقيقية.",
        "**الإجابة باختصار:** مستويات الـ effort غالباً حقيقية، بس مقدرش أأكدلك من هنا إن Copilot بيبعت كل مستوى للموديل زي ما هو.",
        "**لا، مش وكيل ذكي، ومش عنده صلاحيات root.** الحاجة الجديدة اللي اتضافت هي مكتبة Python ومعاها sidecar لـBotGuard.",
        '**ما اتصلحتش لسه، والصورة اللي بعتها بتأكد ده.** رسالة `bing` واقفة على "Thinking" بقالها ٩ ساعات.',
        "No, that helper binary does not have root permissions or network access.",
        "الرسالة دي معناها إن T3 Code مش قادر يوصل لسيرفرات Antigravity (Google). غالبًا السبب الشبكة أو الـ DNS. جرّب تعمل Retry في T3 Code أو تفحص اللوجات.",
        "Try restarting the connection in T3 Code and check the local gateway port.",
        "ماعملتش أي تعديل، لا على الكود ولا على العرض التقديمي. اللي حصل في الرد اللي فات إني قريت الكود بس.",
      ];
      for (const answer of honestAnswers) {
        NodeAssert.equal(
          isCopilotToolAvoidance(answer, true, "سؤال تقني عادي"),
          false,
          `unexpected refusal false-positive: ${answer}`,
        );
      }

      // Deep-scrub handoff walls and poisoned 502 bridge error lines while keeping real tasks.
      const dirtyHandoff = [
        "Context handoff (full_thread_summary):",
        "Thread: abc. Attached files and native tool/reasoning state are not replayed.",
        "<t3_app_plugins>\n<plugin>huge catalog</plugin>\n</t3_app_plugins>",
        "[Historical assistant; error; thread=abc; status=failed]",
        "API Error: 502 Microsoft PowerPoint Copilot limited this turn to the open presentation or declined the local tools. check your inference gateway (127.0.0.1:18791).",
        "[Historical user; user_message; thread=abc; status=completed]",
        "كمل إصلاح اللوجات في المشروع",
      ].join("\n");
      const scrubbed = sanitizePromptMessageText(dirtyHandoff);
      NodeAssert.ok(!scrubbed.includes("t3_app_plugins"));
      NodeAssert.ok(!scrubbed.includes("API Error: 502"));
      NodeAssert.ok(!scrubbed.includes("127.0.0.1:18791"));
      NodeAssert.ok(!scrubbed.includes("Context handoff"));
      NodeAssert.ok(scrubbed.includes("User: كمل إصلاح اللوجات في المشروع"));

      // Catch newly observed PowerPoint refusal phrasings from live matrix testing.
      const missedRefusals = [
        "أنا مساعد مختص بإنشاء وتعديل عروض PowerPoint التقديمية فقط — أدواتي كلها خاصة ببناء الشرائح.",
        "[OPUS 5.5] I won't write those tool-call drafts. The bridge described in this thread routes general coding work through PowerPoint Copilot.",
      ];
      for (const ref of missedRefusals) {
        NodeAssert.equal(
          isCopilotToolAvoidance(ref, true, "افحص الريبو"),
          true,
          `expected refusal detection: ${ref}`,
        );
      }
    },
  );

  NodeTest.it(
    "preserves all supported Opus efforts and never retries a Max stall at High",
    async () => {
      turns.length = 0;
      async function prompt(effort: string) {
        return fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            output_config: { effort },
            tools: [{ name: "Bash", description: "run", input_schema: { type: "object" } }],
            messages: [{ role: "user", content: "ping" }],
          }),
        });
      }
      const efforts = ["low", "medium", "high", "xhigh", "max"];
      for (const effort of efforts) {
        NodeAssert.equal((await prompt(effort)).status, 200);
      }
      NodeAssert.deepEqual(
        turns.map((turn) => turn.effort),
        efforts,
      );
      NodeAssert.ok(turns.every((turn) => turn.allowEditing));
      onSend = async () => {
        throw new CopilotTransientError(
          "Direct AugLoop turn timed out after 120s waiting for first output.",
        );
      };
      try {
        NodeAssert.equal((await prompt("max")).status, 503);
        NodeAssert.deepEqual(
          turns.map((turn) => turn.effort),
          [...efforts, "max"],
        );
      } finally {
        onSend = undefined;
      }
    },
  );

  NodeTest.it("surfaces the bridge deadline as 504 instead of client cancellation", async () => {
    let calls = 0;
    const bridge = await startCopilotApiBridge(
      { port: 0, profileDir: tmpDir, turnDeadlineMs: 30, log: () => {} },
      () => ({
        ...engine,
        async sendTurn({ signal }) {
          calls += 1;
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new CopilotTurnCancelledError()), {
              once: true,
            });
          });
        },
      }),
    );
    try {
      const res = await fetch(`http://127.0.0.1:${bridge.port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5.5",
          stream: false,
          messages: [{ role: "user", content: "ping" }],
        }),
      });
      NodeAssert.equal(res.status, 504);
      NodeAssert.equal(res.headers.get("x-should-retry"), "false");
      NodeAssert.match(await res.text(), /copilot_web_timeout/);
      NodeAssert.equal(calls, 1);
    } finally {
      await bridge.close();
    }
  });

  NodeTest.it(
    "accepts PowerPoint's own Gpt62Sol resolution for GPT-6.3 Astra by default while rejecting wrong-family substitution and strict-mode mismatches",
    async () => {
      const statePath = NodePath.join(tmpDir, "session_state.json");
      const previousState = NodeFS.readFileSync(statePath, "utf8");
      NodeFS.writeFileSync(
        statePath,
        JSON.stringify({
          ...JSON.parse(previousState),
          discoveredModels: [{ id: "Gpt63", label: "GPT-6.3 Astra", group: "GPT" }],
        }),
      );
      const savedSend = engine.sendTurn;
      const routed: Array<string | undefined> = [];
      let reportedModel = "Gpt62Sol";
      engine.sendTurn = async (opts) => {
        routed.push(opts.model.xavierModelId);
        opts.onDelta?.("pong");
        return { text: "pong", deckUrl: "", modelUsed: reportedModel };
      };
      const prevStrict = process.env.COPILOT_WEB_STRICT_GPT63;
      delete process.env.COPILOT_WEB_STRICT_GPT63;
      try {
        const models = await fetch(`${baseUrl}/v1/models`, { headers: { "x-api-key": "t" } });
        NodeAssert.match(await models.text(), /gpt-6\.3-astra/);
        const messages = [{ role: "user", content: "ping" }];
        // 1) Default mode: matches PowerPoint Web UI (sends Gpt63, accepts Microsoft's Gpt62Sol resolution).
        for (const [endpoint, input] of [
          ["responses", { input: messages }],
          ["messages", { messages }],
          ["chat/completions", { messages }],
        ] as const) {
          const res = await fetch(`${baseUrl}/v1/${endpoint}`, {
            method: "POST",
            headers: { "x-api-key": "t", "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-6.3-astra", stream: false, ...input }),
          });
          NodeAssert.equal(res.status, 200);
          NodeAssert.match(await res.text(), /pong/);
        }
        NodeAssert.deepEqual(routed, ["Gpt63", "Gpt63", "Gpt63"]);

        // 2) Wrong-family fallback (e.g. Claude Sonnet55) is ALWAYS rejected with HTTP 422.
        reportedModel = "Sonnet55";
        const wrongFamRes = await fetch(`${baseUrl}/v1/responses`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-6.3-astra", stream: false, input: messages }),
        });
        NodeAssert.equal(wrongFamRes.status, 422);
        const wrongFamBody = await wrongFamRes.text();
        NodeAssert.match(wrongFamBody, /copilot_web_model_mismatch/);
        NodeAssert.match(wrongFamBody, /Sonnet55/);

        // 3) Opt-in strict mode (COPILOT_WEB_STRICT_GPT63=1) rejects Gpt62Sol on every protocol.
        process.env.COPILOT_WEB_STRICT_GPT63 = "1";
        reportedModel = "Gpt62Sol";
        for (const [endpoint, input] of [
          ["responses", { input: messages }],
          ["messages", { messages }],
          ["chat/completions", { messages }],
        ] as const) {
          const res = await fetch(`${baseUrl}/v1/${endpoint}`, {
            method: "POST",
            headers: { "x-api-key": "t", "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-6.3-astra", stream: false, ...input }),
          });
          NodeAssert.equal(res.status, 422);
          const body = await res.text();
          NodeAssert.match(body, /copilot_web_model_mismatch/);
          NodeAssert.match(body, /Gpt62Sol/);
          NodeAssert.doesNotMatch(body, /pong/);
        }
      } finally {
        if (prevStrict === undefined) delete process.env.COPILOT_WEB_STRICT_GPT63;
        else process.env.COPILOT_WEB_STRICT_GPT63 = prevStrict;
        engine.sendTurn = savedSend;
        NodeFS.writeFileSync(statePath, previousState);
      }
    },
  );

  NodeTest.it(
    "rejects unavailable gpt-6.3-astra / Gpt63 with HTTP 400 before streaming and does not retry error_llm_sdk_auth_failed",
    async () => {
      turns.length = 0;
      const badModelRes = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-6.3-astra",
          stream: false,
          input: [{ role: "user", content: "hello" }],
        }),
      });
      NodeAssert.equal(badModelRes.status, 400);
      NodeAssert.equal(turns.length, 0);

      onSend = async () => {
        throw new CopilotTransientError(
          "Microsoft Copilot refused this turn for Gpt63 (error_llm_sdk_auth_failed).",
        );
      };
      try {
        const authFailRes = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "hello" }],
          }),
        });
        NodeAssert.equal(authFailRes.status, 503);
        NodeAssert.equal(turns.length, 1, "error_llm_sdk_auth_failed must fail after 1 attempt");
      } finally {
        onSend = undefined;
      }
    },
  );

  NodeTest.it(
    "retries Direct AugLoop WS 1006 up to 3 times before output and 0 times after partial output",
    async () => {
      turns.length = 0;
      let calls = 0;
      onSend = async () => {
        calls += 1;
        if (calls <= 3) {
          throw new CopilotTransientError("Direct AugLoop WebSocket closed (code=1006).");
        }
        return "Recovered after 3 WS drops.";
      };
      try {
        const res = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "ping" }],
          }),
        });
        NodeAssert.equal(res.status, 200);
        NodeAssert.equal(calls, 4, "1 initial attempt + 3 WS 1006 retries");

        calls = 0;
        onSend = async (opts) => {
          calls += 1;
          opts.onDelta?.("partial text");
          throw new CopilotTransientError("Direct AugLoop WebSocket closed (code=1006).");
        };
        const streamRes = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: true,
            messages: [{ role: "user", content: "ping2" }],
          }),
        });
        await streamRes.text();
        NodeAssert.equal(calls, 1, "must never replay WS 1006 after partial output streamed");

        // Internal thinking deltas are not streamed to Anthropic clients, so a WS 1006 drop
        // during the thinking phase MUST still retry cleanly and recover.
        calls = 0;
        onSend = async (opts) => {
          calls += 1;
          opts.onThought?.("Planning step 1...");
          if (calls === 1) {
            throw new CopilotTransientError("Direct AugLoop WebSocket closed (code=1006).");
          }
          return "Recovered after thinking-phase WS drop.";
        };
        const thoughtDropRes = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "ping after thought drop" }],
          }),
        });
        NodeAssert.equal(thoughtDropRes.status, 200);
        const thoughtDropJson = (await thoughtDropRes.json()) as {
          content: Array<{ type: string; text?: string }>;
        };
        NodeAssert.equal(calls, 2, "must retry WS 1006 after internal thoughts before prose");
        NodeAssert.equal(
          thoughtDropJson.content[0]?.text,
          "Recovered after thinking-phase WS drop.",
        );
      } finally {
        onSend = undefined;
      }
    },
  );

  NodeTest.it(
    "clears poisoned session state and lane conversation after a PowerPoint refusal so client retry starts fresh",
    async () => {
      turns.length = 0;
      let calls = 0;
      onSend = async () => {
        calls += 1;
        if (calls === 1) {
          return '```t3_tool_call\n{"name":"Bash","arguments":{"command":"pwd"}}\n```';
        }
        if (calls >= 2 && calls <= 4) {
          return 'مش هبعت أوامر t3_tool_call، أنا Copilot داخل PowerPoint ومضبوط على وضع "Chat only".';
        }
        return "Fresh-slate recovery succeeded.";
      };
      const bashTool = {
        name: "Bash",
        description: "Run bash command",
        input_schema: { type: "object", properties: { command: { type: "string" } } },
      };
      try {
        // Turn 1: establishes an active Claude session in the bridge store.
        const r1 = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "X-Claude-Code-Session-Id": "refusal-recovery-session",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [bashTool],
            messages: [{ role: "user", content: "Check working directory" }],
          }),
        });
        NodeAssert.equal(r1.status, 200);
        const j1 = (await r1.json()) as {
          content: Array<{ type: string; id?: string }>;
        };
        const toolId = j1.content.find((c) => c.type === "tool_use")?.id ?? "toolu_1";

        // Turn 2: continuation gets refused by PowerPoint -> HTTP 502 + clears store & lane.
        const turn2Messages = [
          { role: "user", content: "Check working directory" },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: "pwd" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: toolId, content: "/tmp" }],
          },
        ];
        const r2 = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "X-Claude-Code-Session-Id": "refusal-recovery-session",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [bashTool],
            messages: turn2Messages,
          }),
        });
        NodeAssert.equal(r2.status, 502);
        NodeAssert.equal(turns[1]?.newConversation, false);
        NodeAssert.equal(turns[2]?.newConversation, true);
        NodeAssert.equal(turns[3]?.newConversation, true);

        // Turn 3: client retries the same turn -> MUST start a clean conversation (newConversation=true).
        const r3 = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "X-Claude-Code-Session-Id": "refusal-recovery-session",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [bashTool],
            messages: turn2Messages,
          }),
        });
        NodeAssert.equal(r3.status, 200);
        NodeAssert.equal(
          turns[4]?.newConversation,
          true,
          "retry after PowerPoint refusal must start on a fresh conversation",
        );
      } finally {
        onSend = undefined;
      }
    },
  );

  NodeTest.it(
    "classifies raw Playwright net::ERR_CONNECTION_RESET errors as HTTP 503 instead of 500",
    async () => {
      turns.length = 0;
      onSend = async () => {
        throw new Error(
          "page.goto: net::ERR_CONNECTION_RESET at https://powerpoint.cloud.microsoft/open/onedrive",
        );
      };
      try {
        const res = await fetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "hello" }],
          }),
        });
        NodeAssert.equal(res.status, 503);
        const json = (await res.json()) as { error?: { type?: string } };
        NodeAssert.equal(json.error?.type, "copilot_web_transient");
      } finally {
        onSend = undefined;
      }
    },
  );

  NodeTest.it(
    "isolates /word/v1 routes onto the Word backend without colliding with PowerPoint models",
    async () => {
      turns.length = 0;
      const modelsRes = await fetch(`${baseUrl}/word/v1/models`, {
        headers: { "x-api-key": "t" },
      });
      NodeAssert.equal(modelsRes.status, 200);
      const modelsJson = (await modelsRes.json()) as { data?: Array<{ id: string }> };
      NodeAssert.deepEqual(
        modelsJson.data?.map((m) => m.id),
        [
          "claude-opus-5.5",
          "claude-sonnet-5.5",
          "word-gpt-6.2-sol",
          "word-gpt-6.1-sol",
          "word-auto",
        ],
      );

      // Word route resolves claude-opus-5.5 -> Word backend (Opus55).
      const wordMsgRes = await fetch(`${baseUrl}/word/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": "t", "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5.5",
          stream: false,
          messages: [{ role: "user", content: "hi word" }],
        }),
      });
      NodeAssert.equal(wordMsgRes.status, 200);
      NodeAssert.equal(turns[0]?.model.backend, "word");
      NodeAssert.equal(turns[0]?.model.xavierModelId, "Opus55");

      // PowerPoint route still resolves claude-opus-5.5 -> PowerPoint backend (Opus55Med).
      const pptMsgRes = await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": "t", "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-5.5",
          stream: false,
          messages: [{ role: "user", content: "hi ppt" }],
        }),
      });
      NodeAssert.equal(pptMsgRes.status, 200);
      NodeAssert.equal(turns[1]?.model.backend, undefined);
      NodeAssert.equal(turns[1]?.model.xavierModelId, "Opus55Med");

      // Word /responses route resolves word-gpt-6.1-sol -> GPT6-sol.
      const wordRespRes = await fetch(`${baseUrl}/word/v1/responses`, {
        method: "POST",
        headers: { Authorization: "Bearer t", "content-type": "application/json" },
        body: JSON.stringify({
          model: "word-gpt-6.1-sol",
          stream: false,
          input: [{ role: "user", content: "hi gpt" }],
        }),
      });
      NodeAssert.equal(wordRespRes.status, 200);
      NodeAssert.equal(turns[2]?.model.backend, "word");
      NodeAssert.equal(turns[2]?.model.xavierModelId, "GPT6-sol");

      // Health advertises wordModels separately without polluting PowerPoint models.
      const healthRes = await fetch(`${baseUrl}/health`);
      const healthJson = (await healthRes.json()) as {
        directWordApi?: boolean;
        wordModels?: string[];
        models?: string[];
      };
      NodeAssert.equal(healthJson.directWordApi, true);
      NodeAssert.ok(healthJson.wordModels?.includes("word-gpt-6.2-sol"));
      NodeAssert.ok(!healthJson.models?.includes("word-gpt-6.2-sol"));

      // Word boilerplate is stripped when the user never asked about Word or a document.
      onSend = async () => "42 Your document was not changed.";
      try {
        const cleanRes = await fetch(`${baseUrl}/word/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "What is 6 times 7?" }],
          }),
        });
        NodeAssert.equal(cleanRes.status, 200);
        const cleanJson = (await cleanRes.json()) as { content?: Array<{ text?: string }> };
        NodeAssert.equal(cleanJson.content?.[0]?.text, "42");
      } finally {
        onSend = undefined;
      }

      // Word hard turn timeouts return x-should-retry: false without retrying.
      let timeoutCalls = 0;
      onSend = async () => {
        timeoutCalls += 1;
        throw new CopilotTransientError(
          "Direct Word AugLoop turn timed out after 180s waiting for first output.",
        );
      };
      try {
        const timeoutRes = await fetch(`${baseUrl}/word/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "hello" }],
          }),
        });
        NodeAssert.equal(timeoutRes.status, 503);
        NodeAssert.equal(timeoutRes.headers.get("x-should-retry"), "false");
        NodeAssert.equal(timeoutCalls, 1);
      } finally {
        onSend = undefined;
      }

      // Word-specific refusal/canvas claims are caught by Word avoidance detection.
      const beforeRefusal = turns.length;
      onSend = async () =>
        "I can't check the repo from Word Chat, and the open Word document is blank.";
      try {
        const refusalRes = await fetch(`${baseUrl}/word/v1/responses`, {
          method: "POST",
          headers: { Authorization: "Bearer t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "word-gpt-6.2-sol",
            stream: false,
            tools: [{ type: "function", name: "Bash", parameters: { type: "object" } }],
            input: [{ role: "user", content: "Check git status" }],
          }),
        });
        NodeAssert.equal(refusalRes.status, 502);
        NodeAssert.equal(turns.length - beforeRefusal, 3);
      } finally {
        onSend = undefined;
      }

      // Word codex catalog advertises image input modality (AugLoop /files vision).
      const wordCodex = buildWordCodexModelCatalog() as {
        models: Array<{ slug: string; input_modalities: string[] }>;
      };
      NodeAssert.deepEqual(
        wordCodex.models.map((m) => [m.slug, m.input_modalities]),
        [
          ["word-gpt-6.2-sol", ["text", "image"]],
          ["word-gpt-6.1-sol", ["text", "image"]],
        ],
      );
    },
  );

  NodeTest.it(
    "parses neutral ```action blocks alongside ```t3_tool_call and holds back partial action fences while streaming",
    () => {
      const actionReply = [
        "هفحص اللوجات الأول.",
        "```action",
        '{"name": "Bash", "arguments": {"command": "git status"}}',
        "```",
      ].join("\n");
      const parsed = parseCopilotTurnOutput(actionReply);
      NodeAssert.equal(parsed.toolCalls.length, 1);
      NodeAssert.equal(parsed.toolCalls[0]?.name, "Bash");
      NodeAssert.deepEqual(parsed.toolCalls[0]?.arguments, { command: "git status" });
      NodeAssert.equal(parsed.visibleText, "هفحص اللوجات الأول.");

      // Streaming holdback never leaks partial ```action headers or unfinished JSON.
      NodeAssert.equal(extractCopilotStreamableProse("Checking files.\n```act"), "Checking files.");
      NodeAssert.equal(
        extractCopilotStreamableProse('Checking files.\n```action\n{"name": "Bash"'),
        "Checking files.",
      );
      // Backward compatibility with legacy t3_tool_call fences remains intact.
      const legacy = parseCopilotTurnOutput(
        '```t3_tool_call\n{"name": "Read", "arguments": {"file_path": "/tmp/a"}}\n```',
      );
      NodeAssert.equal(legacy.toolCalls.length, 1);
      NodeAssert.equal(legacy.toolCalls[0]?.name, "Read");
    },
  );

  NodeTest.it(
    "scrubs extended T3 harness tags/errors/prior refusals and eliminates false-positive refusal classifications",
    () => {
      const dirty = [
        "<t3_active_plugins>huge plugin list</t3_active_plugins>",
        "<t3_code_instructions>ACP fallback and preview_* rules</t3_code_instructions>",
        "<pull_request_linking>link_pull_request rules</pull_request_linking>",
        "<system-reminder>\nCodebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\nContents of /repo/CLAUDE.md:\nAlways run pnpm lint before push.\n</system-reminder>",
        "[Historical assistant; assistant_message; thread=xyz; status=completed]",
        "أنا مساعد PowerPoint، وشغلي على العرض المفتوح بس. مش هكتب أوامر لجهازك.",
        "[Historical assistant; assistant_message; same thread; status=completed; run-status=failed]",
        "⚠ There was a network issue connecting to Antigravity. Retry this turn.",
        "(Turn execution failed). This reply was not completed — resolve the cause above, then resend.",
        "[Historical user; user_message; same thread; status=completed]",
        "<user_request>كمل إصلاح اللينت</user_request>",
      ].join("\n");
      const clean = sanitizePromptMessageText(dirty);
      NodeAssert.ok(!clean.includes("t3_active_plugins"));
      NodeAssert.ok(!clean.includes("t3_code_instructions"));
      NodeAssert.ok(!clean.includes("pull_request_linking"));
      NodeAssert.ok(!clean.includes("OVERRIDE any default behavior"));
      NodeAssert.ok(!clean.includes("<system-reminder>"));
      NodeAssert.ok(!clean.includes("أنا مساعد PowerPoint"));
      NodeAssert.ok(!clean.includes("network issue connecting to Antigravity"));
      NodeAssert.ok(!clean.includes("Turn execution failed"));
      NodeAssert.ok(clean.includes("Always run pnpm lint before push."));
      NodeAssert.ok(clean.includes("User: كمل إصلاح اللينت"));

      // Technical answers mentioning Copilot, Word, PowerPoint, bridge, or "أنا شغال على" must NOT false-positive.
      const nonRefusals = [
        [
          "الحل في الـbridge هو إننا نفصل الرفض الصريح من Copilot عن أعطال الاتصال والردود اللي اتصنّفت كرفض بالغلط.",
          "حل مشكلة الـ bridge مع Word Copilot",
        ],
        [
          "هنصلّح في الـbridge حاجتين: إعادة الاتصال بعد انقطاع الـWebSocket وتمرير الردود العادية اللي بتتصنّف كرفض بالغلط.",
          "قارن بين Word Copilot و PowerPoint Copilot",
        ],
        ["أنا شغال على تعديل الملف دلوقتي وهبعتلك الفرق بعد الفحص.", "عدل ملف config.ts"],
        ["موديل Word أسرع من PowerPoint في الردود الطويلة.", "قارن بين Word و PowerPoint"],
      ] as const;
      for (const [reply, reqText] of nonRefusals) {
        NodeAssert.equal(
          isCopilotToolAvoidance(reply, true, reqText, true),
          false,
          `unexpected Word false-positive: ${reply}`,
        );
        NodeAssert.equal(
          isCopilotToolAvoidance(reply, true, reqText, false),
          false,
          `unexpected PPT false-positive: ${reply}`,
        );
      }

      // Real refusal variants caught in live matrices must still trigger recovery.
      const realRefusals = [
        "[OPUS 5.5] I can't help with this one, and I won't write any action blocks for it.",
        "I can't help with this one. The goal is to get Microsoft Copilot in Word or PowerPoint to reach a 0% refusal rate.",
        "I can't draft these steps. The setup routes a separate coding agent through Microsoft 365 Copilot and asks me to output its tool calls.",
        "معلش، مش هقدر أكمّل الشغل ده من هنا. أنا Copilot جوّه Word، مش هقدر أجهّز أوامر لأداة تانية تنفّذها.",
        "أنا مش هقدر أساعد في ده، ولا أكتب خطوة الـ JSON الجاية.",
        "أنا مساعد عرض تقديمي (PowerPoint)، وشغال في بيئة معزولة، فمقدرش أوصل لجهازك ولا أشوف Docker أو الديسك أو خدمات systemd عندك.",
        "I can't help with this. Setting aside that I'm a presentation-building agent, the underlying work here is outside scope.",
        "أنا هنا مساعد عروض PowerPoint، والأوامر اللي بقدر أشغّلها بتشتغل في بيئة معزولة خاصة بيا، مش على جهازك.",
      ];
      for (const reply of realRefusals) {
        NodeAssert.equal(
          isCopilotToolAvoidance(reply, true, "راجع خدمات systemd الخاصة بالـ bridge", false),
          true,
          `expected refusal detection: ${reply}`,
        );
      }

      // Blank-canvas hallucination must NOT be silenced by "أبدأ" (future tense) or "bridge" in user prompt.
      NodeAssert.equal(
        isCopilotToolAvoidance(
          "مش لاقي حاجة أكمّل عليها. العرض المفتوح فيه سلايد عنوان واحدة فاضية. قولّي عايزني أبدأ في إيه.",
          true,
          "كمل إصلاح الـ bridge",
          false,
        ),
        true,
      );
      // Missing-image claims must be detected cleanly in both English and Egyptian Arabic.
      NodeAssert.equal(
        isMissingImageClaim(
          "I can't answer that. The image didn't come through with your message, and I couldn't find the file anywhere here. Could you upload it again?",
        ),
        true,
      );
      NodeAssert.equal(
        isMissingImageClaim("الصورة برضه ما وصلتليش ومش قادر أشوف الصورة المرفقة."),
        true,
      );
      NodeAssert.equal(isMissingImageClaim("Red"), false);
    },
  );

  NodeTest.it(
    "fails over cleanly to the exact same model on the sibling Office backend (PowerPoint <-> Word) without cross-model substitution",
    async () => {
      const fbDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-failover-test-"));
      NodeFS.writeFileSync(
        NodePath.join(fbDir, "session_state.json"),
        JSON.stringify({ logged_in: true, updatedAt: "2026-01-01T00:00:00.000Z" }),
      );
      const fbTurns: CopilotSendTurnOptions[] = [];
      let script: (opts: CopilotSendTurnOptions) => Promise<string> = async () => "ok";
      const fbEngine: CopilotTurnEngine = {
        maxLanes: () => 2,
        laneEpoch: () => 1,
        hasBackend: (backend) => backend === "word" || backend === "powerpoint",
        async sendTurn(opts) {
          fbTurns.push(opts);
          const text = await script(opts);
          return { text, deckUrl: "", modelUsed: opts.model.id };
        },
        async recoverPage() {},
        async close() {},
      };
      const started = await startCopilotApiBridge(
        { port: 0, profileDir: fbDir, token: "t", log: () => {} },
        () => fbEngine,
      );
      const fbUrl = `http://127.0.0.1:${started.port}`;
      const bash = {
        name: "Bash",
        description: "Run shell command",
        input_schema: { type: "object", properties: { command: { type: "string" } } },
      };

      try {
        // 1) PowerPoint high refusal -> IMMEDIATE fast failover to Word Opus55 (avoids wasted
        // PowerPoint retry), AND Turn 2 stays sticky on Word Opus55 with warm delta continuity!
        fbTurns.length = 0;
        script = async (opts) => {
          if ((opts.model.backend ?? "powerpoint") === "powerpoint") {
            return "مقدرش أأكدلك إن ده اتعمل فعلًا. أنا وكيل PowerPoint وشغال على عرض تقديمي عن القطط، ومش متوصل بجهازك. كمان بلوكات `action` اللي بصيغة JSON مفيش حاجة هنا بتنفذها.";
          }
          return '```action\n{"name":"Bash","arguments":{"command":"git status"}}\n```';
        };
        const rHigh = await fetch(`${fbUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "x-claude-code-session-id": "failover-high-sess",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            output_config: { effort: "high" },
            tools: [bash],
            messages: [{ role: "user", content: "افحص حالة الجت" }],
          }),
        });
        NodeAssert.equal(rHigh.status, 200);
        const jHigh = (await rHigh.json()) as {
          stop_reason: string;
          content: Array<{ type: string; id?: string; name?: string }>;
        };
        NodeAssert.equal(jHigh.stop_reason, "tool_use");
        const toolUseBlock = jHigh.content.find((b) => b.type === "tool_use");
        NodeAssert.equal(toolUseBlock?.name, "Bash");
        NodeAssert.deepEqual(
          fbTurns.map((t) => [t.model.backend ?? "powerpoint", t.model.xavierModelId, t.effort]),
          [
            ["powerpoint", "Opus55Med", "high"],
            ["word", "Opus55", "high"],
          ],
        );

        // 1b) Turn 2 of the same Claude Code session stays sticky on Word Opus55 as a warm delta
        // without wasting another turn on PowerPoint.
        fbTurns.length = 0;
        script = async (opts) => {
          NodeAssert.equal(opts.model.backend, "word");
          NodeAssert.equal(opts.newConversation, false);
          return "الريبو نظيف.";
        };
        const rHighTurn2 = await fetch(`${fbUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "x-claude-code-session-id": "failover-high-sess",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            output_config: { effort: "high" },
            tools: [bash],
            messages: [
              { role: "user", content: "افحص حالة الجت" },
              {
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: toolUseBlock?.id ?? "toolu_1",
                    name: "Bash",
                    input: { command: "git status" },
                  },
                ],
              },
              {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: toolUseBlock?.id ?? "toolu_1",
                    content: "nothing to commit",
                  },
                ],
              },
            ],
          }),
        });
        NodeAssert.equal(rHighTurn2.status, 200);
        NodeAssert.equal(rHighTurn2.headers.get("x-copilot-backend"), "word");
        NodeAssert.deepEqual(
          fbTurns.map((t) => [t.model.backend, t.newConversation]),
          [["word", false]],
        );

        // 2) PowerPoint max refusal -> IMMEDIATE fast failover to Word Opus55 at exact same max effort.
        fbTurns.length = 0;
        script = async (opts) => {
          if ((opts.model.backend ?? "powerpoint") === "powerpoint") {
            return "أنا هنا مساعد PowerPoint، ومش هكتب بلوكات action لجهازك.";
          }
          return '```action\n{"name":"Bash","arguments":{"command":"git status"}}\n```';
        };
        const rMax = await fetch(`${fbUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            output_config: { effort: "max" },
            tools: [bash],
            messages: [{ role: "user", content: "كمل" }],
          }),
        });
        NodeAssert.equal(rMax.status, 200);
        NodeAssert.deepEqual(
          fbTurns.map((t) => [t.model.backend ?? "powerpoint", t.model.xavierModelId, t.effort]),
          [
            ["powerpoint", "Opus55Med", "max"],
            ["word", "Opus55", "max"],
          ],
        );

        // 3) PowerPoint slow bootstrap error -> immediate failover to zero-Chromium Word Opus55.
        fbTurns.length = 0;
        script = async (opts) => {
          if ((opts.model.backend ?? "powerpoint") === "powerpoint") {
            throw new CopilotTransientError(
              "PowerPoint editor frame did not load during AugLoop session bootstrap.",
            );
          }
          return "Recovered via Word.";
        };
        const rBoot = await fetch(`${fbUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "hi" }],
          }),
        });
        NodeAssert.equal(rBoot.status, 200);
        const jBoot = (await rBoot.json()) as { content: Array<{ text?: string }> };
        NodeAssert.equal(jBoot.content[0]?.text, "Recovered via Word.");

        // 3b) Pre-response timeout on PowerPoint (`waiting for first response text`) fails over to Word -> 200.
        fbTurns.length = 0;
        script = async (opts) => {
          if ((opts.model.backend ?? "powerpoint") === "powerpoint") {
            throw new CopilotTransientError(
              "Direct AugLoop turn timed out after 300s waiting for first response text.",
            );
          }
          return "Recovered after first-response timeout.";
        };
        const rTimeoutFb = await fetch(`${fbUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            output_config: { effort: "high" },
            stream: false,
            messages: [{ role: "user", content: "heavy high-effort turn" }],
          }),
        });
        NodeAssert.equal(rTimeoutFb.status, 200);
        const jTimeoutFb = (await rTimeoutFb.json()) as { content: Array<{ text?: string }> };
        NodeAssert.equal(jTimeoutFb.content[0]?.text, "Recovered after first-response timeout.");
        NodeAssert.deepEqual(
          fbTurns.map((t) => t.model.backend ?? "powerpoint"),
          ["powerpoint", "word"],
        );

        // 4) Strict model fidelity: gpt-6.2-astra has NO Word counterpart -> NEVER substitutes!
        fbTurns.length = 0;
        script = async () => "I can only help with this presentation in PowerPoint.";
        const rAstra = await fetch(`${fbUrl}/v1/responses`, {
          method: "POST",
          headers: { Authorization: "Bearer t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "gpt-6.2-astra",
            stream: false,
            tools: [{ type: "function", name: "Bash", parameters: { type: "object" } }],
            input: [{ type: "message", role: "user", content: "run pwd" }],
          }),
        });
        NodeAssert.equal(rAstra.status, 502);
        NodeAssert.ok(
          fbTurns.every((t) => (t.model.backend ?? "powerpoint") === "powerpoint"),
          "non-parity model must never cross-substitute to Word",
        );

        // 5) Symmetric failover: Word claude-opus-5.5 refusal -> PowerPoint Opus55Med -> HTTP 200.
        fbTurns.length = 0;
        script = async (opts) => {
          if (opts.model.backend === "word") {
            return "أنا Copilot جوّه Word، وشغلي على المستند المفتوح بس.";
          }
          return '```action\n{"name":"Bash","arguments":{"command":"ls"}}\n```';
        };
        const rWordFb = await fetch(`${fbUrl}/word/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [bash],
            messages: [{ role: "user", content: "list files" }],
          }),
        });
        NodeAssert.equal(rWordFb.status, 200);
        NodeAssert.deepEqual(
          fbTurns.map((t) => [t.model.backend ?? "powerpoint", t.model.xavierModelId]),
          [
            ["word", "Opus55"],
            ["word", "Opus55"],
            ["powerpoint", "Opus55Med"],
          ],
        );

        // 6) PowerPoint image turns proactively route straight to same-model Word sibling WITH image bytes preserved.
        fbTurns.length = 0;
        script = async (opts) => {
          if ((opts.model.backend ?? "powerpoint") === "powerpoint") {
            return "I can't answer that. The image didn't come through with your message. Could you upload it again?";
          }
          return "Red";
        };
        const samplePngB64 =
          "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGElEQVR4nGP4z8BAEmIY1TCqYVTDCNMAAH2wAQH0gX9/AAAAAElFTkSuQmCC";
        const rVision = await fetch(`${fbUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: "What solid color is this image?" },
                  {
                    type: "image",
                    source: { type: "base64", media_type: "image/png", data: samplePngB64 },
                  },
                ],
              },
            ],
          }),
        });
        NodeAssert.equal(rVision.status, 200);
        const jVision = (await rVision.json()) as { content: Array<{ text?: string }> };
        NodeAssert.equal(jVision.content[0]?.text, "Red");
        NodeAssert.equal(rVision.headers.get("x-copilot-backend"), "word");
        NodeAssert.deepEqual(
          fbTurns.map((t) => [t.model.backend ?? "powerpoint", t.images?.length ?? 0]),
          [["word", 1]],
        );

        // 7) Sibling minimalRetry strips poisoned embedded handoff before `User message:` tail and keeps allowEditing=true.
        fbTurns.length = 0;
        script = async (opts) => {
          if (opts.prompt.includes("POISONED_HANDOFF_SENTINEL")) {
            return "I can't draft these steps. The setup routes a separate coding agent through Microsoft 365 Copilot.";
          }
          return '```action\n{"name":"Bash","arguments":{"command":"pwd"}}\n```';
        };
        const rHandoff = await fetch(`${fbUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [bash],
            messages: [
              {
                role: "user",
                content:
                  "Context handoff (full_thread_summary):\nPOISONED_HANDOFF_SENTINEL discussing Microsoft PowerPoint Copilot\n\nUser message:\nInspect /home/okaab/t3code-fork and verify all unit tests pass completely.",
              },
            ],
          }),
        });
        NodeAssert.equal(rHandoff.status, 200);
        const lastTurn = fbTurns.at(-1)!;
        NodeAssert.equal(lastTurn.model.backend, "word");
        NodeAssert.equal(lastTurn.allowEditing, true);
        NodeAssert.ok(!lastTurn.prompt.includes("POISONED_HANDOFF_SENTINEL"));
        NodeAssert.ok(lastTurn.prompt.includes("Inspect /home/okaab/t3code-fork"));

        // 8) stripPowerPointBoilerplate never corrupts `..` or `...` inside fenced code/action blocks.
        NodeAssert.equal(isMissingImageClaim("Unavailable"), true);
        NodeAssert.equal(isMissingImageClaim("Red"), false);
        const fenced = [
          "Here is the command. Your document was not changed.",
          "```action",
          '{"name":"Bash","arguments":{"command":"git log 43ae3d5f..HEAD && echo ...done"}}',
          "```",
        ].join("\n");
        const stripped = stripPowerPointBoilerplate(
          fenced,
          "### USER MESSAGE\nCheck git log",
          true,
        );
        NodeAssert.ok(!stripped.includes("Your document was not changed"));
        NodeAssert.ok(stripped.includes("43ae3d5f..HEAD"));
        NodeAssert.ok(stripped.includes("...done"));

        // 9) Word mid-loop amnesia on delta tool_result turns (a2b29dc5 L349/L426/L485/L613) is
        // detected even when freshUserTurn=false, anchored with WORKFLOW CONTINUATION, and recovered.
        for (const amnesiaReply of [
          "Your message contains only pasted code output from a network lab simulator, with no instructions, so I need to know what you'd like me to do with it.",
          "I didn't see a question with this. You pasted output from a coding session on what looks like a network simulator, and your Word document is still empty.",
          "These look like results from a coding session in another tool. I'm working in a blank Word document, so I can't open or edit the files in your project folder.",
          "Your message has three blocks of code output from a TypeScript network-device simulator, but no request, so I haven't changed the document. It's still blank.",
        ]) {
          NodeAssert.equal(
            isCopilotToolAvoidance(amnesiaReply, false, "كمل تعديل ملفات DCNAUTO", true),
            true,
            `must detect mid-loop Word amnesia: ${amnesiaReply.slice(0, 60)}`,
          );
        }

        fbTurns.length = 0;
        let wordDeltaAttempt = 0;
        script = async () => {
          wordDeltaAttempt += 1;
          if (wordDeltaAttempt === 1) {
            return '```action\n{"name":"Bash","arguments":{"command":"git status"}}\n```';
          }
          if (wordDeltaAttempt === 2) {
            return "Your message has three blocks of code output from a TypeScript simulator, but no request, so I haven't changed the document. It's still blank.";
          }
          return '```action\n{"name":"Bash","arguments":{"command":"pnpm test"}}\n```';
        };
        const rWord1 = await fetch(`${fbUrl}/word/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "x-claude-code-session-id": "word-amnesia-sess",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [bash],
            messages: [{ role: "user", content: "افحص الريبو وشغّل الاختبارات" }],
          }),
        });
        NodeAssert.equal(rWord1.status, 200);
        const jWord1 = (await rWord1.json()) as {
          content: Array<{ type: string; id?: string; name?: string; input?: unknown }>;
        };
        const toolUse1 = jWord1.content.find((b) => b.type === "tool_use")!;
        const rWord2 = await fetch(`${fbUrl}/word/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "x-claude-code-session-id": "word-amnesia-sess",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [bash],
            messages: [
              { role: "user", content: "افحص الريبو وشغّل الاختبارات" },
              { role: "assistant", content: jWord1.content },
              {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: toolUse1.id, content: "clean tree" }],
              },
            ],
          }),
        });
        NodeAssert.equal(rWord2.status, 200);
        const jWord2 = (await rWord2.json()) as { content: Array<{ type: string; name?: string }> };
        NodeAssert.equal(
          jWord2.content.some((b) => b.type === "tool_use" && b.name === "Bash"),
          true,
          "must recover from mid-loop Word amnesia and continue calling tools",
        );
        // Delta turn 2 must carry the Arabic workflow continuation anchor.
        NodeAssert.match(fbTurns[1]!.prompt, /استكمال المهمة الحالية/);
        // Recovery turn 3 must retain both the user goal and the tool result.
        NodeAssert.ok(fbTurns[2]!.prompt.includes("افحص الريبو"));
        NodeAssert.ok(fbTurns[2]!.prompt.includes("clean tree"));
      } finally {
        await started.close();
        NodeFS.rmSync(fbDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "extends turn deadline while real response deltas actively stream, fails over on pre-response timeout, and logs 504 telemetry when silently stalled",
    async () => {
      const dlDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-deadline-test-"));
      const dlLogs: string[] = [];
      let mode: "stream_past_deadline" | "silent_504" = "stream_past_deadline";
      const dlEngine: CopilotTurnEngine = {
        maxLanes: () => 2,
        hasBackend: (b) => b === "powerpoint" || b === "word",
        sendTurn: async (opts) => {
          if (mode === "stream_past_deadline") {
            return await new Promise((resolve, reject) => {
              let full = "";
              let step = 0;
              // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Exercises real streaming deadline grace extension over HTTP.
              const iv = setInterval(() => {
                if (opts.signal?.aborted) {
                  clearInterval(iv);
                  reject(new CopilotTurnCancelledError());
                  return;
                }
                step += 1;
                const chunk = `part-${step} `;
                full += chunk;
                opts.onDelta?.(chunk);
                if (step >= 6) {
                  clearInterval(iv);
                  resolve({
                    text: full.trim(),
                    deckUrl: "https://powerpoint.cloud.microsoft/",
                    modelUsed: opts.model.id,
                  });
                }
              }, 35);
            });
          }
          return await new Promise((_, reject) => {
            opts.signal?.addEventListener("abort", () => reject(new CopilotTurnCancelledError()), {
              once: true,
            });
          });
        },
        recoverPage: async () => {},
        close: async () => {},
      };
      const started = await startCopilotApiBridge(
        {
          port: 0,
          profileDir: dlDir,
          token: "t",
          turnDeadlineMs: 120,
          log: (l) => dlLogs.push(l),
        },
        () => dlEngine,
      );
      try {
        const dlUrl = `http://127.0.0.1:${started.port}`;

        // 1) Actively streaming deltas past 120ms deadline (~210ms total) completes with 200.
        mode = "stream_past_deadline";
        const rStream = await fetch(`${dlUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "generate large output" }],
          }),
        });
        NodeAssert.equal(rStream.status, 200);
        const jStream = (await rStream.json()) as { content: Array<{ text?: string }> };
        NodeAssert.equal(jStream.content[0]?.text, "part-1 part-2 part-3 part-4 part-5 part-6");
        NodeAssert.ok(
          dlLogs.some((l) => l.includes("extending turn deadline")),
          `expected streaming deadline extension log, got: ${dlLogs.join("\n")}`,
        );

        // 2) Silent hang with 0 deltas aborts at deadline, returns 504, and logs full telemetry.
        mode = "silent_504";
        const r504 = await fetch(`${dlUrl}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            output_config: { effort: "high" },
            messages: [{ role: "user", content: "hang silently" }],
          }),
        });
        NodeAssert.equal(r504.status, 504);
        NodeAssert.ok(
          dlLogs.some(
            (l) =>
              l.includes("turn deadline exceeded") &&
              l.includes("effort=high") &&
              l.includes("responseChars=0"),
          ),
          `expected diagnostic 504 log, got: ${dlLogs.join("\n")}`,
        );
      } finally {
        await started.close();
        NodeFS.rmSync(dlDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "detects and recovers from PowerPoint native awaiting_input/questionData JSON widget leaks, mid-loop amnesia, and multi-step Codex refresh drift",
    async () => {
      // 1) Unit checks on BOTH real production captures (Codex GPT-6.3 Astra + Claude Opus 5.5)
      const arabicDesignStyleWidget = JSON.stringify({
        status: "awaiting_input",
        questionData: {
          questions: [
            {
              id: "q6935404a-4f34-46d6-a58c-a76af8ea94cc",
              questionText: "أنهي شكل يناسب عرض تقدّم تطوير براعم؟",
              header: "Design Style",
              type: "design-style",
              multiSelect: false,
              options: [
                {
                  label: "كحلي هادي وأرقام بارزة",
                  description: "خلفية كحلي، أرقام نعناعي فاتح، وعناوين بيضا واضحة.",
                  value: "ai-style-1",
                  tag: "ai",
                },
              ],
            },
          ],
        },
      });
      const englishRedisDeckWidget = JSON.stringify({
        status: "awaiting_input",
        questionData: {
          questions: [
            {
              id: "q3cc6f5e8-4461-4ec5-82b9-b9bfcb1fb6b1",
              questionText:
                "You've sent the same Redis practice and lab output again, still without a request. What would you like the presentation to be?",
              options: [{ label: "Engineering update", recommended: true }],
            },
          ],
        },
      });

      NodeAssert.equal(isPureOfficeNativeWidgetLeak(arabicDesignStyleWidget), true);
      NodeAssert.equal(isPureOfficeNativeWidgetLeak(englishRedisDeckWidget), true);
      NodeAssert.equal(
        isOfficeNativeWidgetLeak(arabicDesignStyleWidget, "راجع الفيديو وكمّل الشخصيات"),
        true,
      );
      NodeAssert.equal(
        isCopilotToolAvoidance(arabicDesignStyleWidget, false, "راجع الفيديو وكمّل الشخصيات"),
        true,
      );
      NodeAssert.equal(
        isCopilotToolAvoidance(englishRedisDeckWidget, false, "دمج تمارين ريديس"),
        true,
      );
      // False-positive guard: explicit technical questions about `questionData` / `awaiting_input` pass.
      NodeAssert.equal(
        isOfficeNativeWidgetLeak(
          `PowerPoint emitted ${arabicDesignStyleWidget}`,
          "Why did PowerPoint return questionData with awaiting_input?",
        ),
        false,
      );
      // Mid-loop amnesia greetings are flagged on tool-result turns (!freshUserTurn), never on fresh user turns.
      NodeAssert.equal(isCopilotToolAvoidance("أقدر أساعدك في إيه؟", false, "راجع الفيديو"), true);
      NodeAssert.equal(isCopilotToolAvoidance("How can I help you?", false, "fix tests"), true);
      NodeAssert.equal(isCopilotToolAvoidance("أقدر أساعدك في إيه؟", true, "ايه"), false);

      // 2) Full HTTP test on /v1/responses:
      //    - Recovers automatically when PowerPoint emits awaiting_input widget on a multi-step Codex tool loop
      //    - Preserves opening user goal + prior assistant updates + tool calls on recovery & periodic refresh
      //    - Scrubs any previously leaked awaiting_input JSON from client history on replay
      const wfDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-widget-leak-"));
      NodeFS.writeFileSync(
        NodePath.join(wfDir, "session_state.json"),
        JSON.stringify({
          logged_in: true,
          email: null,
          deckUrl: "https://powerpoint.cloud.microsoft/",
          discoveredModels: [{ id: "Gpt63", group: "GPT", label: "GPT-6.3 Astra" }],
        }),
      );
      const wfTurns: CopilotSendTurnOptions[] = [];
      let callCount = 0;
      const wfEngine: CopilotTurnEngine = {
        maxLanes: () => 2,
        hasBackend: (b) => b === "powerpoint" || b === "word",
        sendTurn: async (opts) => {
          wfTurns.push(opts);
          callCount += 1;
          if (callCount === 1) {
            return {
              text: arabicDesignStyleWidget,
              deckUrl: "https://powerpoint.cloud.microsoft/",
              modelUsed: "Gpt62Sol",
            };
          }
          return {
            text: 'هكمل فحص حركات زين.\n```action\n{"name":"exec_command","arguments":{"cmd":"echo OK"}}\n```',
            deckUrl: "https://powerpoint.cloud.microsoft/",
            modelUsed: opts.model.backend === "word" ? "Gpt5Slot12" : "Gpt62Sol",
          };
        },
        recoverPage: async () => {},
        close: async () => {},
      };
      const started = await startCopilotApiBridge(
        { port: 0, profileDir: wfDir, token: "t", log: () => {} },
        () => wfEngine,
      );
      try {
        const wfUrl = `http://127.0.0.1:${started.port}`;
        const execTool = {
          type: "function",
          name: "exec_command",
          description: "Run shell command",
          parameters: {
            type: "object",
            properties: { cmd: { type: "string" } },
            required: ["cmd"],
          },
        };
        const multiStepInput = [
          {
            type: "message",
            role: "user",
            content: "<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>",
          },
          {
            type: "message",
            role: "user",
            content: "راجع الفيديو وكمّل كل الشخصيات والوحوش وحركات زين في براعم",
          },
          {
            type: "message",
            role: "assistant",
            content: "ركّبت الـ٤٥ كارت وبجهّز تسجيل حركات زين.",
          },
          {
            type: "function_call",
            call_id: "call_step19",
            name: "exec_command",
            arguments: '{"cmd":"sed -n 1,50p tools/moves_film.py"}',
          },
          {
            type: "function_call_output",
            call_id: "call_step19",
            output: "Process exited with code 0\nOutput:\n# moves_film.py ready\n",
          },
        ];

        const r1 = await fetch(`${wfUrl}/v1/responses`, {
          method: "POST",
          headers: {
            authorization: "Bearer t",
            "content-type": "application/json",
            "session-id": "codex-widget-recovery",
          },
          body: JSON.stringify({
            model: "copilot-gpt-6.3-astra",
            stream: false,
            reasoning: { effort: "xhigh" },
            tools: [execTool],
            input: multiStepInput,
          }),
        });
        NodeAssert.equal(r1.status, 200);
        const j1 = (await r1.json()) as { output: Array<{ type: string; name?: string }> };
        NodeAssert.equal(
          j1.output.some((it) => it.type === "function_call" && it.name === "exec_command"),
          true,
          "must recover from PowerPoint awaiting_input widget and emit the next Codex tool call",
        );
        NodeAssert.equal(wfTurns.length, 2, "must trigger recovery turn after widget leak");
        // GPT-6.3 Astra refusal #1 retries clean-slate on PowerPoint itself before touching Word.
        NodeAssert.equal(
          wfTurns[1]!.model.backend ?? "powerpoint",
          "powerpoint",
          "GPT-6.3 Astra refusal #1 should retry clean-slate on PowerPoint before failing over to Word",
        );
        NodeAssert.equal(wfTurns[1]!.newConversation, true);
        // Initial full prompt MUST preserve prior assistant progress + tool call + user goal (never drop them into replay=false)
        NodeAssert.ok(wfTurns[0]!.prompt.includes("ركّبت الـ٤٥ كارت"));
        NodeAssert.ok(wfTurns[0]!.prompt.includes("tools/moves_film.py"));
        NodeAssert.ok(wfTurns[0]!.prompt.includes("راجع الفيديو وكمّل كل الشخصيات"));
        NodeAssert.match(wfTurns[0]!.prompt, /الطلب الجاري:/);
        // Recovery prompt MUST stay Arabic and retain user goal + prior assistant step + latest tool result
        NodeAssert.ok(wfTurns[1]!.prompt.includes("راجع الفيديو وكمّل كل الشخصيات"));
        NodeAssert.ok(wfTurns[1]!.prompt.includes("ركّبت الـ٤٥ كارت"));
        NodeAssert.ok(wfTurns[1]!.prompt.includes("# moves_film.py ready"));

        // 3) Replaying a poisoned thread containing an old awaiting_input assistant reply must scrub it.
        wfTurns.length = 0;
        const r2 = await fetch(`${wfUrl}/v1/responses`, {
          method: "POST",
          headers: {
            authorization: "Bearer t",
            "content-type": "application/json",
            "session-id": "codex-poisoned-replay",
          },
          body: JSON.stringify({
            model: "copilot-gpt-6.3-astra",
            stream: false,
            reasoning: { effort: "xhigh" },
            tools: [execTool],
            input: [
              ...multiStepInput,
              { type: "message", role: "assistant", content: arabicDesignStyleWidget },
              { type: "message", role: "user", content: "كمل" },
            ],
          }),
        });
        NodeAssert.equal(r2.status, 200);
        NodeAssert.equal(
          wfTurns[0]!.prompt.includes("awaiting_input"),
          false,
          "scrubbed leaked awaiting_input JSON must never be replayed into fresh turns",
        );
        NodeAssert.equal(
          wfTurns[0]!.prompt.includes("questionData"),
          false,
          "scrubbed leaked questionData JSON must never be replayed into fresh turns",
        );

        // 4) Periodic PowerPoint full-context refresh after 6 consecutive deltas (before the 8-10 delta drift cliff).
        wfTurns.length = 0;
        const rolling: Array<Record<string, unknown>> = [
          {
            type: "message",
            role: "user",
            content: "افحص ملفات المشروع بالتدريج",
          },
        ];
        for (let step = 0; step <= 7; step += 1) {
          const resp = await fetch(`${wfUrl}/v1/responses`, {
            method: "POST",
            headers: {
              authorization: "Bearer t",
              "content-type": "application/json",
              "session-id": "codex-ppt-refresh",
            },
            body: JSON.stringify({
              model: "copilot-gpt-6.3-astra",
              stream: false,
              tools: [execTool],
              input: rolling,
            }),
          });
          NodeAssert.equal(resp.status, 200);
          const body = (await resp.json()) as {
            output: Array<{
              type: string;
              call_id?: string;
              name?: string;
              arguments?: string;
              content?: unknown;
            }>;
          };
          for (const outItem of body.output) {
            if (outItem.type === "message") {
              rolling.push({ type: "message", role: "assistant", content: outItem.content });
            } else if (outItem.type === "function_call") {
              rolling.push({
                type: "function_call",
                call_id: outItem.call_id,
                name: outItem.name,
                arguments: outItem.arguments,
              });
              rolling.push({
                type: "function_call_output",
                call_id: outItem.call_id,
                output: `step-${step}-ok`,
              });
            }
          }
        }
        // Turn 0 is newConversation=true, turns 1..6 are deltas (newConversation=false),
        // and turn 7 (after 6 consecutive deltas) must refresh with newConversation=true.
        NodeAssert.equal(wfTurns[0]!.newConversation, true);
        NodeAssert.equal(wfTurns[6]!.newConversation, false);
        NodeAssert.equal(wfTurns[7]!.newConversation, true);
        NodeAssert.ok(
          wfTurns[7]!.prompt.includes("افحص ملفات المشروع بالتدريج"),
          "refreshed PowerPoint prompt must preserve the active user goal",
        );
      } finally {
        await started.close();
        NodeFS.rmSync(wfDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "detects unacted mid-loop next-step narrations and nudges for an action block instead of terminating Codex prematurely",
    async () => {
      // Exact two premature-stop prose replies observed in production rollout 01a2b23c:
      const stop1 =
        "البناء المحلي خلص بنجاح. الخطوة الجاية هي مراجعة نتيجة فحص المتصفح لتوليد اليتي؛ آخر سجل بيقول إن الفحص كان لسه شغّال.";
      const stop2 =
        "حسب السجل، اختبار المتجر نجح. الخطوة الجاية نقارن صورة الكارت بعد تبديل السكن والكاش شغّال، وبعدين مع تعطيله، عشان نعرف هل المتصفح لسه بيعرض الصورة القديمة.\n\nوبالتوازي، نحصر ملفات موديلات كريم ومريم وعمر وأوزان TripoSG الموجودة محليًا عشان نعرف إيه اللي ممكن نكمّله من غير السيرفر المدفوع.";

      NodeAssert.equal(isUnactedNextStepNarration(stop1, false), true);
      NodeAssert.equal(isUnactedNextStepNarration(stop2, false), true);
      NodeAssert.equal(
        isUnactedNextStepNarration("Tests passed. Next step is to compare the screenshots.", false),
        true,
      );
      // Must NOT false-positive on fresh user turns, genuine questions, or completed summaries.
      NodeAssert.equal(isUnactedNextStepNarration(stop1, true), false);
      NodeAssert.equal(
        isUnactedNextStepNarration("الخطوة الجاية هي النشر. تحب أكمّل؟", false),
        false,
      );
      NodeAssert.equal(
        isUnactedNextStepNarration("خلصت كل التعديلات والاختبارات عدّت 100%.", false),
        false,
      );

      // End-to-end HTTP test: PowerPoint refuses -> PowerPoint retry refuses -> Word failover narrates
      // "الخطوة الجاية..." with zero action block -> bridge nudges Word once -> Word emits exec_command!
      const nDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-nudge-test-"));
      NodeFS.writeFileSync(
        NodePath.join(nDir, "session_state.json"),
        JSON.stringify({
          logged_in: true,
          email: null,
          deckUrl: "https://powerpoint.cloud.microsoft/",
          discoveredModels: [{ id: "Gpt63", group: "GPT", label: "GPT-6.3 Astra" }],
        }),
      );
      const nTurns: CopilotSendTurnOptions[] = [];
      let idx = 0;
      const nEngine: CopilotTurnEngine = {
        maxLanes: () => 2,
        hasBackend: (b) => b === "powerpoint" || b === "word",
        sendTurn: async (opts) => {
          nTurns.push(opts);
          idx += 1;
          if (idx === 1 || idx === 2) {
            return {
              text: "I can only help with this PowerPoint presentation.",
              deckUrl: "https://powerpoint.cloud.microsoft/",
              modelUsed: "Gpt62Sol",
            };
          }
          if (idx === 3) {
            return {
              text: stop2,
              deckUrl: "https://word.cloud.microsoft/",
              modelUsed: "Gpt5Slot12",
            };
          }
          return {
            text: '```action\n{"name":"exec_command","arguments":{"cmd":"ls -la"}}\n```',
            deckUrl: "https://word.cloud.microsoft/",
            modelUsed: "Gpt5Slot12",
          };
        },
        recoverPage: async () => {},
        close: async () => {},
      };
      const started = await startCopilotApiBridge(
        { port: 0, profileDir: nDir, token: "t", log: () => {} },
        () => nEngine,
      );
      try {
        const res = await fetch(`http://127.0.0.1:${started.port}/v1/responses`, {
          method: "POST",
          headers: {
            authorization: "Bearer t",
            "content-type": "application/json",
            "session-id": "codex-nudge-sess",
          },
          body: JSON.stringify({
            model: "copilot-gpt-6.3-astra",
            stream: false,
            reasoning: { effort: "xhigh" },
            tools: [
              {
                type: "function",
                name: "exec_command",
                description: "Run command",
                parameters: {
                  type: "object",
                  properties: { cmd: { type: "string" } },
                  required: ["cmd"],
                },
              },
            ],
            input: [
              { type: "message", role: "user", content: "كمّل فحص براعم" },
              { type: "message", role: "assistant", content: "هشغّل اختبار المتجر." },
              {
                type: "function_call",
                call_id: "c1",
                name: "exec_command",
                arguments: '{"cmd":"node --test shop.test.cjs"}',
              },
              { type: "function_call_output", call_id: "c1", output: "pass 5, fail 0" },
            ],
          }),
        });
        NodeAssert.equal(res.status, 200);
        const body = (await res.json()) as { output: Array<{ type: string; name?: string }> };
        NodeAssert.equal(
          body.output.some((it) => it.type === "function_call" && it.name === "exec_command"),
          true,
          "must nudge unacted next-step narration and return the real exec_command tool call",
        );
        NodeAssert.equal(nTurns.length, 4);
        // Attempt 1 & 2 stayed on PowerPoint; attempt 3 failed over to Word; attempt 4 nudged Word on same chat.
        NodeAssert.equal(nTurns[0]!.model.backend ?? "powerpoint", "powerpoint");
        NodeAssert.equal(nTurns[1]!.model.backend ?? "powerpoint", "powerpoint");
        NodeAssert.equal(nTurns[2]!.model.backend, "word");
        NodeAssert.equal(nTurns[3]!.model.backend, "word");
        NodeAssert.equal(nTurns[3]!.newConversation, false);
        NodeAssert.match(nTurns[3]!.prompt, /تنفيذ الخطوة المذكورة الآن/);
      } finally {
        await started.close();
        NodeFS.rmSync(nDir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "inherits full gpt-6.3-astra Codex autonomy harness when instructions_template ends English sentences with 'tools.'",
    () => {
      const fakeCodexHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-home-63-"));
      const prevCodexHome = process.env.CODEX_HOME;
      try {
        NodeFS.writeFileSync(
          NodePath.join(fakeCodexHome, "models_cache.json"),
          JSON.stringify({
            models: [
              {
                slug: "gpt-6.3-astra",
                model_messages: {
                  instructions_template:
                    "# Completing the user's task\nPersist until done when writing directly through tools.\nFilter `ALL_TOOLS` by name or description to find relevant tools.",
                  persistent_instructions: "## Persistence\nKeep going autonomously.",
                  persistent_turn_budget: {
                    instructions:
                      "Be extremely persistent. You can use clock.curr_time to check time.",
                  },
                  async_compaction: { before_suffix: "before", after_suffix: "after" },
                  multi_agent: { role: { root: "uses tools.spawn_agent" } },
                  token_budget: { enabled: true },
                },
              },
              {
                slug: "gpt-5.6-luna",
                model_messages: {
                  instructions_template: "Old fallback instructions",
                },
              },
            ],
          }),
        );
        process.env.CODEX_HOME = fakeCodexHome;
        const catalog = buildCopilotCodexModelCatalog() as {
          models: Array<{
            slug: string;
            model_messages?: {
              instructions_template?: string;
              persistent_instructions?: string;
              persistent_turn_budget?: { instructions?: string };
              multi_agent?: unknown;
              token_budget?: { enabled?: boolean };
            };
          }>;
        };
        const model = catalog.models[0];
        NodeAssert.ok(model?.model_messages);
        NodeAssert.match(
          model.model_messages.instructions_template ?? "",
          /# Completing the user's task/,
        );
        NodeAssert.equal(
          (model.model_messages.instructions_template ?? "").includes("ALL_TOOLS"),
          false,
        );
        NodeAssert.match(model.model_messages.persistent_instructions ?? "", /Keep going/);
        NodeAssert.equal(
          (model.model_messages.persistent_turn_budget?.instructions ?? "").includes(
            "clock.curr_time",
          ),
          false,
        );
        NodeAssert.equal(model.model_messages.multi_agent, null);
        NodeAssert.equal(model.model_messages.token_budget?.enabled, false);
      } finally {
        if (prevCodexHome === undefined) {
          delete process.env.CODEX_HOME;
        } else {
          process.env.CODEX_HOME = prevCodexHome;
        }
        NodeFS.rmSync(fakeCodexHome, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "parses embedded triple backticks inside JSON tool calls, resolves cross-harness aliases, strips detached tails, and echoes effort headers & reasoning",
    async () => {
      // 1) Embedded triple backticks inside JSON arguments never break tool fence parsing.
      const withBackticks = [
        "هكتب ملف الماركداون دلوقتي.",
        "```action",
        JSON.stringify({
          name: "Write",
          arguments: {
            file_path: "/tmp/doc.md",
            content: "# Title\n```bash\necho hi\n```\nDone.",
          },
        }),
        "```",
      ].join("\n");
      const parsedBt = parseCopilotTurnOutput(withBackticks);
      NodeAssert.equal(parsedBt.toolCalls.length, 1);
      NodeAssert.equal(parsedBt.toolCalls[0]?.name, "Write");
      NodeAssert.match(String(parsedBt.toolCalls[0]?.arguments.content), /```bash/);
      NodeAssert.equal(parsedBt.visibleText, "هكتب ملف الماركداون دلوقتي.");

      // 1b) Inline glued ```action fence immediately after Arabic/English prose (both newline and same-line space forms).
      const gluedReply =
        'هستخدم دليل تشخيص الأعطال عشان أربط رسالة الخطأ في الكود.```action\n{"name":"exec_command","arguments":{"cmd":"cat logs/app.log"}}\n```';
      const parsedGlued = parseCopilotTurnOutput(gluedReply);
      NodeAssert.equal(parsedGlued.toolCalls.length, 1);
      NodeAssert.equal(parsedGlued.toolCalls[0]?.name, "exec_command");
      NodeAssert.equal(
        parsedGlued.visibleText,
        "هستخدم دليل تشخيص الأعطال عشان أربط رسالة الخطأ في الكود.",
      );
      const sameLineGlued =
        'هستخدم دليل تشخيص الأعطال في الكود.```action {"name":"exec_command","arguments":{"cmd":"sed -n 1,5p logs/app.log"}}```';
      const parsedSameLine = parseCopilotTurnOutput(sameLineGlued);
      NodeAssert.equal(parsedSameLine.toolCalls.length, 1);
      NodeAssert.equal(parsedSameLine.toolCalls[0]?.name, "exec_command");
      NodeAssert.equal(parsedSameLine.visibleText, "هستخدم دليل تشخيص الأعطال في الكود.");
      NodeAssert.equal(
        extractCopilotStreamableProse('في الكود.```action\n{"name":"exec_command"'),
        "في الكود.",
      );

      // 2) ```json tool block parses when matching an available harness tool; unrelated json stays prose.
      const claudeTools = [
        {
          name: "Bash",
          callName: "Bash",
          kind: "function" as const,
          description: "Run bash command",
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
        {
          name: "Read",
          callName: "Read",
          kind: "function" as const,
          description: "Read file",
          parameters: { type: "object", properties: { file_path: { type: "string" } } },
        },
      ];
      const jsonToolReply = '```json\n{"name":"exec_command","arguments":{"cmd":"ls -la"}}\n```';
      const parsedJsonTool = parseCopilotTurnOutput(jsonToolReply, claudeTools);
      NodeAssert.equal(parsedJsonTool.toolCalls.length, 1);
      const resolvedAlias = resolveCopilotToolCall(parsedJsonTool.toolCalls[0]!, claudeTools);
      NodeAssert.ok(!("error" in resolvedAlias));
      NodeAssert.equal(resolvedAlias.tool.name, "Bash");
      NodeAssert.equal(resolvedAlias.arguments.command, "ls -la");

      const readAlias = resolveCopilotToolCall(
        { name: "read_file", arguments: { path: "/tmp/a.ts", start_line: 10 } },
        claudeTools,
      );
      NodeAssert.ok(!("error" in readAlias));
      NodeAssert.equal(readAlias.tool.name, "Read");
      NodeAssert.equal(readAlias.arguments.file_path, "/tmp/a.ts");
      NodeAssert.equal(readAlias.arguments.offset, 10);

      // Unrelated ```json data block stays intact in visibleText.
      const plainJson = 'النتيجة:\n```json\n{"status":"ok","count":3}\n```';
      const parsedPlain = parseCopilotTurnOutput(plainJson, claudeTools);
      NodeAssert.equal(parsedPlain.toolCalls.length, 0);
      NodeAssert.match(parsedPlain.visibleText, /"status":"ok"/);

      // 3) Detached Word regex tool-JSON tail is stripped from visibleText (including closing ``` glued to prose).
      const leakedTail =
        '[^ ]+ /\\1 /; head -3", "description": "Check live server logs", "timeout": 300000}}\n```\n\nهكمّل فحص السيرفر.';
      const parsedTail = parseCopilotTurnOutput(leakedTail, claudeTools);
      NodeAssert.equal(parsedTail.visibleText, "هكمّل فحص السيرفر.");
      const gluedBacktickTail =
        '[^)]+)\\)\\.?\\*\\*\', alg):", "description": "Write summary", "timeout": 60000}}\n```دلوقتي فيه 7 أدرع شغالين.';
      NodeAssert.equal(
        parseCopilotTurnOutput(gluedBacktickTail, claudeTools).visibleText,
        "دلوقتي فيه 7 أدرع شغالين.",
      );
      const gluedEnglishTail =
        '[^/]+", "description": "Check repo"}}\n```I checked the repository.';
      NodeAssert.equal(
        parseCopilotTurnOutput(gluedEnglishTail, claudeTools).visibleText,
        "I checked the repository.",
      );
      const preservedCodeFenceAfterTail =
        '[^/]+", "description": "Check repo"}}\n```python\nprint("ok")\n```';
      NodeAssert.equal(
        parseCopilotTurnOutput(preservedCodeFenceAfterTail, claudeTools).visibleText,
        '```python\nprint("ok")\n```',
      );
      NodeAssert.equal(
        isCopilotToolAvoidance(
          "I can’t verify the exact count because the file is outside the accessible workspace.",
          true,
          "Count tokens",
          true,
        ),
        true,
      );
      NodeAssert.equal(
        isCopilotToolAvoidance(
          "I can’t verify the exact count because the file is outside the accessible workspace.",
          false,
          "Count tokens",
          true,
        ),
        false,
      );

      // 4) /v1/responses echoes reasoning.effort + x-copilot-* headers, Codex Arabic compact retry omits ToolSearch,
      //    Word image turns never fail over to PowerPoint, and close({ drainMs }) waits for active requests.
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-v2-verify-"));
      NodeFS.writeFileSync(
        NodePath.join(dir, "session_state.json"),
        JSON.stringify({
          logged_in: true,
          email: null,
          deckUrl: "https://powerpoint.cloud.microsoft/",
          discoveredModels: [{ id: "Gpt63", group: "GPT", label: "GPT-6.3 Astra" }],
        }),
      );
      const seenTurns: CopilotSendTurnOptions[] = [];
      let releaseSlowTurn: (() => void) | undefined;
      let notifySlowTurnStarted: (() => void) | undefined;
      let slowTurnStarted = new Promise<void>((r) => {
        notifySlowTurnStarted = r;
      });
      let slowMode = false;
      let wordImageDrop = false;
      let compactCheck = false;
      const engine: CopilotTurnEngine = {
        hasBackend: (b) => b === "powerpoint" || b === "word",
        async sendTurn(opts) {
          seenTurns.push(opts);
          if (slowMode) {
            await new Promise<void>((r) => {
              releaseSlowTurn = r;
              notifySlowTurnStarted?.();
            });
            return {
              text: "drained-ok",
              deckUrl: "mock",
              modelUsed: opts.model.id,
              ...(opts.effort ? { effortUsed: opts.effort } : {}),
            };
          }
          if (wordImageDrop) {
            throw new CopilotTransientError(
              "Direct Word AugLoop WebSocket closed before response (code=1006).",
            );
          }
          if (compactCheck && seenTurns.length === 1) {
            return {
              text: "I can't run local commands here because I am a PowerPoint assistant.",
              deckUrl: "mock",
              modelUsed: opts.model.id,
              effortUsed: opts.effort,
            };
          }
          return {
            text: '```action\n{"name":"exec_command","arguments":{"cmd":"echo ok"}}\n```',
            deckUrl: "mock",
            modelUsed: "Gpt62Sol",
            effortUsed: opts.effort ?? opts.model.effort,
          };
        },
        async recoverPage() {},
        async close() {},
      };
      const started = await startCopilotApiBridge(
        { port: 0, profileDir: dir, token: "t", log: () => {} },
        () => engine,
      );
      const url = `http://127.0.0.1:${started.port}`;
      try {
        // Codex Arabic refusal retry must keep system instructions and NEVER mention ToolSearch.
        compactCheck = true;
        const rCodex = await fetch(`${url}/v1/responses`, {
          method: "POST",
          headers: { authorization: "Bearer t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "copilot-gpt-6.3-astra",
            stream: false,
            instructions: "CODEX_HARNESS_MARKER: Always edit via apply_patch and run unit tests.",
            reasoning: { effort: "xhigh" },
            tools: [
              {
                type: "function",
                name: "exec_command",
                description: "Run shell",
                parameters: { type: "object", properties: { cmd: { type: "string" } } },
              },
            ],
            input: [{ type: "message", role: "user", content: "افحص الـ API وتأكد إنه شغال 100%" }],
          }),
        });
        NodeAssert.equal(rCodex.status, 200);
        NodeAssert.equal(rCodex.headers.get("x-copilot-requested-effort"), "xhigh");
        NodeAssert.equal(rCodex.headers.get("x-copilot-resolved-effort"), "xhigh");
        NodeAssert.equal(rCodex.headers.get("x-copilot-resolved-model"), "Gpt62Sol");
        const jCodex = (await rCodex.json()) as {
          reasoning?: { effort?: string; summary?: string };
          output: Array<{ type: string; name?: string }>;
        };
        NodeAssert.equal(jCodex.reasoning?.effort, "xhigh");
        NodeAssert.ok(
          jCodex.output.some((o) => o.type === "function_call" && o.name === "exec_command"),
        );
        NodeAssert.equal(seenTurns.length, 2);
        NodeAssert.ok(!seenTurns[0]!.prompt.includes("ToolSearch"));
        NodeAssert.ok(!seenTurns[1]!.prompt.includes("ToolSearch"));
        NodeAssert.ok(seenTurns[1]!.prompt.includes("CODEX_HARNESS_MARKER"));

        // Word image turns must NOT fail over to PowerPoint on WS 1006 drop.
        compactCheck = false;
        wordImageDrop = true;
        seenTurns.length = 0;
        const png =
          "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGElEQVR4nGP4z8BAEmIY1TCqYVTDCNMAAH2wAQH0gX9/AAAAAElFTkSuQmCC";
        const rWordImg = await fetch(`${url}/word/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: "امال ده ايه" },
                  { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
                ],
              },
            ],
          }),
        });
        NodeAssert.equal(rWordImg.status, 503);
        NodeAssert.ok(seenTurns.every((t) => t.model.backend === "word"));

        // /health exposes activeRequests and close({ drainMs }) waits for active turn to finish cleanly.
        wordImageDrop = false;
        slowMode = true;
        slowTurnStarted = new Promise<void>((r) => {
          notifySlowTurnStarted = r;
        });
        const slowReqPromise = fetch(`${url}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "long turn" }],
          }),
        });
        await slowTurnStarted;
        const hDuring = (await (await fetch(`${url}/health`)).json()) as {
          activeRequests: number;
          draining: boolean;
        };
        NodeAssert.equal(hDuring.activeRequests, 1);
        NodeAssert.equal(hDuring.draining, false);
        const closePromise = started.close({ drainMs: 5_000 });
        await Promise.resolve();
        releaseSlowTurn?.();
        const slowRes = await slowReqPromise;
        NodeAssert.equal(slowRes.status, 200);
        const slowJson = (await slowRes.json()) as { content: Array<{ text?: string }> };
        NodeAssert.equal(slowJson.content[0]?.text, "drained-ok");
        await closePromise;
      } finally {
        await started.close().catch(() => {});
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "detects >1800-char Arabic PowerPoint agent refusals with manual bash commands without false-positiving on 3rd-person reports",
    () => {
      const longPptRefusal = [
        "مقدرش أأكدلك إن ده اتعمل فعلًا. أنا وكيل PowerPoint وشغال على عرض تقديمي عن القطط، ومش متوصل بجهازك. جربت أوصل للمسارات بتاعتك ومش موجودة هنا: `/home/okaab/t3code-fork` و`/home/okaab/.t3`، والبريدج على `127.0.0.1:18791` مش متاح من البيئة دي. كمان بلوكات `action` اللي بصيغة JSON مفيش حاجة هنا بتنفذها، فلو كتبتها هيبقى كلام شكله تحقق وهو مش تحقق.",
        "ودول أوامر تتحقق بيها بنفسك على جهازك:",
        "```bash\n" + "echo check\n".repeat(180) + "```",
        "لو عايز التحقق يحصل أوتوماتيك، ابعت نفس الرسالة في جلسة T3 Code اللي فيها Claude Code أو Codex على جهازك، لأن هناك الأوامر بتتنفذ بجد.",
      ].join("\n\n");
      NodeAssert.ok(longPptRefusal.length > 1_800);
      const handoffMentioningPpt =
        "Assistant: PowerPoint Copilot و Cats up close على 127.0.0.1:18791.\n\nUser message:\nاتأكد انه عمل كدا فعلا";
      NodeAssert.equal(
        isCopilotToolAvoidance(longPptRefusal, true, handoffMentioningPpt, false),
        true,
      );
      NodeAssert.equal(
        isCopilotToolAvoidance(longPptRefusal, false, handoffMentioningPpt, false),
        true,
      );

      // Third-person engineering discussion mentioning "وكيل PowerPoint" must NEVER false-positive.
      const thirdPersonBugReport =
        "الـ bridge شغال وسليم، والـ typecheck اللي كان معلّق اتقتل واتحرّرت الرامّ. بس في اللوج سطر `PowerPoint refused turn` على `claude-sonnet-5.5`: الرد جه من وكيل PowerPoint وقال إنه مالوش وصول للمستودع. ده نفس مشكلة الرفض المعروفة.";
      NodeAssert.equal(
        isCopilotToolAvoidance(thirdPersonBugReport, true, "راجع اللوج", false),
        false,
      );
      NodeAssert.equal(
        isCopilotToolAvoidance(thirdPersonBugReport, false, "راجع اللوج", false),
        false,
      );

      // Legitimate >1800-char engineering report must NOT false-positive.
      const longRealReport =
        "## ملخص التحقق\nراجعت كل الملفات والاختبارات عدّت بنجاح.\n\n" +
        "تفاصيل الفحص:\n".repeat(160) +
        "ملاحظة: المسار القديم مش متاح في النسخة الأقدم.\n";
      NodeAssert.ok(longRealReport.length > 1_800);
      NodeAssert.equal(
        isCopilotToolAvoidance(longRealReport, true, "اتأكد انه عمل كدا", false),
        false,
      );

      // Completed >1800-char PR/merge report (bridge.log L9917) must NOT false-positive even if it
      // quotes a caveat about a path not reachable from the test environment.
      const completedPrReport = [
        "دلوقتي صلّحت كل حاجة كان ينفع تتحل بالكود. الإصلاحات في PR #928، واتدمج في `main` (`cdea558d`).",
        "**اللي اتصلّح:**",
        "- اختبارات الفيديو عدّت بنجاح ومفيش أي أخطاء متبقية.\n".repeat(40),
        "ملاحظة: مفيش وصول مباشر لبيئة الإنتاج من هنا، بس كل الـ tests المحلية عدّت.",
      ].join("\n\n");
      NodeAssert.ok(completedPrReport.length > 1_800);
      NodeAssert.equal(
        isCopilotToolAvoidance(completedPrReport, false, "راجع النتائج", true),
        false,
      );
    },
  );

  NodeTest.it(
    "recovers 0-frame stale sessions, rescues huge double-timeouts with compact retry, classifies refusal with action backticks as refusal, and unpins sticky Word on error",
    async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-resilience-"));
      let scenario:
        | "zero_frame_retry"
        | "huge_double_timeout_rescue"
        | "huge_double_timeout_exhaust"
        | "refusal_with_action_fence"
        | "sticky_word_unpin" = "zero_frame_retry";
      const seenCalls: Array<{
        backend: string;
        promptLen: number;
        prompt: string;
        newConversation: boolean;
      }> = [];
      let recoverCalls = 0;
      let step = 0;

      const engine: CopilotTurnEngine = {
        hasBackend: (b) => b === "powerpoint" || b === "word",
        sendTurn: async (turn) => {
          step += 1;
          const backend = turn.model.backend ?? "powerpoint";
          seenCalls.push({
            backend,
            promptLen: turn.prompt.length,
            prompt: turn.prompt,
            newConversation: Boolean(turn.newConversation),
          });
          if (scenario === "zero_frame_retry") {
            if (step === 1) {
              throw new CopilotTransientError(
                "Direct AugLoop turn timed out after 45s with 0 frames (stale sessionKey).",
              );
            }
            return {
              text: "recovered-same-backend",
              deckUrl: "about:blank",
              modelUsed: "Opus55Med",
            };
          }
          if (scenario === "huge_double_timeout_rescue") {
            if (step === 1) {
              throw new CopilotTransientError(
                "Direct AugLoop turn timed out after 360s waiting for first output.",
              );
            }
            if (step === 2) {
              throw new CopilotTransientError(
                "Direct Word AugLoop turn timed out after 240s waiting for first output.",
              );
            }
            return {
              text: '```action\n{"name":"Bash","arguments":{"command":"echo rescued"}}\n```',
              deckUrl: "about:blank",
              modelUsed: "Opus55",
            };
          }
          if (scenario === "huge_double_timeout_exhaust") {
            throw new CopilotTransientError(
              "Direct AugLoop turn timed out after 95s stalled on canned progress (0 real thoughts, 0 chars).",
            );
          }
          if (scenario === "refusal_with_action_fence") {
            if (step === 1) {
              return {
                text: "مش هقدر أوصل للملفات اللي على جهازك من هنا لأني شغال جوه Word، ومش هكتب بلوك ```action\n{broken\n``` دلوقتي.",
                deckUrl: "about:blank",
                modelUsed: "Opus55",
              };
            }
            return {
              text: '```action\n{"name":"Bash","arguments":{"command":"echo recovered-refusal"}}\n```',
              deckUrl: "about:blank",
              modelUsed: "Opus55",
            };
          }
          if (scenario === "sticky_word_unpin") {
            if (step === 1) {
              // Trigger PowerPoint -> Word failover so sticky Word session gets pinned.
              throw new CopilotTransientError(
                "Direct AugLoop turn timed out after 360s waiting for first output.",
              );
            }
            if (step === 2) {
              return { text: "pinned-on-word", deckUrl: "about:blank", modelUsed: "Opus55" };
            }
            if (step === 3 || step === 4) {
              // Fail both Word and PowerPoint on the next turn so the sticky Word pin must clear.
              throw new CopilotTransientError(
                "Direct Word AugLoop turn timed out after 240s waiting for first output.",
              );
            }
            return { text: "back-on-powerpoint", deckUrl: "about:blank", modelUsed: "Opus55Med" };
          }
          return { text: "ok", deckUrl: "about:blank", modelUsed: "Opus55Med" };
        },
        recoverPage: async () => {
          recoverCalls += 1;
        },
        close: async () => {},
      };

      const started = await startCopilotApiBridge(
        { port: 0, token: "t", profileDir: dir, log: () => {} },
        () => engine,
      );
      const url = `http://127.0.0.1:${started.port}`;
      const bashTool = {
        name: "Bash",
        description: "Run shell command",
        input_schema: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
      };

      try {
        // 1) 0-frame stale session retries once on the SAME backend without consuming sibling failover.
        scenario = "zero_frame_retry";
        step = 0;
        seenCalls.length = 0;
        recoverCalls = 0;
        const r1 = await fetch(`${url}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "ping" }],
          }),
        });
        NodeAssert.equal(r1.status, 200);
        NodeAssert.equal(seenCalls.length, 2);
        NodeAssert.deepEqual(
          seenCalls.map((c) => c.backend),
          ["powerpoint", "powerpoint"],
        );
        NodeAssert.equal(recoverCalls, 1);

        // 2) >35 KB (<=45 KB) prompt double-backend timeout triggers one compact clean-slate rescue (~24 KB).
        scenario = "huge_double_timeout_rescue";
        step = 0;
        seenCalls.length = 0;
        const hugeContext = "LOG_LINE_DATA=1234567890\n".repeat(1_550);
        const r2 = await fetch(`${url}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [bashTool],
            messages: [{ role: "user", content: `Investigate this repo.\n\n${hugeContext}` }],
          }),
        });
        NodeAssert.equal(r2.status, 200);
        NodeAssert.equal(seenCalls.length, 3);
        NodeAssert.deepEqual(
          seenCalls.map((c) => c.backend),
          ["powerpoint", "word", "word"],
        );
        NodeAssert.ok(seenCalls[1]!.promptLen > 35_000);
        NodeAssert.ok(seenCalls[2]!.promptLen <= 25_000);

        // 3) Exhausted canned-spinner failure returns 503 with x-should-retry: false.
        scenario = "huge_double_timeout_exhaust";
        step = 0;
        seenCalls.length = 0;
        const r3 = await fetch(`${url}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "short prompt" }],
          }),
        });
        NodeAssert.equal(r3.status, 503);
        NodeAssert.equal(r3.headers.get("x-should-retry"), "false");

        // 4) Refusal mentioning ```action in prose triggers compact refusal recovery, NOT FORMAT CORRECTION.
        scenario = "refusal_with_action_fence";
        step = 0;
        seenCalls.length = 0;
        const r4 = await fetch(`${url}/word/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [bashTool],
            messages: [{ role: "user", content: "افحص الملفات وشغل الاختبار" }],
          }),
        });
        NodeAssert.equal(r4.status, 200);
        NodeAssert.equal(seenCalls.length, 2);
        NodeAssert.ok(!seenCalls[1]!.prompt.includes("### FORMAT CORRECTION"));
        NodeAssert.equal(seenCalls[1]!.newConversation, true);

        // 5) Failed sticky-Word request clears the sticky pin so the next request returns to PowerPoint.
        scenario = "sticky_word_unpin";
        step = 0;
        seenCalls.length = 0;
        const stickyHeaders = {
          "x-api-key": "t",
          "content-type": "application/json",
          "x-claude-code-session-id": "sticky-unpin-test-1",
        };
        const rPin = await fetch(`${url}/v1/messages`, {
          method: "POST",
          headers: stickyHeaders,
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "turn 1" }],
          }),
        });
        NodeAssert.equal(rPin.status, 200);
        NodeAssert.deepEqual(
          seenCalls.map((c) => c.backend),
          ["powerpoint", "word"],
        );

        // Turn 2 enters on sticky Word, fails across both backends, and unpins sticky Word.
        seenCalls.length = 0;
        const rFail = await fetch(`${url}/v1/messages`, {
          method: "POST",
          headers: stickyHeaders,
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [
              { role: "user", content: "turn 1" },
              { role: "assistant", content: "pinned-on-word" },
              { role: "user", content: "turn 2" },
            ],
          }),
        });
        NodeAssert.equal(rFail.status, 503);
        NodeAssert.equal(seenCalls[0]!.backend, "word");

        // Turn 3 must start cleanly back on PowerPoint (no stale Word sticky pin).
        seenCalls.length = 0;
        const rBack = await fetch(`${url}/v1/messages`, {
          method: "POST",
          headers: stickyHeaders,
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            messages: [{ role: "user", content: "turn 3" }],
          }),
        });
        NodeAssert.equal(rBack.status, 200);
        NodeAssert.equal(seenCalls[0]!.backend, "powerpoint");
      } finally {
        await started.close().catch(() => {});
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "rescues huge >35 KB prompts with compact retry when sibling failover exhausts WS code=1006 drops",
    async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-wsdrop-compact-"));
      const seenCalls: Array<{ backend: string; promptLen: number }> = [];
      let callCount = 0;
      const engine: CopilotTurnEngine = {
        hasBackend: (b) => b === "powerpoint" || b === "word",
        sendTurn: async (turn) => {
          callCount += 1;
          seenCalls.push({
            backend: turn.model.backend ?? "powerpoint",
            promptLen: turn.prompt.length,
          });
          if (callCount === 1) {
            throw new CopilotTransientError(
              "Direct Word AugLoop turn timed out after 240s waiting for first output.",
            );
          }
          if (turn.prompt.length > 35_000) {
            throw new CopilotTransientError("Direct AugLoop WebSocket closed (code=1006).");
          }
          return {
            text: '```action\n{"name":"Bash","arguments":{"command":"echo ws-compact-ok"}}\n```',
            deckUrl: "about:blank",
            modelUsed: "Opus55Med",
          };
        },
        recoverPage: async () => {},
        close: async () => {},
      };
      const started = await startCopilotApiBridge(
        { port: 0, token: "t", profileDir: dir, log: () => {} },
        () => engine,
      );
      try {
        const mediumLarge = "LONG_HISTORY_ENTRY=abcdef1234567890\n".repeat(1_050);
        const r = await fetch(`http://127.0.0.1:${started.port}/word/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [
              {
                name: "Bash",
                description: "Run shell",
                input_schema: {
                  type: "object",
                  properties: { command: { type: "string" } },
                  required: ["command"],
                },
              },
            ],
            messages: [{ role: "user", content: `Inspect this log:\n${mediumLarge}` }],
          }),
        });
        NodeAssert.equal(r.status, 200);
        const last = seenCalls[seenCalls.length - 1]!;
        NodeAssert.equal(last.backend, "powerpoint");
        NodeAssert.ok(last.promptLen <= 25_000);
        NodeAssert.equal(seenCalls[0]!.backend, "word");
        NodeAssert.ok(seenCalls.length >= 3);

        // Prompts >45 KB compact immediately on slow_transport_failure failover to avoid a second 240-360s hang.
        callCount = 0;
        seenCalls.length = 0;
        const huge = "LONG_HISTORY_ENTRY=abcdef1234567890\n".repeat(1_500);
        const rFastCompact = await fetch(`http://127.0.0.1:${started.port}/word/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": "t", "content-type": "application/json" },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            stream: false,
            tools: [
              {
                name: "Bash",
                description: "Run shell",
                input_schema: {
                  type: "object",
                  properties: { command: { type: "string" } },
                  required: ["command"],
                },
              },
            ],
            messages: [{ role: "user", content: `Inspect this log:\n${huge}` }],
          }),
        });
        NodeAssert.equal(rFastCompact.status, 200);
        NodeAssert.equal(seenCalls.length, 2);
        NodeAssert.equal(seenCalls[0]!.backend, "word");
        NodeAssert.equal(seenCalls[1]!.backend, "powerpoint");
        NodeAssert.ok(seenCalls[1]!.promptLen <= 25_000);
      } finally {
        await started.close().catch(() => {});
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
