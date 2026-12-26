// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Plain async installer outside any Effect runtime: writes the bundled Colab plugin files and stamps the app MCP store record.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  loadAppMcpStore,
  saveAppMcpStore,
  type T3AppMcpServerRecord,
} from "@t3tools/shared/appMcpServers";

export const BUILT_IN_COLAB_PLUGIN_ID = "colab-cli";
export const BUILT_IN_COLAB_MCP_ID = "app:colab-cli";

const COLAB_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none">
  <rect width="128" height="128" rx="28" fill="#18181B"/>
  <path d="M46 38C31.64 38 20 49.64 20 64C20 78.36 31.64 90 46 90C53.2 90 59.72 87.07 64.43 82.34L55.24 73.15C52.87 75.53 49.61 77 46 77C38.82 77 33 71.18 33 64C33 56.82 38.82 51 46 51C49.61 51 52.87 52.47 55.24 54.85L64.43 45.66C59.72 40.93 53.2 38 46 38Z" fill="#F9AB00"/>
  <path d="M82 38C74.8 38 68.28 40.93 63.57 45.66L72.76 54.85C75.13 52.47 78.39 51 82 51C89.18 51 95 56.82 95 64C95 71.18 89.18 77 82 77C78.39 77 75.13 75.53 72.76 73.15L63.57 82.34C68.28 87.07 74.8 90 82 90C96.36 90 108 78.36 108 64C108 49.64 96.36 38 82 38Z" fill="#E37400"/>
  <circle cx="64" cy="64" r="9" fill="#FDE68A"/>
