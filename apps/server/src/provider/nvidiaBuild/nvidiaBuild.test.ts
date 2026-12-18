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
  normalizeNvidiaBaseUrl,
  parseNvidiaModelsPayload,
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
  it("normalizes base URLs and preserves all returned models sorted by capability", () => {
    NodeAssert.equal(normalizeNvidiaBaseUrl(undefined), DEFAULT_NVIDIA_BUILD_BASE_URL);
    NodeAssert.equal(
      normalizeNvidiaBaseUrl("https://integrate.api.nvidia.com/v1///"),
      DEFAULT_NVIDIA_BUILD_BASE_URL,
    );

    const parsed = parseNvidiaModelsPayload({
      object: "list",
      data: [
        { id: "nvidia/embed-qa-4", owned_by: "nvidia" },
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
        { id: "google/gemma-3-12b-it", owned_by: "google" },
      ],
    });

    NodeAssert.equal(parsed.length, 4);
    NodeAssert.equal(parsed[0]?.slug, "moonshotai/kimi-k3.1-pro");
    NodeAssert.equal(parsed[0]?.isDefault, true);
    NodeAssert.equal(parsed[0]?.supportsVision, true);
    NodeAssert.equal(parsed[0]?.supportsTools, true);
    NodeAssert.equal(parsed[0]?.supportsThinking, true);
    NodeAssert.equal(parsed[3]?.slug, "nvidia/embed-qa-4");
  });

  it("fetches live models from /models and caches them for offline fallback", async () => {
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
                id: "nvidia/nemotron-3-ultra-550b-a55b",
                supports_tools: true,
                supports_thinking: true,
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
    NodeAssert.ok(NodeFS.existsSync(cacheFile));

    // Close server and verify disk cache fallback works.
    await new Promise<void>((resolve) => {
      servers.pop()!.close(() => resolve());
    });
    const cached = await fetchNvidiaBuildModels({
      baseUrl,
      apiKey: "nvapi-test-token",
      cacheFile,
    });
    NodeAssert.equal(cached.source, "cache");
    NodeAssert.equal(cached.models.length, 2);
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
      model: "moonshotai/kimi-k3.1-pro",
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
          model: "google/gemma-3-4b-it",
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
});
