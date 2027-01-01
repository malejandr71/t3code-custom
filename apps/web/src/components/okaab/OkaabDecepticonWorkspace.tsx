/* oxlint-disable t3code/no-untranslated-copy -- Okaab Code bilingual Arabic/English Decepticon Plan/Red/Blue workspace. */
import {
  ActivityIcon,
  AlertTriangleIcon,
  ArrowUpIcon,
  BotIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  FolderOpenIcon,
  Maximize2Icon,
  PlusIcon,
  RadarIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TerminalIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { okaabWorkspaceActions, useOkaabWorkspaceState } from "../../okaab/okaabWorkspaceStore";
import { Button } from "../ui/button";

type ObjectiveStatus = "pending" | "in_progress" | "done" | "blocked";
type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";

interface SpecialistInfo {
  readonly id: string;
  readonly name: string;
  readonly nameAr: string;
  readonly category: string;
  readonly avatar: string;
  readonly role: string;
  readonly roleAr: string;
  readonly promptPath: string | null;
}

interface PlanDoc {
  readonly id: string;
  readonly title: string;
  readonly titleAr: string;
  readonly filename: string;
  readonly content: string;
  readonly updatedAt: string;
}

interface Objective {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly phase: string;
  readonly status: ObjectiveStatus;
  readonly specialist?: string;
  readonly dependsOn: ReadonlyArray<string>;
  readonly notes: string;
  readonly updatedAt: string;
}

interface SpecialistRun {
  readonly id: string;
  readonly specialistId: string;
  readonly specialistName: string;
  readonly specialistNameAr: string;
  readonly avatar: string;
  readonly title: string;
  readonly summary: string;
  readonly detail: string;
  readonly status: "queued" | "running" | "done" | "failed";
  readonly startedAt: string;
  readonly durationSec?: number;
}

interface TimelineEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly kind: string;
  readonly mode: string;
  readonly title: string;
  readonly body: string;
}

interface TerminalEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly command: string;
  readonly cwd: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly durationMs: number;
}

interface Finding {
  readonly id: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly cvss?: number;
  readonly target: string;
  readonly cwe?: string;
  readonly mitre?: string;
  readonly summary: string;
  readonly proof: string;
  readonly negativeControl?: string;
  readonly remediation: string;
  readonly verified: boolean;
  readonly createdAt: string;
}

interface Engagement {
  readonly id: string;
  readonly name: string;
  readonly target: string;
  readonly scope: ReadonlyArray<string>;
  readonly outOfScope: ReadonlyArray<string>;
  readonly roe: string;
  readonly activeMode: "plan" | "red" | "blue";
  readonly status: string;
  readonly workspacePath: string;
  readonly planDocs: ReadonlyArray<PlanDoc>;
  readonly objectives: ReadonlyArray<Objective>;
  readonly specialistRuns: ReadonlyArray<SpecialistRun>;
  readonly timeline: ReadonlyArray<TimelineEntry>;
  readonly terminalHistory: ReadonlyArray<TerminalEntry>;
  readonly findings: ReadonlyArray<Finding>;
}

interface BlueState {
  readonly sources: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly kind: string;
    readonly eventsDelivered: number;
    readonly lastSeenAt: string;
    readonly status: string;
  }>;
  readonly events: ReadonlyArray<{
    readonly seq: number;
    readonly timestamp: string;
    readonly source: string;
    readonly method?: string;
    readonly path?: string;
    readonly statusCode?: number;
    readonly requestId?: string;
    readonly traceId?: string;
    readonly severity: FindingSeverity;
    readonly summary: string;
    readonly raw?: string;
  }>;
  readonly incidents: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly severity: FindingSeverity;
    readonly status: "open" | "investigating" | "contained" | "resolved";
    readonly source: string;
    readonly summary: string;
    readonly recommendation: string;
    readonly createdAt: string;
  }>;
  readonly notifications: ReadonlyArray<{
    readonly seq: number;
    readonly timestamp: string;
    readonly level: "info" | "warning" | "critical";
    readonly title: string;
    readonly message: string;
  }>;
}

interface OverviewPayload {
  readonly status: {
    readonly localEngineReady: boolean;
    readonly vendorRoot: string | null;
    readonly dockerAvailable: boolean;
    readonly langgraphUrl: string;
    readonly langgraphConnected: boolean;
    readonly blueSensorConnected: boolean;
    readonly blueMonitorConnected: boolean;
    readonly engagementCount: number;
    readonly specialistCount: number;
  };
  readonly activeEngagementId: string | null;
  readonly engagements: ReadonlyArray<Engagement>;
  readonly specialists: ReadonlyArray<SpecialistInfo>;
  readonly blue: BlueState;
}

function severityTone(sev: FindingSeverity): "danger" | "warn" | "info" | "ok" {
  if (sev === "critical" || sev === "high") return "danger";
  if (sev === "medium") return "warn";
  return "info";
}

