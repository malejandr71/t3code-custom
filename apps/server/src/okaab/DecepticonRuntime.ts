// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- Standalone persistence, local command runner, and upstream health probe outside Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export type DecepticonMode = "plan" | "red" | "blue";
export type ObjectiveStatus = "pending" | "in_progress" | "done" | "blocked";
export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type SpecialistRunStatus = "queued" | "running" | "done" | "failed";

export interface DecepticonSpecialistInfo {
  readonly id: string;
  readonly name: string;
  readonly nameAr: string;
  readonly category: "core" | "offensive" | "specialist" | "defensive" | "plugin";
  readonly avatar: string;
  readonly role: string;
  readonly roleAr: string;
  readonly promptPath: string | null;
}

export interface DecepticonPlanDoc {
  readonly id: string;
  readonly title: string;
  readonly titleAr: string;
  readonly filename: string;
  readonly content: string;
  readonly updatedAt: string;
}

export interface DecepticonObjective {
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

export interface DecepticonSpecialistRun {
  readonly id: string;
  readonly specialistId: string;
  readonly specialistName: string;
  readonly specialistNameAr: string;
  readonly avatar: string;
  readonly title: string;
  readonly summary: string;
  readonly detail: string;
  readonly status: SpecialistRunStatus;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly durationSec?: number;
  readonly linkedThreadId?: string;
}

export interface DecepticonTimelineEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly kind:
    | "narrative"
    | "plan_update"
    | "specialist"
    | "terminal"
    | "finding"
    | "blue_alert"
    | "operator";
  readonly mode: DecepticonMode;
  readonly title: string;
  readonly body: string;
  readonly meta?: Record<string, string | number | boolean | null>;
}

export interface DecepticonTerminalEntry {
  readonly id: string;
  readonly timestamp: string;
  readonly command: string;
  readonly cwd: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly durationMs: number;
}

