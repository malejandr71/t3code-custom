// oxlint-disable effecttsgo/node-builtin-import -- Self-contained bootstrapper for the built-in Antigravity · Google provider and its AGX router state.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as Settings from "../../serverSettings.ts";

export const ANTIGRAVITY_GOOGLE_INSTANCE_ID = ProviderInstanceId.make("antigravity_google");
export const ANTIGRAVITY_GOOGLE_DISPLAY_NAME = "Antigravity · Google";
export const ANTIGRAVITY_GOOGLE_ROUTER_PORT = 18090;
export const ANTIGRAVITY_GOOGLE_ACCENT_COLOR = "#4285F4";

const ROUTER_DIR_NAME = "agx-google-router";
const SLOT_DIR_PREFIX = "agx-google-";
const ROUTER_HOST = "127.0.0.1";
const AGX_HOME_ENV = "AGX_HOME";
const GEMINI_BASE_URL_ENV = "GOOGLE_GEMINI_BASE_URL";

/** Stable output order for the merged tiers; unknown categories follow, by first appearance. */
const TIER_RANK: Readonly<Record<string, number>> = {
  MODE_CATEGORY_PRO: 0,
  MODE_CATEGORY_ULTRA: 1,
  MODE_CATEGORY_FAST: 2,
  MODE_CATEGORY_FLASH_LITE: 3,
};

interface RouterThinkingLevel {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

interface RouterModelRecord {
  readonly title?: string;
  readonly mode_category?: string;
  readonly thinking_levels?: ReadonlyArray<RouterThinkingLevel>;
}

export interface AgxRouterSyncResult {
  readonly routerHome: string;
  readonly gatewayWritten: boolean;
  readonly sessionWritten: boolean;
  readonly signedInSlots: number;
  readonly modeCategories: ReadonlyArray<string>;
}

export interface GoogleSeedResult extends AgxRouterSyncResult {
  readonly instanceUpdated: boolean;
}

export const agxRouterHome = (homeDir: string): string =>
  NodePath.join(homeDir, ".config", ROUTER_DIR_NAME);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

/** Writes only when the content differs; returns whether a write happened. */
function writeJsonAtomically(filePath: string, payload: unknown): boolean {
  const next = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    if (NodeFS.readFileSync(filePath, "utf8") === next) {
      NodeFS.chmodSync(filePath, 0o600);
      return false;
    }
  } catch {
    // Missing or unreadable: write fresh.
  }
  const tmp = `${filePath}.tmp-${NodeCrypto.randomUUID()}`;
  NodeFS.writeFileSync(tmp, next, { mode: 0o600 });
  NodeFS.chmodSync(tmp, 0o600);
  NodeFS.renameSync(tmp, filePath);
  return true;
}

function sanitizeThinkingLevels(raw: unknown): ReadonlyArray<RouterThinkingLevel> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const levels: RouterThinkingLevel[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = nonEmptyString(entry.id);
    const label = nonEmptyString(entry.label);
    if (!id || !label) continue;
    const description = nonEmptyString(entry.description);
    levels.push({ id, label, ...(description ? { description } : {}) });
  }
  return levels;
}

/** Keeps only model fields; account details such as email never reach the router state. */
function sanitizeModel(raw: unknown): RouterModelRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const title = nonEmptyString(raw.title);
  const modeCategory = nonEmptyString(raw.mode_category);
  if (!title && !modeCategory) return undefined;
  const thinkingLevels = sanitizeThinkingLevels(raw.thinking_levels);
  return {
    ...(title ? { title } : {}),
    ...(modeCategory ? { mode_category: modeCategory } : {}),
    ...(thinkingLevels ? { thinking_levels: thinkingLevels } : {}),
  };
}

