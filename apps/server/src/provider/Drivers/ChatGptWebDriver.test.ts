import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import { ChatGptWebDriver } from "./ChatGptWebDriver.ts";
import { BUILTIN_CHATGPT_WEB_MODELS, modelsForCapabilities } from "../chatgptWeb/modelCatalog.ts";

describe("ChatGptWebDriver", () => {
  it("exposes self-hosted metadata and default settings without external launcher fields", () => {
    NodeAssert.equal(ChatGptWebDriver.driverKind, "chatgptWeb");
    NodeAssert.equal(ChatGptWebDriver.metadata.displayName, "ChatGPT Web");
    NodeAssert.equal(ChatGptWebDriver.metadata.hasDefaultInstance, true);
    NodeAssert.equal(ChatGptWebDriver.metadata.supportsMultipleInstances, true);

    const defaults = ChatGptWebDriver.defaultConfig();
    NodeAssert.equal(defaults.enabled, true);
    NodeAssert.equal(defaults.useTemporaryChats, false);
    NodeAssert.equal(defaults.authMethodId, "chatgpt-browser-signin");
    NodeAssert.equal(defaults.profileDir, "");
    NodeAssert.equal(defaults.browserPath, "");
  });

  it("provides ChatGPT Web model catalog defaulting to chatgpt-web/gpt-6.2-sol", () => {
    const models = modelsForCapabilities({
      solAvailable: true,
      extraHighAvailable: true,
      proAvailable: true,
    });
    NodeAssert.ok(BUILTIN_CHATGPT_WEB_MODELS.length >= 6);
    NodeAssert.equal(models.find((model) => model.isDefault)?.slug, "chatgpt-web/gpt-6.2-sol");
    NodeAssert.ok(models.some((model) => model.slug === "chatgpt-web/gpt-6-pro"));
  });
});