export interface DecepticonFinding {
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

export interface DecepticonBlueSource {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly eventsDelivered: number;
  readonly lastSeenAt: string;
  readonly status: "active" | "idle" | "degraded";
}

export interface DecepticonBlueEvent {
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
}

export interface DecepticonBlueIncident {
  readonly id: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly status: "open" | "investigating" | "contained" | "resolved";
  readonly source: string;
  readonly summary: string;
  readonly recommendation: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DecepticonBlueNotification {
  readonly seq: number;
  readonly timestamp: string;
  readonly level: "info" | "warning" | "critical";
  readonly title: string;
  readonly message: string;
}

export interface DecepticonEngagement {
  readonly id: string;
  readonly name: string;
  readonly target: string;
  readonly scope: ReadonlyArray<string>;
  readonly outOfScope: ReadonlyArray<string>;
  readonly roe: string;
  readonly activeMode: DecepticonMode;
  readonly status: "planning" | "active" | "paused" | "completed";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly workspacePath: string;
  readonly planDocs: ReadonlyArray<DecepticonPlanDoc>;
  readonly objectives: ReadonlyArray<DecepticonObjective>;
  readonly specialistRuns: ReadonlyArray<DecepticonSpecialistRun>;
  readonly timeline: ReadonlyArray<DecepticonTimelineEntry>;
  readonly terminalHistory: ReadonlyArray<DecepticonTerminalEntry>;
  readonly findings: ReadonlyArray<DecepticonFinding>;
}

interface DecepticonStoreFile {
  readonly version: 1;
  readonly activeEngagementId: string | null;
  readonly engagements: ReadonlyArray<DecepticonEngagement>;
  readonly blue: {
    readonly sources: ReadonlyArray<DecepticonBlueSource>;
    readonly events: ReadonlyArray<DecepticonBlueEvent>;
    readonly incidents: ReadonlyArray<DecepticonBlueIncident>;
    readonly notifications: ReadonlyArray<DecepticonBlueNotification>;
  };
}

const SPECIALIST_CATALOG: ReadonlyArray<Omit<DecepticonSpecialistInfo, "promptPath">> = [
  {
    id: "decepticon",
    name: "Decepticon Orchestrator",
    nameAr: "المنسق الرئيسي (Decepticon)",
    category: "core",
    avatar: "brain",
    role: "Autonomous kill-chain orchestrator & OPPLAN owner",
    roleAr: "منسق سلسلة الهجوم وخطة العمليات OPPLAN",
  },
  {
    id: "soundwave",
    name: "Soundwave Planner",
    nameAr: "المخطط التكتيكي (Soundwave)",
    category: "core",
    avatar: "book",
    role: "Pre-engagement planning, RoE & 7 planning documents",
    roleAr: "التخطيط المسبق وقواعد الاشتباك ووثائق التخطيط السبع",
  },
  {
    id: "recon",
    name: "Recon",
    nameAr: "الاستطلاع (Recon)",
    category: "offensive",
    avatar: "magnifier",
    role: "Attack surface discovery, asset enumeration & fingerprinting",
    roleAr: "اكتشاف سطح الهجوم وحصر الأصول والخدمات",
  },
  {
    id: "exploit",
    name: "Exploit",
    nameAr: "الاستغلال (Exploit)",
    category: "offensive",
    avatar: "bull",
    role: "Vulnerability exploitation with negative control verification",
    roleAr: "استغلال الثغرات الأمنية والتحقق الدقيق منها",
  },
  {
    id: "postexploit",
    name: "Post-Exploit",
    nameAr: "ما بعد الاستغلال (Post-Exploit)",
    category: "offensive",
    avatar: "ghost",
    role: "Privilege escalation, lateral movement & cross-tenant proof",
    roleAr: "تصعيد الصلاحيات والحركة الجانبية وإثبات الأثر",
  },
  {
    id: "analyst",
    name: "Analyst",
    nameAr: "المحلل الأمني (Analyst)",
    category: "core",
    avatar: "brain",
    role: "Threat modeling, attack-path prioritization & evidence correlation",
    roleAr: "نمذجة التهديدات وترتيب مسارات الهجوم وربط الأدلة",
  },
  {
    id: "finding_verifier",
    name: "Finding Verifier",
    nameAr: "مدقق النتائج (Verifier)",
    category: "core",
    avatar: "camera",
    role: "Independent reproduction & false-positive elimination",
    roleAr: "إعادة التحقق المستقل واستبعاد النتائج الكاذبة",
  },
  {
    id: "finding_reporter",
    name: "Finding Reporter",
    nameAr: "محرر التقارير (Reporter)",
    category: "core",
    avatar: "book",
    role: "Executive summary, technical writeups & SARIF generation",
    roleAr: "الملخص التنفيذي والتقرير التقني وتصدير SARIF",
  },
  {
    id: "ad_operator",
    name: "AD Operator",
    nameAr: "مشغل Active Directory",
    category: "specialist",
    avatar: "bull",
    role: "Kerberos, LDAP, BloodHound & Windows domain paths",
    roleAr: "تحليل ومسارات اختراق بيئات Active Directory",
  },
  {
    id: "cloud_hunter",
    name: "Cloud Hunter",
    nameAr: "صائد السحابة (Cloud)",
    category: "specialist",
    avatar: "cloud",
    role: "AWS/GCP/Azure IAM escalation & cloud misconfigurations",
    roleAr: "فحص ثغرات AWS وGCP وAzure وتصعيد صلاحيات IAM",
  },
  {
    id: "contract_auditor",
    name: "Contract Auditor",
    nameAr: "مدقق العقود الذكية",
    category: "specialist",
    avatar: "magnifier",
    role: "Smart contract & Web3 security audit",
    roleAr: "تدقيق العقود الذكية وثغرات Web3",
  },
  {
    id: "reverser",
    name: "Reverser",
    nameAr: "الهندسة العكسية (Reverser)",
    category: "specialist",
    avatar: "cat",
    role: "Binary analysis, decompilation & protocol reversing",
    roleAr: "تحليل الملفات التنفيذية والهندسة العكسية",
  },
  {
    id: "forensicator",
    name: "Forensicator",
    nameAr: "التحقيق الجنائي الرقمي",
    category: "defensive",
    avatar: "magnifier",
    role: "Timeline forensics, artifact triage & incident reconstruction",
    roleAr: "التحقيق الجنائي الرقمي وتحليل الأدلة والخط الزمني",
  },
  {
    id: "osint_operator",
    name: "OSINT Operator",
    nameAr: "استخبارات المصادر المفتوحة",
    category: "specialist",
    avatar: "camera",
    role: "Passive discovery, leaked credentials & external footprint",
    roleAr: "الاستطلاع السلبي وجمع معلومات المصادر المفتوحة",
  },
  {
    id: "mobile_operator",
    name: "Mobile Operator",
    nameAr: "أمن تطبيقات الموبايل",
    category: "specialist",
    avatar: "bunny",
    role: "Android/iOS static & dynamic security testing",
    roleAr: "اختبار أمن تطبيقات أندرويد وiOS",
  },
  {
    id: "supply_chain_operator",
    name: "Supply Chain",
    nameAr: "أمن سلسلة التوريد",
    category: "specialist",
    avatar: "cloud",
    role: "CI/CD, dependency confusion & artifact integrity",
    roleAr: "فحص خطوط CI/CD والتبعيات وسلامة الحزم",
  },
  {
    id: "iot_operator",
    name: "IoT Operator",
    nameAr: "أمن إنترنت الأشياء (IoT)",
    category: "specialist",
    avatar: "egg",
    role: "Firmware extraction & embedded device interfaces",
    roleAr: "تحليل البرمجيات الثابتة وأجهزة IoT",
  },
  {
    id: "ics_operator",
    name: "ICS Operator",
    nameAr: "أمن الأنظمة الصناعية (ICS)",
    category: "specialist",
    avatar: "bull",
    role: "OT/SCADA protocols & industrial safety boundaries",
    roleAr: "تقييم الأنظمة الصناعية وبروتوكولات SCADA",
  },
  {
    id: "wireless_operator",
    name: "Wireless Operator",
    nameAr: "الأمن اللاسلكي",
    category: "specialist",
    avatar: "cloud",
    role: "Wi-Fi, BLE & RF assessment within RoE",
    roleAr: "فحص الشبكات اللاسلكية والبلوتوث ضمن النطاق",
  },
  {
    id: "autohunt",
    name: "AutoHunt",
    nameAr: "الصيد التلقائي (AutoHunt)",
    category: "offensive",
    avatar: "cat",
    role: "Continuous autonomous vulnerability hunting loop",
    roleAr: "دورة بحث واكتشاف تلقائي مستمر للثغرات",
  },
  {
    id: "phisher",
    name: "Social Simulation",
    nameAr: "محاكاة التصيد المصرح",
    category: "specialist",
    avatar: "ghost",
    role: "Authorized phishing readiness & awareness simulation",
    roleAr: "محاكاة جاهزية التصيد المصرح بها",
  },
  {
    id: "scanner",
    name: "Plugin Scanner",
    nameAr: "الماسح السريع (Scanner)",
    category: "plugin",
    avatar: "magnifier",
    role: "Fast automated exposure & service triage",
    roleAr: "مسح سريع للخدمات المكشوفة ونقاط الدخول",
  },
  {
    id: "detector",
    name: "Plugin Detector",
    nameAr: "كاشف التهديدات (Detector)",
    category: "defensive",
    avatar: "camera",
    role: "Blue Team detection rule validation & anomaly triage",
    roleAr: "التحقق من قواعد الكشف وتحليل الشذوذ للفريق الأزرق",
  },
  {
    id: "patcher",
    name: "Plugin Patcher",
    nameAr: "المُعالج الأمني (Patcher)",
    category: "defensive",
    avatar: "book",
    role: "Targeted remediation patches & regression verification",
    roleAr: "إعداد تصحيحات أمنية دقيقة والتحقق منها",
  },
  {
    id: "vulnresearch",
    name: "Vuln Research",
    nameAr: "أبحاث الثغرات العميقة",
    category: "plugin",
    avatar: "brain",
    role: "Deep source-assisted & root-cause vulnerability research",
    roleAr: "بحث عميق في الكود المصدري وجذور الثغرات",
  },
];

const DEFAULT_PLAN_DOC_TEMPLATES: ReadonlyArray<{
  id: string;
  title: string;
  titleAr: string;
  filename: string;
  content: (target: string, scope: string) => string;
}> = [
  {
    id: "roe",
    title: "Rules of Engagement (RoE)",
    titleAr: "قواعد الاشتباك (RoE)",
    filename: "01-roe.md",
    content: (target, scope) =>
      `# قواعد الاشتباك - Rules of Engagement\n\n- **الهدف المصرح به:** ${target}\n- **النطاق المسموح:** ${scope}\n- **القيود:** يُمنع اختبار أي أصل خارج النطاق المصرح به أو تنفيذ هجمات حجب الخدمة (DoS).\n- **حالة التفويض:** بانتظار تأكيد المشغل قبل التنفيذ الفعلي.\n`,
  },
  {
    id: "recon-scope",
    title: "Reconnaissance Scope",
    titleAr: "نطاق الاستطلاع والأصول",
    filename: "02-recon-scope.md",
    content: (target) =>
      `# نطاق الاستطلاع\n\nالأصل الأساسي: \`${target}\`\n\n- حصر النطاقات الفرعية ونقاط API\n- تحديد البصمة التقنية والمصادقة\n`,
  },
  {
    id: "threat-model",
    title: "Threat Model",
    titleAr: "نموذج التهديدات",
    filename: "03-threat-model.md",
    content: (target) =>
      `# نموذج التهديدات - ${target}\n\n- نقاط الدخول عالية الخطورة (المصادقة، الصلاحيات، معالجة البيانات، الدفع)\n- مسارات التصعيد المحتملة\n`,
  },
  {
    id: "attack-surface",
    title: "Attack Surface Map",
    titleAr: "خريطة سطح الهجوم",
    filename: "04-attack-surface.md",
    content: () =>
      `# خريطة سطح الهجوم\n\n| المسار | البروتوكول | المصادقة | ملاحظات |\n| --- | --- | --- | --- |\n`,
  },
  {
    id: "opplan-doc",
    title: "Operational Plan (OPPLAN)",
    titleAr: "خطة العمليات التفصيلية (OPPLAN)",
    filename: "05-opplan.md",
    content: () =>
      `# خطة العمليات\n\n1. OBJ-001: الاستطلاع وحصر سطح الهجوم\n2. OBJ-002: التحقق من نقاط المصادقة وواجهات API\n3. OBJ-003: اختبار صلاحيات الوصول بين المستأجرين\n4. OBJ-004: التحقق من النتائج وإصدار التقارير\n`,
  },
  {
    id: "blue-telemetry",
    title: "Blue Cell Telemetry Plan",
    titleAr: "خطة رصد الفريق الأزرق",
    filename: "06-blue-telemetry.md",
    content: () =>
      `# رصد الفريق الأزرق\n\n- مصادر السجلات النشطة ومقاييس الاستشعار\n- مؤشرات الاكتشاف وقواعد التنبيه\n`,
  },
  {
    id: "reporting-plan",
    title: "Reporting & Remediation Guide",
    titleAr: "دليل التقارير والمعالجة",
    filename: "07-reporting-plan.md",
    content: () =>
      `# خطة التقارير\n\n- الملخص التنفيذي لصناع القرار\n- التقرير التقني مع إثبات المفهوم والتحكم السلبي\n- تصدير SARIF 2.1.0\n`,
  },
];

function nowIso(): string {
  return new Date().toISOString();
}

function findVendorDecepticonRoot(): string | null {
  const candidates = [
    process.env.OKAAB_DECEPTICON_ROOT,
    NodePath.resolve(process.cwd(), "vendor", "decepticon"),
    NodePath.resolve(process.cwd(), "..", "..", "vendor", "decepticon"),
    "/run/media/okaab/Storage/Okaab Code/vendor/decepticon",
    "/home/okaab/.local/opt/t3code-src/vendor/decepticon",
  ].filter((v): v is string => Boolean(v && v.trim().length > 0));

  for (const candidate of candidates) {
    if (NodeFS.existsSync(NodePath.join(candidate, "packages", "decepticon"))) {
      return candidate;
    }
  }
  return null;
}

function resolvePromptPath(vendorRoot: string | null, specialistId: string): string | null {
  if (!vendorRoot) return null;
  const standard = NodePath.join(
    vendorRoot,
    "packages",
    "decepticon",
    "decepticon",
    "agents",
    "prompts",
    "standard",
    `${specialistId}.md`,
  );
  if (NodeFS.existsSync(standard)) return standard;
  const plugin = NodePath.join(
    vendorRoot,
    "packages",
    "decepticon",
    "decepticon",
    "agents",
    "prompts",
    "plugins",
    `${specialistId}.md`,
  );
  if (NodeFS.existsSync(plugin)) return plugin;
  return null;
}

export function listDecepticonSpecialists(): ReadonlyArray<DecepticonSpecialistInfo> {
  const vendorRoot = findVendorDecepticonRoot();
  return SPECIALIST_CATALOG.map((item) => ({
    ...item,
    promptPath: resolvePromptPath(vendorRoot, item.id),
  }));
}

export async function readDecepticonSpecialistPrompt(
  specialistId: string,
): Promise<{ readonly specialist: DecepticonSpecialistInfo; readonly prompt: string } | null> {
  const info = listDecepticonSpecialists().find((s) => s.id === specialistId);
  if (!info) return null;
  if (info.promptPath) {
    try {
      const prompt = await NodeFSP.readFile(info.promptPath, "utf8");
      return { specialist: info, prompt };
    } catch {
      // Fall through to structured fallback prompt.
    }
  }
  return {
    specialist: info,
    prompt: `# ${info.name} (${info.nameAr})\n\nRole: ${info.role}\n\nOperate strictly within the authorized Rules of Engagement (RoE), verify every finding with a negative control, log actions to OPPLAN and findings via the Decepticon MCP tools, and provide concise Arabic/English operator summaries.`,
  };
}

function createDefaultStore(baseDir: string): DecepticonStoreFile {
  const ts = nowIso();
  const demoId = "eng-okaab-ready";
  const workspacePath = NodePath.join(baseDir, "okaab", "decepticon", "workspaces", demoId);
  const target = "https://target.local (authorized-lab)";
  const scope = ["target.local", "127.0.0.1"];
  const demoEngagement: DecepticonEngagement = {
    id: demoId,
    name: "مختبر عُقاب الأمني",
    target,
    scope,
    outOfScope: ["production-external"],
    roe: "اختبار أمني مصرح به داخل البيئة المحلية فقط. جميع الأوامر والنتائج تُوثّق تلقائياً مع التحكم السلبي.",
    activeMode: "red",
    status: "planning",
    createdAt: ts,
    updatedAt: ts,
    workspacePath,
    planDocs: DEFAULT_PLAN_DOC_TEMPLATES.map((tpl) => ({
      id: tpl.id,
      title: tpl.title,
      titleAr: tpl.titleAr,
      filename: tpl.filename,
      content: tpl.content(target, scope.join(", ")),
      updatedAt: ts,
    })),
    objectives: [
      {
        id: "obj-001",
        code: "OBJ-001",
        title: "الاستطلاع وحصر سطح الهجوم ونقاط API",
        phase: "Recon",
        status: "done",
        specialist: "recon",
        dependsOn: [],
        notes: "جاهز للبدء - يمكنك تعديل الهدف أو إنشاء عملية جديدة من القائمة.",
        updatedAt: ts,
      },
      {
        id: "obj-002",
        code: "OBJ-002",
        title: "اختبار المصادقة وحقن المدخلات في نقاط الدخول",
        phase: "Initial Access",
        status: "in_progress",
        specialist: "exploit",
        dependsOn: ["obj-001"],
        notes:
          "متصل بمحرك Decepticon MCP لكافة المزودين (Antigravity / Claude / Codex / OpenCode).",
        updatedAt: ts,
      },
      {
        id: "obj-003",
        code: "OBJ-003",
        title: "تحليل صلاحيات الوصول والحركة الجانبية",
        phase: "Post-Exploit",
        status: "pending",
        specialist: "postexploit",
        dependsOn: ["obj-002"],
        notes: "بانتظار إكمال المرحلة السابقة.",
        updatedAt: ts,
      },
      {
        id: "obj-004",
        code: "OBJ-004",
        title: "التحقق المستقل وإصدار الملخص التنفيذي وتقرير SARIF",
        phase: "Reporting",
        status: "pending",
        specialist: "finding_reporter",
        dependsOn: ["obj-003"],
        notes: "يُنشئ التقارير العربية والتقنية تلقائياً من النتائج المثبتة.",
        updatedAt: ts,
      },
    ],
    specialistRuns: [
      {
        id: "run-seed-recon",
        specialistId: "recon",
        specialistName: "Recon",
        specialistNameAr: "الاستطلاع",
        avatar: "magnifier",
        title: "حصر سطح الهجوم وتجهيز بيئة الفحص",
        summary: "اكتمل تهيئة مساحة العمل وجاهز لتلقي أوامر الوكلاء عبر أي مزود.",
        detail:
          "يمكن لأي مزود (Antigravity / Claude / Codex / Gemini / Copilot) استدعاء أدوات decepticon_* مباشرة.",
        status: "done",
        startedAt: ts,
        finishedAt: ts,
        durationSec: 12,
      },
    ],
    timeline: [
      {
        id: "tl-seed-1",
        timestamp: ts,
        kind: "narrative",
        mode: "red",
        title: "بيئة Decepticon Red & Blue جاهزة للعمل",
        body: "تم دمج محرك Decepticon بالكامل داخل Okaab Code. أنشئ عملية اختبار مصرح بها، أو شغّل الأوامر مباشرة من الطرفية، أو اطلب من أي وكيل ذكاء اصطناعي قيادة العملية عبر أدوات MCP المدمجة.",
      },
    ],
    terminalHistory: [],
    findings: [],
  };

  return {
    version: 1,
    activeEngagementId: demoId,
    engagements: [demoEngagement],
    blue: {
      sources: [
        {
          id: "src-local-http",
          name: "Okaab Local Telemetry Sensor",
          kind: "http-ingress",
          eventsDelivered: 0,
          lastSeenAt: ts,
          status: "active",
        },
        {
          id: "src-host-audit",
          name: "Workspace Command Audit",
          kind: "audit-log",
          eventsDelivered: 0,
          lastSeenAt: ts,
          status: "active",
        },
      ],
      events: [],
      incidents: [],
      notifications: [
        {
          seq: 1,
          timestamp: ts,
          level: "info",
          title: "جاهزية خلية الدفاع (Blue Cell)",
          message:
            "مستشعر الرصد المحلي نشط. يمكنك ربط Decepticon Blue Sensor/Monitor أو حقن السجلات والأحداث للتحليل الفوري.",
        },
      ],
    },
  };
}

function storePathFor(baseDir: string): string {
  return NodePath.join(baseDir, "okaab", "decepticon", "state.json");
}

const storeLocks = new Map<string, Promise<unknown>>();

async function withStoreLock<T>(baseDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = storeLocks.get(baseDir) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  storeLocks.set(
    baseDir,
    next.catch(() => {}),
  );
  return next;
}

async function readStore(baseDir: string): Promise<DecepticonStoreFile> {
  const path = storePathFor(baseDir);
  try {
    const raw = await NodeFSP.readFile(path, "utf8");
    const parsed = JSON.parse(raw) as DecepticonStoreFile;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.engagements)) {
      return parsed;
    }
  } catch {
    // Initialize fresh store.
  }
  const initial = createDefaultStore(baseDir);
  await writeStore(baseDir, initial);
  return initial;
}

