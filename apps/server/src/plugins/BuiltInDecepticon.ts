// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Plain async installer outside any Effect runtime: writes the bundled Decepticon Red/Blue plugin files and stamps the app MCP store record.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  loadAppMcpStore,
  saveAppMcpStore,
  type T3AppMcpServerRecord,
} from "@t3tools/shared/appMcpServers";

export const BUILT_IN_DECEPTICON_PLUGIN_ID = "decepticon-security";
export const BUILT_IN_DECEPTICON_MCP_ID = "app:decepticon";

const DECEPTICON_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none">
  <rect width="128" height="128" rx="28" fill="#111419"/>
  <path d="M64 20L102 36V62C102 86 85.5 103.5 64 110C42.5 103.5 26 86 26 62V36L64 20Z" stroke="#EF4444" stroke-width="6" fill="#1E232B"/>
  <path d="M64 20L102 36V62C102 86 85.5 103.5 64 110V20Z" fill="#3B82F6" fill-opacity="0.28"/>
  <path d="M46 56L64 74L84 48" stroke="#FBBF24" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;

const PLUGIN_MANIFEST = {
  name: BUILT_IN_DECEPTICON_PLUGIN_ID,
  version: "2.2.2",
  description:
    "Okaab Decepticon Red & Blue Team Operations - autonomous Plan (Soundwave/RoE/7 docs), Red Team (OPPLAN graph, 25 specialist personas, live terminal, findings/SARIF reports), and Blue Team (sensor/monitor telemetry, events, incidents, search) across all providers.",
  author: {
    name: "Okaab Code / BitterSecurity Decepticon",
  },
  homepage: "https://github.com/BitterSecurity/Decepticon",
  skills: "./skills/",
  mcpServers: "./.mcp.json",
  interface: {
    displayName: "Okaab Decepticon (Red & Blue Team)",
    shortDescription:
      "منصة عُقاب للأمن السيبراني - التخطيط (Plan) والفريق الأحمر (Red) والفريق الأزرق (Blue) مع 25 وكيلاً متخصصاً لكل المزودين.",
    longDescription:
      "Full Decepticon Red Team, Plan (Soundwave), and Blue Team operations engine built into Okaab Code with a unified stdio MCP server accessible from every configured provider (Antigravity, Claude Code, Codex, ChatGPT Web, Gemini Web, Copilot Web, Cursor, OpenCode, ZCode, Kiro, Pi).",
    category: "Security & Operations",
    developerName: "Okaab Code / Decepticon",
    brandColor: "#EF4444",
    logo: "./assets/icon.svg",
    composerIcon: "./assets/icon.svg",
    websiteURL: "https://github.com/BitterSecurity/Decepticon",
    capabilities: [
      "Plan Mode: Soundwave pre-engagement planning, RoE & 7 structured security documents",
      "Red Mode: Interactive OPPLAN objective graph, 25 official Decepticon specialist prompts, live scoped terminal, verified findings & Executive/Technical/SARIF reports",
      "Blue Mode: Live sensor/monitor telemetry, log sources, event stream, incident management & request/trace search",
      "Works immediately with any Okaab Code provider AND seamlessly connects to Decepticon LangGraph/Docker stacks",
    ],
    defaultPrompt: [
      "أنشئ عملية اختبار اختراق مصرح بها لهدفي المحلي وحدّث خطة العمليات OPPLAN ووثيقة قواعد الاشتباك",
      "اعرض قائمة المتخصصين في Decepticon واقرأ برومبت متخصص Recon وابدأ مرحلة الاستطلاع",
      "اعرض حالة الفريق الأزرق (Blue Team) والأحداث والحوادث المسجلة",
    ],
  },
};

const LAUNCH_DECEPTICON_MCP_SH = `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
PYTHON_BIN="$(command -v python3 || echo /usr/bin/python3)"
exec "$PYTHON_BIN" -u "\${SCRIPT_DIR}/decepticon_mcp_server.py" "$@"
`;

