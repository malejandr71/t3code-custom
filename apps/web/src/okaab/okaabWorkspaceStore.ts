import { useSyncExternalStore } from "react";

export type OkaabPrimaryMode = "code" | "browser" | "security";

export type OkaabCodeSubMode =
  | "chat"
  | "pull-requests"
  | "issues"
  | "workflows"
  | "plugins"
  | "usage"
  | "settings";

export type OkaabBrowserSubMode =
  | "windows"
  | "workbench"
  | "proxies"
  | "vault"
  | "extensions"
  | "memory-pool"
  | "schedules"
  | "logs"
  | "settings";

export type OkaabSecuritySubMode = "plan" | "red" | "blue";

export type OkaabAtmosphereScene = "midnight" | "dusk" | "day" | "autumn";

export type OkaabUiLang = "ar" | "en";

export interface OkaabWorkspaceState {
  readonly mode: OkaabPrimaryMode;
  readonly codeSubMode: OkaabCodeSubMode;
  readonly browserSubMode: OkaabBrowserSubMode;
  readonly securitySubMode: OkaabSecuritySubMode;
  readonly atmosphereEnabled: boolean;
  readonly atmosphereScene: OkaabAtmosphereScene;
  readonly uiLang: OkaabUiLang;
  readonly dockCollapsed: boolean;
}

const STORAGE_KEY = "okaab-code:workspace-state:v1";

const DEFAULT_STATE: OkaabWorkspaceState = {
  mode: "code",
  codeSubMode: "chat",
  browserSubMode: "windows",
  securitySubMode: "red",
  atmosphereEnabled: true,
  atmosphereScene: "midnight",
  uiLang: "ar",
  dockCollapsed: false,
};

function isPrimaryMode(value: unknown): value is OkaabPrimaryMode {
  return value === "code" || value === "browser" || value === "security";
}

function isCodeSubMode(value: unknown): value is OkaabCodeSubMode {
  return (
    value === "chat" ||
    value === "pull-requests" ||
    value === "issues" ||
    value === "workflows" ||
    value === "plugins" ||
    value === "usage" ||
    value === "settings"
  );
}

function isBrowserSubMode(value: unknown): value is OkaabBrowserSubMode {
  return (
    value === "windows" ||
    value === "workbench" ||
    value === "proxies" ||
    value === "vault" ||
    value === "extensions" ||
    value === "memory-pool" ||
    value === "schedules" ||
    value === "logs" ||
    value === "settings"
  );
}

function isSecuritySubMode(value: unknown): value is OkaabSecuritySubMode {
  return value === "plan" || value === "red" || value === "blue";
}

function isAtmosphereScene(value: unknown): value is OkaabAtmosphereScene {
  return value === "midnight" || value === "dusk" || value === "day" || value === "autumn";
}

function isUiLang(value: unknown): value is OkaabUiLang {
  return value === "ar" || value === "en";
}

function loadInitialState(): OkaabWorkspaceState {
  if (typeof window === "undefined") return DEFAULT_STATE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_STATE;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return DEFAULT_STATE;
    return {
      mode: isPrimaryMode(parsed.mode) ? parsed.mode : DEFAULT_STATE.mode,
      codeSubMode: isCodeSubMode(parsed.codeSubMode)
        ? parsed.codeSubMode
        : DEFAULT_STATE.codeSubMode,
      browserSubMode: isBrowserSubMode(parsed.browserSubMode)
        ? parsed.browserSubMode
        : DEFAULT_STATE.browserSubMode,
      securitySubMode: isSecuritySubMode(parsed.securitySubMode)
        ? parsed.securitySubMode
        : DEFAULT_STATE.securitySubMode,
      atmosphereEnabled:
        typeof parsed.atmosphereEnabled === "boolean"
          ? parsed.atmosphereEnabled
          : DEFAULT_STATE.atmosphereEnabled,
      atmosphereScene: isAtmosphereScene(parsed.atmosphereScene)
        ? parsed.atmosphereScene
        : DEFAULT_STATE.atmosphereScene,
      uiLang: isUiLang(parsed.uiLang) ? parsed.uiLang : DEFAULT_STATE.uiLang,
      dockCollapsed:
        typeof parsed.dockCollapsed === "boolean"
          ? parsed.dockCollapsed
          : DEFAULT_STATE.dockCollapsed,
    };
  } catch {
    return DEFAULT_STATE;
  }
}

