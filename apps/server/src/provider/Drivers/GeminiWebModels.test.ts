import * as NodeAssert from "node:assert/strict";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, it } from "@effect/vitest";

import {
  applyGeminiWebAccount,
  geminiWebModels,
  readGeminiWebAccount,
  readGeminiWebGateway,
} from "./GeminiWebModels.ts";

const WEB_LEVELS = [
  { id: "low", label: "Low", description: "Fast and efficient" },
  { id: "medium", label: "Medium", description: "Balanced depth" },
  { id: "high", label: "High", description: "Extra thorough" },
];

function thinkingOf(model: ReturnType<typeof geminiWebModels>[number] | undefined) {
  const descriptor = model?.capabilities?.optionDescriptors?.[0];
  return descriptor?.type === "select"
    ? {
        id: descriptor.id,
        role: descriptor.role,
        values: descriptor.options.map((option) => option.id),
        currentValue: descriptor.currentValue,
      }
    : undefined;
}

describe("geminiWebModels", () => {
  it("lists the account's Gemini Web tiers under their Web names", () => {
    const models = geminiWebModels([
      { title: "Auto", mode_category: "MODE_CATEGORY_FLASH_LITE" },
      { title: "Helium", mode_category: "MODE_CATEGORY_FAST", thinking_levels: WEB_LEVELS },
      { title: "Neon", mode_category: "MODE_CATEGORY_PRO", thinking_levels: WEB_LEVELS },
    ]);
    NodeAssert.deepEqual(
      models.map((model) => [model.slug, model.name, model.isDefault === true]),
      [
        ["gemini-4-neon", "Gemini Neon", true],
        ["gemini-4-hydrogen", "Gemini Helium", false],
        ["gemini-3.6-flash", "Gemini Auto", false],
      ],
    );
    NodeAssert.deepEqual(models[0]?.aliases, ["antigravity-default", "gemini-neon"]);
  });

  it("accepts Antigravity's ID for the same model, so a mention reaches the Web account", () => {
    const [helium] = geminiWebModels([{ title: "Helium", mode_category: "MODE_CATEGORY_FAST" }]);
    NodeAssert.equal(helium?.slug, "gemini-4-hydrogen");
    NodeAssert.deepEqual(helium?.aliases, ["antigravity-default", "gemini-helium"]);
  });

  it("keeps a title that already names Gemini", () => {
    const [pro] = geminiWebModels([{ title: "Gemini 3 Pro", mode_category: "MODE_CATEGORY_PRO" }]);
    NodeAssert.equal(pro?.name, "Gemini 3 Pro");
    NodeAssert.deepEqual(pro?.aliases, ["antigravity-default", "gemini-3-pro"]);
  });

  it("offers the thinking levels Gemini Web lists for each model, and none for Auto", () => {
    const [neon, helium, auto] = geminiWebModels([
      { title: "Auto", mode_category: "MODE_CATEGORY_FLASH_LITE" },
      { title: "Helium", mode_category: "MODE_CATEGORY_FAST", thinking_levels: WEB_LEVELS },
      { title: "Neon", mode_category: "MODE_CATEGORY_PRO", thinking_levels: WEB_LEVELS },
    ]);
    NodeAssert.deepEqual(thinkingOf(neon), {
      id: "thought_level",
      role: "reasoning",
      values: ["low", "medium", "high"],
      currentValue: "low",
    });
    NodeAssert.deepEqual(thinkingOf(helium), {
      id: "thought_level",
      role: "reasoning",
      values: ["low", "medium", "high"],
      currentValue: "high",
    });
    NodeAssert.deepEqual(auto?.capabilities?.optionDescriptors, []);
  });

  it("uses Gemini Web's Low / Medium / High before the account's levels are synced", () => {
    const [neon] = geminiWebModels([{ title: "Neon", mode_category: "MODE_CATEGORY_PRO" }]);
    NodeAssert.deepEqual(thinkingOf(neon)?.values, ["low", "medium", "high"]);
  });

  it("falls back to Auto before the account's models are synced", () => {
    NodeAssert.deepEqual(
      geminiWebModels([]).map((model) => model.name),
      ["Gemini Auto"],
    );
  });
});

describe("applyGeminiWebAccount", () => {
  it("reports the Gemini Web sign-in instead of the API-key prompt", () => {
    const draft = {
      status: "warning",
      message: "Antigravity is installed. Connect with Gemini API key to load models.",
      auth: { status: "unknown", type: "gemini-api-key" },
      models: [],
    } as unknown as Parameters<typeof applyGeminiWebAccount>[0];
    const next = applyGeminiWebAccount(draft, {
      loggedIn: true,
      email: "someone@example.com",
      models: geminiWebModels([{ title: "Auto", mode_category: "MODE_CATEGORY_FLASH_LITE" }]),
    });
    NodeAssert.equal(next.status, "ready");
    NodeAssert.equal(next.message, undefined);
    NodeAssert.equal(next.auth.type, "gemini-web");
    NodeAssert.equal(next.auth.label, "Gemini Web");
    NodeAssert.equal(next.auth.email, "someone@example.com");
    NodeAssert.equal(next.models.length, 1);
  });

  it("asks for a Google sign-in when the account is signed out", () => {
    const draft = {
      status: "ready",
      auth: { status: "authenticated", type: "gemini-api-key" },
      models: [],
    } as unknown as Parameters<typeof applyGeminiWebAccount>[0];
    const next = applyGeminiWebAccount(draft, { loggedIn: false, models: [] });
    NodeAssert.equal(next.status, "warning");
    NodeAssert.equal(next.auth.status, "unauthenticated");
    NodeAssert.match(next.message ?? "", /Sign in with Google/);
  });
});

describe("AGX account files", () => {
  it.effect("reads the synced models with their levels, and the gateway's port and key", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        path.join(home, "session_state.json"),
        JSON.stringify({
          logged_in: true,
          email: "someone@example.com",
          available_models: [
            { id: "a", title: "Auto", mode_category: "MODE_CATEGORY_FLASH_LITE" },
            {
              id: "b",
              title: "Helium",
              mode_category: "MODE_CATEGORY_FAST",
              thinking_levels: WEB_LEVELS,
            },
          ],
        }),
      );
      yield* fs.writeFileString(
        path.join(home, "gateway_config.json"),
        JSON.stringify({
          port: 18085,
          keys: [
            { key: "old", enabled: false },
            { key: "local-key", enabled: true },
          ],
        }),
      );
      const account = yield* readGeminiWebAccount(home);
      NodeAssert.equal(account.loggedIn, true);
      NodeAssert.deepEqual(
        account.models.map((model) => model.name),
        ["Gemini Helium", "Gemini Auto"],
      );
      NodeAssert.deepEqual(yield* readGeminiWebGateway(home), { port: 18085, apiKey: "local-key" });
      NodeAssert.deepEqual(yield* readGeminiWebGateway(path.join(home, "missing")), {});
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
