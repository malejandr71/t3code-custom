import type { ProviderOptionChoice, ServerProviderModel } from "@t3tools/contracts";

export type ChatGptWebModelFamily = "6.2" | "6" | "5.6" | "luna";
export type ChatGptWebEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ChatGptWebModelTarget {
  readonly slug: string;
  readonly family: ChatGptWebModelFamily;
  readonly variant: "sol" | "astra" | "instant" | "pro" | "luna";
  readonly defaultEffort: ChatGptWebEffort;
  readonly fixedEffort?: ChatGptWebEffort;
}

export interface ChatGptWebAccountCapabilities {
  readonly solAvailable: boolean;
  readonly extraHighAvailable: boolean;
  readonly proAvailable: boolean;
}

const SOL_EFFORT_OPTIONS: readonly ProviderOptionChoice[] = [
  { id: "low", label: "Instant" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High", isDefault: true },
  { id: "xhigh", label: "Extra High" },
];

const SOL_CAPABILITIES = {
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning effort",
      type: "select" as const,
      role: "reasoning" as const,
      currentValue: "high",
      options: [...SOL_EFFORT_OPTIONS],
    },
  ],
};

export const BUILTIN_CHATGPT_WEB_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "chatgpt-web/gpt-6.2-sol",
    name: "GPT-6.2 Sol (Web)",
    shortName: "GPT-6.2 Sol",
    isDefault: true,
    isCustom: false,
    capabilities: SOL_CAPABILITIES,
  },
  {
    slug: "chatgpt-web/gpt-6-sol",
    name: "GPT-6 Sol (Web)",
    shortName: "GPT-6 Sol",
    isCustom: false,
    capabilities: SOL_CAPABILITIES,
  },
  {
    slug: "chatgpt-web/gpt-5.6-sol",
    name: "GPT-5.6 Sol (Web)",
    shortName: "GPT-5.6 Sol",
    isCustom: false,
    capabilities: SOL_CAPABILITIES,
  },
  {
    slug: "chatgpt-web/gpt-6.2-instant",
    name: "GPT-6.2 Instant (Web)",
    shortName: "GPT-6.2 Instant",
    isCustom: false,
    capabilities: null,
  },
  {
    slug: "chatgpt-web/gpt-6-instant",
    name: "GPT-6 Instant (Web)",
    shortName: "GPT-6 Instant",
    isCustom: false,
    capabilities: null,
  },
  {
    slug: "chatgpt-web/gpt-5.6-instant",
    name: "GPT-5.6 Instant (Web)",
    shortName: "GPT-5.6 Instant",
    isCustom: false,
    capabilities: null,
  },
  {
    slug: "chatgpt-web/gpt-6-pro",
    name: "GPT-6 Pro (Web)",
    shortName: "GPT-6 Pro",
    isCustom: false,
    capabilities: null,
  },
  {
    slug: "chatgpt-web/gpt-5.6-pro",
    name: "GPT-5.6 Pro (Web)",
    shortName: "GPT-5.6 Pro",
    isCustom: false,
    capabilities: null,
  },
  {
    slug: "chatgpt-web/luna",
    name: "GPT-5.6 Luna (Web)",
    shortName: "Luna",
    isCustom: false,
    capabilities: null,
  },
];

export function modelsForCapabilities(
  capabilities?: Partial<ChatGptWebAccountCapabilities>,
): ReadonlyArray<ServerProviderModel> {
  if (!capabilities || capabilities.solAvailable !== false) {
    return BUILTIN_CHATGPT_WEB_MODELS.filter((model) => {
      if (model.slug === "chatgpt-web/luna") return false;
      if (
        (model.slug === "chatgpt-web/gpt-6-pro" || model.slug === "chatgpt-web/gpt-5.6-pro") &&
        capabilities?.proAvailable === false
      ) {
        return false;
      }
      return true;
    });
  }
  return BUILTIN_CHATGPT_WEB_MODELS.filter((model) => model.slug === "chatgpt-web/luna");
}

export function resolveChatGptWebModelTarget(
  rawModelId: string | undefined,
  requestedEffort?: string | undefined,
): ChatGptWebModelTarget {
  const slug = rawModelId?.trim().toLowerCase() || "chatgpt-web/gpt-6.2-sol";
  const normalizedEffort = normalizeEffort(requestedEffort);

  if (slug.includes("luna")) {
    return {
      slug: "chatgpt-web/luna",
      family: "luna",
      variant: "luna",
      defaultEffort: normalizedEffort === "low" ? "low" : "high",
    };
  }

  const family: ChatGptWebModelFamily = slug.includes("6.2")
    ? "6.2"
    : slug.includes("5.6")
      ? "5.6"
      : "6";

  if (slug.includes("instant")) {
    return {
      slug,
      family,
      variant: "instant",
      defaultEffort: "low",
      fixedEffort: "low",
    };
  }

  if (slug.includes("pro") || slug.includes("astra")) {
    return {
      slug,
      family,
      variant: family === "6" ? "astra" : "pro",
      defaultEffort: "max",
      fixedEffort: "max",
    };
  }

  return {
    slug,
    family,
    variant: "sol",
    defaultEffort: normalizedEffort ?? "high",
  };
}

function normalizeEffort(value: string | undefined): ChatGptWebEffort | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "low" || trimmed === "instant") return "low";
  if (trimmed === "medium") return "medium";
  if (trimmed === "high") return "high";
  if (trimmed === "xhigh" || trimmed === "extra high" || trimmed === "extra_high") {
    return "xhigh";
  }
  if (trimmed === "max" || trimmed === "pro") return "max";
  return undefined;
}