let state: OkaabWorkspaceState = loadInitialState();
const listeners = new Set<() => void>();

function applyAtmosphereDomAttributes(next: OkaabWorkspaceState) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.okaabAtmosphere = next.atmosphereEnabled ? "on" : "off";
  root.dataset.okaabScene = next.atmosphereScene;
  root.dataset.okaabMode = next.mode;
  root.dataset.okaabLang = next.uiLang;
  root.dataset.okaabDockCollapsed = next.dockCollapsed ? "true" : "false";
}

if (typeof document !== "undefined") {
  applyAtmosphereDomAttributes(state);
}

function setState(updater: (prev: OkaabWorkspaceState) => OkaabWorkspaceState) {
  const next = updater(state);
  if (next === state) return;
  state = next;
  applyAtmosphereDomAttributes(next);
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore private-mode storage failures.
  }
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): OkaabWorkspaceState {
  return state;
}

export function useOkaabWorkspaceState(): OkaabWorkspaceState {
  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_STATE);
}

export const okaabWorkspaceActions = {
  setMode(mode: OkaabPrimaryMode) {
    setState((prev) => (prev.mode === mode ? prev : { ...prev, mode }));
  },
  setCodeSubMode(codeSubMode: OkaabCodeSubMode) {
    setState((prev) =>
      prev.codeSubMode === codeSubMode && prev.mode === "code"
        ? prev
        : { ...prev, mode: "code", codeSubMode },
    );
  },
  setBrowserSubMode(browserSubMode: OkaabBrowserSubMode) {
    setState((prev) =>
      prev.browserSubMode === browserSubMode && prev.mode === "browser"
        ? prev
        : { ...prev, mode: "browser", browserSubMode },
    );
  },
  setSecuritySubMode(securitySubMode: OkaabSecuritySubMode) {
    setState((prev) =>
      prev.securitySubMode === securitySubMode && prev.mode === "security"
        ? prev
        : { ...prev, mode: "security", securitySubMode },
    );
  },
  setAtmosphereEnabled(atmosphereEnabled: boolean) {
    setState((prev) =>
      prev.atmosphereEnabled === atmosphereEnabled ? prev : { ...prev, atmosphereEnabled },
    );
  },
  setAtmosphereScene(atmosphereScene: OkaabAtmosphereScene) {
    setState((prev) =>
      prev.atmosphereScene === atmosphereScene && prev.atmosphereEnabled
        ? prev
        : { ...prev, atmosphereEnabled: true, atmosphereScene },
    );
  },
  setUiLang(uiLang: OkaabUiLang) {
    setState((prev) => (prev.uiLang === uiLang ? prev : { ...prev, uiLang }));
  },
  setDockCollapsed(dockCollapsed: boolean) {
    setState((prev) => (prev.dockCollapsed === dockCollapsed ? prev : { ...prev, dockCollapsed }));
  },
  syncCodeSubModeFromPathname(pathname: string) {
    let nextSub: OkaabCodeSubMode = "chat";
    if (pathname.startsWith("/pull-requests")) nextSub = "pull-requests";
    else if (pathname.startsWith("/issues")) nextSub = "issues";
    else if (pathname.startsWith("/workflows")) nextSub = "workflows";
    else if (pathname.startsWith("/settings/plugins")) nextSub = "plugins";
    else if (pathname.startsWith("/usage")) nextSub = "usage";
    else if (pathname.startsWith("/settings")) nextSub = "settings";
    setState((prev) => (prev.codeSubMode === nextSub ? prev : { ...prev, codeSubMode: nextSub }));
  },
};
