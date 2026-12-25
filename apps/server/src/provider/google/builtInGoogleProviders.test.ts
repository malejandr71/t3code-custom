// oxlint-disable effecttsgo/node-builtin-import -- Tests build temporary AGX homes on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect } from "vite-plus/test";

import { ServerSettingsService } from "../../serverSettings.ts";
import {
  ANTIGRAVITY_GOOGLE_DISPLAY_NAME,
  ANTIGRAVITY_GOOGLE_INSTANCE_ID,
  ANTIGRAVITY_GOOGLE_ROUTER_PORT,
  agxRouterHome,
  seedBuiltInGoogleProvidersCore,
} from "./builtInGoogleProviders.ts";

const tempHomes: string[] = [];
const makeHome = (): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agx-google-"));
  tempHomes.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tempHomes.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const writeSlot = (home: string, name: string, state: unknown) => {
  const dir = NodePath.join(home, ".config", name);
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, "session_state.json"), JSON.stringify(state));
};
const readRouterFile = (home: string, file: string) =>
  NodeFS.readFileSync(NodePath.join(agxRouterHome(home), file), "utf8");
const fileMode = (path: string) => NodeFS.statSync(path).mode & 0o777;

const countingSettings = Effect.gen(function* () {
  const service = yield* ServerSettingsService;
  let upserts = 0;
  const counted: ServerSettingsService["Service"] = {
    ...service,
    updateProviderInstance: (mutation, patch) => {
      upserts += 1;
      return service.updateProviderInstance(mutation, patch);
    },
  };
  return { service, counted, upserts: () => upserts };
});

const AUTO = { title: "Auto", mode_category: "MODE_CATEGORY_FLASH_LITE" };
const PRO = {
  title: "Gemini Pro",
  mode_category: "MODE_CATEGORY_PRO",
  thinking_levels: [{ id: "low", label: "Low", description: null }],
};
const HELIUM = { title: "Helium", mode_category: "MODE_CATEGORY_FAST" };