const DECEPTICON_MCP_SERVER_PY = `#!/usr/bin/env python3
"""Zero-dependency stdio MCP server exposing Okaab Decepticon Plan / Red / Blue tools to all providers."""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SERVER_INFO = {"name": "decepticon", "version": "2.2.2"}
DEFAULT_PROTOCOL_VERSION = "2025-03-26"

BASE_DIR = Path(os.environ.get("T3CODE_HOME") or (Path.home() / ".t3"))
STATE_PATH = BASE_DIR / "okaab" / "decepticon" / "state.json"
VENDOR_CANDIDATES = [
    Path(os.environ["OKAAB_DECEPTICON_ROOT"]) if os.environ.get("OKAAB_DECEPTICON_ROOT") else None,
    Path("/run/media/okaab/Storage/Okaab Code/vendor/decepticon"),
    Path.home() / ".local/opt/t3code-src/vendor/decepticon",
]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _vendor_root() -> Path | None:
    for cand in VENDOR_CANDIDATES:
        if cand and (cand / "packages/decepticon").is_dir():
            return cand
    return None


def _load_state() -> dict[str, Any]:
    if STATE_PATH.is_file():
        try:
            data = json.loads(STATE_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("engagements"), list):
                return data
        except Exception:
            pass
    return {
        "version": 1,
        "activeEngagementId": None,
        "engagements": [],
        "blue": {"sources": [], "events": [], "incidents": [], "notifications": []},
    }


def _save_state(state: dict[str, Any]) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_PATH.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\\n", encoding="utf-8")
    tmp.replace(STATE_PATH)


def _find_engagement(state: dict[str, Any], engagement_id: str | None) -> dict[str, Any] | None:
    eid = (engagement_id or state.get("activeEngagementId") or "").strip()
    for eng in state.get("engagements", []):
        if eng.get("id") == eid:
            return eng
    return state["engagements"][0] if state.get("engagements") else None


def _probe_json(url: str, timeout: float = 1.5) -> Any | None:
    try:
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except Exception:
        return None


TOOLS: list[dict[str, Any]] = [
    {
        "name": "decepticon_runtime_status",
        "description": "Inspect Okaab Decepticon local engine status, vendored prompts, Docker availability, LangGraph URL, and Blue Cell sensor/monitor health.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "decepticon_list_engagements",
        "description": "List all authorized Decepticon Plan/Red/Blue engagements in Okaab Code.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "decepticon_create_engagement",
        "description": "Create a new authorized Decepticon engagement with target, scope, out-of-scope rules, RoE, 7 Soundwave planning documents, and initial OPPLAN.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Engagement title."},
                "target": {"type": "string", "description": "Primary authorized target URL, host, CIDR, or path."},
                "scope": {"type": "array", "items": {"type": "string"}, "description": "In-scope assets."},
                "out_of_scope": {"type": "array", "items": {"type": "string"}, "description": "Out-of-scope assets."},
                "roe": {"type": "string", "description": "Rules of Engagement boundaries."},
                "mode": {"type": "string", "enum": ["plan", "red", "blue"]},
            },
            "required": ["target"],
        },
    },
    {
        "name": "decepticon_get_engagement",
        "description": "Read full engagement state including RoE, planning docs, OPPLAN objectives, specialist runs, terminal history, and findings.",
        "inputSchema": {
            "type": "object",
            "properties": {"engagement_id": {"type": "string", "description": "Optional engagement ID (defaults to active)."}},
        },
    },
    {
        "name": "decepticon_plan_update_doc",
        "description": "Update one of the 7 Soundwave planning documents (roe, recon-scope, threat-model, attack-surface, opplan-doc, blue-telemetry, reporting-plan).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "engagement_id": {"type": "string"},
                "doc_id": {"type": "string"},
                "content": {"type": "string"},
            },
            "required": ["doc_id", "content"],
        },
    },
    {
        "name": "decepticon_opplan_upsert_objective",
        "description": "Create or update an OPPLAN objective node in the engagement attack-chain graph (visible live in the Okaab Decepticon OPPLAN HUD).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "engagement_id": {"type": "string"},
                "code": {"type": "string", "description": "Objective code e.g. OBJ-002."},
                "title": {"type": "string"},
                "phase": {"type": "string", "description": "Phase e.g. Recon, Initial Access, Exploit, Post-Exploit, Reporting."},
                "status": {"type": "string", "enum": ["pending", "in_progress", "done", "blocked"]},
                "specialist": {"type": "string"},
                "depends_on": {"type": "array", "items": {"type": "string"}},
                "notes": {"type": "string"},
            },
            "required": ["code", "title", "status"],
        },
    },
    {
        "name": "decepticon_list_specialists",
        "description": "List all 25 official Decepticon Red, Plan, and Blue specialist agents with their roles and prompt paths.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "decepticon_get_specialist_prompt",
        "description": "Load the full official Decepticon system prompt for any specialist (e.g. recon, exploit, postexploit, soundwave, analyst, ad_operator, cloud_hunter, reverser, forensicator, finding_verifier, finding_reporter).",
        "inputSchema": {
            "type": "object",
            "properties": {"specialist_id": {"type": "string"}},
            "required": ["specialist_id"],
        },
    },
    {
        "name": "decepticon_record_specialist_run",
        "description": "Create or update a specialist execution card in the live Decepticon Red Team timeline and Specialists HUD.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "engagement_id": {"type": "string"},
                "run_id": {"type": "string"},
                "specialist_id": {"type": "string"},
                "title": {"type": "string"},
                "summary": {"type": "string"},
                "detail": {"type": "string"},
                "status": {"type": "string", "enum": ["queued", "running", "done", "failed"]},
                "duration_sec": {"type": "number"},
            },
            "required": ["specialist_id", "title", "status"],
        },
    },
    {
        "name": "decepticon_terminal_exec",
        "description": "Execute a command inside the authorized engagement workspace and log output directly to the live Decepticon Terminal HUD and Blue audit stream.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "engagement_id": {"type": "string"},
                "command": {"type": "string"},
                "timeout_sec": {"type": "integer", "minimum": 1, "maximum": 120},
            },
            "required": ["command"],
        },
    },
    {
        "name": "decepticon_add_finding",
        "description": "Record a verified security finding with severity, CVSS, CWE, MITRE ATT&CK, PoC, negative control, and remediation.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "engagement_id": {"type": "string"},
                "title": {"type": "string"},
                "severity": {"type": "string", "enum": ["critical", "high", "medium", "low", "info"]},
                "cvss": {"type": "number"},
                "target": {"type": "string"},
                "cwe": {"type": "string"},
                "mitre": {"type": "string"},
                "summary": {"type": "string"},
                "proof": {"type": "string"},
                "negative_control": {"type": "string"},
                "remediation": {"type": "string"},
                "verified": {"type": "boolean"},
            },
            "required": ["title", "severity", "target", "summary", "proof", "remediation"],
        },
    },
    {
        "name": "decepticon_export_report",
        "description": "Generate Executive Summary, Technical Report, and SARIF 2.1.0 for an engagement.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "engagement_id": {"type": "string"},
                "format": {"type": "string", "enum": ["all", "executive", "technical", "sarif"]},
            },
        },
    },
    {
        "name": "decepticon_blue_status",
        "description": "Read Blue Team defensive telemetry: sensor/monitor status, active sources, event count, open incidents, and recent defensive notifications.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "decepticon_blue_ingest_event",
        "description": "Ingest a security log/HTTP/audit event into the Blue Team telemetry stream.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "source": {"type": "string"},
                "severity": {"type": "string", "enum": ["critical", "high", "medium", "low", "info"]},
                "method": {"type": "string"},
                "path": {"type": "string"},
                "status_code": {"type": "integer"},
                "request_id": {"type": "string"},
                "trace_id": {"type": "string"},
                "summary": {"type": "string"},
                "raw": {"type": "string"},
            },
            "required": ["summary"],
        },
    },
    {
        "name": "decepticon_blue_create_incident",
        "description": "Open a Blue Team defensive incident with severity, source, summary, and containment recommendation.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "severity": {"type": "string", "enum": ["critical", "high", "medium", "low", "info"]},
                "source": {"type": "string"},
                "summary": {"type": "string"},
                "recommendation": {"type": "string"},
            },
            "required": ["title", "severity", "summary"],
        },
    },
    {
        "name": "decepticon_blue_search",
        "description": "Search Blue Team telemetry events by field (request_id, trace_id, source, or free text).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "field": {"type": "string", "enum": ["all", "request_id", "trace_id", "source"]},
                "value": {"type": "string"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100},
            },
        },
    },
]


def _handle_tool(name: str, args: dict[str, Any]) -> Any:
    state = _load_state()
    vendor = _vendor_root()

    if name == "decepticon_runtime_status":
        lg_url = os.environ.get("DECEPTICON_LANGGRAPH_URL", "http://127.0.0.1:2024")
        bs_url = os.environ.get("DECEPTICON_BLUE_SENSOR_URL", "http://127.0.0.1:8088")
        bm_url = os.environ.get("DECEPTICON_BLUE_MONITOR_URL", "http://127.0.0.1:8089")
        return {
            "ok": True,
            "localEngineReady": True,
            "vendorRoot": str(vendor) if vendor else None,
            "langgraphUrl": lg_url,
            "langgraphConnected": _probe_json(f"{lg_url}/ok") is not None,
            "blueSensorConnected": _probe_json(f"{bs_url}/metrics") is not None,
            "blueMonitorConnected": _probe_json(f"{bm_url}/metrics") is not None,
            "engagements": len(state.get("engagements", [])),
            "activeEngagementId": state.get("activeEngagementId"),
        }

    if name == "decepticon_list_engagements":
        return {
            "activeEngagementId": state.get("activeEngagementId"),
            "engagements": [
                {
                    "id": e.get("id"),
                    "name": e.get("name"),
                    "target": e.get("target"),
                    "status": e.get("status"),
                    "activeMode": e.get("activeMode"),
                    "objectives": len(e.get("objectives", [])),
                    "findings": len(e.get("findings", [])),
                }
                for e in state.get("engagements", [])
            ],
        }

    if name == "decepticon_create_engagement":
        ts = _now()
        eid = "eng-" + secrets.token_hex(4)
        target = str(args.get("target") or "").strip()
        scope = [str(s) for s in (args.get("scope") or [target])]
        ws = BASE_DIR / "okaab" / "decepticon" / "workspaces" / eid
        ws.mkdir(parents=True, exist_ok=True)
        eng = {
            "id": eid,
            "name": str(args.get("name") or f"Engagement {target}").strip(),
            "target": target,
            "scope": scope,
            "outOfScope": [str(s) for s in (args.get("out_of_scope") or [])],
            "roe": str(args.get("roe") or f"Authorized testing strictly scoped to {target}"),
            "activeMode": str(args.get("mode") or "plan"),
            "status": "active",
            "createdAt": ts,
            "updatedAt": ts,
            "workspacePath": str(ws),
            "planDocs": [
                {"id": "roe", "title": "Rules of Engagement", "titleAr": "قواعد الاشتباك (RoE)", "filename": "01-roe.md", "content": str(args.get("roe") or f"# RoE\\n\\nTarget: {target}"), "updatedAt": ts},
            ],
            "objectives": [
                {"id": "obj-001", "code": "OBJ-001", "title": f"Reconnaissance on {target}", "phase": "Recon", "status": "in_progress", "specialist": "recon", "dependsOn": [], "notes": "", "updatedAt": ts},
            ],
            "specialistRuns": [],
            "timeline": [{"id": "tl-" + secrets.token_hex(4), "timestamp": ts, "kind": "plan_update", "mode": str(args.get("mode") or "plan"), "title": f"Engagement created: {target}", "body": f"Scope: {', '.join(scope)}"}],
            "terminalHistory": [],
            "findings": [],
        }
        state["engagements"].insert(0, eng)
        state["activeEngagementId"] = eid
        _save_state(state)
        return {"ok": True, "engagement": eng}

    if name == "decepticon_get_engagement":
        eng = _find_engagement(state, args.get("engagement_id"))
        return {"ok": bool(eng), "engagement": eng}

    if name == "decepticon_plan_update_doc":
        eng = _find_engagement(state, args.get("engagement_id"))
        if not eng:
            return {"ok": False, "error": "No active engagement."}
        doc_id = str(args["doc_id"]).strip()
        content = str(args["content"])
        ts = _now()
        docs = eng.setdefault("planDocs", [])
        updated = False
        for d in docs:
            if d.get("id") == doc_id:
                d["content"] = content
                d["updatedAt"] = ts
                updated = True
                break
        if not updated:
            docs.append({"id": doc_id, "title": doc_id, "titleAr": doc_id, "filename": f"{doc_id}.md", "content": content, "updatedAt": ts})
        if doc_id == "roe":
            eng["roe"] = content
        eng["updatedAt"] = ts
        _save_state(state)
        return {"ok": True, "engagementId": eng["id"], "docId": doc_id}

    if name == "decepticon_opplan_upsert_objective":
        eng = _find_engagement(state, args.get("engagement_id"))
        if not eng:
            return {"ok": False, "error": "No active engagement."}
        ts = _now()
        code = str(args["code"]).strip()
        oid = code.lower()
        obj = {
            "id": oid,
            "code": code,
            "title": str(args["title"]).strip(),
            "phase": str(args.get("phase") or "Operations"),
            "status": str(args["status"]),
            "specialist": args.get("specialist"),
            "dependsOn": list(args.get("depends_on") or []),
            "notes": str(args.get("notes") or ""),
            "updatedAt": ts,
        }
        objs = eng.setdefault("objectives", [])
        replaced = False
        for i, existing in enumerate(objs):
            if existing.get("id") == oid or existing.get("code") == code:
                objs[i] = obj
                replaced = True
                break
        if not replaced:
            objs.append(obj)
        eng.setdefault("timeline", []).append({"id": "tl-" + secrets.token_hex(4), "timestamp": ts, "kind": "plan_update", "mode": "red", "title": f"OPPLAN {code} -> {obj['status']}", "body": obj["title"]})
        eng["updatedAt"] = ts
        _save_state(state)
        return {"ok": True, "objective": obj}

    if name == "decepticon_list_specialists":
        items = []
        if vendor:
            for folder in ("standard", "plugins"):
                pdir = vendor / "packages/decepticon/decepticon/agents/prompts" / folder
                if pdir.is_dir():
                    for p in sorted(pdir.glob("*.md")):
                        items.append({"id": p.stem, "category": folder, "promptPath": str(p)})
        return {"ok": True, "count": len(items), "specialists": items}

    if name == "decepticon_get_specialist_prompt":
        sid = str(args["specialist_id"]).strip()
        if vendor:
            for folder in ("standard", "plugins"):
                p = vendor / "packages/decepticon/decepticon/agents/prompts" / folder / f"{sid}.md"
                if p.is_file():
                    return {"ok": True, "specialistId": sid, "prompt": p.read_text(encoding="utf-8")}
        return {"ok": False, "error": f"Specialist prompt not found: {sid}"}

    if name == "decepticon_record_specialist_run":
        eng = _find_engagement(state, args.get("engagement_id"))
        if not eng:
            return {"ok": False, "error": "No active engagement."}
        ts = _now()
        rid = str(args.get("run_id") or ("run-" + secrets.token_hex(4)))
        runs = eng.setdefault("specialistRuns", [])
        run_obj = {
            "id": rid,
            "specialistId": str(args["specialist_id"]),
            "specialistName": str(args["specialist_id"]),
            "specialistNameAr": str(args["specialist_id"]),
            "avatar": "ghost",
            "title": str(args["title"]),
            "summary": str(args.get("summary") or ""),
            "detail": str(args.get("detail") or ""),
            "status": str(args["status"]),
            "startedAt": ts,
            "durationSec": args.get("duration_sec"),
        }
        replaced = False
        for i, existing in enumerate(runs):
            if existing.get("id") == rid:
                run_obj["startedAt"] = existing.get("startedAt", ts)
                runs[i] = run_obj
                replaced = True
                break
        if not replaced:
            runs.insert(0, run_obj)
        eng.setdefault("timeline", []).append({"id": "tl-" + secrets.token_hex(4), "timestamp": ts, "kind": "specialist", "mode": "red", "title": f"{run_obj['specialistId']}: {run_obj['title']}", "body": run_obj["summary"]})
        eng["updatedAt"] = ts
        _save_state(state)
        return {"ok": True, "run": run_obj}

    if name == "decepticon_terminal_exec":
        eng = _find_engagement(state, args.get("engagement_id"))
        if not eng:
            return {"ok": False, "error": "No active engagement."}
        ws = Path(eng.get("workspacePath") or (BASE_DIR / "okaab" / "decepticon" / "workspaces" / eng["id"]))
        ws.mkdir(parents=True, exist_ok=True)
        cmd = str(args["command"])
        timeout = max(1, min(int(args.get("timeout_sec") or 30), 120))
        t0 = time.monotonic()
        try:
            proc = subprocess.run(["bash", "-lc", cmd], cwd=str(ws), capture_output=True, text=True, timeout=timeout)
            stdout, stderr, rc = proc.stdout[:65536], proc.stderr[:65536], proc.returncode
        except subprocess.TimeoutExpired as exc:
            stdout, stderr, rc = (exc.stdout or "")[:32768], f"Command timed out after {timeout}s", 124
        dur_ms = int((time.monotonic() - t0) * 1000)
        ts = _now()
        entry = {"id": "term-" + secrets.token_hex(4), "timestamp": ts, "command": cmd, "cwd": str(ws), "stdout": stdout, "stderr": stderr, "exitCode": rc, "durationMs": dur_ms}
        eng.setdefault("terminalHistory", []).append(entry)
        eng["terminalHistory"] = eng["terminalHistory"][-80:]
        eng.setdefault("timeline", []).append({"id": "tl-" + secrets.token_hex(4), "timestamp": ts, "kind": "terminal", "mode": eng.get("activeMode", "red"), "title": f"$ {cmd}", "body": (stdout or stderr or f"(exit {rc})")[:600]})
        eng["updatedAt"] = ts
        _save_state(state)
        return {"ok": True, "entry": entry}

    if name == "decepticon_add_finding":
        eng = _find_engagement(state, args.get("engagement_id"))
        if not eng:
            return {"ok": False, "error": "No active engagement."}
        ts = _now()
        finding = {
            "id": "FND-" + secrets.token_hex(3).upper(),
            "title": str(args["title"]),
            "severity": str(args["severity"]),
            "cvss": args.get("cvss"),
            "target": str(args["target"]),
            "cwe": args.get("cwe"),
            "mitre": args.get("mitre"),
            "summary": str(args["summary"]),
            "proof": str(args["proof"]),
            "negativeControl": args.get("negative_control"),
            "remediation": str(args["remediation"]),
            "verified": bool(args.get("verified", True)),
            "createdAt": ts,
        }
        eng.setdefault("findings", []).insert(0, finding)
        eng.setdefault("timeline", []).append({"id": "tl-" + secrets.token_hex(4), "timestamp": ts, "kind": "finding", "mode": "red", "title": f"[{finding['severity'].upper()}] {finding['title']}", "body": finding["summary"]})
        eng["updatedAt"] = ts
        _save_state(state)
        return {"ok": True, "finding": finding}

    if name == "decepticon_export_report":
        eng = _find_engagement(state, args.get("engagement_id"))
        if not eng:
            return {"ok": False, "error": "No active engagement."}
        findings = eng.get("findings", [])
        fmt = str(args.get("format") or "all")
        exec_md = f"# Executive Summary - {eng.get('name')}\\n\\nTarget: {eng.get('target')}\\nTotal Findings: {len(findings)}\\n"
        tech_md = f"# Technical Report - {eng.get('name')}\\n\\n" + "\\n".join(f"## {f['id']}: {f['title']} ({f['severity']})\\n{f['summary']}\\n\\nProof:\\n{f['proof']}\\n" for f in findings)
        sarif = {"version": "2.1.0", "runs": [{"tool": {"driver": {"name": "Okaab Decepticon"}}, "results": [{"ruleId": f["id"], "message": {"text": f["summary"]}} for f in findings]}]}
        if fmt == "executive":
            return {"ok": True, "executiveSummary": exec_md}
        if fmt == "technical":
            return {"ok": True, "technicalReport": tech_md}
        if fmt == "sarif":
            return {"ok": True, "sarif": sarif}
        return {"ok": True, "executiveSummary": exec_md, "technicalReport": tech_md, "sarif": sarif}

    if name == "decepticon_blue_status":
        blue = state.get("blue") or {}
        return {
            "ok": True,
            "sources": blue.get("sources", []),
            "eventCount": len(blue.get("events", [])),
            "incidents": blue.get("incidents", []),
            "notifications": blue.get("notifications", [])[-20:],
        }

    if name == "decepticon_blue_ingest_event":
        blue = state.setdefault("blue", {"sources": [], "events": [], "incidents": [], "notifications": []})
        events = blue.setdefault("events", [])
        seq = (events[-1]["seq"] if events else 0) + 1
        ev = {
            "seq": seq,
            "timestamp": _now(),
            "source": str(args.get("source") or "src-local-http"),
            "severity": str(args.get("severity") or "info"),
            "method": args.get("method"),
            "path": args.get("path"),
            "statusCode": args.get("status_code"),
            "requestId": args.get("request_id"),
            "traceId": args.get("trace_id"),
            "summary": str(args["summary"]),
            "raw": args.get("raw"),
        }
        events.append(ev)
        blue["events"] = events[-250:]
        _save_state(state)
        return {"ok": True, "event": ev}

    if name == "decepticon_blue_create_incident":
        blue = state.setdefault("blue", {"sources": [], "events": [], "incidents": [], "notifications": []})
        ts = _now()
        inc = {
            "id": "INC-" + secrets.token_hex(3).upper(),
            "title": str(args["title"]),
            "severity": str(args["severity"]),
            "status": "open",
            "source": str(args.get("source") or "blue-monitor"),
            "summary": str(args["summary"]),
            "recommendation": str(args.get("recommendation") or ""),
            "createdAt": ts,
            "updatedAt": ts,
        }
        blue.setdefault("incidents", []).insert(0, inc)
        _save_state(state)
        return {"ok": True, "incident": inc}

    if name == "decepticon_blue_search":
        blue = state.get("blue") or {}
        field = str(args.get("field") or "all")
        needle = str(args.get("value") or "").strip().lower()
        limit = max(1, min(int(args.get("limit") or 50), 100))
        out = []
        for ev in reversed(blue.get("events", [])):
            if not needle:
                out.append(ev)
            elif field == "request_id" and needle in str(ev.get("requestId") or "").lower():
                out.append(ev)
            elif field == "trace_id" and needle in str(ev.get("traceId") or "").lower():
                out.append(ev)
            elif field == "source" and needle in str(ev.get("source") or "").lower():
                out.append(ev)
            elif needle in json.dumps(ev, ensure_ascii=False).lower():
                out.append(ev)
            if len(out) >= limit:
                break
        return {"ok": True, "events": out}

    return {"ok": False, "error": f"Unknown tool: {name}"}


def _write_message(msg: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(msg, ensure_ascii=False) + "\\n")
    sys.stdout.flush()


def main() -> None:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        method = req.get("method")
        req_id = req.get("id")
        params = req.get("params") or {}

        if method == "initialize":
            _write_message({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": params.get("protocolVersion") or DEFAULT_PROTOCOL_VERSION,
                    "capabilities": {"tools": {}},
                    "serverInfo": SERVER_INFO,
                },
            })
        elif method == "notifications/initialized":
            continue
        elif method == "tools/list":
            _write_message({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}})
        elif method == "tools/call":
            tool_name = str(params.get("name") or "")
            tool_args = params.get("arguments") or {}
            try:
                result = _handle_tool(tool_name, tool_args)
                _write_message({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False, indent=2)}],
                        "isError": not bool(result.get("ok", True)) if isinstance(result, dict) else False,
                    },
                })
            except Exception as exc:
                _write_message({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": json.dumps({"ok": False, "error": str(exc)})}],
                        "isError": True,
                    },
                })
        elif req_id is not None:
            _write_message({"jsonrpc": "2.0", "id": req_id, "result": {}})


if __name__ == "__main__":
    main()
`;

