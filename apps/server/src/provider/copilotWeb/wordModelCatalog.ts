import type { CopilotWebModelSpec } from "./modelCatalog.ts";

export const DEFAULT_WORD_COPILOT_MODEL_ID = "claude-opus-5.5";
export const DEFAULT_WORD_COPILOT_GPT_MODEL_ID = "word-gpt-6.2-sol";

export const WORD_COPILOT_MODELS: ReadonlyArray<CopilotWebModelSpec> = [
  {
    id: "claude-opus-5.5",
    slug: "word-opus-5.5",
    backend: "word",
    xavierModelId: "Opus55",
    displayName: "Opus 5.5 (Word)",
    uiGroup: "Claude",
    uiLabel: "Opus 5.5",
    description:
      "Anthropic Claude Opus 5.5 via Microsoft Word Copilot (direct OfficeAgent AugLoop API).",
    effort: "medium",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: false,
    aliases: [
      "opus-5.5",
      "opus",
      "opus55",
      "claude-opus",
      "claude-opus-5-5",
      "word-opus-5.5",
      "word-claude-opus-5.5",
      "copilot-opus-5.5",
    ],
  },
  {
    id: "claude-sonnet-5.5",
    slug: "word-sonnet-5.5",
    backend: "word",
    xavierModelId: "anthropic-claude-sonnet-5-5",
    displayName: "Sonnet 5.5 (Word)",
    uiGroup: "Claude",
    uiLabel: "Sonnet 5.5",
    description:
      "Anthropic Claude Sonnet 5.5 via Microsoft Word Copilot (direct OfficeAgent AugLoop API).",
    effort: "high",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: false,
    aliases: [
      "sonnet-5.5",
      "sonnet",
      "sonnet55",
      "anthropic-claude-sonnet-5-5",
      "claude-sonnet",
      "claude-sonnet-5-5",
      "word-sonnet-5.5",
      "word-claude-sonnet-5.5",
      "copilot-sonnet-5.5",
    ],
  },
  {
    id: "word-gpt-6.2-sol",
    slug: "word-gpt-6.2-sol",
    backend: "word",
    xavierModelId: "Gpt5Slot12",
    displayName: "GPT-6.2 Sol (Word)",
    uiGroup: "GPT",
    uiLabel: "GPT-6.2 Sol",
    description: "OpenAI GPT-6.2 Sol via Microsoft Word Copilot (direct OfficeAgent AugLoop API).",
    effort: "medium",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: false,
    aliases: [
      "gpt-6.2-sol",
      "gpt-6.2",
      "gpt62sol",
      "gpt5slot12",
      "sol-6.2",
      "gpt-6-2-sol",
      "copilot-gpt-6.2-sol",
    ],
  },
  {
    id: "word-gpt-6.1-sol",
    slug: "word-gpt-6.1-sol",
    backend: "word",
    xavierModelId: "GPT6-sol",
    displayName: "GPT-6.1 Sol (Word)",
    uiGroup: "GPT",
    uiLabel: "GPT-6.1 Sol",
    description: "OpenAI GPT-6.1 Sol via Microsoft Word Copilot (direct OfficeAgent AugLoop API).",
    effort: "low",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: false,
    aliases: [
      "gpt-6.1-sol",
      "gpt-6.1",
      "gpt-6-sol",
      "gpt6-sol",
      "gpt61sol",
      "sol-6.1",
      "gpt-6-1-sol",
      "copilot-gpt-6.1-sol",
    ],
  },
  {
    id: "word-auto",
    slug: "word-auto",
    backend: "word",
    xavierModelId: "Auto",
    displayName: "Auto (Word)",
    uiLabel: "Auto",
    description: "Microsoft Word Copilot automatic model router (Best model for the task).",
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: false,
    aliases: ["auto", "best", "copilot-auto"],
  },
];

function normalizeWordKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^word[-_/]?copilot[-_/]?web[/:]/, "")
    .replace(/^copilot[-_/]?word[/:]/, "")
    .replace(/^word[/:]/, "")
    .replace(/^copilot[-_/]?web[/:]/, "")
    .replace(/^copilot[/:]/, "")
    .replace(/\s+/g, "-");
}

export function resolveWordCopilotModel(
  requested?: string,
  catalog: ReadonlyArray<CopilotWebModelSpec> = WORD_COPILOT_MODELS,
): CopilotWebModelSpec {
  const key = normalizeWordKey(requested ?? "");
  if (!key) {
    return catalog.find((m) => m.id === DEFAULT_WORD_COPILOT_MODEL_ID) ?? catalog[0]!;
  }

  const exactId = catalog.find(
    (m) =>
      normalizeWordKey(m.id) === key ||
      normalizeWordKey(m.slug) === key ||
      m.aliases.some((alias) => normalizeWordKey(alias) === key),
  );
  if (exactId) return exactId;

  const exactLabel = catalog.find((m) => normalizeWordKey(m.uiLabel) === key);
  if (exactLabel) return exactLabel;

  if (key.includes("opus")) {
    return catalog.find((m) => m.id === "claude-opus-5.5") ?? catalog[0]!;
  }
  if (key.includes("sonnet") || key.includes("haiku")) {
    return catalog.find((m) => m.id === "claude-sonnet-5.5") ?? catalog[0]!;
  }
  if (key.includes("6.1") || key.includes("6-1") || key.includes("gpt6-sol")) {
    return catalog.find((m) => m.id === "word-gpt-6.1-sol") ?? catalog[0]!;
  }
  if (key.includes("gpt") || key.includes("sol")) {
    return catalog.find((m) => m.id === "word-gpt-6.2-sol") ?? catalog[0]!;
  }
  if (key === "auto" || key === "best") {
    return catalog.find((m) => m.id === "word-auto") ?? catalog[0]!;
  }

  return catalog.find((m) => m.id === DEFAULT_WORD_COPILOT_MODEL_ID) ?? catalog[0]!;
}