</svg>
`;

const PLUGIN_MANIFEST = {
  name: BUILT_IN_COLAB_PLUGIN_ID,
  version: "1.0.0",
  description:
    "Direct Google Colab CLI integration in T3 Code: provision CPU/GPU/TPU runtimes, execute local scripts & notebooks, sync files, and manage sessions across all providers.",
  author: {
    name: "Google / T3 Code Custom",
  },
  homepage: "https://github.com/googlecolab/google-colab-cli",
  skills: "./skills/",
  mcpServers: "./.mcp.json",
  interface: {
    displayName: "Google Colab CLI",
    shortDescription:
      "Provision Colab CPU/GPU/TPU runtimes, run scripts/notebooks, and sync files directly in T3 Code.",
    longDescription:
      "Official google-colab-cli wired directly into T3 Code as an App-level MCP server, local plugin, and cross-harness skill. Supports session provisioning (CPU, T4, L4, G4, A100, H100, v5e1, v6e1), persistent kernel code execution, ephemeral `colab run` jobs, remote SSH commands, package installation, file upload/download, and session log export.",
    category: "Developer Tools",
    developerName: "Google / T3 Code Custom",
    brandColor: "#F9AB00",
    logo: "./assets/icon.svg",
    composerIcon: "./assets/icon.svg",
    websiteURL: "https://github.com/googlecolab/google-colab-cli",
    capabilities: [
      "Provision Colab CPU, GPU (T4/L4/G4/A100/H100), and TPU (v5e1/v6e1) runtimes",
      "Execute Python code, local scripts, and .ipynb notebooks on persistent kernels",
      "Run ephemeral jobs (`colab run`) with automatic VM teardown",
      "Upload, download, list, and delete remote `/content` files",
      "Install packages, inspect session logs, and attach browser Colab URL",
    ],
    defaultPrompt: [
      "اعمل جلسة كولاب جديدة وشغّل عليها كود بايثون تجريبي",
      "وريني جلسات كولاب النشطة وحالة الدخول الحالية",
      "شغّل السكربت ده على Colab GPU ونزّل النتائج",
    ],
  },
};

const LAUNCH_COLAB_MCP_SH = `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
export PATH="$HOME/.local/bin:/snap/bin:$PATH"
PYTHON_BIN="$(command -v python3 || echo /usr/bin/python3)"
exec "$PYTHON_BIN" -u "\${SCRIPT_DIR}/colab_mcp_server.py" "$@"
`;

const COLAB_MCP_SERVER_PY = `#!/usr/bin/env python3
"""Zero-dependency stdio MCP server wrapping the official Google Colab CLI (\`colab\`)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from typing import Any

SERVER_INFO = {
    "name": "colab-cli",
    "version": "1.0.0",
}

DEFAULT_PROTOCOL_VERSION = "2025-03-26"

AUTH_PROPERTY = {
    "type": "string",
    "enum": ["oauth2", "adc"],
    "description": "Authentication mode ('oauth2' default, or 'adc' for gcloud Application Default Credentials).",
}

CONFIG_PROPERTY = {
    "type": "string",
    "description": "Optional path to isolated colab-cli session state JSON (passed as --config PATH).",
}


def _common_props(extra: dict[str, Any]) -> dict[str, Any]:
    props = dict(extra)
    props["auth"] = AUTH_PROPERTY
    props["config"] = CONFIG_PROPERTY
    return props


TOOLS: list[dict[str, Any]] = [
    {
        "name": "colab_whoami",
        "description": "Inspect the active Google Colab CLI credentials (email, scopes, audience, and expiry).",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({}),
        },
    },
    {
        "name": "colab_sessions",
        "description": "List all active Google Colab sessions and prune stale local entries.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({}),
        },
    },
    {
        "name": "colab_new",
        "description": "Provision a new Google Colab VM runtime (CPU by default, or GPU/TPU).",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "session": {
                    "type": "string",
                    "description": "Session name (-s). Always provide a clear name to reference later.",
                },
                "gpu": {
                    "type": "string",
                    "enum": ["T4", "L4", "G4", "A100", "H100"],
                    "description": "Optional GPU accelerator.",
                },
                "tpu": {
                    "type": "string",
                    "enum": ["v5e1", "v6e1"],
                    "description": "Optional TPU accelerator.",
                },
                "high_mem": {
                    "type": "boolean",
                    "description": "Request a high-RAM machine shape (requires Colab Pro/Pro+).",
                },
            }),
            "required": ["session"],
        },
    },
    {
        "name": "colab_status",
        "description": "Show hardware, machine shape, kernel status, and metadata for an active Colab session.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "session": {"type": "string", "description": "Session name (-s). Optional if only one session is active."},
            }),
        },
    },
    {
        "name": "colab_exec",
        "description": "Execute Python code (via stdin) or a local .py/.ipynb file on an active Colab session.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "session": {"type": "string", "description": "Session name (-s). Optional if only one session is active."},
                "code": {"type": "string", "description": "Inline Python code to pipe to \`colab exec\` via stdin."},
                "file_path": {"type": "string", "description": "Path to a local .py or .ipynb file to execute (-f)."},
                "env": {
                    "type": "object",
                    "additionalProperties": {"type": "string"},
                    "description": "Environment variables injected into the remote kernel (--env KEY=VALUE).",
                },
                "output_image": {"type": "string", "description": "Local path to save captured plot/image output."},
                "timeout_sec": {
                    "type": "integer",
                    "description": "Subprocess timeout in seconds (default 300).",
                },
            }),
        },
    },
    {
        "name": "colab_run",
        "description": "Run a local Python script on an ephemeral Colab VM (provisions VM, runs script, tears down unless keep=true).",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "script_path": {"type": "string", "description": "Local path to the Python script to run."},
                "args": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Arguments forwarded to the script as sys.argv[1:].",
                },
                "session": {"type": "string", "description": "Optional session name (-s)."},
                "gpu": {
                    "type": "string",
                    "enum": ["T4", "L4", "G4", "A100", "H100"],
                    "description": "Optional GPU accelerator.",
                },
                "tpu": {
                    "type": "string",
                    "enum": ["v5e1", "v6e1"],
                    "description": "Optional TPU accelerator.",
                },
                "high_mem": {"type": "boolean", "description": "Request a high-RAM machine shape."},
                "keep": {"type": "boolean", "description": "Keep the VM running after completion instead of stopping it."},
                "timeout_sec": {
                    "type": "integer",
                    "description": "Subprocess timeout in seconds (default 600).",
                },
            }),
            "required": ["script_path"],
        },
    },
    {
        "name": "colab_ssh_cmd",
        "description": "Run a one-shot non-interactive shell command on the Colab VM via \`colab ssh ... -- CMD\`.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "command": {
                    "type": "array",
                    "items": {"type": "string"},
                    "minItems": 1,
                    "description": "Command and arguments to execute after \`--\` (e.g. [\\"nvidia-smi\\"]).",
                },
                "session": {"type": "string", "description": "Session name (-s)."},
                "timeout_sec": {
                    "type": "integer",
                    "description": "Subprocess timeout in seconds (default 180).",
                },
            }),
            "required": ["command"],
        },
    },
    {
        "name": "colab_install",
        "description": "Install Python packages on the remote Colab VM via \`uv\`/\`pip\`.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "packages": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Package names or specs to install.",
                },
                "requirements_file": {
                    "type": "string",
                    "description": "Path to a local requirements.txt file (-r).",
                },
                "session": {"type": "string", "description": "Session name (-s)."},
            }),
        },
    },
    {
        "name": "colab_ls",
        "description": "List files on the remote Colab VM filesystem.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "path": {"type": "string", "description": "Remote path to list (default: content)."},
                "session": {"type": "string", "description": "Session name (-s)."},
            }),
        },
    },
    {
        "name": "colab_upload",
        "description": "Upload a local file to the remote Colab VM.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "local_path": {"type": "string", "description": "Local file path."},
                "remote_path": {"type": "string", "description": "Destination path on the Colab VM."},
                "session": {"type": "string", "description": "Session name (-s)."},
            }),
            "required": ["local_path", "remote_path"],
        },
    },
    {
        "name": "colab_download",
        "description": "Download a file from the remote Colab VM to the local machine.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "remote_path": {"type": "string", "description": "Source path on the Colab VM."},
                "local_path": {"type": "string", "description": "Destination local file path."},
                "session": {"type": "string", "description": "Session name (-s)."},
            }),
            "required": ["remote_path", "local_path"],
        },
    },
    {
        "name": "colab_rm",
        "description": "Delete a remote file on the Colab VM.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "remote_path": {"type": "string", "description": "Remote file path to remove."},
                "session": {"type": "string", "description": "Session name (-s)."},
            }),
            "required": ["remote_path"],
        },
    },
    {
        "name": "colab_log",
        "description": "View or export Colab CLI session history logs (.ipynb, .md, .txt, .jsonl).",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "session": {"type": "string", "description": "Session name (-s). If omitted, lists all sessions with logs."},
                "limit": {"type": "integer", "description": "Number of log lines to show/export (-n)."},
                "output_path": {"type": "string", "description": "Export path (-o); extension controls format (.ipynb, .md, .txt, .jsonl)."},
            }),
        },
    },
    {
        "name": "colab_url",
        "description": "Print the Colab browser URL that attaches to an active CLI session.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "session": {"type": "string", "description": "Session name (-s)."},
            }),
        },
    },
    {
        "name": "colab_restart_kernel",
        "description": "Restart the Jupyter kernel of an active Colab session while keeping the VM.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "session": {"type": "string", "description": "Session name (-s)."},
            }),
        },
    },
    {
        "name": "colab_stop",
        "description": "Terminate an active Colab session VM (or all sessions) to release compute resources.",
        "inputSchema": {
            "type": "object",
            "properties": _common_props({
                "session": {"type": "string", "description": "Session name or endpoint (-s)."},
                "all": {"type": "boolean", "description": "Stop all active sessions (--all)."},
            }),
        },
    },
]

AUTH_HINT = (
    "\\n\\n[Colab Auth Hint] Authentication is not configured or expired. "
    "Choose one of:\\n"
    "1) Interactive OAuth2 (once in a terminal): run \`colab sessions\` and paste the Google auth code.\\n"
    "2) Headless ADC (recommended for agents): run:\\n"
    "   gcloud auth application-default login "
    "--scopes=openid,https://www.googleapis.com/auth/cloud-platform,"
    "https://www.googleapis.com/auth/userinfo.email,"
    "https://www.googleapis.com/auth/colaboratory\\n"
    "   then call tools with auth='adc' (or set COLAB_CLI_AUTH=adc)."
)


def find_colab_bin() -> str:
    candidate = os.path.expanduser("~/.local/bin/colab")
    if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
        return candidate
    found = shutil.which("colab")
    if found:
        return found
    raise FileNotFoundError(
        "colab binary not found at ~/.local/bin/colab or in PATH. "
        "Install it with: uv tool install --python 3.13 google-colab-cli"
    )


def run_colab(
    args: list[str],
    *,
    stdin_text: str | None = None,
    auth: str | None = None,
    config: str | None = None,
    timeout: int = 180,
) -> tuple[bool, str]:
    try:
        colab_bin = find_colab_bin()
    except FileNotFoundError as exc:
        return True, str(exc)

    effective_auth = auth or os.environ.get("COLAB_CLI_AUTH")
    cmd: list[str] = [colab_bin]
    if effective_auth in ("oauth2", "adc"):
        cmd.extend(["--auth", effective_auth])
    if config:
        cmd.extend(["--config", config])
    cmd.extend(args)

    env = os.environ.copy()
    local_bin = os.path.expanduser("~/.local/bin")
    if local_bin not in env.get("PATH", ""):
        env["PATH"] = f"{local_bin}:{env.get('PATH', '')}"
    env.setdefault("NO_COLOR", "1")
    env.setdefault("TERM", "dumb")

    try:
        proc = subprocess.run(
            cmd,
            input=stdin_text,
            stdin=None if stdin_text is not None else subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )
    except subprocess.TimeoutExpired:
        return True, f"Command timed out after {timeout}s: {' '.join(cmd)}"
    except Exception as exc:
        return True, f"Failed to execute colab CLI: {exc}"

    parts: list[str] = []
    if proc.stdout and proc.stdout.strip():
        parts.append(proc.stdout.strip())
    if proc.stderr and proc.stderr.strip():
        parts.append(f"[stderr]\\n{proc.stderr.strip()}")
    output = "\\n".join(parts) if parts else f"(exit code {proc.returncode}, no output)"

    auth_markers = (
        "EOFError",
        "DefaultCredentialsError",
        "authorization code",
        "401",
        "403",
        "Unauthorized",
        "gcloud auth application-default login",
    )
    if proc.returncode != 0 and any(m in output for m in auth_markers):
        output += AUTH_HINT

    return proc.returncode != 0, output


def handle_tool_call(name: str, arguments: dict[str, Any]) -> tuple[bool, str]:
    auth = arguments.get("auth")
    config = arguments.get("config")
    session = arguments.get("session")

    def with_session(cmd: list[str]) -> list[str]:
        if session:
            cmd.extend(["-s", str(session)])
        return cmd

    if name == "colab_whoami":
        return run_colab(["whoami"], auth=auth, config=config, timeout=30)

    if name == "colab_sessions":
        return run_colab(["sessions"], auth=auth, config=config, timeout=45)

    if name == "colab_new":
        if not session:
            return True, "\`session\` is required."
        cmd = ["new", "-s", str(session)]
        if arguments.get("gpu"):
            cmd.extend(["--gpu", str(arguments["gpu"])])
        if arguments.get("tpu"):
            cmd.extend(["--tpu", str(arguments["tpu"])])
        if arguments.get("high_mem"):
            cmd.append("--high-mem")
        return run_colab(cmd, auth=auth, config=config, timeout=180)

    if name == "colab_status":
        return run_colab(with_session(["status"]), auth=auth, config=config, timeout=45)

    if name == "colab_exec":
        code = arguments.get("code")
        file_path = arguments.get("file_path")
        if code is None and not file_path:
            return True, "Provide either \`code\` or \`file_path\`."
        if code is not None and file_path:
            return True, "Provide either \`code\` or \`file_path\`, not both."
        cmd = with_session(["exec"])
        if file_path:
            cmd.extend(["-f", str(file_path)])
        env_map = arguments.get("env")
        if isinstance(env_map, dict):
            for k, v in env_map.items():
                cmd.extend(["--env", f"{k}={v}"])
        if arguments.get("output_image"):
            cmd.extend(["--output-image", str(arguments["output_image"])])
        timeout_sec = int(arguments.get("timeout_sec") or 300)
        return run_colab(
            cmd,
            stdin_text=str(code) if code is not None else None,
            auth=auth,
            config=config,
            timeout=timeout_sec,
        )

    if name == "colab_run":
        script_path = arguments.get("script_path")
        if not script_path:
            return True, "\`script_path\` is required."
        cmd = ["run"]
        if session:
            cmd.extend(["-s", str(session)])
        if arguments.get("gpu"):
            cmd.extend(["--gpu", str(arguments["gpu"])])
        if arguments.get("tpu"):
            cmd.extend(["--tpu", str(arguments["tpu"])])
        if arguments.get("high_mem"):
            cmd.append("--high-mem")
        if arguments.get("keep"):
            cmd.append("--keep")
        cmd.append(str(script_path))
        extra_args = arguments.get("args")
        if isinstance(extra_args, list):
            cmd.extend(str(a) for a in extra_args)
        timeout_sec = int(arguments.get("timeout_sec") or 600)
        return run_colab(cmd, auth=auth, config=config, timeout=timeout_sec)

    if name == "colab_ssh_cmd":
        command = arguments.get("command")
        if not isinstance(command, list) or not command:
            return True, "\`command\` must be a non-empty list of strings."
        cmd = with_session(["ssh"])
        cmd.append("--")
        cmd.extend(str(part) for part in command)
        timeout_sec = int(arguments.get("timeout_sec") or 180)
        return run_colab(cmd, auth=auth, config=config, timeout=timeout_sec)

    if name == "colab_install":
        packages = arguments.get("packages") or []
        req_file = arguments.get("requirements_file")
        if not packages and not req_file:
            return True, "Provide \`packages\` or \`requirements_file\`."
        cmd = with_session(["install"])
        if req_file:
            cmd.extend(["-r", str(req_file)])
        if isinstance(packages, list):
            cmd.extend(str(p) for p in packages)
        return run_colab(cmd, auth=auth, config=config, timeout=300)

    if name == "colab_ls":
        cmd = with_session(["ls"])
        if arguments.get("path"):
            cmd.append(str(arguments["path"]))
        return run_colab(cmd, auth=auth, config=config, timeout=60)

    if name == "colab_upload":
        local_path = arguments.get("local_path")
        remote_path = arguments.get("remote_path")
        if not local_path or not remote_path:
            return True, "\`local_path\` and \`remote_path\` are required."
        cmd = with_session(["upload"])
        cmd.extend([str(local_path), str(remote_path)])
        return run_colab(cmd, auth=auth, config=config, timeout=300)

    if name == "colab_download":
        remote_path = arguments.get("remote_path")
        local_path = arguments.get("local_path")
        if not remote_path or not local_path:
            return True, "\`remote_path\` and \`local_path\` are required."
        cmd = with_session(["download"])
        cmd.extend([str(remote_path), str(local_path)])
        return run_colab(cmd, auth=auth, config=config, timeout=300)

    if name == "colab_rm":
        remote_path = arguments.get("remote_path")
        if not remote_path:
            return True, "\`remote_path\` is required."
        cmd = with_session(["rm"])
        cmd.append(str(remote_path))
        return run_colab(cmd, auth=auth, config=config, timeout=60)

    if name == "colab_log":
        cmd = with_session(["log"])
        if arguments.get("limit") is not None:
            cmd.extend(["-n", str(int(arguments["limit"]))])
        if arguments.get("output_path"):
            cmd.extend(["-o", str(arguments["output_path"])])
        return run_colab(cmd, auth=auth, config=config, timeout=60)

    if name == "colab_url":
        return run_colab(with_session(["url"]), auth=auth, config=config, timeout=45)

    if name == "colab_restart_kernel":
        return run_colab(with_session(["restart-kernel"]), auth=auth, config=config, timeout=60)

    if name == "colab_stop":
        cmd = ["stop"]
        if arguments.get("all"):
            cmd.append("--all")
        elif session:
            cmd.extend(["-s", str(session)])
        return run_colab(cmd, auth=auth, config=config, timeout=60)

    return True, f"Unknown tool: {name}"


def send_response(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\\n")
    sys.stdout.flush()


def main() -> int:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError as exc:
            send_response(
                {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": f"Parse error: {exc}"},
                }
            )
            continue

        if not isinstance(msg, dict):
            continue

        req_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

        if req_id is None:
            continue

        if method == "initialize":
            client_proto = params.get("protocolVersion")
            proto = client_proto if isinstance(client_proto, str) and client_proto else DEFAULT_PROTOCOL_VERSION
            send_response(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": proto,
                        "capabilities": {"tools": {}},
                        "serverInfo": SERVER_INFO,
                    },
                }
            )
        elif method == "ping":
            send_response({"jsonrpc": "2.0", "id": req_id, "result": {}})
        elif method == "tools/list":
            send_response({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}})
        elif method == "tools/call":
            tool_name = params.get("name")
            tool_args = params.get("arguments")
            if not isinstance(tool_name, str) or not tool_name:
                send_response(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32602, "message": "Missing tool name"},
                    }
                )
                continue
            args_dict = tool_args if isinstance(tool_args, dict) else {}
            is_error, text = handle_tool_call(tool_name, args_dict)
            send_response(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": text}],
                        "isError": is_error,
                    },
                }
            )
        else:
            send_response(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                }
            )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;

const COLAB_SKILL_MD = `---
name: colab-operator
description: Operate Google Colab environments directly in T3 Code via the \`colab-cli\` App-level MCP server or \`$HOME/.local/bin/colab\`. Use when asked to create or manage CPU, GPU or TPU sessions, run Python/shell/notebooks on a remote Colab VM, sync files, automate environment setup (packages, auth, Drive), or export session history.
---

# Skill: Colab Session Operator (T3 Code Integrated)

Operate Google Colab environments via the \`colab-cli\` MCP server and \`colab\` CLI: provision CPU, GPU or TPU sessions, run Python/shell on the VM, sync files, and capture work as notebooks.

## Direct T3 Code Integration

\`colab-cli\` is natively wired as an **App-level stdio MCP server** (\`app:colab-cli\`) across all T3 Code providers (Claude, Codex, Antigravity/Gemini, Kimi, GLM, OpenCode) **and** \`$HOME/.local/bin/colab\` is available on \`PATH\`.

- **Preferred in T3 Code (MCP Tools)**:
  - Auth & discovery: \`colab_whoami\`, \`colab_sessions\`, \`colab_status\`, \`colab_url\`
  - Provision & lifecycle: \`colab_new\`, \`colab_restart_kernel\`, \`colab_stop\`
  - Execution: \`colab_exec\` (inline \`code\` or local \`file_path\`), \`colab_run\` (ephemeral script + teardown), \`colab_ssh_cmd\` (one-shot \`-- CMD\`)
  - Packages & files: \`colab_install\`, \`colab_ls\`, \`colab_upload\`, \`colab_download\`, \`colab_rm\`, \`colab_log\`
- **Direct Shell CLI**: \`$HOME/.local/bin/colab\` (install with \`uv tool install --python 3.13 google-colab-cli\` if missing). Always pass \`< /dev/null\` when invoking \`colab\` from non-interactive shells if auth status is unknown so it never blocks on an OAuth prompt.

## When to activate
- Creating or managing CPU, GPU or TPU sessions.
- Running Python, \`.ipynb\` notebooks, or shell commands on a remote Colab VM.
- Syncing files between local and remote (\`/content\`).
- Automating environment setup (packages, auth, Drive).
- Exporting session history as a Jupyter notebook.

## Mental model (read this first)
- **A session == a live Jupyter kernel on a rented VM.** \`colab new\` allocates a billable VM; \`colab stop\` releases it. Sessions stay alive as long as the kernel is active, with the Colab backend automatically maintaining liveness.
- **Kernel state PERSISTS across \`colab exec\` / \`colab repl\` calls in the same session.** Each invocation reattaches to the *same* kernel and only closes the websocket on exit. It does **not** shut the kernel down. (\`colab stop\` and \`colab restart-kernel\` reset it.)
- **Default working directory is \`/content\`.** Every \`exec\`/\`repl\`/\`run\` \`cd\`s there first; prefer absolute paths (\`/content/...\`) for file work.
- **\`colab\` is fire-and-forget.** Each command authenticates, does one thing, and exits.

## Authentication (the #1 thing that blocks agents)
- The global flag is \`--auth={oauth2,adc}\` and the **default is \`oauth2\`**. Pass \`--auth=adc\` *before* the subcommand to use Application Default Credentials: \`colab --auth=adc new -s x\` (or \`auth: "adc"\` in \`colab-cli\` MCP tool arguments).
- **ADC setup** (\`--auth=adc\`, most reliable for headless/agent use):
  \`\`\`bash
  gcloud auth application-default login \\
      --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory
  \`\`\`
- **oauth2 setup** (default): \`colab sessions\` triggers a copy-paste browser consent flow on first use (token cached in the OS keyring).
- **Verify auth in one shot**: \`colab sessions\` or \`colab whoami\`.
- **Do NOT confuse \`colab auth\` with CLI authentication.** \`colab auth\` injects *VM-side* GCP credentials into the running kernel.

## Workflow
- **Provision**: \`colab new -s <name>\` (CPU), or \`--gpu T4|L4|G4|A100|H100\`, \`--tpu v5e1|v6e1\`, \`--high-mem\`. Always pass \`-s <name>\`.
- **Execute**: \`colab exec -s <name> -f script.py\`, \`echo "print(1)" | colab exec -s <name>\`, or \`colab exec -s <name> -f nb.ipynb\`.
- **Ephemeral jobs**: \`colab run [--gpu T4] [--keep] script.py [args...]\`.
- **Shell**: \`colab ssh -s <name> -- <cmd>\` (never run interactive \`colab repl\`, bare \`colab ssh\`, \`colab auth\`, or \`colab drivemount\` from an agent).
- **Packages & files**: \`colab install -s <name> pkg1 pkg2\`, \`colab ls\`, \`colab upload\`, \`colab download\`, \`colab rm\`, \`colab log -o summary.ipynb\`, \`colab url\`.

## Safety
- **Always \`colab stop -s <name>\` when done**: idle VMs burn compute units.
- **Isolate parallel/agent runs** with \`--config <path>\`.
`;

const ensuredByBaseDir = new Map<string, Promise<void>>();

async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch {
    return false;
  }
}

async function writeIfChanged(filePath: string, content: string, mode?: number): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  let current: string | null = null;
  try {
    current = await NodeFSP.readFile(filePath, "utf8");
  } catch {
    current = null;
  }
  if (current !== content) {
    await NodeFSP.writeFile(filePath, content, {
      encoding: "utf8",
      ...(mode !== undefined ? { mode } : {}),
    });
  }
  if (mode !== undefined) {
    await NodeFSP.chmod(filePath, mode).catch(() => {});
  }
}

async function ensureColabMcpRegistered(
  baseDir: string,
  pluginRoot: string,
  launcherPath: string,
): Promise<void> {
  const store = await loadAppMcpStore(baseDir);
  const servers = [...store.servers];
  const existingIdx = servers.findIndex(
    (s) => s.id === BUILT_IN_COLAB_MCP_ID || s.name.toLowerCase() === BUILT_IN_COLAB_PLUGIN_ID,
  );
  const now = new Date().toISOString();

  if (existingIdx === -1) {
    const newRecord: T3AppMcpServerRecord = {
      id: BUILT_IN_COLAB_MCP_ID,
      name: BUILT_IN_COLAB_PLUGIN_ID,
      displayName: "Google Colab CLI",
      description:
        "Direct Google Colab CLI integration for provisioning CPU/GPU/TPU runtimes, executing Python/notebooks, syncing files, and managing sessions.",
      transport: "stdio",
      authType: "none",
      command: launcherPath,
      args: [],
      cwd: pluginRoot,
      timeoutMs: 120000,
      origin: "t3-custom",
      originDetail: "Plugin: Google Colab CLI",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };
    servers.push(newRecord);
    await saveAppMcpStore(baseDir, {
      ...store,
      version: 1,
      servers,
    });
    return;
  }

  const existing = servers[existingIdx]!;
  const existingCommandMissing = !existing.command || !(await pathExists(existing.command));
  const existingCwdMissing = !existing.cwd || !(await pathExists(existing.cwd));
  if (existingCommandMissing || existingCwdMissing) {
    servers[existingIdx] = {
      ...existing,
      command: launcherPath,
      cwd: pluginRoot,
      updatedAt: now,
    };
    await saveAppMcpStore(baseDir, {
      ...store,
      version: 1,
      servers,
    });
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
  if (enabledById[BUILT_IN_COLAB_PLUGIN_ID] === undefined) {
    enabledById[BUILT_IN_COLAB_PLUGIN_ID] = true;
    changed = true;
  }
  if (mcpEnabledById[BUILT_IN_COLAB_MCP_ID] === undefined) {
    mcpEnabledById[BUILT_IN_COLAB_MCP_ID] = true;
    changed = true;
  }

  if (!changed) return;

  const nextState = {
    ...parsed,
    enabledById,
    skillEnabledById:
      parsed.skillEnabledById && typeof parsed.skillEnabledById === "object"
        ? parsed.skillEnabledById
        : {},
    mcpEnabledById,
    customMcpServers: Array.isArray(parsed.customMcpServers) ? parsed.customMcpServers : [],
    customPaths: Array.isArray(parsed.customPaths) ? parsed.customPaths : [],
  };
  await NodeFSP.writeFile(statePath, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
}

async function installBuiltInColabCli(baseDir: string): Promise<void> {
  const pluginRoot = NodePath.join(baseDir, "plugins", "local", BUILT_IN_COLAB_PLUGIN_ID);
  const launcherPath = NodePath.join(pluginRoot, "scripts", "launch-colab-mcp");
  const serverScriptPath = NodePath.join(pluginRoot, "scripts", "colab_mcp_server.py");
  const manifestText = `${JSON.stringify(PLUGIN_MANIFEST, null, 2)}\n`;
  const mcpJsonText = `${JSON.stringify(
    {
      mcpServers: {
        [BUILT_IN_COLAB_PLUGIN_ID]: {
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
    writeIfChanged(NodePath.join(pluginRoot, "assets", "icon.svg"), COLAB_ICON_SVG),
    writeIfChanged(
      NodePath.join(pluginRoot, "skills", "colab-operator", "SKILL.md"),
      COLAB_SKILL_MD,
    ),
    writeIfChanged(serverScriptPath, COLAB_MCP_SERVER_PY, 0o755),
    writeIfChanged(launcherPath, LAUNCH_COLAB_MCP_SH, 0o755),
  ]);

  await ensureColabMcpRegistered(baseDir, pluginRoot, launcherPath);
  await ensurePluginsStateEnabled(baseDir);
}

/**
 * Ensure the built-in Google Colab CLI plugin, skill, and App-level stdio MCP server
 * are installed and enabled under `baseDir` (idempotent; respects explicit user disables).
 */
export function ensureBuiltInColabCliInstalled(baseDir: string): Promise<void> {
  const existing = ensuredByBaseDir.get(baseDir);
  if (existing) return existing;

  const task = installBuiltInColabCli(baseDir).catch((err) => {
    ensuredByBaseDir.delete(baseDir);
    throw err;
  });
  ensuredByBaseDir.set(baseDir, task);
  return task;
}