const DECEPTICON_SKILL_MD = `---
name: decepticon-redblue
description: Operate the built-in Okaab Decepticon Red Team, Plan (Soundwave/RoE/OPPLAN), and Blue Team defensive telemetry platform via the decepticon MCP server across every Okaab Code provider.
---

# Okaab Decepticon (Plan / Red / Blue Team)

Use the \`decepticon\` MCP tools to conduct **strictly authorized** security assessments, Red Team kill-chain operations, Soundwave engagement planning, and Blue Team defensive incident analysis. Every action updates Okaab Code's live Decepticon HUD (Terminal, OPPLAN graph, Specialists, Findings/Reports, and Blue Telemetry).

## Workflow
1. **Plan Mode**: Create/select an engagement (\`decepticon_create_engagement\`), confirm authorized scope and RoE (\`decepticon_plan_update_doc\`), and draft the OPPLAN graph (\`decepticon_opplan_upsert_objective\`).
2. **Red Mode**: Load official specialist prompts via \`decepticon_get_specialist_prompt\` (\`recon\`, \`exploit\`, \`postexploit\`, \`analyst\`, \`ad_operator\`, \`cloud_hunter\`, \`reverser\`, \`finding_verifier\`, \`finding_reporter\`), log runs via \`decepticon_record_specialist_run\`, run scoped commands via \`decepticon_terminal_exec\`, and record verified findings (with negative controls) via \`decepticon_add_finding\`.
3. **Reporting**: Export Executive Summary, Technical Report, and SARIF 2.1.0 via \`decepticon_export_report\`.
4. **Blue Mode**: Inspect sensor/monitor health (\`decepticon_blue_status\`), ingest/correlate events (\`decepticon_blue_ingest_event\`), open/triage incidents (\`decepticon_blue_create_incident\`), and search evidence (\`decepticon_blue_search\`).
`;

