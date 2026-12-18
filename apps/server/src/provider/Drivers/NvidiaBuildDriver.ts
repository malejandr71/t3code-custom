import {
  DEFAULT_NVIDIA_BUILD_BASE_URL,
  NvidiaBuildSettings,
  ProviderDriverKind,
  settingsSecretLiteral,
  type ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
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
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import {
  AcpRegistryDriver,
  makeAcpRegistryAdapter,
  type AcpRegistryDriverEnv,
} from "@t3tools/provider-acp-registry/server";
import { normalizeNvidiaBaseUrl } from "../nvidiaBuild/modelCatalog.ts";

const NVIDIA_BUILD_DRIVER_KIND = ProviderDriverKind.make("nvidiaBuild");

const decodeNvidiaBuildSettings = Schema.decodeSync(NvidiaBuildSettings);
const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "default";
}

export type NvidiaBuildDriverEnv = AcpRegistryDriverEnv;

export const NvidiaBuildDriver: ProviderDriver<NvidiaBuildSettings, NvidiaBuildDriverEnv> = {
  driverKind: NVIDIA_BUILD_DRIVER_KIND,
  metadata: {
    displayName: "Nvidia Build",
    supportsMultipleInstances: true,
    hasDefaultInstance: true,
  },
  configSchema: NvidiaBuildSettings,
  defaultConfig: (): NvidiaBuildSettings => decodeNvidiaBuildSettings({}),
  create: Effect.fn("NvidiaBuildDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const home = yield* HostProcess.HomeDirectory;
    const hostEnvironment = yield* HostProcess.Environment;
    const selfInvocation = yield* resolveSelfInvocation();

    const resolvedDataDir = expandHomePath(`~/.t3/nvidia-build/${sanitizeSlug(instanceId)}`, home);
    const effectiveDisplayName = displayName?.trim() || "Nvidia Build";
    const effectiveAccentColor = accentColor ?? "#76B900";

    const envMap = new Map((environment ?? []).map((entry) => [entry.name, entry.value] as const));
    const configuredApiKey = settingsSecretLiteral(config.apiKey)?.trim() ?? "";
    const envApiKey = envMap.get("NVIDIA_API_KEY")?.trim() ?? "";
    const hostApiKey = hostEnvironment.NVIDIA_API_KEY?.trim() ?? "";
    const resolvedApiKey = configuredApiKey || envApiKey || hostApiKey;
    const hasApiKey = resolvedApiKey.length > 0;

    const configuredBaseUrl = config.baseUrl.trim();
    const envBaseUrl = envMap.get("NVIDIA_BASE_URL")?.trim() ?? "";
    const hostBaseUrl = hostEnvironment.NVIDIA_BASE_URL?.trim() ?? "";
    const resolvedBaseUrl = normalizeNvidiaBaseUrl(
      configuredBaseUrl && configuredBaseUrl !== DEFAULT_NVIDIA_BUILD_BASE_URL
        ? configuredBaseUrl
        : envBaseUrl || configuredBaseUrl || hostBaseUrl || DEFAULT_NVIDIA_BUILD_BASE_URL,
    );

    const existingNames = new Set((environment ?? []).map((entry) => entry.name));
    const augmentedEnvironment = [
      ...(environment ?? []),
      ...(!existingNames.has("ELECTRON_RUN_AS_NODE")
        ? [{ name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false }]
        : []),
      ...(configuredApiKey && !existingNames.has("NVIDIA_API_KEY")
        ? [{ name: "NVIDIA_API_KEY", value: configuredApiKey, sensitive: true }]
        : []),
      ...(!existingNames.has("NVIDIA_BASE_URL")
        ? [{ name: "NVIDIA_BASE_URL", value: resolvedBaseUrl, sensitive: false }]
        : []),
      ...(!existingNames.has("NVIDIA_BUILD_DATA_DIR")
        ? [{ name: "NVIDIA_BUILD_DATA_DIR", value: resolvedDataDir, sensitive: false }]
        : []),
      ...(!existingNames.has("NVIDIA_BUILD_LABEL")
        ? [{ name: "NVIDIA_BUILD_LABEL", value: effectiveDisplayName, sensitive: false }]
        : []),
    ];

    const acpConfig = decodeAcpRegistrySettings({
      source: "local",
      enabled,
      agentId: `nvidia-build-${sanitizeSlug(instanceId)}`,
      commandPath: selfInvocation.command,
      commandArgs: [...selfInvocationArgs(selfInvocation, ["__nvidia-build-acp"])],
      authMethodId: "",
      distribution: "auto",
      customModels: config.customModels,
    });

    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: NVIDIA_BUILD_DRIVER_KIND,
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
            driver: NVIDIA_BUILD_DRIVER_KIND,
            instanceId,
            detail: "Failed to initialize embedded Nvidia Build provider.",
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

    const orchestrationAdapter = yield* makeAcpRegistryAdapter({
      driverKind: NVIDIA_BUILD_DRIVER_KIND,
      instanceId,
      settings: acpConfig,
      environment: processEnvironment,
      selfInvocation,
      continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: providerEventLoggers.native,
          provider: NVIDIA_BUILD_DRIVER_KIND,
          threadId,
        }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: NVIDIA_BUILD_DRIVER_KIND,
            instanceId,
            detail: "Failed to create embedded Nvidia Build orchestration adapter.",
            cause,
          }),
      ),
    );

    const stampSnapshot = (provider: ServerProvider): ServerProvider => {
      const nextStatus: ServerProvider["status"] = !provider.enabled
        ? "disabled"
        : !hasApiKey
          ? "warning"
          : provider.status;
      const missingKeyMessage =
        provider.enabled && !hasApiKey
          ? "Add your Nvidia Build API key (nvapi-...) in Config or Environment Variables (NVIDIA_API_KEY)."
          : undefined;
      return {
        ...provider,
        driver: NVIDIA_BUILD_DRIVER_KIND,
        displayName: effectiveDisplayName,
        accentColor: effectiveAccentColor,
        status: nextStatus,
        ...(missingKeyMessage ? { message: missingKeyMessage } : {}),
        continuation: {
          ...provider.continuation,
          groupKey: continuationIdentity.continuationKey,
        },
        auth: {
          ...provider.auth,
          status: hasApiKey ? "authenticated" : "unauthenticated",
          label: "Nvidia Build API Key",
          canLogout: false,
        },
        setup: {
          canInstall: false,
          canAuthenticate: false,
          documentationUrl: "https://build.nvidia.com",
        },
      };
    };

    const snapshot = {
      ...inner.snapshot,
      getSnapshot: inner.snapshot.getSnapshot.pipe(Effect.map(stampSnapshot)),
      refresh: inner.snapshot.refresh.pipe(Effect.map(stampSnapshot)),
      streamChanges: inner.snapshot.streamChanges.pipe(Stream.map(stampSnapshot)),
    };

    return {
      ...inner,
      instanceId,
      driverKind: NVIDIA_BUILD_DRIVER_KIND,
      continuationIdentity,
      displayName: effectiveDisplayName,
      accentColor: effectiveAccentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
    } satisfies ProviderInstance;
  }),
};
