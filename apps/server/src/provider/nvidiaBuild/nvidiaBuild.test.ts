// oxlint-disable effecttsgo/node-builtin-import -- Unit tests for standalone Nvidia Build ACP helper modules.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, it } from "vite-plus/test";

import {
  DEFAULT_NVIDIA_BUILD_BASE_URL,
  fetchNvidiaBuildModels,
  isLikelyNonChatModel,
  normalizeNvidiaBaseUrl,
  parseNvidiaModelsPayload,
  splitNvidiaModelsPayload,
} from "./modelCatalog.ts";
import {
  NvidiaAuthError,
  NvidiaToolsUnsupportedError,
  streamNvidiaChatCompletion,
} from "./openaiClient.ts";

const servers: NodeHttp.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

async function startMockServer(
  handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void,
): Promise<string> {
  const server = NodeHttp.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric port");
  }
  return `http://127.0.0.1:${addr.port}/v1`;
}

describe("nvidiaBuild.modelCatalog", () => {
  it("normalizes base URLs, filters non-chat models, and picks a working default", () => {
    NodeAssert.equal(normalizeNvidiaBaseUrl(undefined), DEFAULT_NVIDIA_BUILD_BASE_URL);
    NodeAssert.equal(
      normalizeNvidiaBaseUrl("https://integrate.api.nvidia.com/v1///"),
      DEFAULT_NVIDIA_BUILD_BASE_URL,
    );

    const payload = {
      object: "list",
      data: [
        { id: "nvidia/embed-qa-4", owned_by: "nvidia" },
        {
          id: "nvidia/nemotron-3.5-decision-8b",
          owned_by: "nvidia",
          supported_endpoints: ["/v1/decisions", "/v1/systemone"],
        },
        {
          id: "perplexity-ai/pplx-decider-v1.3",
          owned_by: "perplexity-ai",
          supported_endpoints: ["/v1/decisions", "/v1/systemone"],
        },
        {
          id: "qwen/qwen4-35b-a3b",
          owned_by: "qwen",
          model_type: "vlm",
          supports_tools: true,
          supports_thinking: true,
          context_window: 1048576,
        },
        {
          id: "moonshotai/kimi-k3.1-pro",
          owned_by: "moonshotai",
          model_type: "vlm",
          supports_tools: true,
          supports_thinking: true,
        },
        {
          id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
          owned_by: "nvidia",
          model_type: "vlm",
          supports_tools: true,
          supports_thinking: true,
        },
        { id: "google/gemma-3-12b-it", owned_by: "google" },
        { id: "nvidia/llama-3.1-nemotron-safety-guard-8b-v3", owned_by: "nvidia" },
        { id: "nvidia/riva-translate-4b-instruct-v2", owned_by: "nvidia" },
        { id: "bigcode/starcoder2-15b", owned_by: "bigcode" },
      ],
    };

    const split = splitNvidiaModelsPayload(payload);
    NodeAssert.equal(split.chatModels.length, 7);
    NodeAssert.equal(split.nonChatModels.length, 3);
    NodeAssert.deepEqual(
      split.nonChatModels.map((m) => m.slug),
      ["nvidia/embed-qa-4", "nvidia/nemotron-3.5-decision-8b", "perplexity-ai/pplx-decider-v1.3"],
    );

    const parsed = parseNvidiaModelsPayload(payload);
    NodeAssert.equal(parsed[0]?.slug, "nvidia/nemotron-3.5-super-vl-120b-a12b");
    NodeAssert.equal(parsed[0]?.isDefault, true);
    NodeAssert.equal(parsed[0]?.supportsVision, true);
    NodeAssert.equal(parsed[0]?.supportsTools, true);
    NodeAssert.equal(parsed[0]?.supportsThinking, true);

    const guard = parsed.find((m) => m.slug === "nvidia/llama-3.1-nemotron-safety-guard-8b-v3");
    const translate = parsed.find((m) => m.slug === "nvidia/riva-translate-4b-instruct-v2");
    const starcoder = parsed.find((m) => m.slug === "bigcode/starcoder2-15b");
    NodeAssert.equal(guard?.supportsTools, false);
    NodeAssert.equal(translate?.supportsTools, false);
    NodeAssert.equal(starcoder?.supportsTools, false);
    NodeAssert.equal(isLikelyNonChatModel({ slug: "nvidia/nemotron-3.5-decision-8b" }), true);
    NodeAssert.equal(
      isLikelyNonChatModel({ slug: "nvidia/nemotron-3.5-super-vl-120b-a12b" }),
      false,
    );
  });

  it("fetches live models from /models and filters non-chat entries from legacy caches", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nv-catalog-"));
    tempDirs.push(tmpDir);
    const cacheFile = NodePath.join(tmpDir, "models-cache.json");

    let seenAuthHeader: string | undefined;
    const baseUrl = await startMockServer((req, res) => {
      if (req.url === "/v1/models") {
        seenAuthHeader = req.headers.authorization;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "nvidia/nemotron-3.5-super-vl-120b-a12b",
                supports_tools: true,
                supports_thinking: true,
              },
              {
                id: "nvidia/nemotron-3.5-decision-8b",
                supported_endpoints: ["/v1/decisions", "/v1/systemone"],
              },
              { id: "z-ai/glm-5.3-flash", supports_tools: true, supports_thinking: true },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const live = await fetchNvidiaBuildModels({
      baseUrl,
      apiKey: "nvapi-test-token",
      cacheFile,
    });
    NodeAssert.equal(seenAuthHeader, "Bearer nvapi-test-token");
    NodeAssert.equal(live.source, "live");
    NodeAssert.equal(live.authRejected, false);
    NodeAssert.equal(live.models.length, 2);
    NodeAssert.equal(live.nonChatModels.length, 1);
    NodeAssert.equal(live.nonChatModels[0]?.slug, "nvidia/nemotron-3.5-decision-8b");
    NodeAssert.ok(NodeFS.existsSync(cacheFile));

    await new Promise<void>((resolve) => {
      servers.pop()!.close(() => resolve());
    });
    NodeFS.writeFileSync(
      cacheFile,
      JSON.stringify({
        updatedAt: "2026-12-20T00:00:00Z",
        models: [
          {
            slug: "nvidia/nemotron-3.5-super-vl-120b-a12b",
            name: "nvidia/nemotron-3.5-super-vl-120b-a12b",
            shortName: "nemotron-3.5-super-vl-120b-a12b",
            supportsTools: true,
            supportsThinking: true,
            supportsVision: true,
          },
          {
            slug: "nvidia/nemotron-3.5-decision-8b",
            name: "nvidia/nemotron-3.5-decision-8b",
            shortName: "nemotron-3.5-decision-8b",
            supportedEndpoints: ["/v1/decisions", "/v1/systemone"],
            supportsTools: false,
            supportsThinking: false,
            supportsVision: false,
          },
        ],
      }),
    );
    const cached = await fetchNvidiaBuildModels({
      baseUrl,
      apiKey: "nvapi-test-token",
      cacheFile,
    });
    NodeAssert.equal(cached.source, "cache");
    NodeAssert.equal(cached.models.length, 1);
    NodeAssert.equal(cached.models[0]?.slug, "nvidia/nemotron-3.5-super-vl-120b-a12b");
    NodeAssert.equal(cached.nonChatModels.length, 1);
    NodeAssert.equal(cached.nonChatModels[0]?.slug, "nvidia/nemotron-3.5-decision-8b");
  });
});

describe("nvidiaBuild.openaiClient", () => {
  it("streams reasoning_content, inline <think> tags, text deltas, and tool_calls", async () => {
    const baseUrl = await startMockServer((req, res) => {
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const events = [
          { choices: [{ delta: { reasoning_content: "Planning step. " } }] },
          { choices: [{ delta: { content: "<think>Checking</think>Hello " } }] },
          { choices: [{ delta: { content: "world!" } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      function: { name: "read_file", arguments: '{"path":' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        ];
        for (const ev of events) {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    let thoughtStream = "";
    let textStream = "";
    const result = await streamNvidiaChatCompletion({
      baseUrl,
      apiKey: "nvapi-test",
      model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      messages: [{ role: "user", content: "Hi" }],
      onThought: (d) => {
        thoughtStream += d;
      },
      onDelta: (d) => {
        textStream += d;
      },
    });

    NodeAssert.equal(thoughtStream, "Planning step. Checking");
    NodeAssert.equal(textStream, "Hello world!");
    NodeAssert.equal(result.content, "Hello world!");
    NodeAssert.equal(result.reasoningContent, "Planning step. Checking");
    NodeAssert.equal(result.toolCalls.length, 1);
    NodeAssert.equal(result.toolCalls[0]?.function.name, "read_file");
    NodeAssert.equal(result.toolCalls[0]?.function.arguments, '{"path":"README.md"}');
    NodeAssert.equal(result.finishReason, "tool_calls");
  });

  it("retries without reasoning_effort when an SSE 200 response emits invalid_request_error", async () => {
    const seenEfforts: Array<unknown> = [];
    const baseUrl = await startMockServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { reasoning_effort?: unknown };
        seenEfforts.push(parsed.reasoning_effort);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (seenEfforts.length === 1) {
          res.write(
            `data: ${JSON.stringify({
              error: { message: "Invalid request", type: "invalid_request_error", code: 400 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    const result = await streamNvidiaChatCompletion({
      baseUrl,
      apiKey: "nvapi-test",
      model: "qwen/qwen4-35b-a3b",
      reasoningEffort: "medium",
      messages: [{ role: "user", content: "Hi" }],
    });

    NodeAssert.deepEqual(seenEfforts, ["medium", undefined]);
    NodeAssert.equal(result.content, "OK");
  });

  it("retries 429 honoring Retry-After and surfaces friendly DEGRADED/account errors", async () => {
    let calls = 0;
    const baseUrl = await startMockServer((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "0.5" });
        res.end(JSON.stringify({ status: 429, title: "Too Many Requests" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Recovered" }, finish_reason: "stop" }] })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const recovered = await streamNvidiaChatCompletion({
      baseUrl,
      apiKey: "nvapi-test",
      model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      messages: [{ role: "user", content: "Hi" }],
      retryBaseDelayMs: 10,
    });
    NodeAssert.equal(calls, 2);
    NodeAssert.equal(recovered.content, "Recovered");

    const degradedUrl = await startMockServer((_req, res) => {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: 400,
          title: "Bad Request",
          detail: "Function id 'abc': DEGRADED function cannot be invoked",
        }),
      );
    });
    await NodeAssert.rejects(
      () =>
        streamNvidiaChatCompletion({
          baseUrl: degradedUrl,
          apiKey: "nvapi-test",
          model: "nvidia/nemotron-3-ultra-550b-a55b",
          messages: [{ role: "user", content: "Hi" }],
        }),
      (err: unknown) => {
        NodeAssert.ok(err instanceof Error);
        NodeAssert.match(err.message, /degraded on NVIDIA servers/i);
        return true;
      },
    );

    const notFoundUrl = await startMockServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: 404,
          title: "Not Found",
          detail: "Function 'xyz': Not found for account 'acct1'",
        }),
      );
    });
    await NodeAssert.rejects(
      () =>
        streamNvidiaChatCompletion({
          baseUrl: notFoundUrl,
          apiKey: "nvapi-test",
          model: "google/gemma-3-12b-it",
          messages: [{ role: "user", content: "Hi" }],
        }),
      (err: unknown) => {
        NodeAssert.ok(err instanceof Error);
        NodeAssert.match(err.message, /not available for your account/i);
        return true;
      },
    );
  });

  it("throws typed errors for 401 auth failure and unsupported tools", async () => {
    const authFailUrl = await startMockServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
    });
    await NodeAssert.rejects(
      () =>
        streamNvidiaChatCompletion({
          baseUrl: authFailUrl,
          apiKey: "nvapi-bad",
          model: "google/gemma-3-12b-it",
          messages: [{ role: "user", content: "Hi" }],
        }),
      NvidiaAuthError,
    );

    const noToolsUrl = await startMockServer((_req, res) => {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Model does not support tools" } }));
    });
    await NodeAssert.rejects(
      () =>
        streamNvidiaChatCompletion({
          baseUrl: noToolsUrl,
          apiKey: "nvapi-ok",
          model: "google/gemma-3-4b-it",
          messages: [{ role: "user", content: "Hi" }],
          tools: [
            {
              type: "function",
              function: { name: "bash", description: "run", parameters: { type: "object" } },
            },
          ],
        }),
      NvidiaToolsUnsupportedError,
    );
  });

  it("falls back to lower max_tokens and parses application/json replies", async () => {
    const seenMaxTokens: Array<number> = [];
    const baseUrl = await startMockServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { max_tokens: number };
        seenMaxTokens.push(parsed.max_tokens);
        if (seenMaxTokens.length === 1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "max_tokens exceeds limit" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "JSON reply" }, finish_reason: "stop" }],
          }),
        );
      });
    });

    const result = await streamNvidiaChatCompletion({
      baseUrl,
      apiKey: "nvapi-test",
      model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
      messages: [{ role: "user", content: "Hi" }],
    });
    NodeAssert.deepEqual(seenMaxTokens, [16_384, 4_096]);
    NodeAssert.equal(result.content, "JSON reply");
  });
});