async function writeStore(baseDir: string, store: DecepticonStoreFile): Promise<void> {
  const path = storePathFor(baseDir);
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await NodeFSP.writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  await NodeFSP.rename(tmp, path);
}

async function probeHttpJson(url: string, timeoutMs = 1500): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function getDecepticonRuntimeStatus(baseDir: string) {
  const vendorRoot = findVendorDecepticonRoot();
  const langgraphUrl = process.env.DECEPTICON_LANGGRAPH_URL?.trim() || "http://127.0.0.1:2024";
  const blueSensorUrl = process.env.DECEPTICON_BLUE_SENSOR_URL?.trim() || "http://127.0.0.1:8088";
  const blueMonitorUrl = process.env.DECEPTICON_BLUE_MONITOR_URL?.trim() || "http://127.0.0.1:8089";

  const [langgraphOk, blueSensor, blueMonitor] = await Promise.all([
    probeHttpJson(`${langgraphUrl}/ok`),
    probeHttpJson(`${blueSensorUrl}/metrics`),
    probeHttpJson(`${blueMonitorUrl}/metrics`),
  ]);

  let dockerAvailable = false;
  try {
    const check = NodeChildProcess.spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      timeout: 1500,
      encoding: "utf8",
    });
    dockerAvailable = check.status === 0;
  } catch {
    dockerAvailable = false;
  }

  const store = await readStore(baseDir);
  return {
    localEngineReady: true,
    vendorRoot,
    dockerAvailable,
    langgraphUrl,
    langgraphConnected: langgraphOk !== null,
    blueSensorUrl,
    blueSensorConnected: blueSensor !== null,
    blueMonitorUrl,
    blueMonitorConnected: blueMonitor !== null,
    engagementCount: store.engagements.length,
    specialistCount: SPECIALIST_CATALOG.length,
    activeEngagementId: store.activeEngagementId,
  };
}