function listSlotDirs(configDir: string): ReadonlyArray<string> {
  try {
    return NodeFS.readdirSync(configDir, { withFileTypes: true })
      .filter(
        (entry) =>
          (entry.isDirectory() || entry.isSymbolicLink()) &&
          entry.name.startsWith(SLOT_DIR_PREFIX) &&
          entry.name !== ROUTER_DIR_NAME,
      )
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function syncGatewayConfig(routerHome: string): boolean {
  const gatewayPath = NodePath.join(routerHome, "gateway_config.json");
  const existing = readJsonFile(gatewayPath);
  const existingObject = isRecord(existing) ? existing : {};
  const existingKeys = Array.isArray(existingObject.keys)
    ? existingObject.keys.filter(isRecord)
    : [];
  const hasUsableKey = existingKeys.some(
    (entry) => entry.enabled !== false && nonEmptyString(entry.key) !== undefined,
  );
  const keys = hasUsableKey
    ? existingKeys
    : [{ key: `agx-router-${NodeCrypto.randomBytes(24).toString("hex")}`, enabled: true }];
  return writeJsonAtomically(gatewayPath, {
    ...existingObject,
    port: ANTIGRAVITY_GOOGLE_ROUTER_PORT,
    host: ROUTER_HOST,
    keys,
  });
}

/**
 * Prepares `~/.config/agx-google-router`: a gateway config on port 18090 (keeping any existing
 * key) and a session state merging every signed-in `agx-google-*` slot's models by tier.
 * Never writes or logs account emails.
 */
export function syncAgxRouterState(homeDir: string): AgxRouterSyncResult {
  const configDir = NodePath.join(homeDir, ".config");
  const routerHome = agxRouterHome(homeDir);
  NodeFS.mkdirSync(routerHome, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(routerHome, 0o700);

  const gatewayWritten = syncGatewayConfig(routerHome);

  const sessionPath = NodePath.join(routerHome, "session_state.json");
  const routerState = readJsonFile(sessionPath);
  if (isRecord(routerState) && isRecord(routerState.router)) {
    const models = Array.isArray(routerState.available_models) ? routerState.available_models : [];
    return {
      routerHome,
      gatewayWritten,
      sessionWritten: false,
      signedInSlots:
        typeof routerState.router.signed_in_slots === "number"
          ? routerState.router.signed_in_slots
          : 0,
      modeCategories: [
        ...new Set(
          models.flatMap((model) => {
            const category = sanitizeModel(model)?.mode_category;
            return category ? [category] : [];
          }),
        ),
      ],
    };
  }

  let signedInSlots = 0;
  const byCategory = new Map<string, RouterModelRecord>();
  for (const slot of listSlotDirs(configDir)) {
    const state = readJsonFile(NodePath.join(configDir, slot, "session_state.json"));
    if (!isRecord(state) || state.logged_in !== true) continue;
    signedInSlots += 1;
    const models = Array.isArray(state.available_models) ? state.available_models : [];
    for (const raw of models) {
      const model = sanitizeModel(raw);
      if (!model) continue;
      const key = model.mode_category ?? `title:${model.title}`;
      if (!byCategory.has(key)) byCategory.set(key, model);
    }
  }

  const order = [...byCategory.keys()];
  const rank = (key: string) => TIER_RANK[key] ?? 100 + order.indexOf(key);
  const sortedKeys = order.toSorted((a, b) => rank(a) - rank(b));
  const availableModels = sortedKeys.map((key) => byCategory.get(key) as RouterModelRecord);

  const sessionWritten = writeJsonAtomically(sessionPath, {
    logged_in: signedInSlots > 0,
    available_models: availableModels,
  });

  return {
    routerHome,
    gatewayWritten,
    sessionWritten,
    signedInSlots,
    modeCategories: availableModels.flatMap((model) =>
      model.mode_category ? [model.mode_category] : [],
    ),
  };
}

/** Adds the router variables only when the user has not set them, keeping every custom one. */
function withRouterEnvironment(
  existing: ProviderInstanceEnvironment | undefined,
  routerHome: string,
): ProviderInstanceEnvironment {
  const current = existing ?? [];
  const names = new Set(current.map((variable) => variable.name));
  const additions: Array<ProviderInstanceEnvironment[number]> = [];
  if (!names.has(AGX_HOME_ENV)) {
    additions.push({ name: AGX_HOME_ENV, value: routerHome, sensitive: false });
  }
  if (!names.has(GEMINI_BASE_URL_ENV)) {
    additions.push({
      name: GEMINI_BASE_URL_ENV,
      value: `http://${ROUTER_HOST}:${ANTIGRAVITY_GOOGLE_ROUTER_PORT}`,
      sensitive: false,
    });
  }
  return additions.length === 0 ? current : [...current, ...additions];
}

/** Testable core: syncs the router state and upserts `antigravity_google` only when it changed. */
export const seedBuiltInGoogleProvidersCore = Effect.fn(
  "BuiltInGoogleProviders.seedBuiltInGoogleProvidersCore",
)(function* (homeDir: string, serverSettings: Settings.ServerSettingsService["Service"]) {
  const sync = yield* Effect.sync(() => syncAgxRouterState(homeDir));
  const current = yield* serverSettings.getSettings;
  const existing = current.providerInstances[ANTIGRAVITY_GOOGLE_INSTANCE_ID];
  const existingConfig = isRecord(existing?.config) ? existing.config : {};
  const next: ProviderInstanceConfig = {
    ...existing,
    driver: ProviderDriverKind.make("antigravity"),
    displayName: existing?.displayName || ANTIGRAVITY_GOOGLE_DISPLAY_NAME,
    accentColor: existing?.accentColor ?? ANTIGRAVITY_GOOGLE_ACCENT_COLOR,
    enabled: existing?.enabled ?? true,
    usageAccess: existing?.usageAccess ?? "allowed",
    environment: withRouterEnvironment(existing?.environment, sync.routerHome),
    config: { ...existingConfig, authMethod: "gemini-api-key" },
  };
  const instanceUpdated = !NodeUtil.isDeepStrictEqual(existing, next);
  if (instanceUpdated) {
    yield* serverSettings.updateProviderInstance({
      operation: "upsert",
      instanceId: ANTIGRAVITY_GOOGLE_INSTANCE_ID,
      instance: next,
    });
  }
  return { ...sync, instanceUpdated } satisfies GoogleSeedResult;
});

/**
 * Ensures the built-in `Antigravity · Google` provider, backed by the local AGX Google router,
 * exists on startup. Skipped on Windows and under tests so a real home is never touched.
 */
export const seedBuiltInGoogleProviders = Effect.fn(
  "BuiltInGoogleProviders.seedBuiltInGoogleProviders",
)(function* () {
  if ((yield* HostProcess.Platform) === "win32") return;
  const env = yield* HostProcess.Environment;
  if (env.VITEST !== undefined || env.NODE_ENV === "test") return;
  const home = yield* HostProcess.HomeDirectory;
  const serverSettings = yield* Settings.ServerSettingsService;
  yield* seedBuiltInGoogleProvidersCore(home, serverSettings);
});