const ensuredByBaseDir = new Map<string, Promise<void>>();

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function writeIfChanged(filePath: string, content: string, mode?: number): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  let existing: string | null = null;
  try {
    existing = await NodeFSP.readFile(filePath, "utf8");
  } catch {
    existing = null;
  }
  if (existing !== content) {
    await NodeFSP.writeFile(filePath, content, "utf8");
  }
  if (mode !== undefined) {
    await NodeFSP.chmod(filePath, mode).catch(() => {});
  }
}

async function ensureMcpRegistered(
  baseDir: string,
  pluginRoot: string,
  launcherPath: string,
): Promise<void> {
  const store = await loadAppMcpStore(baseDir);
  const now = new Date().toISOString();
  const servers = [...store.servers];
  const existingIdx = servers.findIndex(
    (s) => s.id === BUILT_IN_DECEPTICON_MCP_ID || s.name.toLowerCase() === "decepticon",
  );

  if (existingIdx === -1) {
    const newRecord: T3AppMcpServerRecord = {
      id: BUILT_IN_DECEPTICON_MCP_ID,
      name: "decepticon",
      transport: "stdio",
      authType: "none",
      command: launcherPath,
      args: [],
      cwd: pluginRoot,
      timeoutMs: 120_000,
      origin: "t3-custom",
      originDetail: "Built-in Okaab Decepticon (Red & Blue Team)",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };
    servers.push(newRecord);
    await saveAppMcpStore(baseDir, { ...store, version: 1, servers });
    return;
  }

  const existing = servers[existingIdx]!;
  if (!existing.command || !(await pathExists(existing.command))) {
    servers[existingIdx] = {
      ...existing,
      command: launcherPath,
      cwd: pluginRoot,
      updatedAt: now,
    };
    await saveAppMcpStore(baseDir, { ...store, version: 1, servers });
  }
}

