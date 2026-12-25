import { msg } from "gt-react";

export type WizardNavigation =
  | { readonly kind: "navigate"; readonly step: number }
  | { readonly kind: "blocked"; readonly step: number; readonly error: string };

const IDENTITY_STEP = 1;
const ACP_REGISTRY_IDENTITY_STEP = 1;

const PROVIDER_STEP = msg({ context: "wizard step" })`Provider`;
const IDENTITY_STEP_LABEL = msg({ context: "wizard step" })`Identity`;

export const ADD_PROVIDER_WIZARD_STEPS = [
  PROVIDER_STEP,
  IDENTITY_STEP_LABEL,
  msg({ context: "wizard step" })`Config`,
] as const;
export const ACP_REGISTRY_WIZARD_STEPS = [
  PROVIDER_STEP,
  IDENTITY_STEP_LABEL,
  msg({ context: "wizard step" })`Sign in`,
] as const;
export const LOCAL_ACP_WIZARD_STEPS = [PROVIDER_STEP, IDENTITY_STEP_LABEL] as const;

export interface ProviderIdentityDraft {
  readonly label: string;
  readonly accentColor: string;
  readonly instanceIdOverride: string | null;
}

const EMPTY_PROVIDER_IDENTITY_DRAFT: ProviderIdentityDraft = {
  label: "",
  accentColor: "",
  instanceIdOverride: null,
};

function getProviderIdentityDraft(
  drafts: Readonly<Record<string, ProviderIdentityDraft>>,
  driver: string,
): ProviderIdentityDraft {
  return drafts[driver] ?? EMPTY_PROVIDER_IDENTITY_DRAFT;
}

export function updateProviderIdentityDraft(
  drafts: Readonly<Record<string, ProviderIdentityDraft>>,
  driver: string,
  update: Partial<ProviderIdentityDraft>,
): Record<string, ProviderIdentityDraft> {
  return {
    ...drafts,
    [driver]: { ...getProviderIdentityDraft(drafts, driver), ...update },
  };
}

export function isConfiguredAcpRegistryAgent(
  instances: Readonly<Record<string, { readonly driver: string; readonly config?: unknown }>>,
  agentId: string,
): boolean {
  return Object.values(instances).some((instance) => {
    if (
      instance.driver !== "acpRegistry" ||
      !instance.config ||
      typeof instance.config !== "object"
    ) {
      return false;
    }
    const config = instance.config as Record<string, unknown>;
    return config.source !== "local" && config.agentId === agentId;
  });
}

export function resolveWizardNavigation(
  currentStep: number,
  requestedStep: number,
  stepCount: number,
  validation: {
    readonly instanceIdError: string | null;
    readonly identityStep?: number;
    readonly prerequisite?: {
      readonly step: number;
      readonly error: string | null;
    };
  },
): WizardNavigation {
  const lastStep = Math.max(0, stepCount - 1);
  const targetStep = Math.max(0, Math.min(lastStep, requestedStep));
  const identityStep = validation.identityStep ?? IDENTITY_STEP;
  const prerequisite = validation.prerequisite;

  if (prerequisite?.error && currentStep <= prerequisite.step && targetStep > prerequisite.step) {
    return {
      kind: "blocked",
      step: Math.min(prerequisite.step, lastStep),
      error: prerequisite.error,
    };
  }

  const movesForwardPastIdentity = currentStep <= identityStep && targetStep > identityStep;

  if (movesForwardPastIdentity && validation.instanceIdError !== null) {
    return {
      kind: "blocked",
      step: Math.min(identityStep, lastStep),
      error: validation.instanceIdError,
    };
  }

  return { kind: "navigate", step: targetStep };
}

export function resolveAcpRegistryWizardNavigation(
  currentStep: number,
  requestedStep: number,
  validation: {
    readonly instanceIdError: string | null;
    readonly selectionError: string | null;
  },
): WizardNavigation {
  return resolveWizardNavigation(currentStep, requestedStep, ACP_REGISTRY_WIZARD_STEPS.length, {
    instanceIdError: validation.instanceIdError,
    identityStep: ACP_REGISTRY_IDENTITY_STEP,
    prerequisite: { step: 0, error: validation.selectionError },
  });
}

