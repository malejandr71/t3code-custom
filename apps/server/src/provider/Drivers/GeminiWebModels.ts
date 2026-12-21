import { ANTIGRAVITY_DEFAULT_MODEL, type ServerProviderModel } from "@t3tools/contracts";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** Reported as the auth type of Antigravity instances that run on a Gemini Web account. */
export const GEMINI_WEB_AUTH_TYPE = "gemini-web";
export const GEMINI_WEB_AUTH_LABEL = "Gemini Web";

/**
 * An Antigravity instance whose model calls go to an AGX Gemini Web gateway. Antigravity only
 * knows its own model IDs, so each Gemini Web tier rides on one of them; the gateway maps the ID
 * back to the account's model of that tier (see agx-model-tier-fallback.patch).
 */
const TIER_MODEL_IDS: Readonly<Record<string, string>> = {
  MODE_CATEGORY_ULTRA: "gemini-4-carbon",
  MODE_CATEGORY_PRO: "gemini-4-neon",
  MODE_CATEGORY_FAST: "gemini-4-hydrogen",
  MODE_CATEGORY_FLASH_LITE: "gemini-3.6-flash",
};
const TIER_ORDER = [
  "MODE_CATEGORY_PRO",
  "MODE_CATEGORY_ULTRA",
  "MODE_CATEGORY_FAST",
  "MODE_CATEGORY_FLASH_LITE",
];

interface ThinkingLevel {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
}

/**
 * The levels Gemini Web's picker offers Helium and Neon, used until the account's own list is
 * synced. Auto has no thinking level. The IDs are Antigravity's `thought_level` values; the
 * gateway sends each as the Web request's thinking level (low → Standard, high → Extended).
 */
const TIER_FALLBACK_LEVELS: Readonly<Record<string, ReadonlyArray<ThinkingLevel>>> = {
  MODE_CATEGORY_PRO: [
    { id: "low", label: "Low", description: "Fast and efficient" },
    { id: "medium", label: "Medium", description: "Balanced depth" },
    { id: "high", label: "High", description: "Extra thorough" },
  ],
  MODE_CATEGORY_FAST: [
    { id: "low", label: "Low", description: "Fast and efficient" },
    { id: "medium", label: "Medium", description: "Balanced depth" },
    { id: "high", label: "High", description: "Extra thorough" },
  ],
};

/**
 * Neon thinks for minutes at Medium and High on Gemini Web, so it starts at Low; Helium answers
 * in seconds at every level, so it starts at High.
 */
const TIER_DEFAULT_LEVEL: Readonly<Record<string, string>> = {
  MODE_CATEGORY_PRO: "low",
  MODE_CATEGORY_ULTRA: "high",
  MODE_CATEGORY_FAST: "high",
};

const AgxThinkingLevel = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
});

const AgxModelRecord = Schema.Struct({
  title: Schema.optional(Schema.NullOr(Schema.String)),
  mode_category: Schema.optional(Schema.NullOr(Schema.String)),
  thinking_levels: Schema.optional(Schema.NullOr(Schema.Array(AgxThinkingLevel))),
});
type AgxModelRecord = typeof AgxModelRecord.Type;

const AgxSessionState = Schema.fromJsonString(
  Schema.Struct({
    logged_in: Schema.optional(Schema.Boolean),
    email: Schema.optional(Schema.NullOr(Schema.String)),
    available_models: Schema.optional(Schema.Array(AgxModelRecord)),
  }),
);
const decodeAgxSessionState = Schema.decodeUnknownOption(AgxSessionState);

const AgxGatewayConfig = Schema.fromJsonString(
  Schema.Struct({
    port: Schema.optional(Schema.Number),
    keys: Schema.optional(
      Schema.Array(
        Schema.Struct({
          key: Schema.optional(Schema.String),
          enabled: Schema.optional(Schema.Boolean),
        }),
      ),
    ),
  }),
);
const decodeAgxGatewayConfig = Schema.decodeUnknownOption(AgxGatewayConfig);

