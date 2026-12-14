import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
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
import { AcpRegistrySettings } from "../settings.ts";
import {
  DEFAULT_GOOGLE_GEMINI_ACP_BIN,
  DEFAULT_GOOGLE_GEMINI_AUTH_METHOD,
  GoogleGeminiSettings,
} from "../googleGeminiSettings.ts";
import { makeAcpRegistryAdapterV2 } from "./adapter.ts";
import { AcpRegistryDriver, type AcpRegistryDriverEnv } from "./driver.ts";

const GOOGLE_GEMINI_DRIVER_KIND = ProviderDriverKind.make("googleGemini");
const decodeGoogleGeminiSettings = Schema.decodeSync(GoogleGeminiSettings);
const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);

// Preserve existing 8 slot directories & ports when migrating existing google_* instances.
const LEGACY_SLOT_MAP: Readonly<Record<string, { readonly slot: number; readonly port: number }>> = {
  google_2: { slot: 1, port: 18080 },
  google_3: { slot: 2, port: 18081 },
  google_4: { slot: 3, port: 18082 },
  google_5: { slot: 4, port: 18083 },
  google_md2088: { slot: 5, port: 18084 },
  google_mego: { slot: 6, port: 18085 },
  google_md393: { slot: 7, port: 18086 },
  google_okaaborg: { slot: 8, port: 18087 },
};

function sanitizeSlug(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "default";
}

function deterministicGatewayPort(instanceId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < instanceId.length; i += 1) {
    hash ^= instanceId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 18100 + ((hash >>> 0) % 900);
}

const SessionStateEmailSchema = Schema.fromJsonString(
  Schema.Struct({
    logged_in: Schema.optional(Schema.Boolean),
    email: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeSessionStateEmail = Schema.decodeUnknownOption(SessionStateEmailSchema);

export type GoogleGeminiDriverEnv = AcpRegistryDriverEnv;

export const GoogleGeminiDriver: ProviderDriver<GoogleGeminiSettings, GoogleGeminiDriverEnv> = {
  driverKind: GOOGLE_GEMINI_DRIVER_KIND,
  metadata: {
    displayName: "Google Gemini Web",
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: GoogleGeminiSettings,
  defaultConfig: (): GoogleGeminiSettings => decodeGoogleGeminiSettings({}),
  create: Effect.fn("GoogleGeminiDriver.create")(function* ({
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

    const resolvedScriptPath = expandHomePath(
      config.binaryPath.trim() || DEFAULT_GOOGLE_GEMINI_ACP_BIN,
      home,
    );

    const legacySlot = LEGACY_SLOT_MAP[instanceId];
    const configuredHome = config.agxHome.trim();
    const resolvedAgxHome = expandHomePath(
      configuredHome ||
        (legacySlot
          ? `~/.config/agx-google-${legacySlot.slot}`
          : `~/.config/agx-google-${sanitizeSlug(instanceId)}`),
      home,
    );

    const parsedCustomPort = Number.parseInt(config.gatewayPort.trim(), 10);
    const resolvedPort =
      Number.isInteger(parsedCustomPort) && parsedCustomPort >= 1024 && parsedCustomPort <= 65535
        ? parsedCustomPort
        : (legacySlot?.port ?? deterministicGatewayPort(instanceId));

    const effectiveDisplayName = displayName?.trim() || "Google Gemini Web";
    const effectiveAccentColor = accentColor ?? "#4285F4";

    const existingNames = new Set((environment ?? []).map((entry) => entry.name));
    const augmentedEnvironment = [
      ...(environment ?? []),
      ...(!existingNames.has("AGX_HOME")
        ? [{ name: "AGX_HOME", value: resolvedAgxHome, sensitive: false }]
        : []),
      ...(!existingNames.has("AGX_GATEWAY_PORT")
        ? [{ name: "AGX_GATEWAY_PORT", value: String(resolvedPort), sensitive: false }]
        : []),
      ...(!existingNames.has("AGX_INSTANCE_ID")
        ? [{ name: "AGX_INSTANCE_ID", value: instanceId, sensitive: false }]
        : []),
      ...(!existingNames.has("AGX_LABEL")
        ? [{ name: "AGX_LABEL", value: effectiveDisplayName, sensitive: false }]
        : []),
      ...(legacySlot && !existingNames.has("AGX_GOOGLE_SLOT")
        ? [{ name: "AGX_GOOGLE_SLOT", value: String(legacySlot.slot), sensitive: false }]
        : []),
    ];

    const acpConfig = decodeAcpRegistrySettings({
      source: "local",
      enabled,
      agentId: `google-gemini-${sanitizeSlug(instanceId)}`,
      commandPath: "/usr/bin/python3",
      commandArgs: [resolvedScriptPath],
      authMethodId: config.authMethodId.trim() || DEFAULT_GOOGLE_GEMINI_AUTH_METHOD,
      distribution: "auto",
      customModels: config.customModels,
    });

    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: GOOGLE_GEMINI_DRIVER_KIND,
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
            driver: GOOGLE_GEMINI_DRIVER_KIND,
            instanceId,
            detail: "Failed to initialize Google Gemini Web (AGX) provider.",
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

    const orchestrationAdapter = yield* makeAcpRegistryAdapterV2({
      driverKind: GOOGLE_GEMINI_DRIVER_KIND,
      instanceId,
      settings: acpConfig,
      environment: processEnvironment,
      selfInvocation,
      continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: providerEventLoggers.native,
          provider: GOOGLE_GEMINI_DRIVER_KIND,
          threadId,
        }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: GOOGLE_GEMINI_DRIVER_KIND,
            instanceId,
            detail: "Failed to create Google Gemini Web (AGX) orchestration adapter.",
            cause,
          }),
      ),
    );

    const stateFilePath = path.join(resolvedAgxHome, "session_state.json");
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
      driver: GOOGLE_GEMINI_DRIVER_KIND,
      displayName: effectiveDisplayName,
      accentColor: effectiveAccentColor,
      continuation: {
        ...provider.continuation,
        groupKey: continuationIdentity.continuationKey,
      },
      auth: {
        ...provider.auth,
        ...(email && provider.auth.status !== "unauthenticated"
          ? {
              status: "authenticated" as const,
              email,
              label: "Google Gemini Web",
            }
          : {}),
      },
      ...(provider.setup
        ? {
            setup: {
              ...provider.setup,
              documentationUrl: "https://github.com/xsser/agx",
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
      driverKind: GOOGLE_GEMINI_DRIVER_KIND,
      continuationIdentity,
      displayName: effectiveDisplayName,
      accentColor: effectiveAccentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
    } satisfies ProviderInstance;
  }),
};