/** Env var the Copilot Web wrappers read to pick their local bridge port. */
export const COPILOT_WEB_BRIDGE_PORT_ENV = "COPILOT_WEB_BRIDGE_PORT";
/** First port handed to additional Copilot Web accounts. */
export const DEFAULT_COPILOT_WEB_BRIDGE_START_PORT = 18792;
/** Held by the primary Copilot Web bridge, so presets never hand it out. */
export const RESERVED_COPILOT_WEB_BRIDGE_PORTS: ReadonlyArray<number> = [18791];
const MAX_TCP_PORT = 65535;

interface EnvironmentVariableLike {
  readonly name: string;
  readonly value?: unknown;
}

export interface InstanceEnvironmentLike {
  readonly environment?: ReadonlyArray<EnvironmentVariableLike> | undefined;
}

export type ExistingInstancesLike =
  | Readonly<Record<string, InstanceEnvironmentLike | undefined>>
  | ReadonlyArray<InstanceEnvironmentLike | undefined>
  | null
  | undefined;

function listInstances(existing: ExistingInstancesLike): ReadonlyArray<InstanceEnvironmentLike> {
  if (!existing) return [];
  return Object.values(
    existing as Readonly<Record<string, InstanceEnvironmentLike | undefined>>,
  ).filter((instance): instance is InstanceEnvironmentLike => Boolean(instance));
}

function parsePort(value: unknown): number | null {
  const text =
    typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= MAX_TCP_PORT ? port : null;
}

/** Ports already claimed through `COPILOT_WEB_BRIDGE_PORT` by any configured instance. */
export function collectUsedBridgePorts(existingInstances: ExistingInstancesLike): Set<number> {
  const used = new Set<number>();
  for (const instance of listInstances(existingInstances)) {
    for (const variable of instance.environment ?? []) {
      if (variable?.name !== COPILOT_WEB_BRIDGE_PORT_ENV) continue;
      const port = parsePort(variable.value);
      if (port !== null) used.add(port);
    }
  }
  return used;
}

/** Lowest free bridge port at or above `startPort`, skipping reserved and configured ports. */
export function allocateNextBridgePort(
  existingInstances: ExistingInstancesLike,
  startPort: number = DEFAULT_COPILOT_WEB_BRIDGE_START_PORT,
): number {
  const used = collectUsedBridgePorts(existingInstances);
  for (const reserved of RESERVED_COPILOT_WEB_BRIDGE_PORTS) used.add(reserved);
  let port = Math.max(1, Math.trunc(startPort));
  while (used.has(port)) port += 1;
  if (port > MAX_TCP_PORT) {
    throw new Error("No free Copilot Web bridge port is available.");
  }
  return port;
}

export type MiddlewareAccountPresetKind =
  | "copilot_claude"
  | "copilot_gpt"
  | "word_copilot_claude"
  | "word_copilot_gpt"
  | "antigravity_google";

export const MIDDLEWARE_ACCOUNT_PRESET_KINDS: ReadonlyArray<MiddlewareAccountPresetKind> = [
  "copilot_claude",
  "copilot_gpt",
  "word_copilot_claude",
  "word_copilot_gpt",
  "antigravity_google",
];

interface MiddlewareAccountPresetSpec {
  readonly driver: string;
  readonly idPrefix: string;
  readonly labelPrefix: string;
  readonly accentColor: string;
}

const MIDDLEWARE_ACCOUNT_PRESET_SPECS: Readonly<
  Record<MiddlewareAccountPresetKind, MiddlewareAccountPresetSpec>
> = {
  copilot_claude: {
    driver: "claudeAgent",
    idPrefix: "copilot_web_claude",
    labelPrefix: "Copilot · Claude",
    accentColor: "#7B61FF",
  },
  copilot_gpt: {
    driver: "codex",
    idPrefix: "copilot_web_codex",
    labelPrefix: "Copilot · GPT",
    accentColor: "#0078D4",
  },
  word_copilot_claude: {
    driver: "claudeAgent",
    idPrefix: "copilot_web_word_claude",
    labelPrefix: "Word Copilot · Claude",
    accentColor: "#2B579A",
  },
  word_copilot_gpt: {
    driver: "codex",
    idPrefix: "copilot_web_word_codex",
    labelPrefix: "Word Copilot · GPT",
    accentColor: "#185ABD",
  },
  antigravity_google: {
    driver: "antigravity",
    idPrefix: "antigravity_google",
    labelPrefix: "Antigravity · Google",
    accentColor: "#4285F4",
  },
};