describe("seedBuiltInGoogleProvidersCore", () => {
  effectIt.effect("seeds Antigravity · Google and a gateway config on a home with no accounts", () =>
    Effect.gen(function* () {
      const home = makeHome();
      const { service, counted } = yield* countingSettings;

      const result = yield* seedBuiltInGoogleProvidersCore(home, counted);

      const routerHome = agxRouterHome(home);
      expect(result.signedInSlots).toBe(0);
      expect(fileMode(routerHome)).toBe(0o700);
      const gatewayPath = NodePath.join(routerHome, "gateway_config.json");
      expect(fileMode(gatewayPath)).toBe(0o600);
      const gateway = JSON.parse(readRouterFile(home, "gateway_config.json"));
      expect(gateway.port).toBe(ANTIGRAVITY_GOOGLE_ROUTER_PORT);
      expect(gateway.host).toBe("127.0.0.1");
      expect(gateway.keys).toHaveLength(1);
      expect(gateway.keys[0].key).toMatch(/^agx-router-[0-9a-f]+$/u);
      expect(gateway.keys[0].enabled).toBe(true);
      expect(JSON.parse(readRouterFile(home, "session_state.json"))).toEqual({
        logged_in: false,
        available_models: [],
      });

      const instance = (yield* service.getSettings).providerInstances[
        ANTIGRAVITY_GOOGLE_INSTANCE_ID
      ];
      expect(instance?.driver).toBe("antigravity");
      expect(instance?.displayName).toBe(ANTIGRAVITY_GOOGLE_DISPLAY_NAME);
      expect(instance?.enabled).toBe(true);
      expect(instance?.usageAccess).toBe("allowed");
      expect(instance?.accentColor).toBe("#4285F4");
      expect(instance?.config).toEqual({ authMethod: "gemini-api-key" });
      expect(instance?.environment).toEqual([
        { name: "AGX_HOME", value: routerHome, sensitive: false },
        { name: "GOOGLE_GEMINI_BASE_URL", value: "http://127.0.0.1:18090", sensitive: false },
      ]);
    }).pipe(Effect.provide(ServerSettingsService.layerTest())),
  );

  effectIt.effect("merges signed-in slots' tiers without leaking emails", () =>
    Effect.gen(function* () {
      const home = makeHome();
      writeSlot(home, "agx-google-md393", {
        logged_in: true,
        email: "first.account@example.com",
        available_models: [AUTO],
      });
      writeSlot(home, "agx-google-okaaborg", {
        logged_in: true,
        email: "second.account@example.org",
        available_models: [AUTO, PRO, HELIUM],
      });
      writeSlot(home, "agx-google-signedout", {
        logged_in: false,
        email: "third.account@example.net",
        available_models: [{ title: "Ultra", mode_category: "MODE_CATEGORY_ULTRA" }],
      });
      const { counted } = yield* countingSettings;

      const result = yield* seedBuiltInGoogleProvidersCore(home, counted);

      expect(result.signedInSlots).toBe(2);
      const raw = readRouterFile(home, "session_state.json");
      expect(raw).not.toContain("@");
      expect(raw).not.toContain("email");
      const state = JSON.parse(raw);
      expect(state.logged_in).toBe(true);
      expect(state.available_models.map((m: { mode_category: string }) => m.mode_category)).toEqual(
        ["MODE_CATEGORY_PRO", "MODE_CATEGORY_FAST", "MODE_CATEGORY_FLASH_LITE"],
      );
      expect(state.available_models[0].thinking_levels).toEqual([{ id: "low", label: "Low" }]);
    }).pipe(Effect.provide(ServerSettingsService.layerTest())),
  );

  effectIt.effect("is idempotent: a second run writes nothing", () =>
    Effect.gen(function* () {
      const home = makeHome();
      writeSlot(home, "agx-google-md393", { logged_in: true, available_models: [AUTO, PRO] });
      const { counted, upserts } = yield* countingSettings;

      const first = yield* seedBuiltInGoogleProvidersCore(home, counted);
      const keyAfterFirst = JSON.parse(readRouterFile(home, "gateway_config.json")).keys[0].key;
      const second = yield* seedBuiltInGoogleProvidersCore(home, counted);

      expect(first.instanceUpdated).toBe(true);
      expect(first.gatewayWritten).toBe(true);
      expect(first.sessionWritten).toBe(true);
      expect(second.instanceUpdated).toBe(false);
      expect(second.gatewayWritten).toBe(false);
      expect(second.sessionWritten).toBe(false);
      expect(upserts()).toBe(1);
      expect(JSON.parse(readRouterFile(home, "gateway_config.json")).keys[0].key).toBe(
        keyAfterFirst,
      );
    }).pipe(Effect.provide(ServerSettingsService.layerTest())),
  );

  const md393 = {
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity · md393",
    config: { authMethod: "oauth" },
  };
  const geminiWeb = {
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Gemini Web · Main",
    enabled: false,
  };

  effectIt.effect("keeps user edits and leaves other providers untouched", () =>
    Effect.gen(function* () {
      const home = makeHome();
      NodeFS.mkdirSync(agxRouterHome(home), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(agxRouterHome(home), "gateway_config.json"),
        JSON.stringify({ port: 9999, keys: [{ key: "agx-router-existing", enabled: true }] }),
      );
      const { service, counted } = yield* countingSettings;
      const before = (yield* service.getSettings).providerInstances;

      yield* seedBuiltInGoogleProvidersCore(home, counted);

      const after = (yield* service.getSettings).providerInstances;
      const instance = after[ANTIGRAVITY_GOOGLE_INSTANCE_ID];
      expect(instance?.displayName).toBe("My Google");
      expect(instance?.enabled).toBe(false);
      expect(instance?.config).toEqual({ foo: "bar", authMethod: "gemini-api-key" });
      expect(instance?.environment).toEqual([
        { name: "EXTRA_FLAG", value: "1", sensitive: false },
        { name: "AGX_HOME", value: "/custom/agx", sensitive: false },
        { name: "GOOGLE_GEMINI_BASE_URL", value: "http://127.0.0.1:18090", sensitive: false },
      ]);
      const md393Id = ProviderInstanceId.make("antigravity_md393");
      const geminiWebId = ProviderInstanceId.make("gemini_web_main");
      expect(after[md393Id]).toEqual(before[md393Id]);
      expect(after[geminiWebId]).toEqual(before[geminiWebId]);
      expect(ANTIGRAVITY_GOOGLE_DISPLAY_NAME).not.toBe(after[md393Id]?.displayName);

      const gateway = JSON.parse(readRouterFile(home, "gateway_config.json"));
      expect(gateway.keys).toEqual([{ key: "agx-router-existing", enabled: true }]);
      expect(gateway.port).toBe(ANTIGRAVITY_GOOGLE_ROUTER_PORT);
    }).pipe(
      Effect.provide(
        ServerSettingsService.layerTest({
          providerInstances: {
            [ANTIGRAVITY_GOOGLE_INSTANCE_ID]: {
              driver: ProviderDriverKind.make("antigravity"),
              displayName: "My Google",
              enabled: false,
              environment: [
                { name: "EXTRA_FLAG", value: "1", sensitive: false },
                { name: "AGX_HOME", value: "/custom/agx", sensitive: false },
              ],
              config: { foo: "bar" },
            },
            [ProviderInstanceId.make("antigravity_md393")]: md393,
            [ProviderInstanceId.make("gemini_web_main")]: geminiWeb,
          },
        }),
      ),
    ),
  );
});