export interface GeminiWebAccount {
  readonly loggedIn: boolean;
  readonly email?: string;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

export interface GeminiWebGateway {
  readonly port?: number;
  readonly apiKey?: string;
}

function thinkingCapabilities(tier: string, synced: ReadonlyArray<ThinkingLevel> | undefined) {
  const levels = (synced && synced.length > 0 ? synced : TIER_FALLBACK_LEVELS[tier]) ?? [];
  const choices = levels.flatMap((level) => {
    const id = level.id.trim();
    const label = level.label.trim();
    if (!id || !label) return [];
    const description = level.description?.trim();
    return [{ id, label, ...(description ? { description } : {}) }];
  });
  if (choices.length === 0) return createModelCapabilities({ optionDescriptors: [] });
  const preferred = TIER_DEFAULT_LEVEL[tier];
  const currentValue = choices.some((choice) => choice.id === preferred)
    ? preferred!
    : choices.at(-1)!.id;
  return createModelCapabilities({
    optionDescriptors: [
      {
        id: "thought_level",
        label: "Thinking level",
        type: "select",
        options: choices,
        currentValue,
        role: "reasoning",
      },
    ],
  });
}

export function geminiWebModels(
  records: ReadonlyArray<{
    readonly title?: string | null | undefined;
    readonly mode_category?: string | null | undefined;
    readonly thinking_levels?:
      | ReadonlyArray<{
          readonly id: string;
          readonly label: string;
          readonly description?: string | null | undefined;
        }>
      | null
      | undefined;
  }>,
): ReadonlyArray<ServerProviderModel> {
  const byTier = new Map<string, Pick<AgxModelRecord, "title" | "thinking_levels">>();
  for (const record of records) {
    const tier = record.mode_category ?? "";
    if (TIER_MODEL_IDS[tier] && !byTier.has(tier)) byTier.set(tier, record);
  }
  // Every account has Auto, even before its model list is synced.
  if (byTier.size === 0) byTier.set("MODE_CATEGORY_FLASH_LITE", { title: "Auto" });
  const tiers = TIER_ORDER.filter((tier) => byTier.has(tier));
  return tiers.map((tier, index) => {
    const record = byTier.get(tier)!;
    const slug = TIER_MODEL_IDS[tier]!;
    const levels = record.thinking_levels?.map((level) => ({
      id: level.id,
      label: level.label,
      description: level.description ?? undefined,
    }));
    const title = record.title?.trim();
    const aliases = [
      ...(index === 0 ? [ANTIGRAVITY_DEFAULT_MODEL] : []),
      ...geminiWebSharedAliases(title, slug),
    ];
    return {
      slug,
      name: title ? geminiWebSharedName(title) : slug,
      isCustom: false,
      ...(index === 0 ? { isDefault: true } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      capabilities: thinkingCapabilities(tier, levels),
    };
  });
}

/**
 * Gemini Web titles a tier "Helium" where Antigravity lists the same model as "Gemini Helium".
 * Both layers use the Antigravity name so one model reads the same under every account.
 */
function geminiWebSharedName(title: string): string {
  return /^gemini\b/iu.test(title) ? title : `Gemini ${title}`;
}

/**
 * The tier rides on another Antigravity ID (Helium on `gemini-4-hydrogen`), so also accept the ID
 * Antigravity gives that model: `model:gemini_web_x/gemini-helium` then reaches the Web account.
 */
function geminiWebSharedAliases(title: string | undefined, slug: string): ReadonlyArray<string> {
  if (!title) return [];
  const words = title
    .toLowerCase()
    .replace(/^gemini\b/u, "")
    .replace(/[^a-z0-9.]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  const alias = words ? `gemini-${words}` : "";
  return alias && alias !== slug ? [alias] : [];
}

/** Reads the signed-in Gemini Web account and its models from the AGX home. */
export const readGeminiWebAccount = Effect.fn("readGeminiWebAccount")(function* (agxHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const content = yield* fs
    .readFileString(path.join(agxHome, "session_state.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  const parsed = decodeAgxSessionState(content);
  const state = parsed._tag === "Some" ? parsed.value : {};
  const email = state.email?.trim();
  return {
    loggedIn: state.logged_in === true,
    ...(email ? { email } : {}),
    models: geminiWebModels(state.available_models ?? []),
  } satisfies GeminiWebAccount;
});

/** The account's local AGX gateway: its port and the key Antigravity sends it. */
export const readGeminiWebGateway = Effect.fn("readGeminiWebGateway")(function* (agxHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const content = yield* fs
    .readFileString(path.join(agxHome, "gateway_config.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  const parsed = decodeAgxGatewayConfig(content);
  if (parsed._tag !== "Some") return {} satisfies GeminiWebGateway;
  const apiKey = parsed.value.keys
    ?.find((entry) => entry.enabled !== false && entry.key?.trim())
    ?.key?.trim();
  const port = parsed.value.port;
  return {
    ...(port !== undefined && Number.isInteger(port) && port > 0 ? { port } : {}),
    ...(apiKey ? { apiKey } : {}),
  } satisfies GeminiWebGateway;
});

/** Shows the account's Gemini Web models and sign-in instead of Antigravity's API-key catalog. */
export function applyGeminiWebAccount(
  draft: ServerProviderDraft,
  account: GeminiWebAccount,
): ServerProviderDraft {
  const { message, ...rest } = draft;
  const failed = draft.status === "error";
  const nextMessage = failed
    ? message
    : account.loggedIn
      ? undefined
      : "Gemini Web is signed out. Sign in with Google to use this account.";
  return {
    ...rest,
    models: account.models,
    ...(failed ? {} : { status: account.loggedIn ? ("ready" as const) : ("warning" as const) }),
    ...(nextMessage ? { message: nextMessage } : {}),
    auth: {
      ...draft.auth,
      status: account.loggedIn ? "authenticated" : "unauthenticated",
      type: GEMINI_WEB_AUTH_TYPE,
      label: GEMINI_WEB_AUTH_LABEL,
      ...(account.email ? { email: account.email } : {}),
    },
  };
}
