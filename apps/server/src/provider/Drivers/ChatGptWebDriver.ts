import { ChatGptWebSettings, ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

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
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import {
  AcpRegistryDriver,
  makeAcpRegistryAdapterV2,
  type AcpRegistryDriverEnv,
} from "@t3tools/provider-acp-registry/server";

const CHATGPT_WEB_DRIVER_KIND = ProviderDriverKind.make("chatgptWeb");
const DEFAULT_CHATGPT_WEB_AUTH_METHOD = "chatgpt-browser-signin";

const decodeChatGptWebSettings = Schema.decodeSync(ChatGptWebSettings);
const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);

const SessionStateEmailSchema = Schema.fromJsonString(
  Schema.Struct({
    logged_in: Schema.optional(Schema.Boolean),
    email: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeSessionStateEmail = Schema.decodeUnknownOption(SessionStateEmailSchema);

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "default";
}

export type ChatGptWebDriverEnv = AcpRegistryDriverEnv;

export const ChatGptWebDriver: ProviderDriver<ChatGptWebSettings, ChatGptWebDriverEnv> = {
  driverKind: CHATGPT_WEB_DRIVER_KIND,
  metadata: {
    displayName: "ChatGPT Web",
    supportsMultipleInstances: true,
    hasDefaultInstance: true,
  },
  configSchema: ChatGptWebSettings,
  defaultConfig: (): ChatGptWebSettings => decodeChatGptWebSettings({}),
  create: Effect.fn("ChatGptWebDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const home = yield* HostProcess.HomeDirectory;
    const hostEnvironment = yield* HostProcess.Environment;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const selfInvocation = yield* resolveSelfInvocation();

    const configuredProfile = config.profileDir.trim();
    const resolvedProfileDir = expandHomePath(
      configuredProfile || `~/.t3/chatgpt-web/${sanitizeSlug(instanceId)}`,
      home,
    );
    const configuredBrowser = config.browserPath.trim();
    const resolvedBrowserPath = configuredBrowser
      ? expandHomePath(configuredBrowser, home)
      : undefined;

    const effectiveDisplayName = displayName?.trim() || "ChatGPT Web";
    const effectiveAccentColor = accentColor ?? "#10A37F";

    const existingNames = new Set((environment ?? []).map((entry) => entry.name));
    const augmentedEnvironment = [
      ...(environment ?? []),
      ...(!existingNames.has("ELECTRON_RUN_AS_NODE")
        ? [{ name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false }]
        : []),
      ...(!existingNames.has("CHATGPT_WEB_PROFILE_DIR")
        ? [{ name: "CHATGPT_WEB_PROFILE_DIR", value: resolvedProfileDir, sensitive: false }]
        : []),
      ...(resolvedBrowserPath && !existingNames.has("CHATGPT_WEB_BROWSER_PATH")
        ? [{ name: "CHATGPT_WEB_BROWSER_PATH", value: resolvedBrowserPath, sensitive: false }]
        : []),
      ...(!existingNames.has("CHATGPT_WEB_USE_TEMP_CHATS")
        ? [
            {
              name: "CHATGPT_WEB_USE_TEMP_CHATS",
              value: config.useTemporaryChats ? "1" : "0",
              sensitive: false,
            },
          ]
        : []),
      ...(!existingNames.has("CHATGPT_WEB_LABEL")
        ? [{ name: "CHATGPT_WEB_LABEL", value: effectiveDisplayName, sensitive: false }]
        : []),
    ];

    const acpConfig = decodeAcpRegistrySettings({
      source: "local",
      enabled,
      agentId: `chatgpt-web-${sanitizeSlug(instanceId)}`,
      commandPath: selfInvocation.command,
      commandArgs: [...selfInvocationArgs(selfInvocation, ["__chatgpt-web-acp"])],
      authMethodId: config.authMethodId.trim() || DEFAULT_CHATGPT_WEB_AUTH_METHOD,
      distribution: "auto",
      customModels: config.customModels,
    });

    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: CHATGPT_WEB_DRIVER_KIND,
      instanceId,
    });

    const inner = yield* AcpRegistryDriver.create({
      instanceId,
      displayName: effectiveDisplayName,
      accentColor: effectiveAccentColor,
      environment: augmentedEnvironment,
      enabled,
      config: acpConfig,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: CHATGPT_WEB_DRIVER_KIND,
            instanceId,
            detail: "Failed to initialize embedded ChatGPT Web provider.",
            cause,
          }),
      ),
    );

    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      augmentedEnvironment,
      hostEnvironment,
    );
    const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();

    const orchestrationAdapter = yield* makeAcpRegistryAdapterV2({
      driverKind: CHATGPT_WEB_DRIVER_KIND,
      instanceId,
      settings: acpConfig,
      environment: processEnvironment,
      selfInvocation,
      continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: providerEventLoggers.native,
          provider: CHATGPT_WEB_DRIVER_KIND,
          threadId,
        }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: CHATGPT_WEB_DRIVER_KIND,
            instanceId,
            detail: "Failed to create embedded ChatGPT Web orchestration adapter.",
            cause,
          }),
      ),
    );

    const stateFilePath = path.join(resolvedProfileDir, "session_state.json");
    const readSignedInEmail = fs.readFileString(stateFilePath).pipe(
      Effect.map((content) => {
        const parsed = decodeSessionStateEmail(content);
        if (parsed._tag !== "Some" || !parsed.value.logged_in) return undefined;
        const email = parsed.value.email?.trim();
        return email && email.length > 0 ? email : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
    );

    const stampSnapshot = (
      provider: ServerProvider,
      email: string | undefined,
    ): ServerProvider => ({
      ...provider,
      driver: CHATGPT_WEB_DRIVER_KIND,
      displayName: effectiveDisplayName,
      accentColor: effectiveAccentColor,
      continuation: {
        ...provider.continuation,
        groupKey: continuationIdentity.continuationKey,
      },
      auth: {
        ...provider.auth,
        ...(provider.auth.status === "authenticated" ||
        ((provider.status === "ready" || email !== undefined) &&
          provider.auth.status !== "unauthenticated")
          ? {
              status: "authenticated" as const,
              ...(email ? { email } : {}),
              label: "ChatGPT Web",
            }
          : {}),
      },
      ...(provider.setup
        ? {
            setup: {
              ...provider.setup,
              documentationUrl: "https://chatgpt.com",
            },
          }
        : {}),
    });

    const snapshot = {
      ...inner.snapshot,
      getSnapshot: Effect.gen(function* () {
        const [provider, email] = yield* Effect.all([
          inner.snapshot.getSnapshot,
          readSignedInEmail,
        ]);
        return stampSnapshot(provider, email);
      }),
      refresh: Effect.gen(function* () {
        const [provider, email] = yield* Effect.all([
          inner.snapshot.refresh,
          readSignedInEmail,
        ]);
        return stampSnapshot(provider, email);
      }),
      streamChanges: inner.snapshot.streamChanges.pipe(
        Stream.mapEffect((provider) =>
          readSignedInEmail.pipe(Effect.map((email) => stampSnapshot(provider, email))),
        ),
      ),
    };

    return {
      ...inner,
      instanceId,
      driverKind: CHATGPT_WEB_DRIVER_KIND,
      continuationIdentity,
      displayName: effectiveDisplayName,
      accentColor: effectiveAccentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
    } satisfies ProviderInstance;
  }),
};