export async function getDecepticonOverview(baseDir: string) {
  const store = await readStore(baseDir);
  const status = await getDecepticonRuntimeStatus(baseDir);
  return {
    status,
    activeEngagementId: store.activeEngagementId,
    engagements: store.engagements,
    specialists: listDecepticonSpecialists(),
    blue: store.blue,
  };
}

export async function createDecepticonEngagement(
  baseDir: string,
  input: {
    readonly name: string;
    readonly target: string;
    readonly scope?: ReadonlyArray<string>;
    readonly outOfScope?: ReadonlyArray<string>;
    readonly roe?: string;
    readonly mode?: DecepticonMode;
  },
): Promise<DecepticonEngagement> {
  return withStoreLock(baseDir, async () => {
    const store = await readStore(baseDir);
    const ts = nowIso();
    const id = `eng-${NodeCrypto.randomBytes(4).toString("hex")}`;
    const workspacePath = NodePath.join(baseDir, "okaab", "decepticon", "workspaces", id);
    await NodeFSP.mkdir(workspacePath, { recursive: true });
    const scope = input.scope && input.scope.length > 0 ? [...input.scope] : [input.target];
    const outOfScope = input.outOfScope ? [...input.outOfScope] : [];
    const engagement: DecepticonEngagement = {
      id,
      name: input.name.trim() || `عملية ${input.target}`,
      target: input.target.trim(),
      scope,
      outOfScope,
      roe:
        input.roe?.trim() ||
        `اختبار أمني مصرح به على ${input.target.trim()} ضمن النطاق المحدد فقط.`,
      activeMode: input.mode ?? "plan",
      status: "active",
      createdAt: ts,
      updatedAt: ts,
      workspacePath,
      planDocs: DEFAULT_PLAN_DOC_TEMPLATES.map((tpl) => ({
        id: tpl.id,
        title: tpl.title,
        titleAr: tpl.titleAr,
        filename: tpl.filename,
        content: tpl.content(input.target.trim(), scope.join(", ")),
        updatedAt: ts,
      })),
      objectives: [
        {
          id: "obj-001",
          code: "OBJ-001",
          title: `الاستطلاع الأولي وحصر الأصول على ${input.target.trim()}`,
          phase: "Recon",
          status: "in_progress",
          specialist: "recon",
          dependsOn: [],
          notes: "جمع البصمة التقنية وتحديد نقاط الدخول المصرح بها.",
          updatedAt: ts,
        },
        {
          id: "obj-002",
          code: "OBJ-002",
          title: "تحليل نموذج التهديدات واختبار الثغرات الحرجة",
          phase: "Exploit",
          status: "pending",
          specialist: "exploit",
          dependsOn: ["obj-001"],
          notes: "",
          updatedAt: ts,
        },
        {
          id: "obj-003",
          code: "OBJ-003",
          title: "تقييم الأثر وما بعد الاستغلال",
          phase: "Post-Exploit",
          status: "pending",
          specialist: "postexploit",
          dependsOn: ["obj-002"],
          notes: "",
          updatedAt: ts,
        },
        {
          id: "obj-004",
          code: "OBJ-004",
          title: "التحقق من النتائج وإصدار التقرير التنفيذي والتقني",
          phase: "Reporting",
          status: "pending",
          specialist: "finding_reporter",
          dependsOn: ["obj-003"],
          notes: "",
          updatedAt: ts,
        },
      ],
      specialistRuns: [],
      timeline: [
        {
          id: `tl-${NodeCrypto.randomBytes(4).toString("hex")}`,
          timestamp: ts,
          kind: "plan_update",
          mode: input.mode ?? "plan",
          title: `تم إنشاء عملية جديدة: ${input.name.trim() || input.target.trim()}`,
          body: `الهدف: ${input.target.trim()} - النطاق: ${scope.join(", ")}`,
        },
      ],
      terminalHistory: [],
      findings: [],
    };

    const next: DecepticonStoreFile = {
      ...store,
      activeEngagementId: id,
      engagements: [engagement, ...store.engagements],
    };
    await writeStore(baseDir, next);
    return engagement;
  });
}

