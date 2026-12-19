// oxlint-disable effecttsgo/node-builtin-import -- Standalone ChatGPT Web Responses bridge tests.
import * as NodeAssert from "node:assert/strict";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, it } from "vite-plus/test";

import {
  alignedDeltaStart,
  answerToolSchemaLookup,
  buildCodexModelCatalog,
  buildPrompt,
  collectBridgeTools,
  itemKey,
  renderToolCatalog,
  resolveToolCall,
  toolCallItem,
  classifyFailure,
  isInputTooLarge,
} from "./responsesBridge.ts";

const imageDir = NodePath.join(NodeOS.tmpdir(), "t3-bridge-test-images");

const codexTools = [
  {
    type: "function",
    name: "exec_command",
    description: "Runs a command in a PTY.",
    parameters: {
      type: "object",
      properties: {
        cmd: { type: "string", description: "Shell command." },
        workdir: { type: "string" },
      },
      required: ["cmd"],
    },
  },
  { type: "custom", name: "apply_patch", description: "Edit files with a patch." },
  {
    type: "namespace",
    name: "goals",
    description: "Goal tools",
    tools: [
      {
        type: "function",
        name: "get_goal",
        description: "Read the goal.",
        parameters: { type: "object", properties: {} },
      },
    ],
  },
  { type: "web_search", external_web_access: false },
];

const user = (text: string) => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text }],
});
const developer = (text: string) => ({
  type: "message",
  role: "developer",
  content: [{ type: "input_text", text }],
});

describe("collectBridgeTools", () => {
  it("flattens namespaces, keeps custom tools and drops hosted tools", () => {
    const tools = collectBridgeTools(codexTools);
    NodeAssert.deepEqual(
      tools.map((tool) => [tool.callName, tool.kind, tool.namespace ?? null]),
      [
        ["exec_command", "function", null],
        ["apply_patch", "custom", null],
        ["get_goal", "function", "goals"],
      ],
    );
  });

  it("defers ChatGPT connector namespaces and answers schema lookups", () => {
    const tools = collectBridgeTools([
      ...codexTools,
      {
        type: "namespace",
        name: "mcp__codex_apps__notion",
        tools: [
          {
            type: "function",
            name: "notion_search",
            description: "Search Notion.",
            parameters: { type: "object", properties: { query: { type: "string" } } },
          },
        ],
      },
    ]);
    const catalog = renderToolCatalog(tools);
    NodeAssert.match(catalog, /### exec_command/);
    NodeAssert.match(catalog, /mcp__codex_apps__notion \(1 tools\): notion_search/);
    NodeAssert.doesNotMatch(catalog, /### notion_search/);
    NodeAssert.match(
      answerToolSchemaLookup({ names: ["notion_search"] }, tools),
      /query\?: string/,
    );
  });
});

describe("conversation alignment", () => {
  it("sends only items after the ones already typed into the conversation", () => {
    const first = [developer("base"), user("fix it")];
    const call = {
      type: "function_call",
      call_id: "call_1",
      name: "exec_command",
      arguments: "{}",
    };
    const sent = [...first.map(itemKey), itemKey(call)].filter(
      (key): key is string => key !== null,
    );
    const next = [
      ...first,
      { type: "reasoning", id: "rs_1", summary: [] },
      call,
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ];
    NodeAssert.equal(alignedDeltaStart(next, sent), 4);
  });

  it("reports divergence when the history was rewritten", () => {
    const sent = [developer("base"), user("fix it")]
      .map(itemKey)
      .filter((key): key is string => key !== null);
    NodeAssert.equal(
      alignedDeltaStart([developer("base"), user("something else")], sent),
      undefined,
    );
  });
});

describe("buildPrompt", () => {
  it("puts developer messages in the instructions of a new conversation", () => {
    const prompt = buildPrompt({
      items: [developer("You are Codex."), user("<environment_context/>"), user("hello")],
      deltaStart: undefined,
      tools: collectBridgeTools(codexTools),
      imageDir,
    });
    NodeAssert.equal(prompt.newConversation, true);
    NodeAssert.match(prompt.text, /<codex_instructions>\nYou are Codex\.\n<\/codex_instructions>/);
    NodeAssert.match(prompt.text, /<user_message>\nhello\n<\/user_message>/);
    NodeAssert.doesNotMatch(prompt.text, /earlier_conversation/);
  });

  it("labels tool results by the call that produced them in a continuation", () => {
    const call = {
      type: "function_call",
      call_id: "call_9",
      name: "exec_command",
      arguments: "{}",
    };
    const prompt = buildPrompt({
      items: [
        user("go"),
        call,
        { type: "function_call_output", call_id: "call_9", output: "done" },
      ],
      deltaStart: 2,
      tools: [],
      imageDir,
    });
    NodeAssert.equal(prompt.newConversation, false);
    NodeAssert.equal(
      prompt.text,
      '<tool_result name="exec_command" call_id="call_9">\ndone\n</tool_result>',
    );
  });
});

describe("resolveToolCall", () => {
  const tools = collectBridgeTools(codexTools);

  it("maps shell aliases and argument names onto exec_command", () => {
    const resolved = resolveToolCall(
      { name: "bash", arguments: { command: ["ls", "-la"], cwd: "/tmp" } },
      tools,
    );
    NodeAssert.ok(!("error" in resolved));
    NodeAssert.deepEqual(resolved.arguments, { cmd: "ls -la", workdir: "/tmp" });
  });

  it("emits freeform tools as custom tool calls and namespaced tools with their namespace", () => {
    const patch = resolveToolCall(
      { name: "apply_patch", arguments: { input: "*** Begin Patch" } },
      tools,
    );
    NodeAssert.ok(!("error" in patch));
    NodeAssert.equal(toolCallItem(patch).type, "custom_tool_call");
    NodeAssert.equal(toolCallItem(patch).input, "*** Begin Patch");
    const goal = resolveToolCall({ name: "get_goal", arguments: {} }, tools);
    NodeAssert.ok(!("error" in goal));
    NodeAssert.equal(toolCallItem(goal).namespace, "goals");
  });

  it("rejects unknown tools with the available names", () => {
    const resolved = resolveToolCall({ name: "teleport", arguments: {} }, tools);
    NodeAssert.ok("error" in resolved);
    NodeAssert.match(resolved.error, /exec_command/);
  });
});

describe("buildCodexModelCatalog", () => {
  it("defines Web models without code mode or responses-lite", () => {
    const catalog = buildCodexModelCatalog() as { models: Array<Record<string, unknown>> };
    NodeAssert.ok(catalog.models.length > 0);
    for (const model of catalog.models) {
      NodeAssert.match(String(model.slug), /-web$/);
      NodeAssert.equal(model.use_responses_lite, false);
      NodeAssert.notEqual(model.tool_mode, "code_mode_only");
      NodeAssert.ok(model.base_instructions || model.model_messages);
    }
  });
});

describe("classifyFailure", () => {
  it("does not report an oversized message as a usage limit", () => {
    const message = "Message exceeded ChatGPT Web input size limit (HTTP 413).";
    NodeAssert.equal(classifyFailure(new Error(message)).code, "context_length_exceeded");
    NodeAssert.equal(isInputTooLarge(message), true);
  });

  it("still reports real rate limits", () => {
    NodeAssert.equal(
      classifyFailure(new Error("You've reached your usage limit for GPT-6.2 Sol.")).code,
      "rate_limit_exceeded",
    );
    NodeAssert.equal(
      classifyFailure(new Error("ChatGPT Web returned an empty response.")).code,
      "chatgpt_web_error",
    );
  });
});
