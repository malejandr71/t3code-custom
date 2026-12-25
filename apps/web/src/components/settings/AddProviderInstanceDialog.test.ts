import { describe, expect, it } from "vite-plus/test";

import {
  allocateNextBridgePort,
  buildMiddlewareAccountPreset,
  resolveWizardNavigation,
  type MiddlewareAccountPresetKind,
} from "./AddProviderInstanceDialog.logic";

describe("resolveWizardNavigation", () => {
  const invalidId = { instanceIdError: "Instance ID is required." };

  // regression: #2813 the wizard advanced past an invalid instance id
  it("blocks Next from Identity to Config while the instance id is invalid", () => {
    expect(resolveWizardNavigation(1, 2, 3, invalidId)).toEqual({
      kind: "blocked",
      step: 1,
      error: "Instance ID is required.",
    });
  });
});

const bridgeInstance = (port: string, home = "~/.t3/copilot-web/accounts/other") => ({
  driver: "claudeAgent",
  environment: [
    { name: "COPILOT_WEB_HOME", value: home, sensitive: false },
    { name: "COPILOT_WEB_BRIDGE_PORT", value: port, sensitive: false },
  ],
});

const ALL_KINDS: ReadonlyArray<MiddlewareAccountPresetKind> = [
  "copilot_claude",
  "copilot_gpt",
  "word_copilot_claude",
  "word_copilot_gpt",
  "antigravity_google",
];

describe("allocateNextBridgePort", () => {
  it("starts at 18792 when nothing is configured", () => {
    expect(allocateNextBridgePort({})).toBe(18792);
    expect(allocateNextBridgePort(undefined)).toBe(18792);
  });

  it("never hands out the reserved primary port 18791", () => {
    expect(allocateNextBridgePort({}, 18791)).toBe(18792);
  });

  it("skips ports claimed by any configured instance", () => {
    const instances = {
      a: bridgeInstance("18792"),
      b: bridgeInstance("18793"),
      c: bridgeInstance("18795"),
    };
    expect(allocateNextBridgePort(instances)).toBe(18794);
  });

  it("ignores unrelated variables and malformed port values", () => {
    const instances = {
      a: { environment: [{ name: "OTHER_PORT", value: "18792" }] },
      b: { environment: [{ name: "COPILOT_WEB_BRIDGE_PORT", value: "not-a-port" }] },
      c: {},
    };
    expect(allocateNextBridgePort(instances)).toBe(18792);
  });

  it("accepts an array of instances", () => {
    expect(allocateNextBridgePort([bridgeInstance("18792")])).toBe(18793);
  });
});

