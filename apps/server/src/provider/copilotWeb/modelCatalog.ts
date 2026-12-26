export type CopilotWebBackend = "powerpoint" | "m365-chat" | "word";

export interface CopilotWebModelSpec {
  readonly id: string;
  readonly slug: string;
  readonly backend?: CopilotWebBackend;
  readonly xavierModelId?: string;
  readonly displayName: string;
  readonly uiGroup?: "Claude" | "GPT" | "Image generation";
  readonly uiLabel: string;
  readonly description: string;
  readonly contextWindow: number;
  readonly supportsTools: boolean;
  readonly supportsVision: boolean;
  readonly supportsImageGen?: boolean;
  /**
   * Default reasoning effort Microsoft runs this model at (`resolvedModelConfig.effort`).
   */
  readonly effort?: string;
  /**
   * Empirically verified reasoning efforts accepted by Microsoft's direct AugLoop backend.
   */
  readonly supportedEfforts?: ReadonlyArray<string>;
  readonly aliases: ReadonlyArray<string>;
}

export const DEFAULT_COPILOT_WEB_MODEL_ID = "claude-opus-5.5";
export const DEFAULT_M365_COPILOT_MODEL_ID = "m365-gpt-6.2";

export const M365_COPILOT_CHAT_MODELS: ReadonlyArray<CopilotWebModelSpec> = [
  {
    id: "m365-gpt-6.2-sol",
    slug: "m365-gpt-6.2-sol",
    backend: "m365-chat",
    displayName: "GPT-6.2 Sol (M365)",
    uiGroup: "GPT",
    uiLabel: "GPT-6.2 Sol",
    description:
      "OpenAI GPT-6.2 Sol via Microsoft 365 Copilot Chat (direct SignalR API, vision supported, fixed Sol reasoning).",
    effort: "high",
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: true,
    aliases: ["m365-gpt62sol", "m365-gpt-6-2-sol", "copilot-chat-gpt-6.2-sol", "gpt-6.2-sol-m365"],
  },
  {
    id: "m365-gpt-6.2",
    slug: "m365-gpt-6.2",
    backend: "m365-chat",
    displayName: "GPT-6.2 (M365)",
    uiGroup: "GPT",
    uiLabel: "GPT-6.2",
    description:
      "OpenAI GPT-6.2 via Microsoft 365 Copilot Chat (direct SignalR API, vision supported, fast chat).",
    effort: "medium",
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: true,
    aliases: ["m365-gpt62", "m365-gpt-6-2", "copilot-chat-gpt-6.2", "gpt-6.2-m365"],
  },
];

export const POWERPOINT_ASTRA_63_MODEL: CopilotWebModelSpec = {
  id: "gpt-6.3-astra",
  slug: "copilot-gpt-6.3-astra",
  xavierModelId: "Gpt63",
  displayName: "GPT-6.3 Astra (PowerPoint)",
  uiGroup: "GPT",
  uiLabel: "GPT-6.3 Astra",
  description: "OpenAI GPT-6.3 Astra via Microsoft PowerPoint Copilot.",
  effort: "high",
  supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
  contextWindow: 200_000,
  supportsTools: true,
  supportsVision: true,
  aliases: ["gpt-6.3", "gpt63", "astra-6.3", "gpt-6-3-astra", "copilot-gpt-6.3-astra"],
};

export function isPowerPointAstra63Request(requested: string): boolean {
  const key = normalizeKey(requested);
  return [
    POWERPOINT_ASTRA_63_MODEL.id,
    POWERPOINT_ASTRA_63_MODEL.slug,
    POWERPOINT_ASTRA_63_MODEL.uiLabel,
    ...POWERPOINT_ASTRA_63_MODEL.aliases,
  ].some((name) => normalizeKey(name) === key);
}

/**
 * Validates server-reported model identity for PowerPoint `Gpt63`: accepts `Gpt63` or Microsoft's
 * own `Gpt62Sol` resolution unless `strict` (`COPILOT_WEB_STRICT_GPT63=1`), rejecting other families.
 */
export function isAcceptableGpt63ServerModel(
  reported: string | undefined,
  strict = false,
): boolean {
  if (!reported || !reported.trim()) return false;
  if (isPowerPointAstra63Request(reported)) return true;
  if (strict) return false;
  return normalizeKey(reported) === "gpt62sol" || normalizeKey(reported) === "gpt-6.2-sol";
}