async function mutateEngagement(
  baseDir: string,
  engagementId: string,
  updater: (eng: DecepticonEngagement) => DecepticonEngagement,
): Promise<DecepticonEngagement | null> {
  return withStoreLock(baseDir, async () => {
    const store = await readStore(baseDir);
    const idx = store.engagements.findIndex((e) => e.id === engagementId);
    if (idx === -1) return null;
    const updated = {
      ...updater(store.engagements[idx]!),
      updatedAt: nowIso(),
    };
    const nextEngagements = [...store.engagements];
    nextEngagements[idx] = updated;
    await writeStore(baseDir, { ...store, engagements: nextEngagements });
    return updated;
  });
}

export async function selectActiveEngagement(
  baseDir: string,
  engagementId: string,
): Promise<DecepticonEngagement | null> {
  return withStoreLock(baseDir, async () => {
    const store = await readStore(baseDir);
    const found = store.engagements.find((e) => e.id === engagementId) ?? null;
    if (!found) return null;
    await writeStore(baseDir, { ...store, activeEngagementId: engagementId });
    return found;
  });
}

export async function updatePlanDocument(
  baseDir: string,
  engagementId: string,
  docId: string,
  content: string,
): Promise<DecepticonEngagement | null> {
  return mutateEngagement(baseDir, engagementId, (eng) => {
    const ts = nowIso();
    const exists = eng.planDocs.some((d) => d.id === docId);
    const planDocs = exists
      ? eng.planDocs.map((d) => (d.id === docId ? { ...d, content, updatedAt: ts } : d))
      : [
          ...eng.planDocs,
          {
            id: docId,
            title: docId,
            titleAr: docId,
            filename: `${docId}.md`,
            content,
            updatedAt: ts,
          },
        ];
    return {
      ...eng,
      roe: docId === "roe" ? content : eng.roe,
      planDocs,
      timeline: [
        ...eng.timeline,
        {
          id: `tl-${NodeCrypto.randomBytes(4).toString("hex")}`,
          timestamp: ts,
          kind: "plan_update",
          mode: "plan",
          title: `تحديث وثيقة التخطيط: ${docId}`,
          body: content.slice(0, 220),
        },
      ],
    };
  });
}