describe("buildMiddlewareAccountPreset", () => {
  it("builds an isolated Copilot · Claude account", () => {
    expect(buildMiddlewareAccountPreset("copilot_claude", {}, [])).toEqual({
      kind: "copilot_claude",
      driver: "claudeAgent",
      instanceId: "copilot_web_claude_2",
      label: "Copilot · Claude (Account 2)",
      accountNumber: 2,
      accentColor: "#7B61FF",
      config: {
        binaryPath: "~/.t3/copilot-web/bin/claude-copilot-web",
        homePath: "~/.t3/copilot-web/accounts/copilot_web_claude_2/claude-home",
      },
      environment: [
        {
          name: "COPILOT_WEB_HOME",
          value: "~/.t3/copilot-web/accounts/copilot_web_claude_2",
          sensitive: false,
        },
        { name: "COPILOT_WEB_BRIDGE_PORT", value: "18792", sensitive: false },
      ],
    });
  });

  it("builds an isolated Copilot · GPT account", () => {
    expect(buildMiddlewareAccountPreset("copilot_gpt", {}, ["codex"])).toEqual({
      kind: "copilot_gpt",
      driver: "codex",
      instanceId: "copilot_web_codex_2",
      label: "Copilot · GPT (Account 2)",
      accountNumber: 2,
      accentColor: "#0078D4",
      config: {
        setupMode: "existing",
        binaryPath: "~/.t3/copilot-web/bin/codex-copilot-web",
      },
      environment: [
        {
          name: "COPILOT_WEB_HOME",
          value: "~/.t3/copilot-web/accounts/copilot_web_codex_2",
          sensitive: false,
        },
        { name: "COPILOT_WEB_BRIDGE_PORT", value: "18792", sensitive: false },
      ],
    });
  });

  it("builds isolated Word Copilot · Claude and Word Copilot · GPT accounts", () => {
    expect(buildMiddlewareAccountPreset("word_copilot_claude", {}, [])).toEqual({
      kind: "word_copilot_claude",
      driver: "claudeAgent",
      instanceId: "copilot_web_word_claude_2",
      label: "Word Copilot · Claude (Account 2)",
      accountNumber: 2,
      accentColor: "#2B579A",
      config: {
        binaryPath: "~/.t3/copilot-web/bin/claude-word-copilot-web",
        homePath: "~/.t3/copilot-web/accounts/copilot_web_word_claude_2/word-claude-home",
      },
      environment: [
        {
          name: "COPILOT_WEB_HOME",
          value: "~/.t3/copilot-web/accounts/copilot_web_word_claude_2",
          sensitive: false,
        },
        { name: "COPILOT_WEB_BRIDGE_PORT", value: "18792", sensitive: false },
      ],
    });
    expect(buildMiddlewareAccountPreset("word_copilot_gpt", {}, [])).toEqual({
      kind: "word_copilot_gpt",
      driver: "codex",
      instanceId: "copilot_web_word_codex_2",
      label: "Word Copilot · GPT (Account 2)",
      accountNumber: 2,
      accentColor: "#185ABD",
      config: {
        setupMode: "existing",
        binaryPath: "~/.t3/copilot-web/bin/codex-word-copilot-web",
      },
      environment: [
        {
          name: "COPILOT_WEB_HOME",
          value: "~/.t3/copilot-web/accounts/copilot_web_word_codex_2",
          sensitive: false,
        },
        { name: "COPILOT_WEB_BRIDGE_PORT", value: "18792", sensitive: false },
      ],
    });
  });

  it("builds an isolated Antigravity · Google account without a bridge port", () => {
    expect(buildMiddlewareAccountPreset("antigravity_google", {}, [])).toEqual({
      kind: "antigravity_google",
      driver: "antigravity",
      instanceId: "antigravity_google_2",
      label: "Antigravity · Google (Account 2)",
      accountNumber: 2,
      accentColor: "#4285F4",
      config: { authMethod: "gemini-api-key" },
      environment: [
        { name: "AGX_HOME", value: "~/.config/agx-google-antigravity_google_2", sensitive: false },
      ],
    });
  });

  it("is deterministic and skips ids and ports already in use", () => {
    const existing = {
      copilot_web_claude_2: bridgeInstance(
        "18792",
        "~/.t3/copilot-web/accounts/copilot_web_claude_2",
      ),
    };
    const first = buildMiddlewareAccountPreset("copilot_claude", existing, ["claudeAgent"]);
    expect(buildMiddlewareAccountPreset("copilot_claude", existing, ["claudeAgent"])).toEqual(
      first,
    );
    expect(first.instanceId).toBe("copilot_web_claude_3");
    expect(first.label).toBe("Copilot · Claude (Account 3)");
    expect(first.environment).toContainEqual({
      name: "COPILOT_WEB_BRIDGE_PORT",
      value: "18793",
      sensitive: false,
    });
    expect(first.environment).toContainEqual({
      name: "COPILOT_WEB_HOME",
      value: "~/.t3/copilot-web/accounts/copilot_web_claude_3",
      sensitive: false,
    });
  });

  it("respects ids reserved outside the configured instances", () => {
    expect(
      buildMiddlewareAccountPreset("copilot_gpt", {}, [
        "copilot_web_codex_2",
        "copilot_web_codex_3",
      ]).instanceId,
    ).toBe("copilot_web_codex_4");
  });

  it("gives successive accounts distinct ids, homes and ports across kinds", () => {
    const instances: Record<
      string,
      { readonly environment: ReadonlyArray<{ readonly name: string; readonly value: string }> }
    > = {};
    const created: Array<ReturnType<typeof buildMiddlewareAccountPreset>> = [];
    for (const kind of ["copilot_claude", "copilot_claude", "copilot_gpt"] as const) {
      const preset = buildMiddlewareAccountPreset(kind, instances, Object.keys(instances));
      instances[preset.instanceId] = { environment: preset.environment };
      created.push(preset);
    }
    expect(created.map((preset) => preset.instanceId)).toEqual([
      "copilot_web_claude_2",
      "copilot_web_claude_3",
      "copilot_web_codex_2",
    ]);
    const valueOf = (name: string) =>
      created.map((preset) => preset.environment.find((v) => v.name === name)?.value);
    expect(valueOf("COPILOT_WEB_BRIDGE_PORT")).toEqual(["18792", "18793", "18794"]);
    expect(new Set(valueOf("COPILOT_WEB_HOME")).size).toBe(3);
  });

  it("does not modify existing instances", () => {
    const existing = { copilot_web_codex_2: bridgeInstance("18792") };
    const snapshot = structuredClone(existing);
    for (const kind of ALL_KINDS) {
      const preset = buildMiddlewareAccountPreset(kind, existing, Object.keys(existing));
      expect(preset.instanceId).not.toBe("copilot_web_codex_2");
    }
    expect(existing).toEqual(snapshot);
  });

  it("never puts an email address in ids or labels", () => {
    for (const kind of ALL_KINDS) {
      const preset = buildMiddlewareAccountPreset(kind, {}, []);
      expect(preset.instanceId).not.toContain("@");
      expect(preset.label).not.toContain("@");
      expect(preset.instanceId).toMatch(/^[a-zA-Z][a-zA-Z0-9_-]*$/);
    }
  });
});
