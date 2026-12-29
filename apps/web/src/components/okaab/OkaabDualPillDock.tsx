/* oxlint-disable t3code/no-untranslated-copy -- Okaab Code bilingual Arabic/English switcher with built-in ar/en language toggle. */
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  ActivityIcon,
  BlocksIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  Code2Icon,
  CpuIcon,
  FileTextIcon,
  GlobeIcon,
  KeyRoundIcon,
  LanguagesIcon,
  LayoutGridIcon,
  ListTodoIcon,
  MessageSquareIcon,
  MoonIcon,
  NetworkIcon,
  PuzzleIcon,
  RadarIcon,
  SettingsIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SunIcon,
  WorkflowIcon,
} from "lucide-react";
import { useEffect, type ComponentType } from "react";

import {
  okaabWorkspaceActions,
  useOkaabWorkspaceState,
  type OkaabAtmosphereScene,
  type OkaabBrowserSubMode,
  type OkaabCodeSubMode,
  type OkaabPrimaryMode,
  type OkaabSecuritySubMode,
} from "../../okaab/okaabWorkspaceStore";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { OkaabLogo } from "./OkaabLogo";

const SCENE_ORDER: ReadonlyArray<OkaabAtmosphereScene | "off"> = [
  "midnight",
  "dusk",
  "day",
  "autumn",
  "off",
];

interface PillItem<T extends string> {
  readonly id: T;
  readonly labelAr: string;
  readonly labelEn: string;
  readonly accent?: "gold" | "red" | "blue" | "emerald" | "violet";
  readonly icon: ComponentType<{ className?: string }>;
}

const PRIMARY_MODES: ReadonlyArray<PillItem<OkaabPrimaryMode>> = [
  { id: "code", labelAr: "كود", labelEn: "Code", accent: "gold", icon: Code2Icon },
  { id: "browser", labelAr: "المتصفح", labelEn: "Browser", accent: "violet", icon: GlobeIcon },
  {
    id: "security",
    labelAr: "ريد وبلو",
    labelEn: "Red & Blue",
    accent: "red",
    icon: ShieldAlertIcon,
  },
];

const CODE_SUB_MODES: ReadonlyArray<PillItem<OkaabCodeSubMode>> = [
  { id: "chat", labelAr: "المحادثة", labelEn: "Chat", accent: "gold", icon: MessageSquareIcon },
  {
    id: "pull-requests",
    labelAr: "طلبات السحب",
    labelEn: "PRs",
    icon: PullRequestGlyph.pullRequest,
  },
  { id: "issues", labelAr: "المهام", labelEn: "Issues", icon: ListTodoIcon },
  { id: "workflows", labelAr: "سير العمل", labelEn: "Workflows", icon: WorkflowIcon },
  { id: "plugins", labelAr: "الإضافات و MCP", labelEn: "Plugins & MCP", icon: BlocksIcon },
  { id: "usage", labelAr: "الاستخدام", labelEn: "Usage", icon: ActivityIcon },
  { id: "settings", labelAr: "الإعدادات", labelEn: "Settings", icon: SettingsIcon },
];

const BROWSER_SUB_MODES: ReadonlyArray<PillItem<OkaabBrowserSubMode>> = [
  { id: "windows", labelAr: "النوافذ", labelEn: "Windows", accent: "violet", icon: LayoutGridIcon },
  { id: "workbench", labelAr: "ورشة الوكيل", labelEn: "Workbench", accent: "gold", icon: BotIcon },
  { id: "proxies", labelAr: "البروكسيات", labelEn: "Proxies", icon: NetworkIcon },
  { id: "vault", labelAr: "الخزنة", labelEn: "Vault", icon: KeyRoundIcon },
  { id: "extensions", labelAr: "الإضافات", labelEn: "Extensions", icon: PuzzleIcon },
  { id: "memory-pool", labelAr: "الذاكرة", labelEn: "Memory", icon: CpuIcon },
  { id: "schedules", labelAr: "الجداول", labelEn: "Schedules", icon: ClockIcon },
  { id: "logs", labelAr: "السجلات", labelEn: "Logs", icon: FileTextIcon },
  { id: "settings", labelAr: "الإعدادات", labelEn: "Settings", icon: SettingsIcon },
];

