import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderAuthState,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ProviderAuthController } from "../ProviderAuthService.ts";

export const GEMINI_WEB_SIGN_IN_METHOD = "gemini-web";
export const GEMINI_WEB_OTHER_ACCOUNT_METHOD = "gemini-web-other-account";

const SIGN_IN_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: GEMINI_WEB_SIGN_IN_METHOD,
    name: "Sign in with Google",
    description:
      "Opens this account's browser window and imports its Gemini Web session. Also use it when Google asks to verify the network (\"I'm not a robot\").",
    type: "agent",
  },
  {
    id: GEMINI_WEB_OTHER_ACCOUNT_METHOD,
    name: "Use another Google account",
    description: "Clears this account's saved browser profile and opens a fresh Google sign-in.",
    type: "agent",
  },
];

export interface GeminiWebAuthOptions {
  readonly instanceId: ProviderInstanceId;
  /** Runs AGX's sign-in helper (`agx_acp.py`); `--sign-in`, `--fresh` or `--sign-out` is appended. */
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly environment: NodeJS.ProcessEnv;
  readonly onSignedIn: Effect.Effect<void>;
  readonly onSignedOut: Effect.Effect<void>;
}

/**
 * Sign-in for an Antigravity instance that runs on a Gemini Web account. The account's AGX
 * helper opens the browser window and imports the Gemini session, as the Gemini Web provider did;
 * there is no API key or Google Cloud project to enter.
 */
export const makeGeminiWebAuth = Effect.fn("makeGeminiWebAuth")(function* (
  options: GeminiWebAuthOptions,
): Effect.fn.Return<
  ProviderAuthController,
  never,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Scope.Scope;
  const lock = yield* Semaphore.make(1);
  const idle: ProviderAuthState = {
    instanceId: options.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    methods: SIGN_IN_METHODS,
  };
  const state = yield* SubscriptionRef.make(idle);
  let running: { readonly flowId: string; readonly fiber: Fiber.Fiber<void> } | undefined;

  const setupError = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });

  const runHelper = (flag: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(options.command, [...options.args, ...flag], {
            env: options.environment,
            extendEnv: false,
            stdin: "ignore",
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
            collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { stdout: stdout.text, stderr: stderr.text, exitCode: Number(exitCode) };
      }),
    );

  const failureMessage = (stderr: string) => {
    const last = stderr
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1);
    return last && last.length <= 300 ? last : "Google sign-in did not finish. Start it again.";
  };

  const signIn = (flowId: string, fresh: boolean) =>
    runHelper(fresh ? ["--sign-in", "--fresh"] : ["--sign-in"]).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? // Republish the account's models before reporting success.
            options.onSignedIn.pipe(
              Effect.andThen(
                SubscriptionRef.set(state, { ...idle, phase: "succeeded", flowId, message: null }),
              ),
            )
          : SubscriptionRef.set(state, {
              ...idle,
              phase: "failed",
              flowId,
              message: failureMessage(result.stderr),
            }),
      ),
      Effect.catchCause(() =>
        SubscriptionRef.set(state, {
          ...idle,
          phase: "failed",
          flowId,
          message: "Could not open the Google sign-in window.",
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (running?.flowId === flowId) running = undefined;
        }),
      ),
    );

  const controller: ProviderAuthController = {
    start: (_ownerSessionId, _stopSessions, methodId) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          if (running !== undefined) {
            return yield* setupError("start", "Google sign-in is already open for this account.");
          }
          const flowId = yield* random
            .uuidV4()
            .pipe(Effect.mapError(() => setupError("start", "Could not start Google sign-in.")));
          // The saved profile keeps the account and Google's network verification; only an
          // explicit account change starts from an empty profile.
          const fresh = methodId === GEMINI_WEB_OTHER_ACCOUNT_METHOD;
          const waiting: ProviderAuthState = {
            ...idle,
            phase: "waiting",
            flowId,
            message: "Finish signing in to Google in the browser window that opened.",
          };
          yield* SubscriptionRef.set(state, waiting);
          const fiber = yield* signIn(flowId, fresh).pipe(Effect.forkIn(scope));
          running = { flowId, fiber };
          return waiting;
        }),
      ),
    complete: () =>
      Effect.fail(setupError("complete", "Gemini Web sign-in finishes in the browser window.")),
    cancel: Effect.fn("GeminiWebAuth.cancel")(function* (_ownerSessionId: string, flowId: string) {
      const active = running;
      if (active !== undefined && active.flowId === flowId) {
        running = undefined;
        yield* Fiber.interrupt(active.fiber);
      }
      const cancelled: ProviderAuthState = { ...idle, phase: "cancelled", flowId };
      yield* SubscriptionRef.set(state, cancelled);
      return cancelled;
    }),
    logout: Effect.fn("GeminiWebAuth.logout")(function* (
      stopSessions: Effect.Effect<void, ProviderSetupError>,
    ) {
      yield* stopSessions;
      const result = yield* runHelper(["--sign-out"]).pipe(
        Effect.mapError(() => setupError("logout", "Could not sign out of Gemini Web.")),
      );
      if (result.exitCode !== 0) {
        return yield* setupError("logout", failureMessage(result.stderr));
      }
      yield* options.onSignedOut;
      yield* SubscriptionRef.set(state, idle);
      return idle;
    }),
    subscribe: () => SubscriptionRef.changes(state),
  };
  return controller;
});