export async function upsertObjective(
  baseDir: string,
  engagementId: string,
  objective: {
    readonly id?: string;
    readonly code: string;
    readonly title: string;
    readonly phase: string;
    readonly status: ObjectiveStatus;
    readonly specialist?: string;
    readonly dependsOn?: ReadonlyArray<string>;
    readonly notes?: string;
  },
): Promise<DecepticonEngagement | null> {
  return mutateEngagement(baseDir, engagementId, (eng) => {
    const ts = nowIso();
    const targetId =
      objective.id?.trim() || objective.code.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    const nextObj: DecepticonObjective = {
      id: targetId,
      code: objective.code.trim(),
      title: objective.title.trim(),
      phase: objective.phase.trim() || "Operations",
      status: objective.status,
      ...(objective.specialist ? { specialist: objective.specialist } : {}),
      dependsOn: objective.dependsOn ? [...objective.dependsOn] : [],
      notes: objective.notes ?? "",
      updatedAt: ts,
    };
    const exists = eng.objectives.some((o) => o.id === targetId || o.code === nextObj.code);
    const objectives = exists
      ? eng.objectives.map((o) => (o.id === targetId || o.code === nextObj.code ? nextObj : o))
      : [...eng.objectives, nextObj];
    return {
      ...eng,
      objectives,
      timeline: [
        ...eng.timeline,
        {
          id: `tl-${NodeCrypto.randomBytes(4).toString("hex")}`,
          timestamp: ts,
          kind: "plan_update",
          mode: "red",
          title: `تحديث هدف OPPLAN: ${nextObj.code} (${nextObj.status})`,
          body: nextObj.title,
        },
      ],
    };
  });
}

export async function recordSpecialistRun(
  baseDir: string,
  engagementId: string,
  input: {
    readonly id?: string;
    readonly specialistId: string;
    readonly title: string;
    readonly summary: string;
    readonly detail?: string;
    readonly status: SpecialistRunStatus;
    readonly durationSec?: number;
    readonly linkedThreadId?: string;
  },
): Promise<DecepticonEngagement | null> {
  const catalog = SPECIALIST_CATALOG.find((s) => s.id === input.specialistId);
  return mutateEngagement(baseDir, engagementId, (eng) => {
    const ts = nowIso();
    const runId = input.id?.trim() || `run-${NodeCrypto.randomBytes(4).toString("hex")}`;
    const existing = eng.specialistRuns.find((r) => r.id === runId);
    const nextRun: DecepticonSpecialistRun = {
      id: runId,
      specialistId: input.specialistId,
      specialistName: catalog?.name ?? input.specialistId,
      specialistNameAr: catalog?.nameAr ?? input.specialistId,
      avatar: catalog?.avatar ?? "ghost",
      title: input.title.trim(),
      summary: input.summary.trim(),
      detail: (input.detail ?? existing?.detail ?? "").trim(),
      status: input.status,
      startedAt: existing?.startedAt ?? ts,
      ...(input.status === "done" || input.status === "failed" ? { finishedAt: ts } : {}),
      ...(input.durationSec !== undefined ? { durationSec: input.durationSec } : {}),
      ...(input.linkedThreadId ? { linkedThreadId: input.linkedThreadId } : {}),
    };
    const specialistRuns = existing
      ? eng.specialistRuns.map((r) => (r.id === runId ? nextRun : r))
      : [nextRun, ...eng.specialistRuns];
    return {
      ...eng,
      specialistRuns,
      timeline: [
        ...eng.timeline,
        {
          id: `tl-${NodeCrypto.randomBytes(4).toString("hex")}`,
          timestamp: ts,
          kind: "specialist",
          mode: "red",
          title: `${nextRun.specialistNameAr}: ${nextRun.title}`,
          body: nextRun.summary || nextRun.detail,
          meta: {
            specialistId: nextRun.specialistId,
            status: nextRun.status,
            runId: nextRun.id,
          },
        },
      ],
    };
  });
}

export async function appendOperatorMessage(
  baseDir: string,
  engagementId: string,
  input: {
    readonly mode: DecepticonMode;
    readonly message: string;
    readonly kind?: DecepticonTimelineEntry["kind"];
  },
): Promise<DecepticonEngagement | null> {
  return mutateEngagement(baseDir, engagementId, (eng) => {
    const ts = nowIso();
    return {
      ...eng,
      activeMode: input.mode,
      timeline: [
        ...eng.timeline,
        {
          id: `tl-${NodeCrypto.randomBytes(4).toString("hex")}`,
          timestamp: ts,
          kind: input.kind ?? "operator",
          mode: input.mode,
          title: input.kind === "narrative" ? "تحديث المنسق" : "توجيه المشغل",
          body: input.message.trim(),
        },
      ],
    };
  });
}

