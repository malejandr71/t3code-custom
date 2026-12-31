// oxlint-disable effecttsgo/node-builtin-import -- Reads the Copilot Web session file the bridge writes after Microsoft sign-in.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  type ProviderAuthMethod,
  type ProviderInstanceId,
  ProviderSetupError,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * Microsoft Copilot providers run the real Claude Code or Codex CLI through a T3 wrapper
 * (`claude-copilot-web`, `codex-copilot-web`, and the Word variants). Their account is the
 * Microsoft 365 sign-in held by the Copilot bridge, never an Anthropic or OpenAI login, so
 * `claude auth login` / `codex login` must never be used for them.
 */
const COPILOT_WEB_WRAPPER =
  /(?:^|\/)(?:(?:claude|codex)-(?:word-)?copilot-web|codex-m365-copilot)(?:\.cmd|\.exe)?$/i;

export function isCopilotWebWrapperBinary(binaryPath: string | undefined): boolean {
  return COPILOT_WEB_WRAPPER.test((binaryPath ?? "").trim().replaceAll("\\", "/"));
}

const METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "microsoft",
    name: "Microsoft account",
    description: "Sign in to Microsoft 365 Copilot in a browser window on this computer.",
    type: "agent",
  },
];

const SIGN_IN_TIMEOUT_MS = 15 * 60_000;
const LOGOUT_TIMEOUT = "60 seconds";
const MAX_OUTPUT = 16_000;
// Strips CSI and OSC terminal escape sequences from the bridge's progress lines.
const ANSI_ESCAPE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-9;?]*[ -/]*[@-~])/gu;

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return NodePath.join(home, value.slice(2));
  return value;
}

/** The browser profile the Copilot bridge signs in to; mirrors `bridgeMain.ts`. */
export function copilotWebProfileDir(env: NodeJS.ProcessEnv, home: string): string {
  const configured = env.COPILOT_WEB_PROFILE_DIR?.trim();
  if (configured) return expandHome(configured, home);
  const stateDir = env.COPILOT_WEB_HOME?.trim();
  if (stateDir) return NodePath.join(expandHome(stateDir, home), "default");
  return NodePath.join(home, ".t3", "copilot-web", "default");
}

export interface CopilotWebSession {
  readonly loggedIn: boolean;
  readonly email: string | undefined;
}

/** Reads `session_state.json` without loading the browser engine. Never logs the email. */
export function readCopilotWebSession(profileDir: string): CopilotWebSession | undefined {
  try {
    const parsed: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(profileDir, "session_state.json"), "utf8"),
    );
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    if (typeof record.logged_in !== "boolean") return undefined;
    const email =
      typeof record.email === "string" && record.email.trim() ? record.email : undefined;
    return { loggedIn: record.logged_in, email };
  } catch {
    return undefined;
  }
}

/**
 * The wrapped CLI reports itself signed in (the bridge token stands in for an API key), so the
 * snapshot's sign-in state must come from the Microsoft session instead.
 */
export function withCopilotWebAuth<
  P extends Pick<ServerProvider, "enabled" | "installed" | "status" | "auth" | "message">,
>(provider: P, profileDir: string): P {
  if (!provider.enabled || !provider.installed) return provider;
  const session = readCopilotWebSession(profileDir);
  if (session?.loggedIn) {
    // The wrapped CLI reports its own (OpenAI/Anthropic) sign-in; the Microsoft session wins.
    const cliSignInError =
      provider.status === "error" && provider.auth.status === "unauthenticated";
    return {
      ...provider,
      ...(cliSignInError ? { status: "ready" as const, message: undefined } : {}),
      auth: {
        status: "authenticated",
        label: "Microsoft 365 Copilot",
        ...(session.email ? { email: session.email } : {}),
      },
    };
  }
  return {
    ...provider,
    status: "error",
    auth: { status: "unauthenticated" },
    message: "Sign in with your Microsoft account to use Microsoft Copilot.",
  };
}

export const makeCopilotWebAuth = Effect.fn("CopilotWebAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  /** The expanded wrapper path, e.g. `~/.t3/copilot-web/bin/codex-copilot-web`. */
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Re-probes the provider after its sign-in changed. */
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const home = yield* HostProcess.HomeDirectory;
  const profileDir = copilotWebProfileDir(options.environment, home);
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const spawnWrapper = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const command = yield* resolveSpawnCommand(options.binaryPath, args, {
      env: options.environment,
    });
    return yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        env: options.environment,
        extendEnv: false,
        shell: command.shell,
        cwd: home,
        // Closing the scope (cancel, timeout, shutdown) stops the sign-in browser too.
        forceKillAfter: "3 seconds",
      }),
    );
  });

  const authenticate = Effect.fn("CopilotWebAuth.authenticate")(function* (
    _methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    let output = "Opening a Microsoft sign-in window on this computer...\n";
    const show = Effect.suspend(() =>
      context.setInteraction({
        type: "terminal",
        id: context.flowId,
        output: output.length > MAX_OUTPUT ? output.slice(-MAX_OUTPUT) : output,
      }),
    );
    yield* show;

    // Set once the bridge runs: it can save a session even when the flow is cancelled.
    let changePending = false;
    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        if (!changePending) return Effect.void;
        changePending = false;
        return options.onChanged;
      }),
    );
    const child = yield* spawnWrapper(["--signin"]).pipe(
      Effect.mapError((cause) =>
        failure("start", "Could not start Microsoft Copilot sign-in.", cause),
      ),
    );
    changePending = true;

    const appendLines = (stream: typeof child.stderr) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          const clean = line.replace(ANSI_ESCAPE, "").trimEnd();
          if (!clean) return Effect.void;
          output += `${clean}\n`;
          return show;
        }),
        Effect.ignore,
      );
    const [exitCode] = yield* Effect.all(
      [
        child.exitCode.pipe(
          Effect.map(Number),
          Effect.mapError((cause) =>
            failure("start", "Microsoft Copilot sign-in stopped unexpectedly.", cause),
          ),
        ),
        appendLines(child.stdout),
        appendLines(child.stderr),
      ],
      { concurrency: "unbounded" },
    );
    yield* context.verifying;
    if (exitCode !== 0) {
      return yield* failure(
        "start",
        "Microsoft Copilot sign-in did not finish. Start sign-in again.",
      );
    }
    if (!readCopilotWebSession(profileDir)?.loggedIn) {
      return yield* failure(
        "start",
        "Microsoft Copilot did not report a signed-in account. Start sign-in again.",
      );
    }
  });

  const logout = Effect.gen(function* () {
    const exitCode = yield* Effect.gen(function* () {
      const child = yield* spawnWrapper(["--logout"]);
      const [, , code] = yield* Effect.all(
        [Stream.runDrain(child.stdout), Stream.runDrain(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );
      return Number(code);
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(LOGOUT_TIMEOUT),
      Effect.map(Option.getOrUndefined),
      Effect.mapError((cause) =>
        failure("logout", "Could not sign out of Microsoft Copilot.", cause),
      ),
    );
    yield* options.onChanged;
    if (exitCode !== 0) {
      return yield* failure("logout", "Could not sign out of Microsoft Copilot.");
    }
    return "Signed out of Microsoft Copilot.";
  });

  const controller: ProviderAuthController = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    // Every Copilot provider shares the one Microsoft session in this profile.
    credentialBinding: { owner: "provider", key: `copilot-web:${profileDir}` },
    methods: Effect.succeed(METHODS),
    defaultMethodId: "microsoft",
    authenticate,
    logout,
    timeoutMs: SIGN_IN_TIMEOUT_MS,
  });
  return controller;
});
