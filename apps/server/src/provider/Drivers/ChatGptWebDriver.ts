import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import { ChatGptWebSettings, CodexSettings, ProviderDriverKind } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import type * as CodexUsageHistory from "../../usage/CodexUsageHistory.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { createCodexAdapterV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import {
  checkCodexProviderStatus,
  makeCodexSkillsProbe,
  makePendingCodexProvider,
} from "../CodexProvider.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { applyCodexModelCatalog } from "../codexModelCatalog.ts";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  codexContinuationIdentity,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
} from "./CodexHomeLayout.ts";
import type { CodexDriverEnv } from "./CodexDriver.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const decodeChatGptWebSettings = Schema.decodeSync(ChatGptWebSettings);
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DRIVER_KIND = ProviderDriverKind.make("chatgptWeb");
const WEB_MODEL_PREFIX = "chatgpt-web/";
const DEFAULT_BRIDGE_PORT = 17841;

// Route through a dedicated provider with websockets off so sampling uses the bridge's
// HTTP/SSE route; the built-in provider's WebSocket negotiation never sticks locally.
function chatGptWebBridgeLaunchArgs(bridgePort: number, extraLaunchArgs: string): string {
  const bridgeProvider = `model_providers.chatgptweb={name="ChatGPT Web Bridge",base_url=${JSON.stringify(`http://127.0.0.1:${bridgePort}/v1`)},model_catalog_url=${JSON.stringify(`http://127.0.0.1:${bridgePort}/v1/models`)},wire_api="responses",requires_openai_auth=true,supports_websockets=false}`;
  const bridgeLaunchArgs = ['model_provider="chatgptweb"', bridgeProvider]
    .map((value) => `-c ${JSON.stringify(value)}`)
    .join(" ");
  return extraLaunchArgs.trim() ? `${bridgeLaunchArgs} ${extraLaunchArgs}` : bridgeLaunchArgs;
}

/**
 * ChatGPT Web (codex-chatgpt-web) provider: Codex app-server on a CODEX_HOME routed by
 * `codex-chatgpt-web setup --full` to the local bridge. The launcher owns the bridge,
 * tunnel, and browser session; this driver probes it and filters to Web models.
 */