export const COPILOT_WEB_MODELS: ReadonlyArray<CopilotWebModelSpec> = [
  {
    id: "claude-opus-5.5",
    slug: "copilot-opus-5.5",
    xavierModelId: "Opus55Med",
    displayName: "Opus 5.5 (Copilot)",
    uiGroup: "Claude",
    uiLabel: "Opus 5.5",
    description: "Anthropic Claude Opus 5.5 via Microsoft PowerPoint Copilot (direct AugLoop API).",
    effort: "medium",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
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
    displayName: "Sonnet 5.5 (Copilot)",
    uiGroup: "Claude",
    uiLabel: "Sonnet 5.5",
    description:
      "Anthropic Claude Sonnet 5.5 via Microsoft PowerPoint Copilot (direct AugLoop API).",
    effort: "high",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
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
    id: "gpt-6.2-sol",
    slug: "copilot-gpt-6.2-sol",
    xavierModelId: "Gpt62Sol",
    displayName: "GPT-6.2 Sol (PowerPoint)",
    uiGroup: "GPT",
    uiLabel: "GPT-6.2 Sol",
    description: "OpenAI GPT-6.2 Sol via Microsoft PowerPoint Copilot (direct AugLoop API).",
    effort: "high",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: true,
    aliases: ["gpt-6.2", "gpt62sol", "sol-6.2", "gpt-6-2-sol", "copilot-gpt-6.2-sol"],
  },
  {
    id: "gpt-6.2-astra",
    slug: "copilot-gpt-6.2-astra",
    xavierModelId: "Gpt62",
    displayName: "GPT-6.2 Astra (PowerPoint)",
    uiGroup: "GPT",
    uiLabel: "GPT-6.2 Astra",
    description: "OpenAI GPT-6.2 Astra via Microsoft PowerPoint Copilot (direct AugLoop API).",
    effort: "medium",
    supportedEfforts: ["low", "medium", "high"],
    contextWindow: 200_000,
    supportsTools: true,
    supportsVision: true,
    aliases: ["gpt-6.2-astra", "gpt62", "astra-6.2", "gpt-6-2-astra", "copilot-gpt-6.2-astra"],
  },
  {
    id: "auto",
    slug: "copilot-auto",
    xavierModelId: "Auto",
    displayName: "Auto (PowerPoint)",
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
    displayName: "GPT-Image-2 (Copilot)",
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

function claudeVersion(name: string): { family: string; version: number } | undefined {
  const match = /(opus|sonnet)[-\s](\d)(?:[-.](\d{1,2}))?(?!\d)/i.exec(name);
  if (!match) return undefined;
  return {
    family: match[1]!.toLowerCase(),
    version: Number(match[2]) * 100 + Number(match[3] ?? 0),
  };
}

/**
 * True when a request names a newer Claude than the one it resolved to, e.g. `claude-opus-5-6`
 * while PowerPoint only has Opus 5.5. Answering it anyway would pass 5.5 off as 5.6.
 */
export function isNewerThanOffered(requested: string, resolved: CopilotWebModelSpec): boolean {
  const asked = claudeVersion(requested);
  const offered = claudeVersion(resolved.uiLabel);
  return Boolean(
    asked && offered && asked.family === offered.family && asked.version > offered.version,
  );
}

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

  // Always check explicit M365 Copilot Chat models first (by id, slug, or alias).
  const m365Exact = M365_COPILOT_CHAT_MODELS.find(
    (m) =>
      normalizeKey(m.id) === key ||
      normalizeKey(m.slug) === key ||
      m.aliases.some((alias) => normalizeKey(alias) === key),
  );
  if (m365Exact) return m365Exact;
  if (key.includes("m365") || key.startsWith("copilot-chat")) {
    if (key.includes("sol")) {
      return (
        M365_COPILOT_CHAT_MODELS.find((m) => m.id === "m365-gpt-6.2-sol") ??
        M365_COPILOT_CHAT_MODELS[0]!
      );
    }
    return (
      M365_COPILOT_CHAT_MODELS.find((m) => m.id === "m365-gpt-6.2") ?? M365_COPILOT_CHAT_MODELS[0]!
    );
  }

  const exactId = catalog.find(
    (m) =>
      normalizeKey(m.id) === key ||
      normalizeKey(m.slug) === key ||
      m.aliases.some((alias) => normalizeKey(alias) === key),
  );
  if (exactId) return exactId;

  const exactLabel = catalog.find(
    (m) => m.backend !== "m365-chat" && normalizeKey(m.uiLabel) === key,
  );
  if (exactLabel) return exactLabel;

  // Map standard Claude Code model slugs cleanly so `claude` CLI works with any tier.
  if (key.includes("opus")) {
    return catalog.find((m) => m.id === "claude-opus-5.5") ?? catalog[0]!;
  }
  if (key.includes("sonnet") || key.includes("haiku")) {
    return catalog.find((m) => m.id === "claude-sonnet-5.5") ?? catalog[0]!;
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
