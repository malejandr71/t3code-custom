import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import { applyGeminiWebAccount, geminiWebModels } from "./GeminiWebModels.ts";

describe("geminiWebModels", () => {
  it("lists the account's Gemini Web tiers under their Web names", () => {
    const models = geminiWebModels([
      { title: "Auto", mode_category: "MODE_CATEGORY_FLASH_LITE" },
      { title: "Helium", mode_category: "MODE_CATEGORY_FAST" },
      { title: "Neon", mode_category: "MODE_CATEGORY_PRO" },
    ]);
    NodeAssert.deepEqual(
      models.map((model) => [model.slug, model.name, model.isDefault]),
      [
        ["gemini-4-neon", "Neon", true],
        ["gemini-4-hydrogen", "Helium", false],
        ["gemini-3.6-flash", "Auto", false],
      ],
    );
  });

  it("falls back to Auto before the account's models are synced", () => {
    NodeAssert.deepEqual(
      geminiWebModels([]).map((model) => model.name),
      ["Auto"],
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
    NodeAssert.equal(next.auth.label, "Gemini Web");
    NodeAssert.equal(next.auth.email, "someone@example.com");
    NodeAssert.equal(next.models.length, 1);
  });
});