function specialistGlyph(avatar: string): string {
  switch (avatar) {
    case "ghost":
      return "👻";
    case "bull":
      return "⚡";
    case "magnifier":
      return "🔍";
    case "brain":
      return "🧠";
    case "book":
      return "📘";
    case "cloud":
      return "☁️";
    case "camera":
      return "🎯";
    default:
      return "🛡️";
  }
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function OkaabDecepticonWorkspace() {
  const { securitySubMode, uiLang } = useOkaabWorkspaceState();
  const isAr = uiLang === "ar";
  const [overview, setOverview] = useState<OverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [composerText, setComposerText] = useState("");
  const [termCommand, setTermCommand] = useState("");
  const [termBusy, setTermBusy] = useState(false);
  const [selectedDocId, setSelectedDocId] = useState("roe");
  const [docEdits, setDocEdits] = useState<Record<string, string>>({});

  const [newEngOpen, setNewEngOpen] = useState(false);
  const [newEngName, setNewEngName] = useState("");
  const [newEngTarget, setNewEngTarget] = useState("");
  const [newEngScope, setNewEngScope] = useState("");
  const [newEngRoe, setNewEngRoe] = useState("");

  const [specialistsModalOpen, setSpecialistsModalOpen] = useState(false);
  const [selectedSpecialistPrompt, setSelectedSpecialistPrompt] = useState<{
    specialist: SpecialistInfo;
    prompt: string;
  } | null>(null);

  const [reportModal, setReportModal] = useState<{
    kind: "executive" | "technical" | "sarif";
    title: string;
    content: string;
  } | null>(null);

  const [terminalFullscreen, setTerminalFullscreen] = useState(false);
  const [opplanFullscreen, setOpplanFullscreen] = useState(false);

  const [newFindingOpen, setNewFindingOpen] = useState(false);
  const [findingTitle, setFindingTitle] = useState("");
  const [findingSeverity, setFindingSeverity] = useState<FindingSeverity>("high");
  const [findingTarget, setFindingTarget] = useState("");
  const [findingSummary, setFindingSummary] = useState("");
  const [findingProof, setFindingProof] = useState("");
  const [findingRemediation, setFindingRemediation] = useState("");

  const [blueQuery, setBlueQuery] = useState("");
  const [blueField, setBlueField] = useState<"all" | "request_id" | "trace_id" | "source">("all");
  const [blueEventInput, setBlueEventInput] = useState("");
  const [blueEventSeverity, setBlueEventSeverity] = useState<FindingSeverity>("medium");
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);

  const refreshOverview = async () => {
    try {
      const res = await fetch("/api/okaab/decepticon/overview");
      if (!res.ok) return;
      const data = (await res.json()) as OverviewPayload;
      setOverview(data);
    } finally {
      setLoading(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to live Decepticon engine state while mounted
  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch("/api/okaab/decepticon/overview");
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as OverviewPayload;
        if (!cancelled) setOverview(data);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void poll();
    const timer = setInterval(() => {
      void poll();
    }, 6000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const activeEngagement =
    overview?.engagements.find((e) => e.id === overview.activeEngagementId) ??
    overview?.engagements[0] ??
    null;

  const activeDoc =
    activeEngagement?.planDocs.find((d) => d.id === selectedDocId) ??
    activeEngagement?.planDocs[0] ??
    null;

  const activeDocKey =
    activeEngagement && activeDoc ? `${activeEngagement.id}:${activeDoc.id}` : "";
  const docDraft =
    activeDocKey && activeDocKey in docEdits ? docEdits[activeDocKey]! : (activeDoc?.content ?? "");
  const docDirty =
    activeDocKey !== "" &&
    activeDocKey in docEdits &&
    docEdits[activeDocKey] !== (activeDoc?.content ?? "");

  const showCopied = (label: string) => {
    setCopiedNotice(label);
    setTimeout(() => setCopiedNotice(null), 2200);
  };

  const handleCreateEngagement = async () => {
    if (!newEngTarget.trim()) return;
    const res = await fetch("/api/okaab/decepticon/engagements", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: newEngName.trim() || newEngTarget.trim(),
        target: newEngTarget.trim(),
        scope: newEngScope
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        roe: newEngRoe.trim(),
        mode: securitySubMode,
      }),
    });
    if (res.ok) {
      setNewEngOpen(false);
      setNewEngName("");
      setNewEngTarget("");
      setNewEngScope("");
      setNewEngRoe("");
      await refreshOverview();
    }
  };

  const handleSelectEngagement = async (id: string) => {
    await fetch(`/api/okaab/decepticon/engagements/${encodeURIComponent(id)}/select`, {
      method: "POST",
    });
    await refreshOverview();
  };

  const handleRunTerminal = async () => {
    if (!activeEngagement || !termCommand.trim() || termBusy) return;
    const cmd = termCommand.trim();
    setTermBusy(true);
    setTermCommand("");
    try {
      await fetch(
        `/api/okaab/decepticon/engagements/${encodeURIComponent(activeEngagement.id)}/terminal`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ command: cmd }),
        },
      );
      await refreshOverview();
    } finally {
      setTermBusy(false);
    }
  };

  const handleSendComposer = async () => {
    if (!activeEngagement || !composerText.trim()) return;
    const text = composerText.trim();
    setComposerText("");
    await fetch(
      `/api/okaab/decepticon/engagements/${encodeURIComponent(activeEngagement.id)}/message`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: securitySubMode, message: text }),
      },
    );
    await refreshOverview();
  };

  const handleSaveDoc = async () => {
    if (!activeEngagement || !activeDoc) return;
    await fetch(
      `/api/okaab/decepticon/engagements/${encodeURIComponent(activeEngagement.id)}/plan-doc`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ docId: activeDoc.id, content: docDraft }),
      },
    );
    setDocEdits((prev) => {
      const next = { ...prev };
      delete next[activeDocKey];
      return next;
    });
    await refreshOverview();
  };

  const handleCycleObjectiveStatus = async (obj: Objective) => {
    if (!activeEngagement) return;
    const order: ReadonlyArray<ObjectiveStatus> = ["pending", "in_progress", "done", "blocked"];
    const next = order[(order.indexOf(obj.status) + 1) % order.length]!;
    await fetch(
      `/api/okaab/decepticon/engagements/${encodeURIComponent(activeEngagement.id)}/objectives`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: obj.id,
          code: obj.code,
          title: obj.title,
          phase: obj.phase,
          status: next,
          specialist: obj.specialist,
          dependsOn: obj.dependsOn,
          notes: obj.notes,
        }),
      },
    );
    await refreshOverview();
  };

  const handleInspectSpecialist = async (specialist: SpecialistInfo) => {
    const res = await fetch(
      `/api/okaab/decepticon/specialists/${encodeURIComponent(specialist.id)}`,
    );
    if (res.ok) {
      const data = (await res.json()) as { specialist: SpecialistInfo; prompt: string };
      setSelectedSpecialistPrompt(data);
    }
  };

  const handleDispatchSpecialist = async (specialist: SpecialistInfo) => {
    if (!activeEngagement) return;
    await fetch(
      `/api/okaab/decepticon/engagements/${encodeURIComponent(activeEngagement.id)}/specialists`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          specialistId: specialist.id,
          title: `${isAr ? specialist.nameAr : specialist.name}: ${activeEngagement.target}`,
          summary: isAr ? specialist.roleAr : specialist.role,
          status: "running",
        }),
      },
    );
    setSpecialistsModalOpen(false);
    await refreshOverview();
  };

  const handleOpenReport = async (kind: "executive" | "technical" | "sarif") => {
    if (!activeEngagement) return;
    const res = await fetch(
      `/api/okaab/decepticon/engagements/${encodeURIComponent(activeEngagement.id)}/reports`,
    );
    if (!res.ok) return;
    const data = (await res.json()) as {
      executiveSummary: string;
      technicalReport: string;
      sarif: unknown;
    };
    const title =
      kind === "executive"
        ? isAr
          ? "الملخص التنفيذي"
          : "Executive Summary"
        : kind === "technical"
          ? isAr
            ? "التقرير التقني"
            : "Technical Report"
          : "SARIF 2.1.0";
    const content =
      kind === "executive"
        ? data.executiveSummary
        : kind === "technical"
          ? data.technicalReport
          : JSON.stringify(data.sarif, null, 2);
    setReportModal({ kind, title, content });
  };

  const handleCreateFinding = async () => {
    if (!activeEngagement || !findingTitle.trim()) return;
    await fetch(
      `/api/okaab/decepticon/engagements/${encodeURIComponent(activeEngagement.id)}/findings`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: findingTitle.trim(),
          severity: findingSeverity,
          target: findingTarget.trim() || activeEngagement.target,
          summary: findingSummary.trim(),
          proof: findingProof.trim(),
          remediation: findingRemediation.trim(),
          verified: true,
        }),
      },
    );
    setNewFindingOpen(false);
    setFindingTitle("");
    setFindingSummary("");
    setFindingProof("");
    setFindingRemediation("");
    await refreshOverview();
  };

  const handleIngestBlueEvent = async () => {
    if (!blueEventInput.trim()) return;
    await fetch("/api/okaab/decepticon/blue/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "src-local-http",
        severity: blueEventSeverity,
        summary: blueEventInput.trim(),
      }),
    });
    setBlueEventInput("");
    await refreshOverview();
  };

  const handleUpdateIncident = async (
    incidentId: string,
    status: "open" | "investigating" | "contained" | "resolved",
  ) => {
    await fetch(`/api/okaab/decepticon/blue/incidents/${encodeURIComponent(incidentId)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status }),
    });
    await refreshOverview();
  };

  const handleCopyAgentHandoff = () => {
    if (!activeEngagement) return;
    const prompt = isAr
      ? `استخدم أدوات MCP الخاصة بـ decepticon للعمل على العملية "${activeEngagement.name}" (ID: ${activeEngagement.id}) ضد الهدف المصرح به "${activeEngagement.target}" في وضع ${securitySubMode.toUpperCase()}. اقرأ حالة العملية عبر decepticon_get_engagement، وحدّث خطة العمليات OPPLAN وسجّل تشغيل المتخصصين والنتائج المثبتة.`
      : `Use the decepticon MCP tools to operate engagement "${activeEngagement.name}" (${activeEngagement.id}) targeting "${activeEngagement.target}" in ${securitySubMode.toUpperCase()} mode. Inspect decepticon_get_engagement, update OPPLAN, log specialist runs, and record verified findings.`;
    void navigator.clipboard?.writeText(prompt);
    showCopied(
      isAr
        ? "تم نسخ أمر القيادة: الصقه في أي مزود داخل وضع كود"
        : "Copied operator prompt: paste into any provider in Code mode",
    );
  };

  const runningSpecialistsCount =
    activeEngagement?.specialistRuns.filter((r) => r.status === "running").length ?? 0;
  const doneSpecialistsCount =
    activeEngagement?.specialistRuns.filter((r) => r.status === "done").length ?? 0;
  const latestTerminal = activeEngagement?.terminalHistory.at(-1) ?? null;

  const filteredBlueEvents = (overview?.blue.events ?? [])
    .filter((ev) => {
      const q = blueQuery.trim().toLowerCase();
      if (!q) return true;
      if (blueField === "request_id") return (ev.requestId ?? "").toLowerCase().includes(q);
      if (blueField === "trace_id") return (ev.traceId ?? "").toLowerCase().includes(q);
      if (blueField === "source") return ev.source.toLowerCase().includes(q);
      return (
        ev.summary.toLowerCase().includes(q) ||
        ev.source.toLowerCase().includes(q) ||
        (ev.raw ?? "").toLowerCase().includes(q)
      );
    })
    .slice(-50)
    .reverse();

  return (
    <section
      dir={isAr ? "rtl" : "ltr"}
      className="okaab-workspace-frame relative flex h-full min-h-0 w-full gap-3 px-3 pb-3 text-foreground"
      aria-label={isAr ? "منصة Decepticon للعمليات الأمنية" : "Decepticon Security Operations"}
    >
      <aside className="okaab-glass-panel hidden w-12 shrink-0 flex-col items-center justify-between py-3 sm:flex">
        <div className="flex flex-col items-center gap-2">
          <button
            type="button"
            className="okaab-rail-btn"
            onClick={() => setDrawerOpen((v) => !v)}
            aria-label={isAr ? "العمليات الأمنية" : "Engagements"}
          >
            {drawerOpen ? (
              <ChevronRightIcon className="size-4" />
            ) : (
              <ChevronLeftIcon className="size-4" />
            )}
          </button>

          <button
            type="button"
            className="okaab-rail-btn relative"
            onClick={() => void handleOpenReport("executive")}
            aria-label={isAr ? "النتائج والتقارير" : "Findings & Reports"}
          >
            <FileTextIcon className="size-4" />
            {(activeEngagement?.findings.length ?? 0) > 0 ? (
              <span className="okaab-rail-badge">{activeEngagement?.findings.length}</span>
            ) : null}
          </button>

          <button
            type="button"
            className="okaab-rail-btn"
            onClick={() => setSpecialistsModalOpen(true)}
            aria-label={isAr ? "المتخصصون (25 وكيلاً)" : "25 Decepticon Specialists"}
          >
            <UsersIcon className="size-4" />
          </button>

          <button
            type="button"
            className="okaab-rail-btn"
            onClick={() => okaabWorkspaceActions.setSecuritySubMode("plan")}
            aria-label={isAr ? "وثائق التخطيط و RoE" : "Planning Docs & RoE"}
          >
            <FolderOpenIcon className="size-4" />
          </button>
        </div>

        <div className="flex flex-col items-center gap-2">
          <button
            type="button"
            className="okaab-rail-btn okaab-accent-gold"
            onClick={handleCopyAgentHandoff}
            aria-label={isAr ? "نسخ أمر القيادة لأي مزود AI" : "Copy MCP prompt for any AI provider"}
          >
            <BotIcon className="size-4" />
          </button>
          <span className="okaab-status-dot" aria-hidden="true" />
        </div>
      </aside>

      {drawerOpen ? (
        <aside className="okaab-glass-panel flex w-64 shrink-0 flex-col overflow-hidden p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold text-foreground">
              {isAr ? "العمليات المصرح بها" : "Engagements"}
            </span>
            <Button size="xs" variant="secondary" onClick={() => setNewEngOpen(true)}>
              <PlusIcon className="size-3" />
              <span>{isAr ? "جديد" : "New"}</span>
            </Button>
          </div>
          <div className="flex-1 space-y-1.5 overflow-y-auto">
            {(overview?.engagements ?? []).map((eng) => {
              const selected = eng.id === activeEngagement?.id;
              return (
                <button
                  key={eng.id}
                  type="button"
                  onClick={() => void handleSelectEngagement(eng.id)}
                  className={
                    selected
                      ? "okaab-selected-row w-full rounded-xl border p-2.5 text-start"
                      : "okaab-surface-subtle w-full rounded-xl p-2.5 text-start"
                  }
                >
                  <div className="truncate text-xs font-semibold text-foreground">{eng.name}</div>
                  <div className="truncate text-2xs text-muted-foreground">{eng.target}</div>
                  <div className="mt-1 flex items-center gap-2 text-3xs text-muted-foreground">
                    <span>{eng.objectives.length} OPPLAN</span>
                    <span>·</span>
                    <span>
                      {eng.findings.length} {isAr ? "نتائج" : "findings"}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
          <div className="mt-2 space-y-1 border-t border-border pt-2 text-2xs text-muted-foreground">
            <div className="flex items-center justify-between">
              <span>{isAr ? "المحرك المحلي + MCP" : "Local Engine + MCP"}</span>
              <span className="okaab-accent-emerald">{isAr ? "نشط" : "Online"}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>LangGraph</span>
              <span>{overview?.status.langgraphConnected ? "Connected" : "Standalone"}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Docker</span>
              <span>{overview?.status.dockerAvailable ? "Ready" : "Optional"}</span>
            </div>
          </div>
        </aside>
      ) : null}

      <main className="okaab-glass-panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <span className="font-semibold text-foreground">
              {activeEngagement?.name ?? (isAr ? "لا توجد عملية" : "No engagement")}
            </span>
            <span className="opacity-30">|</span>
            <span className="truncate font-mono text-2xs text-muted-foreground">
              {activeEngagement?.target ?? ""}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {copiedNotice ? (
              <span className="okaab-badge" data-tone="ok">
                {copiedNotice}
              </span>
            ) : null}
            <Button size="xs" variant="outline" onClick={handleCopyAgentHandoff}>
              <CopyIcon className="size-3" />
              <span>{isAr ? "تشغيل بأي مزود (MCP)" : "Run via Any Provider"}</span>
            </Button>
            <Button size="xs" variant="secondary" onClick={() => setNewEngOpen(true)}>
              <PlusIcon className="size-3" />
              <span>{isAr ? "عملية جديدة" : "New Engagement"}</span>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => void refreshOverview()}
              aria-label={isAr ? "تحديث" : "Refresh"}
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
          </div>
        </header>

        {securitySubMode === "plan" ? (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden p-4 md:grid-cols-[14rem_minmax(0,1fr)]">
            <div className="flex min-h-0 flex-col gap-1.5 overflow-y-auto">
              <div className="okaab-accent-emerald mb-1 text-2xs font-semibold uppercase tracking-wider">
                {isAr ? "وثائق Soundwave التخطيطية (7)" : "Soundwave Planning Docs (7)"}
              </div>
              {(activeEngagement?.planDocs ?? []).map((doc) => {
                const selected = doc.id === activeDoc?.id;
                return (
                  <button
                    key={doc.id}
                    type="button"
                    onClick={() => setSelectedDocId(doc.id)}
                    className={
                      selected
                        ? "okaab-selected-plan-row rounded-xl border px-3 py-2 text-start text-xs font-medium text-foreground"
                        : "okaab-surface-subtle rounded-xl px-3 py-2 text-start text-xs text-muted-foreground"
                    }
                  >
                    <div>{isAr ? doc.titleAr : doc.title}</div>
                    <div className="text-3xs opacity-70">{doc.filename}</div>
                  </button>
                );
              })}
            </div>

            <div className="okaab-glass-card flex min-h-0 flex-col overflow-hidden p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">
                    {activeDoc ? (isAr ? activeDoc.titleAr : activeDoc.title) : ""}
                  </h3>
                  <p className="text-2xs text-muted-foreground">
                    {isAr
                      ? "تُستخدم هذه الوثيقة وقواعد الاشتباك لتوجيه جميع المتخصصين وأدوات MCP."
                      : "This document and RoE govern all specialists and MCP tools."}
                  </p>
                </div>
                <Button size="xs" disabled={!docDirty} onClick={() => void handleSaveDoc()}>
                  <CheckCircle2Icon className="size-3" />
                  <span>{isAr ? "حفظ الوثيقة" : "Save Document"}</span>
                </Button>
              </div>
              <textarea
                value={docDraft}
                onChange={(e) => {
                  const val = e.target.value;
                  if (activeDocKey) {
                    setDocEdits((prev) => ({ ...prev, [activeDocKey]: val }));
                  }
                }}
                className="okaab-input-surface min-h-0 flex-1 resize-none rounded-xl p-3 font-mono text-xs leading-relaxed outline-none"
              />
            </div>
          </div>
        ) : null}

        {securitySubMode === "red" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
              {loading && !activeEngagement ? (
                <div className="py-12 text-center text-xs text-muted-foreground">
                  {isAr ? "جاري تحميل بيانات العملية..." : "Loading engagement..."}
                </div>
              ) : null}

              {(activeEngagement?.specialistRuns ?? []).map((run) => (
                <div
                  key={run.id}
                  className="okaab-glass-card flex items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="okaab-surface-subtle flex size-8 shrink-0 items-center justify-center rounded-xl text-base">
                      {specialistGlyph(run.avatar)}
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-foreground">
                        {run.title}
                      </div>
                      <div className="truncate text-xs text-muted-foreground">
                        {run.summary || run.detail}
                      </div>
                    </div>
                  </div>
                  <div className="shrink-0 text-end">
                    <span
                      className="okaab-badge"
                      data-tone={
                        run.status === "running" ? "warn" : run.status === "done" ? "ok" : "danger"
                      }
                    >
                      <span>{isAr ? run.specialistNameAr : run.specialistName}</span>
                      <span>·</span>
                      <span>
                        {run.status === "running"
                          ? isAr
                            ? "قيد التشغيل"
                            : "running"
                          : run.status === "done"
                            ? isAr
                              ? "مكتمل"
                              : "done"
                            : run.status}
                      </span>
                      {run.durationSec ? <span>· {run.durationSec}s</span> : null}
                    </span>
                  </div>
                </div>
              ))}

              {(activeEngagement?.timeline ?? []).map((item) => (
                <div key={item.id} className="space-y-1">
                  <div className="flex items-center gap-2 text-2xs text-muted-foreground">
                    <span>{formatTime(item.timestamp)}</span>
                    <span>·</span>
                    <span className="font-medium text-foreground">{item.title}</span>
                  </div>
                  <div className="okaab-surface-subtle whitespace-pre-wrap rounded-xl px-3.5 py-2.5 text-xs leading-relaxed text-foreground">
                    {item.body}
                  </div>
                </div>
              ))}
            </div>

            <div className="border-t border-border p-3">
              <div className="okaab-glass-card flex items-center gap-2 px-3 py-2">
                <input
                  type="text"
                  value={composerText}
                  onChange={(e) => setComposerText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendComposer();
                    }
                  }}
                  placeholder={
                    isAr
                      ? "أدخل توجيهاً للعملية أو ملاحظة استغلال أو أمر /plan ..."
                      : "Steer the engagement, add operator notes, or dispatch a specialist..."
                  }
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleSendComposer()}
                  className="okaab-rail-btn okaab-surface-subtle shrink-0"
                  aria-label={isAr ? "إرسال" : "Send"}
                >
                  <ArrowUpIcon className="size-4" />
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {securitySubMode === "blue" ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <div className="okaab-glass-card p-3">
                <div className="flex items-center justify-between text-2xs text-muted-foreground">
                  <span>{isAr ? "مستشعر الدفاع (Blue Sensor)" : "Blue Sensor"}</span>
                  <ShieldCheckIcon className="okaab-accent-sky size-4" />
                </div>
                <div className="mt-1 text-base font-semibold text-foreground">
                  {overview?.status.blueSensorConnected
                    ? isAr
                      ? "متصل بالخلية الحية"
                      : "Live Cell Connected"
                    : isAr
                      ? "رصد محلي نشط"
                      : "Local Telemetry Active"}
                </div>
                <div className="text-2xs text-muted-foreground">
                  {overview?.blue.events.length ?? 0} {isAr ? "حدث مسجل" : "captured events"}
                </div>
              </div>

              <div className="okaab-glass-card p-3">
                <div className="flex items-center justify-between text-2xs text-muted-foreground">
                  <span>{isAr ? "مصادر السجلات النشطة" : "Active Sources"}</span>
                  <ServerIcon className="okaab-accent-emerald size-4" />
                </div>
                <div className="mt-1 text-base font-semibold text-foreground">
                  {overview?.blue.sources.length ?? 0}
                </div>
                <div className="truncate text-2xs text-muted-foreground">
                  {(overview?.blue.sources ?? []).map((s) => s.name).join(" · ")}
                </div>
              </div>

              <div className="okaab-glass-card p-3">
                <div className="flex items-center justify-between text-2xs text-muted-foreground">
                  <span>{isAr ? "الحوادث المفتوحة" : "Open Incidents"}</span>
                  <AlertTriangleIcon className="okaab-accent-gold size-4" />
                </div>
                <div className="mt-1 text-base font-semibold text-foreground">
                  {(overview?.blue.incidents ?? []).filter((i) => i.status !== "resolved").length}
                </div>
                <div className="text-2xs text-muted-foreground">
                  {overview?.blue.notifications.length ?? 0}{" "}
                  {isAr ? "تنبيه دفاعي" : "notifications"}
                </div>
              </div>
            </div>

            <div className="okaab-glass-card flex flex-wrap items-center gap-2 p-2.5">
              <SearchIcon className="size-3.5 text-muted-foreground" />
              <select
                value={blueField}
                onChange={(e) =>
                  setBlueField(e.target.value as "all" | "request_id" | "trace_id" | "source")
                }
                className="okaab-input-surface rounded-lg px-2 py-1 text-xs outline-none"
              >
                <option value="all">{isAr ? "بحث شامل" : "All fields"}</option>
                <option value="request_id">request_id</option>
                <option value="trace_id">trace_id</option>
                <option value="source">{isAr ? "المصدر" : "source"}</option>
              </select>
              <input
                type="text"
                value={blueQuery}
                onChange={(e) => setBlueQuery(e.target.value)}
                placeholder={
                  isAr ? "ابحث في الأدلة والأحداث..." : "Search events, trace_id, source..."
                }
                className="min-w-40 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
              />
            </div>

            <div className="okaab-glass-card flex flex-wrap items-center gap-2 p-2.5">
              <select
                value={blueEventSeverity}
                onChange={(e) => setBlueEventSeverity(e.target.value as FindingSeverity)}
                className="okaab-input-surface rounded-lg px-2 py-1 text-xs outline-none"
              >
                <option value="info">INFO</option>
                <option value="low">LOW</option>
                <option value="medium">MEDIUM</option>
                <option value="high">HIGH</option>
                <option value="critical">CRITICAL</option>
              </select>
              <input
                type="text"
                value={blueEventInput}
                onChange={(e) => setBlueEventInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleIngestBlueEvent();
                }}
                placeholder={
                  isAr
                    ? "تسجيل حدث أمني أو سجل HTTP للتحليل..."
                    : "Ingest HTTP/security log event..."
                }
                className="min-w-44 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
              />
              <Button size="xs" variant="secondary" onClick={() => void handleIngestBlueEvent()}>
                {isAr ? "تسجيل حدث" : "Ingest Event"}
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <div className="okaab-glass-card flex flex-col gap-2 p-3">
                <div className="okaab-accent-sky flex items-center justify-between text-xs font-semibold">
                  <span>{isAr ? "سجل الحوادث (Incidents)" : "Blue Cell Incidents"}</span>
                  <ActivityIcon className="size-3.5" />
                </div>
                {(overview?.blue.incidents ?? []).length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {isAr
                      ? "لا توجد حوادث مفتوحة حالياً. يمكن لأي وكيل فتح حادث عبر decepticon_blue_create_incident."
                      : "No open incidents yet. Any provider can log incidents via decepticon_blue_create_incident."}
                  </p>
                ) : (
                  (overview?.blue.incidents ?? []).map((inc) => (
                    <div key={inc.id} className="okaab-surface-subtle rounded-xl p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-foreground">{inc.title}</span>
                        <span className="okaab-badge" data-tone={severityTone(inc.severity)}>
                          {inc.severity.toUpperCase()}
                        </span>
                      </div>
                      <p className="mt-1 text-2xs text-muted-foreground">{inc.summary}</p>
                      <div className="mt-2 flex items-center justify-between gap-2">
                        <span className="text-3xs text-muted-foreground">
                          {inc.id} · {inc.status}
                        </span>
                        {inc.status !== "resolved" ? (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => void handleUpdateIncident(inc.id, "resolved")}
                          >
                            {isAr ? "تحديد كمحلول" : "Mark Resolved"}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="okaab-glass-card flex flex-col gap-2 p-3">
                <div className="okaab-accent-sky text-xs font-semibold">
                  {isAr ? "بث الأحداث الحية (Events)" : "Live Event Stream"}
                </div>
                {filteredBlueEvents.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {isAr ? "لا توجد أحداث مطابقة بعد." : "No matching telemetry events yet."}
                  </p>
                ) : (
                  filteredBlueEvents.map((ev) => (
                    <div key={ev.seq} className="okaab-surface-subtle rounded-xl p-2">
                      <div className="flex items-center justify-between text-3xs text-muted-foreground">
                        <span>
                          #{ev.seq} · {ev.source}
                        </span>
                        <span>{formatTime(ev.timestamp)}</span>
                      </div>
                      <div className="mt-0.5 text-xs text-foreground">{ev.summary}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        ) : null}
      </main>

      <aside className="okaab-hud-column hidden shrink-0 flex-col gap-3 overflow-y-auto lg:flex">
        <div className="okaab-glass-panel flex flex-col overflow-hidden p-2.5">
          <div className="mb-1.5 flex items-center justify-between px-1 text-2xs font-medium text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <TerminalIcon className="size-3.5" />
              <span>{isAr ? "الطرفية" : "Terminal"}</span>
            </span>
            <button
              type="button"
              onClick={() => setTerminalFullscreen(true)}
              className="okaab-rail-btn size-6!"
              aria-label={isAr ? "تكبير الطرفية" : "Expand Terminal"}
            >
              <Maximize2Icon className="size-3.5" />
            </button>
          </div>
          <div
            dir="ltr"
            className="okaab-terminal-surface h-36 overflow-y-auto rounded-xl p-2.5 font-mono text-2xs leading-relaxed"
          >
            {latestTerminal ? (
              <>
                <div className="okaab-terminal-prompt">
                  operator@okaab$ {latestTerminal.command}
                </div>
                <pre className="mt-1 break-all whitespace-pre-wrap">
                  {(
                    latestTerminal.stdout ||
                    latestTerminal.stderr ||
                    `(exit ${latestTerminal.exitCode})`
                  ).slice(0, 700)}
                </pre>
              </>
            ) : (
              <div className="text-muted-foreground">
                operator@okaab$ #{" "}
                {isAr ? "نفّذ أمراً هنا أو عبر MCP" : "Run a scoped command or use MCP"}
              </div>
            )}
          </div>
          <div
            dir="ltr"
            className="okaab-input-surface mt-1.5 flex items-center gap-1.5 rounded-lg px-2 py-1"
          >
            <span className="okaab-terminal-dollar font-mono text-2xs">$</span>
            <input
              type="text"
              value={termCommand}
              onChange={(e) => setTermCommand(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleRunTerminal();
              }}
              disabled={termBusy}
              placeholder={termBusy ? "running..." : "curl -I ... / whoami / ls"}
              className="min-w-0 flex-1 bg-transparent font-mono text-2xs text-foreground placeholder:text-muted-foreground outline-none"
            />
          </div>
        </div>

        <div className="okaab-glass-panel flex flex-col p-3">
          <div className="mb-2 flex items-center justify-between text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            <span>{isAr ? "خطة العمليات (OPPLAN)" : "OPPLAN"}</span>
            <button
              type="button"
              onClick={() => setOpplanFullscreen(true)}
              className="okaab-rail-btn size-6!"
              aria-label={isAr ? "عرض المخطط الكامل" : "Expand OPPLAN"}
            >
              <Maximize2Icon className="size-3.5" />
            </button>
          </div>
          <div
            dir="ltr"
            className="okaab-surface-subtle flex flex-nowrap items-center justify-center gap-0.5 overflow-x-auto rounded-xl px-1.5 py-4"
          >
            {(activeEngagement?.objectives ?? []).map((obj, idx) => (
              <div key={obj.id} className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => void handleCycleObjectiveStatus(obj)}
                  data-status={obj.status}
                  aria-label={`${obj.code}: ${obj.title} (${obj.status})`}
                  className="okaab-opplan-node"
                >
                  {obj.code}
                </button>
                {idx < (activeEngagement?.objectives.length ?? 0) - 1 ? (
                  <span className="okaab-divider-h" aria-hidden="true" />
                ) : null}
              </div>
            ))}
          </div>
          <p className="mt-1.5 text-3xs text-muted-foreground">
            {isAr
              ? "اضغط على أي عقدة لتبديل حالتها (قيد التنفيذ / مكتمل / معلق)."
              : "Click any objective node to cycle its status."}
          </p>
        </div>

        <div className="okaab-glass-panel flex flex-col p-3">
          <div className="mb-2 flex items-center justify-between text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            <span>{isAr ? "المتخصصون" : "SPECIALISTS"}</span>
            <span className="text-foreground">{overview?.specialists.length ?? 25}</span>
          </div>
          <button
            type="button"
            onClick={() => setSpecialistsModalOpen(true)}
            className="okaab-glass-card okaab-surface-subtle flex items-center justify-between px-3 py-2.5 text-xs"
          >
            <span className="flex items-center gap-1">
              <span>👻</span>
              <span>⚡</span>
              <span>🔍</span>
              <span className="ms-1.5 text-foreground">
                {isAr
                  ? `${runningSpecialistsCount} نشط · ${doneSpecialistsCount} مكتمل`
                  : `${runningSpecialistsCount} running · ${doneSpecialistsCount} done`}
              </span>
            </span>
            <ChevronLeftIcon className="size-3.5 text-muted-foreground" />
          </button>
        </div>

        <div className="okaab-glass-panel flex flex-col gap-2 p-3">
          <div className="flex items-center justify-between text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            <span>{isAr ? "النتائج والتقارير" : "FINDINGS"}</span>
            <div className="flex items-center gap-2">
              <span className="text-foreground">{activeEngagement?.findings.length ?? 0}</span>
              <button
                type="button"
                onClick={() => void handleOpenReport("sarif")}
                className="okaab-rail-btn size-6!"
                aria-label={isAr ? "تصدير SARIF" : "Export SARIF"}
              >
                <DownloadIcon className="size-3.5" />
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void handleOpenReport("executive")}
            className="okaab-glass-card okaab-surface-subtle flex items-center justify-between px-3 py-2.5 text-start"
          >
            <div>
              <div className="text-xs font-semibold text-foreground">
                {isAr ? "الملخص التنفيذي" : "Executive summary"}
              </div>
              <div className="text-2xs text-muted-foreground">
                {isAr ? "المخاطر، أثر الأعمال، والنتائج." : "Risk, business impact, and outcomes."}
              </div>
            </div>
            <ChevronLeftIcon className="size-3.5 shrink-0 text-muted-foreground" />
          </button>

          <button
            type="button"
            onClick={() => void handleOpenReport("technical")}
            className="okaab-glass-card okaab-surface-subtle flex items-center justify-between px-3 py-2.5 text-start"
          >
            <div>
              <div className="text-xs font-semibold text-foreground">
                {isAr ? "التقرير التقني" : "Technical report"}
              </div>
              <div className="text-2xs text-muted-foreground">
                {isAr
                  ? "المنهجية، إثبات المفهوم، والمعالجة."
                  : "Methodology, guidance, and remediation."}
              </div>
            </div>
            <ChevronLeftIcon className="size-3.5 shrink-0 text-muted-foreground" />
          </button>

          <Button size="xs" variant="outline" onClick={() => setNewFindingOpen(true)}>
            <ShieldAlertIcon className="size-3" />
            <span>{isAr ? "+ تسجيل ثغرة جديدة" : "+ Record Finding"}</span>
          </Button>
        </div>
      </aside>

      {newEngOpen ? (
        <div className="okaab-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="okaab-glass-panel w-full max-w-md space-y-3 p-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                {isAr ? "إنشاء عملية أمنية مصرح بها" : "New Authorized Engagement"}
              </h3>
              <button
                type="button"
                onClick={() => setNewEngOpen(false)}
                aria-label={isAr ? "إغلاق" : "Close"}
              >
                <XIcon className="size-4 text-muted-foreground" />
              </button>
            </div>
            <input
              type="text"
              value={newEngName}
              onChange={(e) => setNewEngName(e.target.value)}
              placeholder={isAr ? "اسم العملية (مثال: تقييم API الداخلي)" : "Engagement name"}
              className="okaab-input-surface w-full rounded-xl px-3 py-2 text-xs outline-none"
            />
            <input
              type="text"
              value={newEngTarget}
              onChange={(e) => setNewEngTarget(e.target.value)}
              placeholder={isAr ? "الهدف المصرح به (URL / Host / CIDR)" : "Authorized target"}
              className="okaab-input-surface w-full rounded-xl px-3 py-2 text-xs outline-none"
            />
            <input
              type="text"
              value={newEngScope}
              onChange={(e) => setNewEngScope(e.target.value)}
              placeholder={
                isAr ? "النطاق المسموح (مفصول بفاصلة)" : "In-scope assets (comma separated)"
              }
              className="okaab-input-surface w-full rounded-xl px-3 py-2 text-xs outline-none"
            />
            <textarea
              value={newEngRoe}
              onChange={(e) => setNewEngRoe(e.target.value)}
              rows={3}
              placeholder={isAr ? "قواعد الاشتباك (RoE) والقيود..." : "Rules of Engagement..."}
              className="okaab-input-surface w-full rounded-xl px-3 py-2 text-xs outline-none"
            />
            <div className="flex justify-end gap-2">
              <Button size="xs" variant="ghost" onClick={() => setNewEngOpen(false)}>
                {isAr ? "إلغاء" : "Cancel"}
              </Button>
              <Button size="xs" onClick={() => void handleCreateEngagement()}>
                {isAr ? "إنشاء وبدء" : "Create"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {specialistsModalOpen ? (
        <div className="okaab-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="okaab-glass-panel okaab-modal-sheet flex w-full max-w-3xl flex-col overflow-hidden p-4">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                {isAr
                  ? "متخصصو Decepticon الرسميون (25 وكيلاً)"
                  : "Official Decepticon Specialists (25)"}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setSpecialistsModalOpen(false);
                  setSelectedSpecialistPrompt(null);
                }}
                aria-label={isAr ? "إغلاق" : "Close"}
              >
                <XIcon className="size-4 text-muted-foreground" />
              </button>
            </div>

            {selectedSpecialistPrompt ? (
              <div className="flex min-h-0 flex-1 flex-col gap-2">
                <div className="flex items-center justify-between">
                  <div className="okaab-accent-gold text-xs font-semibold">
                    {isAr
                      ? selectedSpecialistPrompt.specialist.nameAr
                      : selectedSpecialistPrompt.specialist.name}
                  </div>
                  <div className="flex gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        void navigator.clipboard?.writeText(selectedSpecialistPrompt.prompt);
                        showCopied(isAr ? "تم نسخ البرومبت" : "Prompt copied");
                      }}
                    >
                      <CopyIcon className="size-3" />
                      <span>{isAr ? "نسخ البرومبت" : "Copy Prompt"}</span>
                    </Button>
                    <Button
                      size="xs"
                      onClick={() =>
                        void handleDispatchSpecialist(selectedSpecialistPrompt.specialist)
                      }
                    >
                      <RadarIcon className="size-3" />
                      <span>{isAr ? "إطلاق المتخصص" : "Dispatch"}</span>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setSelectedSpecialistPrompt(null)}
                    >
                      {isAr ? "رجوع" : "Back"}
                    </Button>
                  </div>
                </div>
                <pre
                  dir="ltr"
                  className="okaab-terminal-surface min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap rounded-xl p-3 font-mono text-2xs leading-relaxed"
                >
                  {selectedSpecialistPrompt.prompt}
                </pre>
              </div>
            ) : (
              <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2">
                {(overview?.specialists ?? []).map((sp) => (
                  <div
                    key={sp.id}
                    className="okaab-glass-card flex flex-col justify-between gap-2 p-3"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span>{specialistGlyph(sp.avatar)}</span>
                        <span className="text-xs font-semibold text-foreground">
                          {isAr ? sp.nameAr : sp.name}
                        </span>
                      </div>
                      <p className="mt-1 text-2xs text-muted-foreground">
                        {isAr ? sp.roleAr : sp.role}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => void handleDispatchSpecialist(sp)}
                      >
                        {isAr ? "تشغيل" : "Dispatch"}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => void handleInspectSpecialist(sp)}
                      >
                        {isAr ? "عرض البرومبت" : "View Prompt"}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {reportModal ? (
        <div className="okaab-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="okaab-glass-panel okaab-modal-sheet flex w-full max-w-3xl flex-col overflow-hidden p-4">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">{reportModal.title}</h3>
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard?.writeText(reportModal.content);
                    showCopied(isAr ? "تم نسخ التقرير" : "Report copied");
                  }}
                >
                  <CopyIcon className="size-3" />
                  <span>{isAr ? "نسخ" : "Copy"}</span>
                </Button>
                <button
                  type="button"
                  onClick={() => setReportModal(null)}
                  aria-label={isAr ? "إغلاق" : "Close"}
                >
                  <XIcon className="size-4 text-muted-foreground" />
                </button>
              </div>
            </div>
            <pre className="okaab-terminal-surface min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap rounded-xl p-4 font-mono text-xs leading-relaxed">
              {reportModal.content}
            </pre>
          </div>
        </div>
      ) : null}

      {terminalFullscreen ? (
        <div className="okaab-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="okaab-glass-panel okaab-modal-terminal flex w-full max-w-4xl flex-col overflow-hidden p-4">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-semibold text-foreground">
                {isAr ? "طرفية العمليات الحية" : "Live Operations Terminal"}
              </span>
              <button
                type="button"
                onClick={() => setTerminalFullscreen(false)}
                aria-label={isAr ? "إغلاق" : "Close"}
              >
                <XIcon className="size-4 text-muted-foreground" />
              </button>
            </div>
            <div
              dir="ltr"
              className="okaab-terminal-surface min-h-0 flex-1 space-y-3 overflow-y-auto rounded-xl p-3 font-mono text-xs"
            >
              {(activeEngagement?.terminalHistory ?? []).map((entry) => (
                <div key={entry.id}>
                  <div className="okaab-terminal-prompt">operator@okaab$ {entry.command}</div>
                  <pre className="mt-1 break-all whitespace-pre-wrap">
                    {entry.stdout || entry.stderr || `(exit ${entry.exitCode})`}
                  </pre>
                </div>
              ))}
            </div>
            <div
              dir="ltr"
              className="okaab-input-surface mt-2 flex items-center gap-2 rounded-xl px-3 py-2"
            >
              <span className="okaab-terminal-dollar font-mono text-xs">$</span>
              <input
                type="text"
                value={termCommand}
                onChange={(e) => setTermCommand(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleRunTerminal();
                }}
                placeholder="Enter command..."
                className="flex-1 bg-transparent font-mono text-xs text-foreground outline-none"
              />
              <Button size="xs" disabled={termBusy} onClick={() => void handleRunTerminal()}>
                {isAr ? "تنفيذ" : "Run"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {opplanFullscreen ? (
        <div className="okaab-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="okaab-glass-panel okaab-modal-sheet flex w-full max-w-2xl flex-col overflow-hidden p-4">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                {isAr ? "مخطط خطة العمليات (OPPLAN)" : "Operational Plan (OPPLAN)"}
              </h3>
              <button
                type="button"
                onClick={() => setOpplanFullscreen(false)}
                aria-label={isAr ? "إغلاق" : "Close"}
              >
                <XIcon className="size-4 text-muted-foreground" />
              </button>
            </div>
            <div className="space-y-2 overflow-y-auto">
              {(activeEngagement?.objectives ?? []).map((obj) => (
                <div
                  key={obj.id}
                  className="okaab-glass-card flex items-center justify-between gap-3 p-3"
                >
                  <div>
                    <div className="text-xs font-semibold text-foreground">
                      {obj.code} · {obj.title}
                    </div>
                    <div className="text-2xs text-muted-foreground">
                      {obj.phase} {obj.notes ? `- ${obj.notes}` : ""}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCycleObjectiveStatus(obj)}
                    data-status={obj.status}
                    className="okaab-opplan-node"
                  >
                    {obj.status}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {newFindingOpen ? (
        <div className="okaab-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="okaab-glass-panel w-full max-w-lg space-y-2.5 p-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                {isAr ? "تسجيل ثغرة أمنية مثبتة" : "Record Verified Finding"}
              </h3>
              <button
                type="button"
                onClick={() => setNewFindingOpen(false)}
                aria-label={isAr ? "إغلاق" : "Close"}
              >
                <XIcon className="size-4 text-muted-foreground" />
              </button>
            </div>
            <input
              type="text"
              value={findingTitle}
              onChange={(e) => setFindingTitle(e.target.value)}
              placeholder={isAr ? "عنوان الثغرة" : "Finding title"}
              className="okaab-input-surface w-full rounded-xl px-3 py-2 text-xs outline-none"
            />
            <div className="flex gap-2">
              <select
                value={findingSeverity}
                onChange={(e) => setFindingSeverity(e.target.value as FindingSeverity)}
                className="okaab-input-surface rounded-xl px-3 py-2 text-xs outline-none"
              >
                <option value="critical">CRITICAL</option>
                <option value="high">HIGH</option>
                <option value="medium">MEDIUM</option>
                <option value="low">LOW</option>
                <option value="info">INFO</option>
              </select>
              <input
                type="text"
                value={findingTarget}
                onChange={(e) => setFindingTarget(e.target.value)}
                placeholder={activeEngagement?.target || "Endpoint / Host"}
                className="okaab-input-surface flex-1 rounded-xl px-3 py-2 text-xs outline-none"
              />
            </div>
            <textarea
              value={findingSummary}
              onChange={(e) => setFindingSummary(e.target.value)}
              rows={2}
              placeholder={isAr ? "ملخص الثغرة وأثرها..." : "Summary & impact..."}
              className="okaab-input-surface w-full rounded-xl px-3 py-2 text-xs outline-none"
            />
            <textarea
              value={findingProof}
              onChange={(e) => setFindingProof(e.target.value)}
              rows={3}
              placeholder={
                isAr
                  ? "إثبات المفهوم (PoC) والتحكم السلبي..."
                  : "Proof of Concept & negative control..."
              }
              className="okaab-input-surface w-full rounded-xl px-3 py-2 font-mono text-xs outline-none"
            />
            <textarea
              value={findingRemediation}
              onChange={(e) => setFindingRemediation(e.target.value)}
              rows={2}
              placeholder={isAr ? "التوصية والمعالجة..." : "Remediation..."}
              className="okaab-input-surface w-full rounded-xl px-3 py-2 text-xs outline-none"
            />
            <div className="flex justify-end gap-2">
              <Button size="xs" variant="ghost" onClick={() => setNewFindingOpen(false)}>
                {isAr ? "إلغاء" : "Cancel"}
              </Button>
              <Button size="xs" onClick={() => void handleCreateFinding()}>
                {isAr ? "حفظ الثغرة" : "Save Finding"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
