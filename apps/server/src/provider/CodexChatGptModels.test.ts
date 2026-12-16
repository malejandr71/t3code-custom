import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { chatGptModels } from "./CodexChatGptModels.ts";
import {
  resolveManagedChatGptModels,
  type CachedChatGptModelCatalog,
} from "./Drivers/CodexManagedProvider.ts";

it.effect(
  "uses each selected profile's token and the server's visible catalog order and names",
  () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          assert.strictEqual(request.url, "https://api.openai.com/v1/models");
          requests.push(request.headers.authorization!);
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                models:
                  request.headers.authorization === "Bearer account-a"
                    ? [
                        {
                          slug: "second",
                          display_name: "Second from OpenAI",
                          visibility: "list",
                          default_reasoning_level: "low",
                          supported_reasoning_levels: [
                            { effort: "low", description: "Fast" },
                            { effort: "high", description: "Deep" },
                          ],
                        },
                        {
                          slug: "hidden",
                          display_name: "Hidden",
                          visibility: "hidden",
                          default_reasoning_level: null,
                          supported_reasoning_levels: null,
                        },
                        {
                          slug: "first",
                          display_name: "First from OpenAI",
                          visibility: "list",
                          default_reasoning_level: "high",
                          supported_reasoning_levels: [{ effort: "high", description: "Deep" }],
                        },
                      ]
                    : [
                        {
                          slug: "account-b-only",
                          display_name: "B",
                          visibility: "list",
                          default_reasoning_level: null,
                          supported_reasoning_levels: null,
                        },
                      ],
              }),
            ),
          );
        }),
      );
      const native = [
        {
          slug: "first",
          name: "Cached first",
          isCustom: false,
          capabilities: { optionDescriptors: [] },
        },
        { slug: "not-entitled", name: "Cached other", isCustom: false, capabilities: null },
      ];
      const a = yield* chatGptModels("account-a", native).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
      assert.deepEqual(
        a.map((model) => [model.slug, model.name]),
        [
          ["second", "Second from OpenAI"],
          ["first", "First from OpenAI"],
        ],
      );
      assert.deepEqual(a[1]!.capabilities, native[0]!.capabilities);
      assert.deepEqual(a[0]!.capabilities?.optionDescriptors, [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "low", label: "Low", isDefault: true },
            { id: "high", label: "High" },
          ],
          currentValue: "low",
        },
      ]);
      const b = yield* chatGptModels("account-b", native).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
      assert.deepEqual(
        b.map((model) => model.slug),
        ["account-b-only"],
      );
      assert.isNull(b[0]!.capabilities);
      assert.deepEqual(requests, ["Bearer account-a", "Bearer account-b"]);
    }),
);

it.effect(
  "preserves cached or native Codex models when ChatGPT model catalog fetch fails",
  () =>
    Effect.gen(function* () {
      let cache: CachedChatGptModelCatalog | undefined;
      const nativeA = [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: { optionDescriptors: [] },
        },
      ];
      const remoteA = [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4 (ChatGPT)",
          isCustom: false,
          capabilities: null,
        },
      ];

      // 1. Successful fetch populates cache for rev-a.
      const ok = yield* resolveManagedChatGptModels({
        fetchModels: Effect.succeed(remoteA),
        revision: "rev-a",
        nativeModels: nativeA,
        getCache: () => cache,
        setCache: (next) => {
          cache = next;
        },
      });
      assert.deepEqual(ok, remoteA);

      // 2. Transport failure on rev-a reuses cached models and merges native capabilities.
      const fallbackCached = yield* resolveManagedChatGptModels({
        fetchModels: Effect.fail("transport-error"),
        revision: "rev-a",
        nativeModels: nativeA,
        getCache: () => cache,
        setCache: (next) => {
          cache = next;
        },
      });
      assert.deepEqual(
        fallbackCached.map((m) => [m.slug, m.name]),
        [["gpt-5.4", "GPT-5.4 (ChatGPT)"]],
      );
      assert.deepEqual(fallbackCached[0]!.capabilities, nativeA[0]!.capabilities);

      // 3. Revision switch (rev-b) ignores rev-a cache and falls back to native models.
      const nativeB = [{ slug: "gpt-5.3-codex", name: "GPT-5.3 Codex", isCustom: false, capabilities: null }];
      const fallbackNative = yield* resolveManagedChatGptModels({
        fetchModels: Effect.fail("transport-error"),
        revision: "rev-b",
        nativeModels: nativeB,
        getCache: () => cache,
        setCache: (next) => {
          cache = next;
        },
      });
      assert.deepEqual(fallbackNative, nativeB);

      // 4. Empty cache + empty native models still propagates the error.
      const exit = yield* Effect.exit(
        resolveManagedChatGptModels({
          fetchModels: Effect.fail("transport-error"),
          revision: "rev-b",
          nativeModels: [],
          getCache: () => cache,
          setCache: (next) => {
            cache = next;
          },
        }),
      );
      assert.strictEqual(exit._tag, "Failure");
    }),
);