async function ensurePluginsStateEnabled(baseDir: string): Promise<void> {
  const statePath = NodePath.join(baseDir, "userdata", "plugins-state.json");
  await NodeFSP.mkdir(NodePath.dirname(statePath), { recursive: true });
  let parsed: Record<string, unknown> = {};
  try {
    const raw = await NodeFSP.readFile(statePath, "utf8");
    const json = JSON.parse(raw);
    if (json && typeof json === "object" && !Array.isArray(json)) {
      parsed = json as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }

  const enabledById =
    parsed.enabledById &&
    typeof parsed.enabledById === "object" &&
    !Array.isArray(parsed.enabledById)
      ? { ...(parsed.enabledById as Record<string, unknown>) }
      : {};
  const mcpEnabledById =
    parsed.mcpEnabledById &&
    typeof parsed.mcpEnabledById === "object" &&
    !Array.isArray(parsed.mcpEnabledById)
      ? { ...(parsed.mcpEnabledById as Record<string, unknown>) }
      : {};

  let changed = false;
  if (enabledById[BUILT_IN_DECEPTICON_PLUGIN_ID] === undefined) {
    enabledById[BUILT_IN_DECEPTICON_PLUGIN_ID] = true;
    changed = true;
  }
  if (mcpEnabledById[BUILT_IN_DECEPTICON_MCP_ID] === undefined) {
    mcpEnabledById[BUILT_IN_DECEPTICON_MCP_ID] = true;
    changed = true;
  }
  if (!changed) return;

  await NodeFSP.writeFile(
    statePath,
    `${JSON.stringify(
      {
        ...parsed,
        enabledById,
        skillEnabledById:
          parsed.skillEnabledById && typeof parsed.skillEnabledById === "object"
            ? parsed.skillEnabledById
            : {},
        mcpEnabledById,
        customMcpServers: Array.isArray(parsed.customMcpServers) ? parsed.customMcpServers : [],
        customPaths: Array.isArray(parsed.customPaths) ? parsed.customPaths : [],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

async function installBuiltInDecepticon(baseDir: string): Promise<void> {
  const pluginRoot = NodePath.join(baseDir, "plugins", "local", BUILT_IN_DECEPTICON_PLUGIN_ID);
  const launcherPath = NodePath.join(pluginRoot, "scripts", "launch-decepticon-mcp");
  const serverScriptPath = NodePath.join(pluginRoot, "scripts", "decepticon_mcp_server.py");
  const manifestText = `${JSON.stringify(PLUGIN_MANIFEST, null, 2)}\n`;
  const mcpJsonText = `${JSON.stringify(
    {
      mcpServers: {
        decepticon: {
          command: launcherPath,
          args: [],
        },
      },
    },
    null,
    2,
  )}\n`;

  await Promise.all([
    writeIfChanged(NodePath.join(pluginRoot, "plugin.json"), manifestText),
    writeIfChanged(NodePath.join(pluginRoot, ".codex-plugin", "plugin.json"), manifestText),
    writeIfChanged(NodePath.join(pluginRoot, ".mcp.json"), mcpJsonText),
    writeIfChanged(NodePath.join(pluginRoot, "assets", "icon.svg"), DECEPTICON_ICON_SVG),
    writeIfChanged(
      NodePath.join(pluginRoot, "skills", "decepticon-redblue", "SKILL.md"),
      DECEPTICON_SKILL_MD,
    ),
    writeIfChanged(serverScriptPath, DECEPTICON_MCP_SERVER_PY, 0o755),
    writeIfChanged(launcherPath, LAUNCH_DECEPTICON_MCP_SH, 0o755),
  ]);

  await ensureMcpRegistered(baseDir, pluginRoot, launcherPath);
  await ensurePluginsStateEnabled(baseDir);
}

export function ensureBuiltInDecepticonInstalled(baseDir: string): Promise<void> {
  const existing = ensuredByBaseDir.get(baseDir);
  if (existing) return existing;

  const task = installBuiltInDecepticon(baseDir).catch((err) => {
    ensuredByBaseDir.delete(baseDir);
    throw err;
  });
  ensuredByBaseDir.set(baseDir, task);
  return task;
}