const SECURITY_SUB_MODES: ReadonlyArray<PillItem<OkaabSecuritySubMode>> = [
  { id: "plan", labelAr: "التخطيط", labelEn: "Plan", accent: "emerald", icon: FileTextIcon },
  { id: "red", labelAr: "فريق أحمر", labelEn: "Red", accent: "red", icon: RadarIcon },
  { id: "blue", labelAr: "فريق أزرق", labelEn: "Blue", accent: "blue", icon: ShieldCheckIcon },
];

export function OkaabDualPillDock() {
  const state = useOkaabWorkspaceState();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const isAr = state.uiLang === "ar";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize active T3 Code sub-pill with router pathname changes
  useEffect(() => {
    okaabWorkspaceActions.syncCodeSubModeFromPathname(pathname);
  }, [pathname]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register global Alt+1/2/3 mode switching shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === "1") {
        event.preventDefault();
        okaabWorkspaceActions.setMode("code");
      } else if (event.key === "2") {
        event.preventDefault();
        okaabWorkspaceActions.setMode("browser");
      } else if (event.key === "3") {
        event.preventDefault();
        okaabWorkspaceActions.setMode("security");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleCodeSubClick = (subId: OkaabCodeSubMode) => {
    okaabWorkspaceActions.setCodeSubMode(subId);
    switch (subId) {
      case "chat":
        void navigate({ to: "/" });
        break;
      case "pull-requests":
        void navigate({ to: "/pull-requests", search: readPullRequestListPreferences() });
        break;
      case "issues":
        void navigate({ to: "/issues", search: readIssueListPreferences() });
        break;
      case "workflows":
        void navigate({ to: "/workflows" });
        break;
      case "plugins":
        void navigate({ to: "/settings/plugins" });
        break;
      case "usage":
        void navigate({ to: "/usage" });
        break;
      case "settings":
        void navigate({ to: "/settings" });
        break;
    }
  };

  const cycleAtmosphere = () => {
    const current: OkaabAtmosphereScene | "off" = state.atmosphereEnabled
      ? state.atmosphereScene
      : "off";
    const nextIdx = (SCENE_ORDER.indexOf(current) + 1) % SCENE_ORDER.length;
    const next = SCENE_ORDER[nextIdx]!;
    if (next === "off") {
      okaabWorkspaceActions.setAtmosphereEnabled(false);
    } else {
      okaabWorkspaceActions.setAtmosphereScene(next);
    }
  };

  const toggleLanguage = () => {
    okaabWorkspaceActions.setUiLang(isAr ? "en" : "ar");
  };

  if (state.dockCollapsed) {
    return (
      <div className="okaab-dual-pill-dock" dir={isAr ? "rtl" : "ltr"}>
        <div className="okaab-glass-pill">
          <button
            type="button"
            className="okaab-pill-btn"
            data-active="true"
            data-accent="gold"
            onClick={() => okaabWorkspaceActions.setDockCollapsed(false)}
            aria-label={isAr ? "إظهار شريط أوضاع Okaab Code" : "Expand Okaab Code mode switcher"}
          >
            <OkaabLogo className="size-4" alt="" />
            <span>{isAr ? "عُقاب كود" : "Okaab Code"}</span>
            <ChevronDownIcon className="size-3.5 opacity-80" />
          </button>
        </div>
      </div>
    );
  }

  return (
    <nav
      aria-label={isAr ? "مبدّل أوضاع Okaab Code" : "Okaab Code workspace switcher"}
      className="okaab-dual-pill-dock"
      dir={isAr ? "rtl" : "ltr"}
    >
      <div
        className="okaab-glass-pill"
        role="tablist"
        aria-label={isAr ? "الأنظمة الرئيسية" : "Primary modes"}
      >
        <span className="inline-flex items-center px-1.5" aria-hidden="true">
          <OkaabLogo className="size-4" alt="" />
        </span>

        {PRIMARY_MODES.map((item) => {
          const Icon = item.icon;
          const active = state.mode === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              className="okaab-pill-btn"
              data-active={active ? "true" : "false"}
              data-accent={item.accent}
              onClick={() => okaabWorkspaceActions.setMode(item.id)}
            >
              <Icon className="size-3.5 shrink-0" />
              <span>{isAr ? item.labelAr : item.labelEn}</span>
            </button>
          );
        })}

        <span className="okaab-divider-v" aria-hidden="true" />

        <button
          type="button"
          className="okaab-pill-btn okaab-pill-icon-btn"
          onClick={cycleAtmosphere}
          aria-label={
            isAr
              ? `تبديل ثيم الخلفية الضبابية (${state.atmosphereEnabled ? state.atmosphereScene : "متوقف"})`
              : `Cycle atmosphere scene (${state.atmosphereEnabled ? state.atmosphereScene : "off"})`
          }
        >
          {state.atmosphereEnabled ? (
            <MoonIcon className="okaab-accent-gold size-3.5" />
          ) : (
            <SunIcon className="size-3.5 opacity-70" />
          )}
        </button>

        <button
          type="button"
          className="okaab-pill-btn okaab-pill-icon-btn"
          onClick={toggleLanguage}
          aria-label={isAr ? "التبديل إلى الإنجليزية" : "Switch to Arabic"}
        >
          <LanguagesIcon className="size-3.5" />
          <span className="text-2xs font-semibold">{isAr ? "ع" : "EN"}</span>
        </button>

        <button
          type="button"
          className="okaab-pill-btn okaab-pill-icon-btn"
          onClick={() => okaabWorkspaceActions.setDockCollapsed(true)}
          aria-label={isAr ? "طي الشريط العلوي" : "Collapse top dock"}
        >
          <ChevronUpIcon className="size-3.5 opacity-75" />
        </button>
      </div>

      <div
        className="okaab-glass-pill okaab-glass-pill-sub"
        role="tablist"
        aria-label={isAr ? "خيارات الوضع الحالي" : "Active mode sub-options"}
      >
        {state.mode === "code"
          ? CODE_SUB_MODES.map((item) => {
              const Icon = item.icon;
              const active = state.codeSubMode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="okaab-pill-btn"
                  data-active={active ? "true" : "false"}
                  data-accent={item.accent ?? "gold"}
                  onClick={() => handleCodeSubClick(item.id)}
                >
                  <Icon className="size-3 shrink-0" />
                  <span>{isAr ? item.labelAr : item.labelEn}</span>
                </button>
              );
            })
          : null}

        {state.mode === "browser"
          ? BROWSER_SUB_MODES.map((item) => {
              const Icon = item.icon;
              const active = state.browserSubMode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="okaab-pill-btn"
                  data-active={active ? "true" : "false"}
                  data-accent={item.accent ?? "violet"}
                  onClick={() => okaabWorkspaceActions.setBrowserSubMode(item.id)}
                >
                  <Icon className="size-3 shrink-0" />
                  <span>{isAr ? item.labelAr : item.labelEn}</span>
                </button>
              );
            })
          : null}

        {state.mode === "security"
          ? SECURITY_SUB_MODES.map((item) => {
              const Icon = item.icon;
              const active = state.securitySubMode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="okaab-pill-btn"
                  data-active={active ? "true" : "false"}
                  data-accent={item.accent}
                  onClick={() => okaabWorkspaceActions.setSecuritySubMode(item.id)}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span>{isAr ? item.labelAr : item.labelEn}</span>
                </button>
              );
            })
          : null}
      </div>
    </nav>
  );
}
