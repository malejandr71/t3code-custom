import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../CodexDeveloperInstructions.ts";
import {
  CHATGPT_WEB_ADDITIONAL_CONTEXT,
  FALLBACK_CHATGPT_WEB_MODELS,
  parseBridgeModelsPayload,
  parseCachedWebModels,
  parseChatGptWebAuthJson,
} from "./ChatGptWebDriver.ts";

describe("ChatGptWebDriver", () => {
  it("keeps additionalContext entries within Codex per-entry byte limits", () => {
    for (const [key, entry] of Object.entries(CHATGPT_WEB_ADDITIONAL_CONTEXT)) {
      const bytes = Buffer.byteLength(entry.value, "utf8");
      NodeAssert.ok(
        bytes <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key} exceeded ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES} bytes (${bytes})`,
      );
    }
    const combined = Object.values(CHATGPT_WEB_ADDITIONAL_CONTEXT)
      .map((entry) => entry.value)
      .join("\n");
    NodeAssert.ok(combined.includes("request_secret"));
    NodeAssert.ok(combined.includes("sudo"));
    NodeAssert.ok(combined.includes("view_image"));
    NodeAssert.ok(combined.includes("NEVER claim inability"));
  });

  it("provides fallback Web models with gpt-6.2-sol as default", () => {
    NodeAssert.ok(FALLBACK_CHATGPT_WEB_MODELS.length >= 6);
    NodeAssert.equal(
      FALLBACK_CHATGPT_WEB_MODELS.find((model) => model.isDefault)?.slug,
      "chatgpt-web/gpt-6.2-sol",
    );
  });

  it("parses visible chatgpt-web/* models from models_cache.json", () => {
    const raw = JSON.stringify({
      models: [
        { slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", visibility: "list" },
        {
          slug: "chatgpt-web/gpt-6.2-sol",
          display_name: "GPT-6.2 Sol (Web)",
          visibility: "list",
          supported_in_api: true,
          default_reasoning_level: "high",
          supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }],
        },
        {
          slug: "chatgpt-web/light",
          display_name: "Hidden",
          visibility: "hide",
          supported_in_api: true,
        },
      ],
    });
    const parsed = parseCachedWebModels(raw);
    NodeAssert.equal(parsed.length, 1);
    NodeAssert.equal(parsed[0]?.slug, "chatgpt-web/gpt-6.2-sol");
    NodeAssert.equal(parsed[0]?.name, "GPT-6.2 Sol (Web)");
    NodeAssert.equal(parsed[0]?.isDefault, true);
    NodeAssert.equal(parsed[0]?.capabilities?.optionDescriptors?.[0]?.id, "reasoningEffort");
  });

  it("parses local ChatGPT Web auth.json JWT email and plan without remote account/read", () => {
    const payload = Buffer.from(
      JSON.stringify({
        email: "web-user@example.com",
        "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
      }),
      "utf8",
    ).toString("base64url");
    const raw = JSON.stringify({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: `header.${payload}.sig`,
        access_token: "tok",
      },
    });
    const parsed = parseChatGptWebAuthJson(raw);
    NodeAssert.equal(parsed.authenticated, true);
    NodeAssert.equal(parsed.authType, "chatgpt");
    NodeAssert.equal(parsed.email, "web-user@example.com");
    NodeAssert.equal(parsed.planLabel, "ChatGPT Plus Subscription");
    NodeAssert.equal(parseChatGptWebAuthJson("{}").authenticated, false);
    NodeAssert.equal(parseChatGptWebAuthJson("not-json").authenticated, false);
  });

  it("parses OpenAI-style /v1/models payloads from the local ChatGPT Web bridge", () => {
    const parsed = parseBridgeModelsPayload({
      data: [
        { id: "gpt-5.3-codex" },
        { id: "chatgpt-web/gpt-6.2-sol", display_name: "GPT-6.2 Sol (Web)" },
        { id: "chatgpt-web/gpt-6.2-sol-mini" },
      ],
    });
    NodeAssert.equal(parsed.length, 2);
    NodeAssert.equal(parsed[0]?.slug, "chatgpt-web/gpt-6.2-sol");
    NodeAssert.equal(parsed[0]?.isDefault, true);
    NodeAssert.equal(parsed[1]?.slug, "chatgpt-web/gpt-6.2-sol-mini");
  });
});
