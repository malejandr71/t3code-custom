import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  type ServerSettings,
} from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
} from "./ProviderInstanceRegistryHydration.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";
import {
  ANTIGRAVITY_GOOGLE_INSTANCE_ID,
  seedBuiltInGoogleProviders,
} from "./google/builtInGoogleProviders.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- temp home for the seeder skip test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- temp home for the seeder skip test.
import * as NodePath from "node:path";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });

  it("hydrates Opus 5.5 and Sonnet 5.5 customModels on additional Copilot · Claude account instances", () => {
    const secondId = ProviderInstanceId.make("copilot_web_claude_2");
    const settings = settingsWith({
      providerInstances: {
        [secondId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: {
            binaryPath: "~/.t3/copilot-web/bin/claude-copilot-web",
            homePath: "~/.t3/copilot-web/accounts/copilot_web_claude_2/claude-home",
          },
          environment: [
            {
              name: "COPILOT_WEB_HOME",
              value: "~/.t3/copilot-web/accounts/copilot_web_claude_2",
              sensitive: false,
            },
            { name: "COPILOT_WEB_BRIDGE_PORT", value: "18792", sensitive: false },
          ],
        },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);
    const customModels = (merged[secondId]?.config as { customModels?: Array<{ slug: string }> })
      ?.customModels;

    expect(customModels?.map((m) => m.slug)).toEqual(["claude-opus-5.5", "claude-sonnet-5.5"]);
  });

  it("hydrates Word Opus 5.5 and Sonnet 5.5 customModels on additional Word Copilot · Claude instances", () => {
    const secondId = ProviderInstanceId.make("copilot_web_word_claude_2");
    const settings = settingsWith({
      providerInstances: {
        [secondId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: {
            binaryPath: "~/.t3/copilot-web/bin/claude-word-copilot-web",
            homePath: "~/.t3/copilot-web/accounts/copilot_web_word_claude_2/word-claude-home",
          },
        },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);
    const customModels = (
      merged[secondId]?.config as { customModels?: Array<{ slug: string; name: string }> }
    )?.customModels;

    expect(customModels?.map((m) => [m.slug, m.name])).toEqual([
      ["claude-opus-5.5", "Opus 5.5 (Word)"],
      ["claude-sonnet-5.5", "Sonnet 5.5 (Word)"],
    ]);
  });
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});

describe("seedBuiltInGoogleProviders", () => {
  effectIt.effect("skips under Vitest so startup seeding never touches a real home", () =>
    Effect.gen(function* () {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hydration-google-"));
      try {
        yield* seedBuiltInGoogleProviders().pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        const settings = yield* (yield* ServerSettingsService).getSettings;
        expect(settings.providerInstances[ANTIGRAVITY_GOOGLE_INSTANCE_ID]).toBeUndefined();
        expect(NodeFS.existsSync(NodePath.join(home, ".config"))).toBe(false);
      } finally {
        NodeFS.rmSync(home, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(ServerSettingsService.layerTest())),
  );
});