export async function executeDecepticonTerminalCommand(
  baseDir: string,
  engagementId: string,
  command: string,
  timeoutMs = 30_000,
): Promise<{
  readonly entry: DecepticonTerminalEntry;
  readonly engagement: DecepticonEngagement;
} | null> {
  const store = await readStore(baseDir);
  const targetEng = store.engagements.find((e) => e.id === engagementId);
  if (!targetEng) return null;

  await NodeFSP.mkdir(targetEng.workspacePath, { recursive: true });
  const started = Date.now();
  const boundedTimeout = Math.max(1000, Math.min(timeoutMs, 120_000));

  const execResult = await new Promise<{ stdout: string; stderr: string; exitCode: number }>(
    (resolve) => {
      const child = NodeChildProcess.spawn("bash", ["-lc", command], {
        cwd: targetEng.workspacePath,
        env: { ...process.env, OKAAB_ENGAGEMENT_ID: engagementId },
      });
      let stdout = "";
      let stderr = "";
      const MAX_BYTES = 64 * 1024;
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
      }, boundedTimeout);

      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_BYTES) stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_BYTES) stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ stdout, stderr: `${stderr}\n${err.message}`.trim(), exitCode: 127 });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          stdout: stdout.slice(0, MAX_BYTES),
          stderr: stderr.slice(0, MAX_BYTES),
          exitCode: code ?? 1,
        });
      });
    },
  );

  const entry: DecepticonTerminalEntry = {
    id: `term-${NodeCrypto.randomBytes(4).toString("hex")}`,
    timestamp: nowIso(),
    command,
    cwd: targetEng.workspacePath,
    stdout: execResult.stdout,
    stderr: execResult.stderr,
    exitCode: execResult.exitCode,
    durationMs: Date.now() - started,
  };

  const engagement = await mutateEngagement(baseDir, engagementId, (eng) => ({
    ...eng,
    terminalHistory: [...eng.terminalHistory.slice(-79), entry],
    timeline: [
      ...eng.timeline,
      {
        id: `tl-${NodeCrypto.randomBytes(4).toString("hex")}`,
        timestamp: entry.timestamp,
        kind: "terminal",
        mode: eng.activeMode,
        title: `$ ${command}`,
        body: (entry.stdout || entry.stderr || `(exit ${entry.exitCode})`).slice(0, 600),
        meta: { exitCode: entry.exitCode, durationMs: entry.durationMs },
      },
    ],
  }));

  if (!engagement) return null;

  // Mirror command execution into Blue Team local audit telemetry as well.
  await ingestBlueEvent(baseDir, {
    source: "src-host-audit",
    severity: entry.exitCode === 0 ? "info" : "low",
    summary: `Terminal exec (${engagement.name}): ${command.slice(0, 120)}`,
    raw: (entry.stdout || entry.stderr).slice(0, 1000),
  });

  return { entry, engagement };
}

export async function addDecepticonFinding(
  baseDir: string,
  engagementId: string,
  input: {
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
    readonly verified?: boolean;
  },
): Promise<{
  readonly finding: DecepticonFinding;
  readonly engagement: DecepticonEngagement;
} | null> {
  const ts = nowIso();
  const finding: DecepticonFinding = {
    id: `FND-${NodeCrypto.randomBytes(3).toString("hex").toUpperCase()}`,
    title: input.title.trim(),
    severity: input.severity,
    ...(input.cvss !== undefined ? { cvss: input.cvss } : {}),
    target: input.target.trim(),
    ...(input.cwe ? { cwe: input.cwe.trim() } : {}),
    ...(input.mitre ? { mitre: input.mitre.trim() } : {}),
    summary: input.summary.trim(),
    proof: input.proof.trim(),
    ...(input.negativeControl ? { negativeControl: input.negativeControl.trim() } : {}),
    remediation: input.remediation.trim(),
    verified: input.verified ?? true,
    createdAt: ts,
  };
  const engagement = await mutateEngagement(baseDir, engagementId, (eng) => ({
    ...eng,
    findings: [finding, ...eng.findings],
    timeline: [
      ...eng.timeline,
      {
        id: `tl-${NodeCrypto.randomBytes(4).toString("hex")}`,
        timestamp: ts,
        kind: "finding",
        mode: "red",
        title: `ثغرة مكتشفة [${finding.severity.toUpperCase()}]: ${finding.title}`,
        body: finding.summary,
        meta: { findingId: finding.id, severity: finding.severity },
      },
    ],
  }));
  if (!engagement) return null;
  return { finding, engagement };
}

export function buildDecepticonReports(engagement: DecepticonEngagement) {
  const counts: Record<FindingSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const f of engagement.findings) {
    counts[f.severity] += 1;
  }

  const executiveSummary = [
    `# الملخص التنفيذي - ${engagement.name}`,
    ``,
    `- **الهدف:** ${engagement.target}`,
    `- **النطاق:** ${engagement.scope.join(", ")}`,
    `- **إجمالي النتائج:** ${engagement.findings.length} (حرج: ${counts.critical} | عالي: ${counts.high} | متوسط: ${counts.medium} | منخفض: ${counts.low} | معلوماتي: ${counts.info})`,
    `- **تقدم خطة العمليات (OPPLAN):** ${engagement.objectives.filter((o) => o.status === "done").length} / ${engagement.objectives.length} أهداف مكتملة`,
    ``,
    `## أهم المخاطر والتوصيات`,
    ...(engagement.findings.length === 0
      ? ["لا توجد ثغرات مسجلة بعد في هذه العملية."]
      : engagement.findings.map(
          (f, i) =>
            `${i + 1}. **[${f.severity.toUpperCase()}] ${f.title}** (${f.target}) - ${f.summary}`,
        )),
  ].join("\n");

  const technicalReport = [
    `# التقرير التقني المفصل - ${engagement.name}`,
    ``,
    `## قواعد الاشتباك (RoE)`,
    engagement.roe,
    ``,
    `## الأهداف التنفيذية (OPPLAN)`,
    ...engagement.objectives.map(
      (o) =>
        `- **${o.code}** [${o.status}] - ${o.title} (${o.phase})${o.notes ? `: ${o.notes}` : ""}`,
    ),
    ``,
    `## تفاصيل النتائج المثبتة`,
    ...(engagement.findings.length === 0
      ? ["لم يتم تسجيل نتائج تقنية بعد."]
      : engagement.findings.flatMap((f) => [
          `### ${f.id}: ${f.title}`,
          `- **الخطورة:** ${f.severity.toUpperCase()}${f.cvss !== undefined ? ` (CVSS ${f.cvss})` : ""}`,
          `- **الهدف:** ${f.target}`,
          ...(f.cwe ? [`- **CWE:** ${f.cwe}`] : []),
          ...(f.mitre ? [`- **MITRE ATT&CK:** ${f.mitre}`] : []),
          `- **الملخص:** ${f.summary}`,
          `- **إثبات المفهوم (PoC):**\n\`\`\`\n${f.proof}\n\`\`\``,
          ...(f.negativeControl
            ? [`- **التحكم السلبي (Negative Control):** ${f.negativeControl}`]
            : []),
          `- **التوصية والمعالجة:** ${f.remediation}`,
          ``,
        ])),
  ].join("\n");

  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Okaab Code / Decepticon",
            version: "2.2.2",
            rules: engagement.findings.map((f) => ({
              id: f.id,
              name: f.title,
              shortDescription: { text: f.title },
              fullDescription: { text: f.summary },
              properties: { severity: f.severity, cwe: f.cwe ?? null, mitre: f.mitre ?? null },
            })),
          },
        },
        results: engagement.findings.map((f) => ({
          ruleId: f.id,
          level:
            f.severity === "critical" || f.severity === "high"
              ? "error"
              : f.severity === "medium"
                ? "warning"
                : "note",
          message: { text: `${f.summary}\n\nPoC:\n${f.proof}\n\nRemediation:\n${f.remediation}` },
          locations: [{ physicalLocation: { artifactLocation: { uri: f.target } } }],
        })),
      },
    ],
  };

  return { counts, executiveSummary, technicalReport, sarif };
}

