import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  exhaustedUsageWindow,
  planUsageWindows,
  remainingPercent,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/**
 * Moves a usage-limited thread to the pool member with the most quota left for its model.
 * Override pools with T3_PROVIDER_POOLS='{"name":["instanceA","instanceB"]}'.
 */
const DEFAULT_POOLS: Readonly<Record<string, ReadonlyArray<string>>> = {
  antigravity: ["antigravity", "antigravity_md393", "antigravity_okaaborg", "antigravity_baassma"],
  geminiWeb: ["gemini_web_mego", "gemini_web_md393", "gemini_web_okaaborg", "gemini_web_baassma"],
};

/** Q16: keep looking for a free member for at most six hours after the run stopped. */
const MAX_WAIT_MS = 6 * 60 * 60 * 1000;
const MIN_SWEEP_GAP_MS = 10_000;
const MAX_RESUME_ATTEMPTS = 5;

function loadPools(): ReadonlyArray<ReadonlyArray<string>> {
  const raw = process.env.T3_PROVIDER_POOLS;
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return Object.values(parsed as Record<string, unknown>)
          .filter((members): members is string[] => Array.isArray(members))
          .map((members) => members.filter((id) => typeof id === "string"))
          .filter((members) => members.length > 1);
      }
    } catch {
      // Fall back to the defaults below.
    }
  }
  return Object.values(DEFAULT_POOLS);
}

function windowApplies(window: ServerProviderUsageWindow, model: string): boolean {
  return (
    (window.modelIds === undefined || window.modelIds.includes(model)) &&
    (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? "")) &&
    windowLimitsModel(window, model)
  );
}

/** Remaining percent per window kind for one model; an expired window counts as full. */
export function poolHeadroom(provider: ServerProvider, model: string, nowMs: number) {
  const windows = planUsageWindows(provider.driver, provider.usageLimits?.windows ?? []).filter(
    (window) => windowApplies(window, model),
  );
  const remaining = (kind: ServerProviderUsageWindow["kind"]) =>
    Math.min(
      100,
      ...windows
        .filter((window) => window.kind === kind)
        .map((window) =>
          window.resetsAt && Date.parse(window.resetsAt) <= nowMs ? 100 : remainingPercent(window),
        ),
    );
  return { weekly: remaining("weekly"), session: remaining("session") };
}

/** Picks the usable member with the most weekly quota left, then the most five-hour quota. */
export function pickPoolTarget(input: {
  readonly pool: ReadonlyArray<string>;
  readonly currentInstanceId: string;
  readonly model: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly nowMs: number;
}): ServerProvider | undefined {
  return (
    input.pool
      .filter((id) => id !== input.currentInstanceId)
      .map((id) => input.providers.find((provider) => provider.instanceId === id))
      .filter((provider): provider is ServerProvider => provider !== undefined)
      // A member without a usage snapshot is usually signed out; skip it rather than fail again.
      .filter((provider) => provider.enabled !== false && provider.usageLimits !== undefined)
      .filter((provider) => exhaustedUsageWindow(provider, input.nowMs, input.model) === undefined)
      .map((provider) => ({ provider, headroom: poolHeadroom(provider, input.model, input.nowMs) }))
      .toSorted(
        (left, right) =>
          right.headroom.weekly - left.headroom.weekly ||
          right.headroom.session - left.headroom.session,
      )[0]?.provider
  );
}

interface PendingResume {
  readonly command: OrchestrationV2Command;
  attempts: number;
}

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const pools = loadPools();
  const poolOf = (instanceId: string) => pools.find((pool) => pool.includes(instanceId));
  // A switch moves the thread off the failed run's instance, so the candidate query no longer
  // returns it; keep its continuation here until it is accepted.
  const pendingResumes = new Map<string, PendingResume>();
  let lastSweepMs = 0;

  const resume = (threadId: string, pending: PendingResume) =>
    threads.dispatch(pending.command).pipe(
      Effect.map(() => {
        pendingResumes.delete(threadId);
      }),
      Effect.catchCause((cause) => {
        pending.attempts += 1;
        if (pending.attempts >= MAX_RESUME_ATTEMPTS) pendingResumes.delete(threadId);
        return Effect.logWarning("orchestration-v2.provider-pool.resume-failed", {
          threadId,
          attempts: pending.attempts,
          cause,
        });
      }),
    );

  return Effect.fn("ProviderPoolFailoverWorker.sweep")(
    function* () {
      if (Option.isNone(registry)) return;
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      for (const [threadId, pending] of pendingResumes) yield* resume(threadId, pending);
      if (nowMs - lastSweepMs < MIN_SWEEP_GAP_MS) return;
      lastSweepMs = nowMs;

      const candidates = yield* projections.getLimitRecoveryCandidates({
        now,
        autoResume: true,
        snooze: false,
        activeLimitsOnly: true,
      });
      const pooled = candidates.filter(
        (thread) =>
          thread.status === "failed" &&
          thread.lastErrorClass === "usage_limit" &&
          thread.latestRunId !== null &&
          thread.archivedAt === null &&
          thread.settledOverride !== "settled" &&
          thread.pendingRuntimeRequest === null &&
          !pendingResumes.has(thread.id) &&
          poolOf(thread.providerInstanceId) !== undefined &&
          nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) <=
            MAX_WAIT_MS,
      );
      if (pooled.length === 0) return;
      const providers = yield* registry.value.getProviders;

      for (const thread of pooled) {
        const runId = thread.latestRunId!;
        const target = pickPoolTarget({
          pool: poolOf(thread.providerInstanceId)!,
          currentInstanceId: thread.providerInstanceId,
          model: thread.latestRunModel,
          providers,
          nowMs,
        });
        // Every member is out: the next sweep retries once a window reopens (up to MAX_WAIT_MS).
        if (target === undefined) continue;
        const identity = `${thread.id}:${runId}:${target.instanceId}`;
        const switched = yield* threads
          .dispatch({
            type: "provider.switch",
            commandId: CommandId.make(`pool-switch:${identity}`),
            threadId: thread.id,
            modelSelection: {
              instanceId: target.instanceId as ProviderInstanceId,
              model: thread.latestRunModel,
            },
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-pool.switch-failed", {
                threadId: thread.id,
                target: target.instanceId,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
        if (!switched) continue;
        yield* Effect.logInfo("orchestration-v2.provider-pool.switched", {
          threadId: thread.id,
          from: thread.providerInstanceId,
          to: target.instanceId,
        });
        const pending: PendingResume = {
          attempts: 0,
          command: {
            type: "message.dispatch",
            commandId: CommandId.make(`pool-resume:${identity}`),
            messageId: MessageId.make(`pool-resume:${identity}`),
            threadId: thread.id,
            manualContinuationOfRunId: runId,
            text: `Continue where you left off. (Usage limit reached on ${thread.providerInstanceId}; continuing on ${target.instanceId}.)`,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          },
        };
        pendingResumes.set(thread.id, pending);
        yield* resume(thread.id, pending);
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.provider-pool.sweep-failed", { cause }),
    ),
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("provider-pool-failover", sweep());
  }),
);
