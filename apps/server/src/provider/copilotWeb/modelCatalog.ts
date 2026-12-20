export interface CopilotWebModelSpec {
  readonly id: string;
  readonly slug: string;
  readonly xavierModelId?: string;
  readonly displayName: string;
  readonly uiGroup?: "Claude" | "GPT" | "Image generation";
  readonly uiLabel: string;
  readonly description: string;
  readonly contextWindow: number;
  readonly supportsTools: boolean;
  readonly supportsVision: boolean;
  readonly supportsImageGen?: boolean;
  readonly aliases: ReadonlyArray<string>;
}

export const DEFAULT_COPILOT_WEB_MODEL_ID = "claude-opus-5.5";

export const COPILOT_WEB_MODELS: ReadonlyArray<CopilotWebModelSpec> = [
  {
    id: "claude-opus-5.5",
    slug: "copilot-opus-5.5",
    xavierModelId: "Opus55Med",
    displayName: "Opus 5.5 (Copilot Web)",
    uiGroup: "Claude",
    uiLabel: "Opus 5.5",
    description: "Anthropic Claude Opus 5.5 via Microsoft PowerPoint Copilot.",
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: true,
    aliases: [
      "opus-5.5",
      "opus",
      "opus55med",
      "claude-opus",
      "claude-opus-5-5",
      "copilot-opus-5.5",
    ],
  },
  {
    id: "claude-sonnet-5.5",
    slug: "copilot-sonnet-5.5",
    xavierModelId: "Sonnet55",
    displayName: "Sonnet 5.5 (Copilot Web)",
    uiGroup: "Claude",
    uiLabel: "Sonnet 5.5",
    description: "Anthropic Claude Sonnet 5.5 via Microsoft PowerPoint Copilot.",
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: true,
    aliases: [
      "sonnet-5.5",
      "sonnet",
      "sonnet55",
      "claude-sonnet",
      "claude-sonnet-5-5",
      "copilot-sonnet-5.5",
    ],
  },
  {
    id: "gpt-6.3-astra",
    slug: "copilot-gpt-6.3-astra",
    xavierModelId: "Gpt63",
    displayName: "GPT-6.3 Astra (Copilot Web)",
    uiGroup: "GPT",
    uiLabel: "GPT-6.3 Astra",
    description: "OpenAI GPT-6.3 Astra via Microsoft PowerPoint Copilot.",
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: true,
    aliases: ["gpt-6.3", "gpt63", "astra-6.3", "gpt-6-3-astra", "copilot-gpt-6.3-astra"],
  },
  {
    id: "gpt-6.2-astra",
    slug: "copilot-gpt-6.2-astra",
    xavierModelId: "Gpt62",
    displayName: "GPT-6.2 Astra (Copilot Web)",
    uiGroup: "GPT",
    uiLabel: "GPT-6.2 Astra",
    description: "OpenAI GPT-6.2 Astra via Microsoft PowerPoint Copilot.",
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: true,
    aliases: ["gpt-6.2-astra", "gpt62", "astra-6.2", "gpt-6-2-astra", "copilot-gpt-6.2-astra"],
  },
  {
    id: "gpt-6.2-sol",
    slug: "copilot-gpt-6.2-sol",
    xavierModelId: "Gpt62Sol",
    displayName: "GPT-6.2 Sol (Copilot Web)",
    uiGroup: "GPT",
    uiLabel: "GPT-6.2 Sol",
    description: "OpenAI GPT-6.2 Sol via Microsoft PowerPoint Copilot.",
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: true,
    aliases: ["gpt-6.2", "gpt62sol", "sol-6.2", "gpt-6-2-sol", "copilot-gpt-6.2-sol"],
  },
  {
    id: "auto",
    slug: "copilot-auto",
    xavierModelId: "Auto",
    displayName: "Auto (Copilot Web)",
    uiLabel: "Auto",
    description: "Microsoft Copilot automatic model router (Best model for the task).",
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: true,
    aliases: ["copilot-auto", "best"],
  },
  {
    id: "gpt-image-2",
    slug: "copilot-gpt-image-2",
    xavierModelId: "prod-gpt-image-2",
    displayName: "GPT-Image-2 (Copilot Web)",
    uiGroup: "Image generation",
    uiLabel: "GPT-Image-2",
    description: "OpenAI GPT-Image-2 image generation model in Microsoft Copilot.",
    contextWindow: 64_000,
    supportsTools: false,
    supportsVision: true,
    supportsImageGen: true,
    aliases: ["image-2", "prod-gpt-image-2", "copilot-gpt-image-2"],
  },
];

function normalizeKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^copilot[-_/]?web[/:]/, "")
    .replace(/^copilot[/:]/, "")
    .replace(/\s+/g, "-");
}

export function resolveCopilotWebModel(
  requested?: string,
  extraModels?: ReadonlyArray<CopilotWebModelSpec>,
): CopilotWebModelSpec {
  const catalog = extraModels && extraModels.length > 0 ? extraModels : COPILOT_WEB_MODELS;
  const key = normalizeKey(requested ?? "");
  if (!key) {
    return catalog.find((m) => m.id === DEFAULT_COPILOT_WEB_MODEL_ID) ?? catalog[0]!;
  }
  const exact = catalog.find(
    (m) =>
      normalizeKey(m.id) === key ||
      normalizeKey(m.slug) === key ||
      normalizeKey(m.uiLabel) === key ||
      m.aliases.some((alias) => normalizeKey(alias) === key),
  );
  if (exact) return exact;

  // Map standard Claude Code model slugs cleanly so `claude` CLI works with any tier.
  if (key.includes("opus")) {
    return catalog.find((m) => m.id === "claude-opus-5.5") ?? catalog[0]!;
  }
  if (key.includes("sonnet") || key.includes("haiku")) {
    return catalog.find((m) => m.id === "claude-sonnet-5.5") ?? catalog[0]!;
  }
  if (key.includes("6.3") || key.includes("6-3")) {
    return catalog.find((m) => m.id === "gpt-6.3-astra") ?? catalog[0]!;
  }
  if (key.includes("astra")) {
    return catalog.find((m) => m.id === "gpt-6.2-astra") ?? catalog[0]!;
  }
  if (key.includes("sol") || key.includes("gpt")) {
    return catalog.find((m) => m.id === "gpt-6.2-sol") ?? catalog[0]!;
  }
  if (key.includes("image")) {
    return catalog.find((m) => m.id === "gpt-image-2") ?? catalog[0]!;
  }

  return catalog.find((m) => m.id === DEFAULT_COPILOT_WEB_MODEL_ID) ?? catalog[0]!;
}