export const ChatGptWebDriver: ProviderDriver<
  ChatGptWebSettings,
  CodexDriverEnv,
  Path.Path | CodexUsageHistory.CodexUsageHistory
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "ChatGPT Web",
    supportsMultipleInstances: true,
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
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const installation = yield* CodexInstallation.CodexInstallation;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER_KIND);
    const homeDirectory = yield* HostProcess.HomeDirectory;

    const homePath = config.homePath.trim()
      ? expandHomePath(config.homePath, homeDirectory)
      : pathService.join(homeDirectory, ".codex-chatgpt-web", "codex-home");
    const homeLayout = yield* resolveCodexHomeLayout(
      decodeCodexSettings({
        enabled,
        setupMode: "existing",
        binaryPath: "codex",
        homePath,
        shadowHomePath: "",
        launchArgs: config.launchArgs,
        customModels: config.customModels,
      }),
    );
    const continuationIdentity = codexContinuationIdentity(homeLayout);
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: cause.message,
            cause,
          }),
      ),
    );
    yield* fileSystem.makeDirectory(homePath, { recursive: true }).pipe(Effect.ignoreCause({ log: true }));

    // The bridge forwards the incoming Codex Bearer to the native backend to build the
    // augmented catalog, so this home needs a ChatGPT login. Seed it once from the user's
    // regular ~/.codex login; Codex refreshes the copy in place from then on.
    const authDest = pathService.join(homePath, "auth.json");
    const authSource = pathService.join(homeDirectory, ".codex", "auth.json");
    yield* Effect.gen(function* () {
      if (yield* fileSystem.exists(authDest)) return;
      if (!(yield* fileSystem.exists(authSource))) return;
      const contents = yield* fileSystem.readFileString(authSource);
      yield* fileSystem.writeFileString(authDest, contents, { mode: 0o600 });
    }).pipe(Effect.ignoreCause({ log: true }));

    // A platform API key or ambient base URL would switch Codex out of ChatGPT auth and
    // break the bridge route; this instance always speaks ChatGPT OAuth to the bridge.
    const processEnv: NodeJS.ProcessEnv = {
      ...(yield* mergeProviderInstanceEnvironment(
        environment,
        yield* HostProcess.Environment,
      )),
      CODEX_HOME: homePath,
    };
    delete processEnv.OPENAI_API_KEY;
    delete processEnv.OPENAI_BASE_URL;
    delete processEnv.ACCESS_TOKEN;

    const requestedBinary = expandHomePath(config.binaryPath, homeDirectory);
    const resolvedBinary = yield* Effect.gen(function* () {
      const hasSeparator = requestedBinary.includes("/") || requestedBinary.includes("\\");
      const exists = yield* fileSystem
        .exists(requestedBinary)
        .pipe(Effect.orElseSucceed(() => false));
      if (hasSeparator && exists) {
        return requestedBinary;
      }
      const managed = yield* installation.acquire().pipe(Effect.scoped, Effect.option);
      if (Option.isSome(managed)) return managed.value.executablePath;
      // Managed-runtime acquisition can be unavailable (e.g. standalone server); fall back
      // to the newest already-installed managed Codex under ~/.t3/tools/codex/<version>/.
      const managedRoot = pathService.join(homeDirectory, ".t3", "tools", "codex");
      const versions = yield* fileSystem
        .readDirectory(managedRoot)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const platform = yield* HostProcess.Platform;
      const executableName = platform === "win32" ? "codex.exe" : "codex";
      for (const version of [...versions].sort().reverse()) {
        const candidate = pathService.join(managedRoot, version, "bin", executableName);
        const candidateExists = yield* fileSystem
          .exists(candidate)
          .pipe(Effect.orElseSucceed(() => false));
        if (candidateExists) return candidate;
      }
      return requestedBinary;
    });

    const bridgePort = Number.parseInt(config.bridgePort.trim(), 10) || DEFAULT_BRIDGE_PORT;
    const effectiveConfig: CodexSettings = decodeCodexSettings({
      enabled,
      setupMode: "existing",
      binaryPath: resolvedBinary,
      homePath: homeLayout.effectiveHomePath ?? homePath,
      shadowHomePath: "",
      launchArgs: chatGptWebBridgeLaunchArgs(bridgePort, config.launchArgs),
      customModels: config.customModels,
    });
    const probeBridge = httpClient.get(`http://127.0.0.1:${bridgePort}/healthz`).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.scoped,
      Effect.timeoutOption("2 seconds"),
      Effect.map(Option.isSome),
      Effect.orElseSucceed(() => false),
    );

    const orchestrationAdapter = yield* createCodexAdapterV2(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: effectiveConfig,
      },
      {
        models: Effect.suspend(() => snapshot.getSnapshot).pipe(
          Effect.map((value) => value.models),
        ),
        compatibility: installation.compatibility,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build ChatGPT Web orchestration adapter.",
            cause,
          }),
      ),
    );

    // Kick the TTL-gated manifest refresh in the background and classify with the in-memory
    // manifest, so a slow or hung fetch never delays the provider check.
    const checkProvider = modelCatalog.refreshInBackground.pipe(
      Effect.andThen(
        probeBridge.pipe(
          Effect.flatMap((bridgeOk) =>
            Effect.zipWith(
              checkCodexProviderStatus(effectiveConfig, undefined, processEnv),
              currentCatalog,
              (draft, catalog) => {
                const cataloged = applyCodexModelCatalog(draft, catalog);
                const models = cataloged.models.filter(
                  (model) => model.isCustom || model.slug.startsWith(WEB_MODEL_PREFIX),
                );
                const filtered = {
                  ...cataloged,
                  models,
                  ...(!bridgeOk
                    ? {
                        status: "warning" as const,
                        message:
                          `ChatGPT Web bridge is not reachable on 127.0.0.1:${bridgePort}. ` +
                          "Start the Codex Web GPT launcher with the harness connected, then refresh.",
                      }
                    : models.every((model) => model.isCustom)
                      ? {
                          status: "warning" as const,
                          message:
                            "No ChatGPT Web models were reported by Codex. Run `codex-chatgpt-web setup --full` " +
                            `for CODEX_HOME ${homePath}, restart the launcher, then refresh.`,
                        }
                      : {}),
                };
                return stampIdentity(filtered);
              },
              { concurrent: true },
            ),
          ),
        ),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const resolveMaintenance = () =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({
          provider: DRIVER_KIND,
          packageName: null,
        }),
      );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodexSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        Effect.zipWith(
          makePendingCodexProvider(settings.provider),
          currentCatalog,
          (draft, catalog) => stampIdentity(applyCodexModelCatalog(draft, catalog)),
        ),
      checkProvider,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build ChatGPT Web snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    const textGeneration = yield* makeCodexTextGeneration(
      effectiveConfig,
      processEnv,
      snapshot.getSnapshot.pipe(Effect.map((value) => value.models)),
    );
    const probeSkills = yield* makeCodexSkillsProbe().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const snapshotForCwd = (cwd: string) =>
      !effectiveConfig.enabled
        ? snapshot.getSnapshot
        : Effect.all([
            snapshot.getSnapshot,
            probeSkills({
              binaryPath: effectiveConfig.binaryPath,
              homePath: effectiveConfig.homePath,
              launchArgs: resolveCodexLaunchArgs(effectiveConfig.launchArgs, processEnv),
              cwd,
              environment: processEnv,
            }).pipe(Effect.timeout(resolveProviderProbeTimeoutMs("codex", 20_000, processEnv))),
          ]).pipe(
            Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills })),
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: `Failed to probe ChatGPT Web skills for '${cwd}'`,
                  cause,
                }),
            ),
          );

    // `codex login` and token refresh rewrite auth.json; recheck so the picker tracks the login.
    if (effectiveConfig.enabled) {
      yield* fileSystem.watch(homePath).pipe(
        Stream.filter((event) => pathService.basename(event.path) === "auth.json"),
        Stream.debounce(Duration.millis(250)),
        Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
    }
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
