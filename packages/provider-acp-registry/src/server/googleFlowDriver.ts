import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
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
import {
  DEFAULT_GOOGLE_FLOW_ACP_BIN,
  DEFAULT_GOOGLE_FLOW_AUTH_METHOD,
  GoogleFlowSettings,
} from "../googleFlowSettings.ts";
import { AcpRegistrySettings } from "../settings.ts";
import { makeAcpRegistryAdapterV2 } from "./adapter.ts";
import { AcpRegistryDriver, type AcpRegistryDriverEnv } from "./driver.ts";

const GOOGLE_FLOW_DRIVER_KIND = ProviderDriverKind.make("googleFlow");
const decodeGoogleFlowSettings = Schema.decodeSync(GoogleFlowSettings);
const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "default";
}

export type GoogleFlowDriverEnv = AcpRegistryDriverEnv;

export const GoogleFlowDriver: ProviderDriver<GoogleFlowSettings, GoogleFlowDriverEnv> = {
  driverKind: GOOGLE_FLOW_DRIVER_KIND,
  metadata: {
    displayName: "Google Flow",
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: GoogleFlowSettings,
  defaultConfig: (): GoogleFlowSettings => decodeGoogleFlowSettings({}),
  create: Effect.fn("GoogleFlowDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const home = yield* HostProcess.HomeDirectory;
    const hostEnvironment = yield* HostProcess.Environment;

    const resolvedScriptPath = expandHomePath(
      config.binaryPath.trim() || DEFAULT_GOOGLE_FLOW_ACP_BIN,
      home,
    );
    const resolvedProfile = sanitizeSlug(config.profile.trim() || instanceId);
    const configuredEmail = config.accountEmail.trim();
    const resolvedOutputDir = config.outputDir.trim()
      ? expandHomePath(config.outputDir.trim(), home)
      : "";
    const resolvedBrowser = config.browser.trim() || "chrome";
    const effectiveDisplayName = displayName?.trim() || "Google Flow";
    const effectiveAccentColor = accentColor ?? "#1A73E8";

    const existingNames = new Set((environment ?? []).map((entry) => entry.name));
    const augmentedEnvironment = [
      ...(environment ?? []),
      ...(!existingNames.has("GFLOW_ACP_PROFILE")
        ? [{ name: "GFLOW_ACP_PROFILE", value: resolvedProfile, sensitive: false }]
        : []),
      ...(configuredEmail && !existingNames.has("GFLOW_ACP_ACCOUNT")
        ? [{ name: "GFLOW_ACP_ACCOUNT", value: configuredEmail, sensitive: false }]
        : []),
      ...(resolvedOutputDir && !existingNames.has("GFLOW_ACP_OUTPUT_DIR")
        ? [{ name: "GFLOW_ACP_OUTPUT_DIR", value: resolvedOutputDir, sensitive: false }]
        : []),
      ...(!existingNames.has("GFLOW_ACP_BROWSER")
        ? [{ name: "GFLOW_ACP_BROWSER", value: resolvedBrowser, sensitive: false }]
        : []),
      ...(!existingNames.has("GFLOW_ACP_INSTANCE_ID")
        ? [{ name: "GFLOW_ACP_INSTANCE_ID", value: instanceId, sensitive: false }]
        : []),
      ...(!existingNames.has("GFLOW_ACP_LABEL")
        ? [{ name: "GFLOW_ACP_LABEL", value: effectiveDisplayName, sensitive: false }]
        : []),
      ...(!existingNames.has("GFLOW_CLI_TELEMETRY")
        ? [{ name: "GFLOW_CLI_TELEMETRY", value: "0", sensitive: false }]
        : []),
    ];

    const acpConfig = decodeAcpRegistrySettings({
      source: "local",
      enabled,
      agentId: `google-flow-${sanitizeSlug(instanceId)}`,
      commandPath: "/usr/bin/python3",
      commandArgs: [resolvedScriptPath],
      authMethodId: config.authMethodId.trim() || DEFAULT_GOOGLE_FLOW_AUTH_METHOD,
      distribution: "auto",
      customModels: config.customModels,
    });

    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: GOOGLE_FLOW_DRIVER_KIND,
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
            driver: GOOGLE_FLOW_DRIVER_KIND,
            instanceId,
            detail: "Failed to initialize Google Flow provider.",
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
      driverKind: GOOGLE_FLOW_DRIVER_KIND,
      instanceId,
      settings: acpConfig,
      environment: processEnvironment,
      selfInvocation,
      continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: providerEventLoggers.native,
          provider: GOOGLE_FLOW_DRIVER_KIND,
          threadId,
        }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: GOOGLE_FLOW_DRIVER_KIND,
            instanceId,
            detail: "Failed to create Google Flow orchestration adapter.",
            cause,
          }),
      ),
    );

    const stampSnapshot = (provider: ServerProvider): ServerProvider => ({
      ...provider,
      driver: GOOGLE_FLOW_DRIVER_KIND,
      displayName: effectiveDisplayName,
      accentColor: effectiveAccentColor,
      continuation: {
        ...provider.continuation,
        groupKey: continuationIdentity.continuationKey,
      },
      auth: {
        ...provider.auth,
        ...(configuredEmail && provider.auth.status !== "unauthenticated"
          ? {
              status: "authenticated" as const,
              email: configuredEmail,
              label: "Google Flow",
            }
          : {}),
      },
      ...(provider.setup
        ? {
            setup: {
              ...provider.setup,
              documentationUrl: "https://github.com/ffroliva/gflow-cli",
            },
          }
        : {}),
    });

    const snapshot = {
      ...inner.snapshot,
      getSnapshot: inner.snapshot.getSnapshot.pipe(Effect.map(stampSnapshot)),
      refresh: inner.snapshot.refresh.pipe(Effect.map(stampSnapshot)),
      streamChanges: inner.snapshot.streamChanges.pipe(Stream.map(stampSnapshot)),
    };

    return {
      ...inner,
      instanceId,
      driverKind: GOOGLE_FLOW_DRIVER_KIND,
      continuationIdentity,
      displayName: effectiveDisplayName,
      accentColor: effectiveAccentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
    } satisfies ProviderInstance;
  }),
};
