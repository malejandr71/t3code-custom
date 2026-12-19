import type { ServerProviderModel } from "@t3tools/contracts";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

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

const AgxSessionState = Schema.fromJsonString(
  Schema.Struct({
    logged_in: Schema.optional(Schema.Boolean),
    email: Schema.optional(Schema.NullOr(Schema.String)),
    available_models: Schema.optional(
      Schema.Array(
        Schema.Struct({
          title: Schema.optional(Schema.NullOr(Schema.String)),
          mode_category: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
);
const decodeAgxSessionState = Schema.decodeUnknownOption(AgxSessionState);

export interface GeminiWebAccount {
  readonly loggedIn: boolean;
  readonly email?: string;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

export function geminiWebModels(
  records: ReadonlyArray<{
    readonly title?: string | null | undefined;
    readonly mode_category?: string | null | undefined;
  }>,
): ReadonlyArray<ServerProviderModel> {
  const byTier = new Map<string, string>();
  for (const record of records) {
    const tier = record.mode_category ?? "";
    if (TIER_MODEL_IDS[tier] && !byTier.has(tier)) byTier.set(tier, record.title?.trim() || "");
  }
  // Every account has Auto, even before its model list is synced.
  if (byTier.size === 0) byTier.set("MODE_CATEGORY_FLASH_LITE", "Auto");
  const tiers = TIER_ORDER.filter((tier) => byTier.has(tier));
  return tiers.map((tier, index) => ({
    slug: TIER_MODEL_IDS[tier]!,
    name: byTier.get(tier) || TIER_MODEL_IDS[tier]!,
    isCustom: false,
    isDefault: index === 0,
    capabilities: null,
  }));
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
      : "Gemini Web is signed out. Sign in again with `agx login` for this account.";
  return {
    ...rest,
    models: account.models,
    ...(failed ? {} : { status: account.loggedIn ? ("ready" as const) : ("warning" as const) }),
    ...(nextMessage ? { message: nextMessage } : {}),
    auth: {
      ...draft.auth,
      status: account.loggedIn ? "authenticated" : "unauthenticated",
      label: "Gemini Web",
      ...(account.email ? { email: account.email } : {}),
    },
  };
}
