import {
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { AcpRegistrySettings } from "../settings.ts";
import {
  DEFAULT_ZCODE_ACP_BIN,
  DEFAULT_ZCODE_CLI_BIN,
  ZCodeSettings,
} from "../zcodeSettings.ts";
import { makeAcpRegistryAdapter } from "./adapter.ts";
import { AcpRegistryDriver, type AcpRegistryDriverEnv } from "./driver.ts";

const ZCODE_DRIVER_KIND = ProviderDriverKind.make("zcode");
const decodeZCodeSettings = Schema.decodeSync(ZCodeSettings);
const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);
const DEFAULT_ZCODE_BUILTIN_TABLE =
  "~/.local/opt/zcode-runtime/node_modules/zcode-app-cli/vendor/provider/zcode-builtin.json";
const ZCODE_QUOTA_HELPER_BIN = "~/.local/bin/t3-zcode-quota";
const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

const ZCodeQuotaItemSchema = Schema.Struct({
  key: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  usedPercent: Schema.Number,
  leftPercent: Schema.optional(Schema.Number),
  usedCount: Schema.optional(Schema.Number),
  totalCount: Schema.optional(Schema.Number),
  nextResetTime: Schema.optional(Schema.Number),
});

const ZCodeQuotaResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.String,
    level: Schema.optional(Schema.String),
    items: Schema.optional(Schema.Array(ZCodeQuotaItemSchema)),
  }),
);
const decodeZCodeQuota = Schema.decodeUnknownOption(ZCodeQuotaResponseSchema);

interface ZCodeQuotaSnapshot {
  readonly usageLimits: ServerProviderUsageLimits;
  readonly planLabel?: string | undefined;
}

function formatZCodePlanLabel(level: string | undefined): string | undefined {
  const normalized = level?.trim().toLowerCase();
  if (!normalized) return undefined;
  return `ZCode ${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`;
}