export const MIDDLEWARE_ACCOUNT_PRESET_DRIVERS: Readonly<
  Record<MiddlewareAccountPresetKind, string>
> = {
  copilot_claude: MIDDLEWARE_ACCOUNT_PRESET_SPECS.copilot_claude.driver,
  copilot_gpt: MIDDLEWARE_ACCOUNT_PRESET_SPECS.copilot_gpt.driver,
  word_copilot_claude: MIDDLEWARE_ACCOUNT_PRESET_SPECS.word_copilot_claude.driver,
  word_copilot_gpt: MIDDLEWARE_ACCOUNT_PRESET_SPECS.word_copilot_gpt.driver,
  antigravity_google: MIDDLEWARE_ACCOUNT_PRESET_SPECS.antigravity_google.driver,
};

/** Account 1 is the primary account, so presets start numbering at 2. */
const FIRST_ADDITIONAL_ACCOUNT_NUMBER = 2;

export interface MiddlewareAccountEnvironmentVariable {
  readonly name: string;
  readonly value: string;
  readonly sensitive: false;
}

export interface MiddlewareAccountPreset {
  readonly kind: MiddlewareAccountPresetKind;
  readonly driver: string;
  readonly instanceId: string;
  readonly label: string;
  readonly accountNumber: number;
  readonly accentColor: string;
  readonly config: Record<string, unknown>;
  readonly environment: ReadonlyArray<MiddlewareAccountEnvironmentVariable>;
}

/**
 * Builds a fresh instance draft for another middleware account. The id is the
 * lowest free `<prefix>_<n>` (n >= 2), so homes and ports never collide with an
 * existing instance, and nothing in `existingInstances` is modified.
 */
export function buildMiddlewareAccountPreset(
  kind: MiddlewareAccountPresetKind,
  existingInstances: ExistingInstancesLike,
  existingIds: Iterable<string> = [],
): MiddlewareAccountPreset {
  const spec = MIDDLEWARE_ACCOUNT_PRESET_SPECS[kind];
  const takenIds = new Set<string>(existingIds);
  if (existingInstances && !Array.isArray(existingInstances)) {
    for (const id of Object.keys(existingInstances)) takenIds.add(id);
  }
  let accountNumber = FIRST_ADDITIONAL_ACCOUNT_NUMBER;
  while (takenIds.has(`${spec.idPrefix}_${accountNumber}`)) accountNumber += 1;
  const instanceId = `${spec.idPrefix}_${accountNumber}`;
  const base = {
    kind,
    driver: spec.driver,
    instanceId,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- default instance name saved to provider settings
    label: `${spec.labelPrefix} (Account ${accountNumber})`,
    accountNumber,
    accentColor: spec.accentColor,
  };

  if (kind === "antigravity_google") {
    return {
      ...base,
      config: { authMethod: "gemini-api-key" },
      environment: [
        { name: "AGX_HOME", value: `~/.config/agx-google-${instanceId}`, sensitive: false },
      ],
    };
  }

  const accountHome = `~/.t3/copilot-web/accounts/${instanceId}`;
  const environment: ReadonlyArray<MiddlewareAccountEnvironmentVariable> = [
    { name: "COPILOT_WEB_HOME", value: accountHome, sensitive: false },
    {
      name: COPILOT_WEB_BRIDGE_PORT_ENV,
      value: String(allocateNextBridgePort(existingInstances)),
      sensitive: false,
    },
  ];
  const config: Record<string, unknown> =
    kind === "copilot_claude"
      ? {
          binaryPath: "~/.t3/copilot-web/bin/claude-copilot-web",
          homePath: `${accountHome}/claude-home`,
        }
      : kind === "word_copilot_claude"
        ? {
            binaryPath: "~/.t3/copilot-web/bin/claude-word-copilot-web",
            homePath: `${accountHome}/word-claude-home`,
          }
        : kind === "word_copilot_gpt"
          ? { setupMode: "existing", binaryPath: "~/.t3/copilot-web/bin/codex-word-copilot-web" }
          : { setupMode: "existing", binaryPath: "~/.t3/copilot-web/bin/codex-copilot-web" };
  return { ...base, config, environment };
}