export async function ingestBlueEvent(
  baseDir: string,
  input: {
    readonly source: string;
    readonly method?: string;
    readonly path?: string;
    readonly statusCode?: number;
    readonly requestId?: string;
    readonly traceId?: string;
    readonly severity?: FindingSeverity;
    readonly summary: string;
    readonly raw?: string;
  },
): Promise<DecepticonBlueEvent> {
  return withStoreLock(baseDir, async () => {
    const store = await readStore(baseDir);
    const ts = nowIso();
    const seq = (store.blue.events.at(-1)?.seq ?? 0) + 1;
    const event: DecepticonBlueEvent = {
      seq,
      timestamp: ts,
      source: input.source.trim() || "src-local-http",
      ...(input.method ? { method: input.method } : {}),
      ...(input.path ? { path: input.path } : {}),
      ...(input.statusCode !== undefined ? { statusCode: input.statusCode } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.traceId ? { traceId: input.traceId } : {}),
      severity: input.severity ?? "info",
      summary: input.summary.trim(),
      ...(input.raw ? { raw: input.raw.slice(0, 4096) } : {}),
    };

    const existingSrc = store.blue.sources.find(
      (s) => s.id === event.source || s.name === event.source,
    );
    const sources: DecepticonBlueSource[] = existingSrc
      ? store.blue.sources.map((s) =>
          s.id === existingSrc.id
            ? { ...s, eventsDelivered: s.eventsDelivered + 1, lastSeenAt: ts, status: "active" }
            : s,
        )
      : [
          ...store.blue.sources,
          {
            id: event.source,
            name: event.source,
            kind: "ingested",
            eventsDelivered: 1,
            lastSeenAt: ts,
            status: "active",
          },
        ];

    const notifications =
      event.severity === "critical" || event.severity === "high"
        ? [
            ...store.blue.notifications.slice(-49),
            {
              seq: (store.blue.notifications.at(-1)?.seq ?? 0) + 1,
              timestamp: ts,
              level: "critical" as const,
              title: `تنبيه دفاعي (${event.source})`,
              message: event.summary,
            },
          ]
        : store.blue.notifications;

    await writeStore(baseDir, {
      ...store,
      blue: {
        ...store.blue,
        sources,
        events: [...store.blue.events.slice(-249), event],
        notifications,
      },
    });
    return event;
  });
}

export async function createBlueIncident(
  baseDir: string,
  input: {
    readonly title: string;
    readonly severity: FindingSeverity;
    readonly source: string;
    readonly summary: string;
    readonly recommendation: string;
  },
): Promise<DecepticonBlueIncident> {
  return withStoreLock(baseDir, async () => {
    const store = await readStore(baseDir);
    const ts = nowIso();
    const incident: DecepticonBlueIncident = {
      id: `INC-${NodeCrypto.randomBytes(3).toString("hex").toUpperCase()}`,
      title: input.title.trim(),
      severity: input.severity,
      status: "open",
      source: input.source.trim() || "blue-monitor",
      summary: input.summary.trim(),
      recommendation: input.recommendation.trim(),
      createdAt: ts,
      updatedAt: ts,
    };
    const notification: DecepticonBlueNotification = {
      seq: (store.blue.notifications.at(-1)?.seq ?? 0) + 1,
      timestamp: ts,
      level: input.severity === "critical" || input.severity === "high" ? "critical" : "warning",
      title: `حادث جديد ${incident.id}: ${incident.title}`,
      message: incident.summary,
    };
    await writeStore(baseDir, {
      ...store,
      blue: {
        ...store.blue,
        incidents: [incident, ...store.blue.incidents],
        notifications: [...store.blue.notifications.slice(-49), notification],
      },
    });
    return incident;
  });
}

export async function updateBlueIncidentStatus(
  baseDir: string,
  incidentId: string,
  status: DecepticonBlueIncident["status"],
): Promise<DecepticonBlueIncident | null> {
  return withStoreLock(baseDir, async () => {
    const store = await readStore(baseDir);
    const found = store.blue.incidents.find((i) => i.id === incidentId);
    if (!found) return null;
    const updated: DecepticonBlueIncident = { ...found, status, updatedAt: nowIso() };
    await writeStore(baseDir, {
      ...store,
      blue: {
        ...store.blue,
        incidents: store.blue.incidents.map((i) => (i.id === incidentId ? updated : i)),
      },
    });
    return updated;
  });
}

export async function searchBlueEvents(
  baseDir: string,
  query: { readonly field?: string; readonly value?: string; readonly limit?: number },
) {
  const store = await readStore(baseDir);
  const limit = Math.max(1, Math.min(query.limit ?? 50, 100));
  const needle = (query.value ?? "").trim().toLowerCase();
  const field = query.field?.trim();
  const matches = store.blue.events.filter((ev) => {
    if (!needle) return true;
    if (field === "request_id") return (ev.requestId ?? "").toLowerCase().includes(needle);
    if (field === "trace_id") return (ev.traceId ?? "").toLowerCase().includes(needle);
    if (field === "source") return ev.source.toLowerCase().includes(needle);
    return (
      ev.summary.toLowerCase().includes(needle) ||
      ev.source.toLowerCase().includes(needle) ||
      (ev.path ?? "").toLowerCase().includes(needle) ||
      (ev.raw ?? "").toLowerCase().includes(needle)
    );
  });
  return {
    total: matches.length,
    events: matches.slice(-limit).reverse(),
  };
}