function parseZCodeQuotaOutput(
  stdout: string,
  checkedAt: string,
  nowMs: number,
): ZCodeQuotaSnapshot | null {
  const decoded = Option.getOrUndefined(decodeZCodeQuota(stdout.trim()));
  if (!decoded || decoded.kind !== "success" || !decoded.items || decoded.items.length === 0) {
    return null;
  }

  const windows: ServerProviderUsageWindow[] = [];
  let creditIndex = 0;

  for (let idx = 0; idx < decoded.items.length; idx += 1) {
    const item = decoded.items[idx]!;
    if (!Number.isFinite(item.usedPercent)) continue;
    const resetsDt =
      typeof item.nextResetTime === "number" &&
      Number.isFinite(item.nextResetTime) &&
      item.nextResetTime > 0
        ? DateTime.make(item.nextResetTime)
        : Option.none();
    const resetsAt = Option.isSome(resetsDt) ? DateTime.formatIso(resetsDt.value) : undefined;
    const deltaMs =
      typeof item.nextResetTime === "number" && Number.isFinite(item.nextResetTime)
        ? item.nextResetTime - nowMs
        : undefined;

    const isCreditLimit = (item.key ?? "").toLowerCase().includes("credit");
    if (isCreditLimit) {
      const isWeekly =
        (deltaMs !== undefined && deltaMs > 24 * 60 * 60 * 1000) ||
        (creditIndex > 0 && (item.totalCount ?? 0) >= 5000);
      creditIndex += 1;
      const kind = isWeekly ? ("weekly" as const) : ("session" as const);
      const id = isWeekly ? `zcode_weekly_${creditIndex}` : `zcode_session_${creditIndex}`;
      const baseLabel = isWeekly ? "Weekly" : "Session (5h)";
      const countSuffix =
        typeof item.usedCount === "number" && typeof item.totalCount === "number"
          ? ` (${item.usedCount}/${item.totalCount})`
          : "";
      windows.push({
        id,
        kind,
        label: `${baseLabel}${countSuffix}`,
        usedPercent: clampPercent(item.usedPercent),
        windowDurationMins: isWeekly ? WEEK_MINS : SESSION_MINS,
        ...(resetsAt ? { resetsAt } : {}),
      });
    } else {
      const rawLabel = (item.label ?? item.key ?? "Quota").replace(/_/g, " ").trim();
      windows.push({
        id: `zcode_other_${idx}`,
        kind: "monthly",
        label: rawLabel,
        usedPercent: clampPercent(item.usedPercent),
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }

  if (windows.length === 0) return null;
  return {
    usageLimits: makeUsageLimits({ checkedAt, windows }),
    planLabel: formatZCodePlanLabel(decoded.level),
  };
}

export type ZCodeDriverEnv = AcpRegistryDriverEnv;

export const ZCodeDriver: ProviderDriver<ZCodeSettings, ZCodeDriverEnv> = {
  driverKind: ZCODE_DRIVER_KIND,
  metadata: {
    displayName: "ZCode",
    supportsMultipleInstances: true,
  },
  configSchema: ZCodeSettings,
  defaultConfig: (): ZCodeSettings => decodeZCodeSettings({}),
  create: Effect.fn("ZCodeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const home = yield* HostProcess.HomeDirectory;
    const hostEnvironment = yield* HostProcess.Environment;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const resolvedBinaryPath = expandHomePath(
      config.binaryPath.trim() || DEFAULT_ZCODE_ACP_BIN,
      home,
    );
    const resolvedZCodeBin = expandHomePath(
      config.zcodeBinaryPath.trim() || DEFAULT_ZCODE_CLI_BIN,
      home,
    );
    const resolvedBuiltinTable = expandHomePath(DEFAULT_ZCODE_BUILTIN_TABLE, home);
    const resolvedQuotaHelperBin = expandHomePath(ZCODE_QUOTA_HELPER_BIN, home);

    const existingNames = new Set((environment ?? []).map((entry) => entry.name));
    const augmentedEnvironment = [
      ...(environment ?? []),
      ...(!existingNames.has("ZCODE_BIN")
        ? [{ name: "ZCODE_BIN", value: resolvedZCodeBin, sensitive: false }]
        : []),
      ...(!existingNames.has("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE")
        ? [
            {
              name: "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
              value: resolvedBuiltinTable,
              sensitive: false,
            },
          ]
        : []),
      ...(!existingNames.has("ZCODE_ACP_RUNTIME")
        ? [{ name: "ZCODE_ACP_RUNTIME", value: "node", sensitive: false }]
        : []),
    ];

    const acpConfig = decodeAcpRegistrySettings({
      source: "local",
      enabled,
      agentId: "zcode",
      commandPath: resolvedBinaryPath,
      commandArgs: [],
      authMethodId: config.authMethodId.trim(),
      distribution: "auto",
      customModels: config.customModels,
    });

    const effectiveDisplayName = displayName ?? "ZCode";
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: ZCODE_DRIVER_KIND,
      instanceId,
    });

    const inner = yield* AcpRegistryDriver.create({
      instanceId,
      displayName: effectiveDisplayName,
      accentColor,
      environment: augmentedEnvironment,
      enabled,
      config: acpConfig,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: ZCODE_DRIVER_KIND,
            instanceId,
            detail: "Failed to initialize ZCode provider.",
            cause,
          }),
      ),
    );

    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      augmentedEnvironment,
      hostEnvironment,
    );
    const selfInvocation = yield* resolveSelfInvocation();
    const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();

    const orchestrationAdapter = yield* makeAcpRegistryAdapter({
      driverKind: ZCODE_DRIVER_KIND,
      instanceId,
      settings: acpConfig,
      environment: processEnvironment,
      selfInvocation,
      continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: providerEventLoggers.native,
          provider: ZCODE_DRIVER_KIND,
          threadId,
        }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: ZCODE_DRIVER_KIND,
            instanceId,
            detail: "Failed to create ZCode orchestration adapter.",
            cause,
          }),
      ),
    );

    const latestQuotaRef = yield* Ref.make<ZCodeQuotaSnapshot | null>(null);

    const fetchAndApplyQuota = Effect.gen(function* () {
      if (!enabled) return;
      const now = yield* DateTime.now;
      const checkedAt = DateTime.formatIso(now);
      const nowMs = DateTime.toEpochMillis(now);
      const result = yield* spawnAndCollect(
        resolvedQuotaHelperBin,
        ChildProcess.make(resolvedQuotaHelperBin, [], {
          env: processEnvironment,
        }),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.timeoutOption(Duration.seconds(10)),
        Effect.option,
      );
      if (Option.isNone(result) || Option.isNone(result.value)) return;
      const output = result.value.value;
      if (output.code !== 0) return;
      const parsed = parseZCodeQuotaOutput(output.stdout, checkedAt, nowMs);
      if (!parsed) return;
      yield* Ref.set(latestQuotaRef, parsed);
      yield* inner.snapshot.applyUsageLimits({
        checkedAt,
        windows: parsed.usageLimits.windows,
        ...(parsed.planLabel ? { authLabel: parsed.planLabel } : {}),
        complete: true,
      });
    }).pipe(Effect.ignore);

    // Kick off an initial non-blocking quota fetch when enabled so Limits populates immediately.
    if (enabled) {
      yield* Effect.forkScoped(fetchAndApplyQuota);
    }

    const stampZCodeSnapshot = (
      provider: ServerProvider,
      quota: ZCodeQuotaSnapshot | null,
    ): ServerProvider => ({
      ...provider,
      driver: ZCODE_DRIVER_KIND,
      displayName: effectiveDisplayName,
      continuation: {
        ...provider.continuation,
        groupKey: continuationIdentity.continuationKey,
      },
      ...(quota?.planLabel && !provider.auth.label
        ? { auth: { ...provider.auth, label: quota.planLabel } }
        : {}),
      ...(quota && (!provider.usageLimits || provider.usageLimits.windows.length === 0)
        ? { usageLimits: quota.usageLimits }
        : {}),
      ...(provider.setup
        ? {
            setup: {
              ...provider.setup,
              documentationUrl: "https://github.com/zai-org/ZCode",
            },
          }
        : {}),
    });

    const snapshot = {
      ...inner.snapshot,
      getSnapshot: Effect.gen(function* () {
        const [provider, quota] = yield* Effect.all([
          inner.snapshot.getSnapshot,
          Ref.get(latestQuotaRef),
        ]);
        return stampZCodeSnapshot(provider, quota);
      }),
      refresh: Effect.gen(function* () {
        const [provider] = yield* Effect.all([inner.snapshot.refresh, fetchAndApplyQuota], {
          concurrency: "unbounded",
        });
        const quota = yield* Ref.get(latestQuotaRef);
        return stampZCodeSnapshot(provider, quota);
      }),
      refreshUsage: () => fetchAndApplyQuota,
      streamChanges: inner.snapshot.streamChanges.pipe(
        Stream.mapEffect((provider) =>
          Ref.get(latestQuotaRef).pipe(Effect.map((quota) => stampZCodeSnapshot(provider, quota))),
        ),
      ),
    };

    return {
      ...inner,
      instanceId,
      driverKind: ZCODE_DRIVER_KIND,
      continuationIdentity,
      displayName: effectiveDisplayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
    } satisfies ProviderInstance;
  }),
};
