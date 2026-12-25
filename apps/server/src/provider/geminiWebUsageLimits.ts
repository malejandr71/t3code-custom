import {
  ProviderDriverKind,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

const FAILED_MESSAGE = "Could not read Gemini Web usage. Refresh provider status to retry.";
const PROBE_TIMEOUT = "10 seconds";
const SIGNED_OUT_ERROR_RE = /signed out|sign in with google|unauthenticated/i;

const UsageEntry = Schema.Struct({
  id: Schema.String,
  label: Schema.optional(Schema.NullOr(Schema.String)),
  windowMinutes: Schema.optional(Schema.NullOr(Schema.Number)),
  usedPercent: Schema.optional(Schema.NullOr(Schema.Number)),
  resetsAt: Schema.optional(Schema.NullOr(Schema.String)),
});

const UsageResponse = Schema.Struct({
  windows: Schema.optional(Schema.Array(UsageEntry)),
  buckets: Schema.optional(Schema.Array(UsageEntry)),
  error: Schema.optional(Schema.String),
});
const decodeUsageResponse = Schema.decodeUnknownOption(UsageResponse);

/** Gemini's usage page meters compute in a 5-hour and a weekly window per account. */
const WINDOWS: Record<string, { kind: ServerProviderUsageWindow["kind"]; label: string }> = {
  current_5h: { kind: "session", label: "Session" },
  weekly: { kind: "weekly", label: "Weekly" },
};

function isoOrUndefined(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) && DateTime.toEpochMillis(parsed.value) > 0
    ? DateTime.formatIso(parsed.value)
    : undefined;
}

/** Maps the AGX gateway's `/agx/usage` reply to provider usage windows. */
export function geminiWebUsageToLimits(
  body: unknown,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageResponse(body);
  if (Option.isNone(decoded)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const entry of decoded.value.windows ?? []) {
    const known = WINDOWS[entry.id];
    if (!known || entry.usedPercent == null || !Number.isFinite(entry.usedPercent)) continue;
    const resetsAt = isoOrUndefined(entry.resetsAt);
    windows.push({
      id: entry.id,
      kind: known.kind,
      label: known.label,
      usedPercent: clampPercent(entry.usedPercent),
      ...(resetsAt ? { resetsAt } : {}),
      ...(entry.windowMinutes ? { windowDurationMins: entry.windowMinutes } : {}),
    });
  }
  // Accounts without the compute windows report per-model request quotas instead. Pro and Flash
  // often share one pool, so identical readings show once.
  if (windows.length === 0) {
    const seen = new Set<string>();
    for (const entry of decoded.value.buckets ?? []) {
      if (entry.usedPercent == null || !Number.isFinite(entry.usedPercent)) continue;
      const resetsAt = isoOrUndefined(entry.resetsAt);
      const key = `${entry.usedPercent}|${resetsAt ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      windows.push({
        id: entry.id,
        kind: "other",
        label: entry.label?.trim() || "Gemini quota",
        usedPercent: clampPercent(entry.usedPercent),
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }
  if (windows.length > 0) {
    return {
      checkedAt,
      windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows),
    };
  }
  const errorMessage = decoded.value.error?.trim();
  const signedOut = errorMessage !== undefined && SIGNED_OUT_ERROR_RE.test(errorMessage);
  return makeUnavailableUsageLimits({
    checkedAt,
    reason: signedOut ? "unsupported" : "probeFailed",
    message: errorMessage ? `Gemini Web usage: ${errorMessage}` : FAILED_MESSAGE,
  });
}

/** Reads a Gemini Web account's usage from its local AGX gateway. */
export const makeGeminiWebUsageProbe = Effect.fn("makeGeminiWebUsageProbe")(function* (input: {
  readonly port: number;
  readonly apiKey: string;
}) {
  const http = yield* HttpClient.HttpClient;
  const request = HttpClientRequest.get(`http://127.0.0.1:${input.port}/agx/usage`).pipe(
    HttpClientRequest.setHeader("x-goog-api-key", input.apiKey),
  );
  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const response = yield* http.execute(request);
    if (response.status !== 200) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: FAILED_MESSAGE,
      });
    }
    return geminiWebUsageToLimits(yield* response.json, checkedAt);
  });
  return {
    probe: read.pipe(
      Effect.timeout(PROBE_TIMEOUT),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
    ),
    // The account's email comes from the AGX session, applied with its models.
    accountEmail: Effect.succeed<string | undefined>(undefined),
    clear: Effect.void,
  };
});
