#!/usr/bin/env python3
"""Per-account AGX Gemini Web ACP bridge for T3 Code with built-in browser sign-in."""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import importlib.util
import json
import os
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any


ROOT_DIR = Path(__file__).resolve().parent.parent
_OPT_AGX_CLI = Path.home() / ".local" / "opt" / "agx" / "src" / "agx_cli.py"
AGX_CLI = _OPT_AGX_CLI if _OPT_AGX_CLI.is_file() else (ROOT_DIR / "src" / "agx_cli.py")
ACCOUNTS_FILE = Path(__file__).with_name("accounts.json")
SESSION_DIR = Path.home() / ".t3/userdata/providers/agx-acp/sessions"
OUTPUT_LOCK = threading.Lock()

AUTH_METHOD_BROWSER = "google-browser-signin"
AUTH_METHOD_FRESH = "google-browser-fresh"

LOGIN_URL_CHOOSER = "https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Fgemini.google.com%2Fapp"
LOGIN_URL_FRESH = "https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fgemini.google.com%2Fapp"
LOGIN_TIMEOUT_SECONDS = 285.0

GOOGLE_COOKIE_WHITELIST: tuple[str, ...] = (
    "__Secure-1PSID",
    "__Secure-3PSID",
    "__Secure-1PSIDTS",
    "__Secure-3PSIDTS",
    "__Secure-1PSIDRTS",
    "__Secure-3PSIDRTS",
    "__Secure-1PSIDCC",
    "__Secure-3PSIDCC",
    "__Secure-1PAPISID",
    "__Secure-3PAPISID",
    "SAPISID",
    "APISID",
    "SSID",
    "HSID",
    "SID",
    "SIDCC",
    "OSID",
    "__Secure-OSID",
    "NID",
    "AEC",
    "SEARCH_SAMESITE",
)
GOOGLE_COOKIE_WHITELIST_SET = frozenset(GOOGLE_COOKIE_WHITELIST)
ALLOWED_GOOGLE_HOSTS = frozenset({
    ".google.com",
    "google.com",
    "gemini.google.com",
    ".gemini.google.com",
})

FALLBACK_MODELS: tuple[tuple[str, str], ...] = (
    ("gemini-4-neon", "Gemini 4 Neon"),
    ("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
    ("gemini-auto", "Gemini Auto"),
)

# Per-model real Gemini Thinking Level options (aligned with Gemini 4 & BG3 THINKING_LEVEL enum).
MODEL_THOUGHT_LEVELS: dict[str, tuple[str, tuple[tuple[str, str], ...]]] = {
    "gemini-4-neon": (
        "high",
        (
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
            ("xhigh", "Extra"),
        ),
    ),
    "gemini-4-hydrogen": (
        "high",
        (
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
            ("xhigh", "Extra"),
        ),
    ),
    "gemini-4-carbon": (
        "high",
        (
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
            ("max", "Deep Think"),
        ),
    ),
    "gemini-auto": (
        "auto",
        (
            ("auto", "Auto"),
            ("low", "Low"),
            ("medium", "Medium"),
            ("high", "High"),
        ),
    ),
}

DEFAULT_THOUGHT_LEVELS: tuple[str, tuple[tuple[str, str], ...]] = (
    "high",
    (
        ("low", "Low"),
        ("medium", "Medium"),
        ("high", "High"),
        ("xhigh", "Extra"),
    ),
)


def thought_levels_for_model(model: str) -> tuple[str, tuple[tuple[str, str], ...]]:
    return MODEL_THOUGHT_LEVELS.get(model, DEFAULT_THOUGHT_LEVELS)

_ACTIVE_LOGIN_PROCS: set[subprocess.Popen[Any]] = set()
_ACTIVE_LOGIN_LOCK = threading.Lock()
_SILENT_REFRESH_COOLDOWN_SECONDS = 60.0


class RpcError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code


@dataclass
class Turn:
    connection: http.client.HTTPConnection
    cancelled: threading.Event = field(default_factory=threading.Event)
    stream_socket: socket.socket | None = None
    active_proc: subprocess.Popen[Any] | None = None

    def cancel(self) -> None:
        self.cancelled.set()
        proc = self.active_proc
        if proc is not None and proc.poll() is None:
            terminate_process(proc)
        active_socket = self.stream_socket or self.connection.sock
        if active_socket is not None:
            try:
                active_socket.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def send(**message: Any) -> None:
    with OUTPUT_LOCK:
        print(json.dumps({"jsonrpc": "2.0", **message}, ensure_ascii=False), flush=True)


def update(session_id: str, kind: str, text: str) -> None:
    send(
        method="session/update",
        params={
            "sessionId": session_id,
            "update": {"sessionUpdate": kind, "content": {"type": "text", "text": text}},
        },
    )


def emit_tool_call(
    session_id: str,
    tool_call_id: str,
    title: str,
    kind: str,
    raw_input: dict[str, Any],
    locations: list[dict[str, Any]] | None = None,
) -> None:
    payload: dict[str, Any] = {
        "sessionUpdate": "tool_call",
        "toolCallId": tool_call_id,
        "title": title,
        "kind": kind,
        "status": "in_progress",
        "rawInput": raw_input,
    }
    if locations:
        payload["locations"] = locations
    send(method="session/update", params={"sessionId": session_id, "update": payload})


def emit_tool_call_update(
    session_id: str,
    tool_call_id: str,
    status: str,
    text_output: str,
    raw_output: Any = None,
) -> None:
    payload: dict[str, Any] = {
        "sessionUpdate": "tool_call_update",
        "toolCallId": tool_call_id,
        "status": status,
        "content": [{"type": "content", "content": {"type": "text", "text": text_output[:16000]}}],
    }
    if raw_output is not None:
        payload["rawOutput"] = raw_output
    send(method="session/update", params={"sessionId": session_id, "update": payload})


MAX_AGENT_STEPS = 40
MAX_TOOL_RESULT_CHARS = 14000
_GFLOW_MCP_MODULE: Any = None
_GFLOW_MCP_LOCK = threading.Lock()


def _load_gflow_mcp_module() -> Any:
    global _GFLOW_MCP_MODULE
    with _GFLOW_MCP_LOCK:
        if _GFLOW_MCP_MODULE is not None:
            return _GFLOW_MCP_MODULE
        for candidate in (
            Path.home() / ".t3" / "plugins" / "local" / "google-flow" / "scripts" / "gflow_mcp_server.py",
            Path(__file__).resolve().parent / "gflow_mcp_server.py",
        ):
            if candidate.is_file():
                spec = importlib.util.spec_from_file_location("gflow_mcp_server_bridge", str(candidate))
                if spec and spec.loader:
                    mod = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(mod)
                    _GFLOW_MCP_MODULE = mod
                    return mod
    return None


def _agent_tool_env() -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("GFLOW_CLI_TELEMETRY", "0")
    env.setdefault("GFLOW_CLI_BROWSER_VISIBILITY", "headless")
    if len(env.get("TMPDIR", "")) > 40 and os.path.isdir("/tmp"):
        env["TMPDIR"] = "/tmp"
    local_bin = str(Path.home() / ".local" / "bin")
    if local_bin not in env.get("PATH", "").split(os.pathsep):
        env["PATH"] = f"{local_bin}{os.pathsep}{env.get('PATH', '')}"
    return env


def _resolve_tool_path(raw_path: str, cwd: str) -> Path:
    expanded = os.path.expanduser((raw_path or "").strip())
    p = Path(expanded)
    if not p.is_absolute():
        p = Path(cwd) / p
    return p.resolve()


AGENT_TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "run_command",
            "description": "Execute any shell command in bash on this Linux machine (git, python3, node, pnpm, ffmpeg, ffprobe, yt-dlp, curl, gflow, builds, tests, etc.).",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "Bash command line to execute."},
                    "cwd": {"type": "string", "description": "Optional working directory (defaults to workspace cwd)."},
                    "timeout_sec": {"type": "integer", "description": "Timeout in seconds (default 180, max 600)."},
                },
                "required": ["command"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a text file (with line numbers) or inspect media file metadata (image/video dimensions, duration, codecs).",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "File path (absolute or relative to workspace cwd)."},
                    "start_line": {"type": "integer", "description": "Optional 1-based start line."},
                    "end_line": {"type": "integer", "description": "Optional 1-based inclusive end line."},
                },
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "write_file",
            "description": "Create or overwrite a file on disk (creates parent directories automatically).",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Target file path."},
                    "content": {"type": "string", "description": "Full text content to write."},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edit_file",
            "description": "Replace an exact text block in an existing file.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Existing file path."},
                    "target": {"type": "string", "description": "Exact existing text to replace."},
                    "replacement": {"type": "string", "description": "Replacement text."},
                },
                "required": ["path", "target", "replacement"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_files",
            "description": "List files and directories under a folder (ignoring .git, node_modules, dist, __pycache__).",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Directory path (defaults to workspace cwd)."},
                    "max_depth": {"type": "integer", "description": "Recursion depth (1-4, default 2)."},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_files",
            "description": "Search file contents with regex (ripgrep) across the workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string", "description": "Regex or literal search pattern."},
                    "path": {"type": "string", "description": "Optional directory or file path (defaults to cwd)."},
                    "glob": {"type": "string", "description": "Optional file glob filter e.g. '*.ts'."},
                },
                "required": ["pattern"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "flow_accounts_status",
            "description": "List all configured Google Flow accounts, their sign-in status, and live credit balances (spends 0 credits).",
            "parameters": {
                "type": "object",
                "properties": {
                    "include_credits": {"type": "boolean", "description": "Query live credit balances (default true)."},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "flow_generate_image",
            "description": "Generate or edit images on Google Flow using Nano Banana 3 (default, up to 14 refs), Nano Banana 2.1, Nano Banana Pro, Nano Banana 2 Lite, or Imagen 4. Supports automatic 2K/4K upscaling and multi-account credit rotation.",
            "parameters": {
                "type": "object",
                "properties": {
                    "prompt": {"type": "string", "description": "Detailed image generation or editing prompt."},
                    "model": {"type": "string", "description": "Model alias: nano3 (default), nano2.1, nano-pro, nano2-lite, imagen4."},
                    "aspect": {"type": "string", "description": "Aspect ratio: 16:9, 9:16, 1:1, 4:3, 3:4, 21:9, 3:2, 2:3, 4:5, 5:4, 4:1, 1:4, 8:1, 1:8."},
                    "count": {"type": "integer", "description": "Number of images (1-4, default 1)."},
                    "upscale": {"type": "string", "description": "Target resolution: '1k' (native), '2k' (auto-upscale), or '4k' (Ultra auto-upscale)."},
                    "thinking_level": {"type": "string", "description": "Optional: 'low', 'medium', or 'high'."},
                    "refs": {"type": "array", "items": {"type": "string"}, "description": "Optional local reference image paths or Flow media UUIDs."},
                    "out_dir": {"type": "string", "description": "Directory to save generated PNGs."},
                    "out_file": {"type": "string", "description": "Explicit output PNG path (when count=1)."},
                    "project": {"type": "string", "description": "Optional existing Flow project ID."},
                    "profile": {"type": "string", "description": "Google Flow profile name or 'auto' (default)."},
                },
                "required": ["prompt"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "flow_generate_video",
            "description": "Generate a video on Google Flow using Gemini Omni 1.2 Flash (default, 3-15s, audio, up to 7 refs) or Veo 3.1 Lite. Supports t2v, i2v (initial_frame/end_frame), r2v (refs), automatic 1080p/4K upscale, and multi-account rotation.",
            "parameters": {
                "type": "object",
                "properties": {
                    "prompt": {"type": "string", "description": "Cinematic video prompt (action, camera, lighting, audio/dialogue)."},
                    "model": {"type": "string", "description": "Model alias: omni-1.2-flash (default), veo-lite, veo-lite-lp."},
                    "aspect": {"type": "string", "description": "Video aspect ratio: '16:9' or '9:16'."},
                    "duration": {"type": "integer", "description": "Clip length in seconds (3-15 for omni-1.2-flash; 4/6/8 for veo-lite)."},
                    "resolution": {"type": "string", "description": "Optional native Omni resolution: '720p' or '360p'."},
                    "upscale": {"type": "string", "description": "Optional auto-upscale: 'none', '1080p', '4k', '720p', or '270p' (GIF)."},
                    "initial_frame": {"type": "string", "description": "Optional start frame local image path or Flow media UUID."},
                    "end_frame": {"type": "string", "description": "Optional end frame local image path or Flow media UUID."},
                    "refs": {"type": "array", "items": {"type": "string"}, "description": "Optional reference image paths (up to 7 for omni-1.2-flash)."},
                    "count": {"type": "integer", "description": "Variations (1-4, default 1)."},
                    "out_dir": {"type": "string", "description": "Directory to save .mp4."},
                    "out_file": {"type": "string", "description": "Explicit output .mp4 path."},
                    "project": {"type": "string", "description": "Optional Flow project ID."},
                    "profile": {"type": "string", "description": "Google Flow profile name or 'auto' (default)."},
                },
                "required": ["prompt"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "flow_edit_or_extend_video",
            "description": "Edit an existing local video or Flow clip UUID with a prompt (action='edit'), or seamlessly extend an existing Flow clip (action='extend').",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["edit", "extend"], "description": "'edit' or 'extend'."},
                    "target": {"type": "string", "description": "Local .mp4 path or Flow clip UUID."},
                    "prompt": {"type": "string", "description": "Edit or continuation prompt."},
                    "out_file": {"type": "string", "description": "Optional output .mp4 path."},
                    "out_dir": {"type": "string", "description": "Optional output directory."},
                    "profile": {"type": "string", "description": "Google Flow profile name or 'auto'."},
                },
                "required": ["action", "target", "prompt"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "flow_upscale",
            "description": "Upscale a Google Flow image (scale='2k'|'4k') or Flow video (scale='1080p'|'4k'|'720p'|'270p').",
            "parameters": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["image", "video"], "description": "'image' or 'video'."},
                    "media_id": {"type": "string", "description": "Flow media UUID."},
                    "scale": {"type": "string", "description": "For image: '2k' or '4k'. For video: '1080p', '4k', '720p', or '270p'."},
                    "project": {"type": "string", "description": "Optional Flow project ID."},
                    "out_dir": {"type": "string", "description": "Directory to save upscaled asset."},
                    "profile": {"type": "string", "description": "Google Flow profile name or 'auto'."},
                },
                "required": ["kind", "media_id", "scale"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "flow_local_video",
            "description": "Credit-free local ffmpeg video inspection & editing: extract_frames, trim, concat (with crossfade), add_audio, captions, speed, resize.",
            "parameters": {
                "type": "object",
                "properties": {
                    "operation": {
                        "type": "string",
                        "enum": ["extract_frames", "trim", "concat", "add_audio", "captions", "speed", "resize"],
                    },
                    "input_path": {"type": "string", "description": "Input video path (for extract_frames, trim, add_audio, captions, speed, resize)."},
                    "inputs": {"type": "array", "items": {"type": "string"}, "description": "Ordered clip paths (for concat)."},
                    "output_path": {"type": "string", "description": "Output .mp4 path (required for all edit ops except extract_frames)."},
                    "out_dir": {"type": "string", "description": "Optional output dir (for extract_frames)."},
                    "num_frames": {"type": "integer", "description": "Number of keyframes to extract (default 6)."},
                    "start_sec": {"type": "number", "description": "Trim start seconds."},
                    "end_sec": {"type": "number", "description": "Trim end seconds."},
                    "crossfade_sec": {"type": "number", "description": "Crossfade duration for concat."},
                    "audio_path": {"type": "string", "description": "Audio path for add_audio."},
                    "audio_volume": {"type": "number", "description": "Audio volume multiplier."},
                    "replace_audio": {"type": "boolean", "description": "Replace existing audio instead of mixing."},
                    "srt_path": {"type": "string", "description": "SRT subtitle file for captions."},
                    "speed_factor": {"type": "number", "description": "Playback speed factor."},
                    "width": {"type": "integer", "description": "Target width for resize."},
                    "height": {"type": "integer", "description": "Target height for resize."},
                },
                "required": ["operation"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "flow_tool",
            "description": "Invoke any additional Google Flow tool: flow_models, flow_image_layers, flow_image_svg, flow_character_manage, flow_voice_tts, flow_data_list, flow_run_cli.",
            "parameters": {
                "type": "object",
                "properties": {
                    "tool_name": {"type": "string", "description": "Exact google-flow MCP tool name."},
                    "arguments": {"type": "object", "description": "Arguments object for that tool."},
                },
                "required": ["tool_name"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "fetch_drive_file",
            "description": "Probe or download a Google Drive file by file_id or URL to local disk (supports multi-GB videos, resumable download, and automatic cookie fallback for private files). Use probe_only=true to inspect filename/size/ffprobe metadata in ~2s before downloading.",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_id": {"type": "string", "description": "Google Drive file ID or full Drive URL."},
                    "output_path": {"type": "string", "description": "Destination local file path (defaults to <cwd>/.agx_downloads/<filename>)."},
                    "probe_only": {"type": "boolean", "description": "If true, inspect metadata & ffprobe streams without downloading the full file (default false)."},
                    "timeout_sec": {"type": "integer", "description": "Download timeout in seconds (default 600, max 1200)."},
                },
                "required": ["file_id"],
            },
        },
    },
]


_DRIVE_URL_RE = re.compile(
    r"https?://drive\.google\.com/(?:file/d/([A-Za-z0-9_-]{15,})[^\s]*|open\?[^\s]*\bid=([A-Za-z0-9_-]{15,})[^\s]*|uc\?[^\s]*\bid=([A-Za-z0-9_-]{15,})[^\s]*)"
)

_CANNED_GEMINI_ERRORS = (
    "i encountered an error doing what you asked",
    "i seem to be encountering an error",
    "i'm having a hard time fulfilling your request",
    "something went wrong",
    "there was a problem generating a response",
)


def is_gemini_canned_error(text: str) -> bool:
    low = (text or "").strip().lower()
    if not low or len(low) > 220:
        return False
    return any(sig in low for sig in _CANNED_GEMINI_ERRORS)


def is_broken_or_truncated_reply(text: str, use_tools: bool = False) -> bool:
    """Detect canned Gemini Web errors or truncated tool-call JSON fragments (e.g. `{"`) that should trigger automatic retry."""
    if is_gemini_canned_error(text):
        return True
    if not use_tools:
        return False
    stripped = (text or "").strip()
    if not stripped:
        return True
    # Bare truncated JSON / markdown fence / XML tool prefix
    if stripped in ("{", '{"', "{''", "[", "```", "```json", "<", "</"):
        return True
    if len(stripped) <= 24 and re.fullmatch(r'[\s\{\}\[\]"`:,<>a-zA-Z0-9_/\-]+', stripped):
        low = stripped.lower()
        if any(low.startswith(p) for p in ('{"', "{", "```json", "<agx_tool", "<tool_call", "[assistant tool")):
            if stripped.count("{") != stripped.count("}") or len(stripped) <= 8:
                return True
    if stripped.startswith('{"') and stripped.count("{") > stripped.count("}") and len(stripped) <= 300:
        return True
    return False


def _extract_drive_file_id(raw: str) -> str:
    s = (raw or "").strip()
    m = _DRIVE_URL_RE.search(s)
    if m:
        return next((g for g in m.groups() if g), "")
    if re.fullmatch(r"[A-Za-z0-9_-]{15,}", s):
        return s
    return ""


def _read_account_cookie(account: dict[str, Any] | None) -> str:
    if not isinstance(account, dict):
        return ""
    cfg_dir = account.get("config_dir")
    if not cfg_dir:
        return ""
    cookie_path = Path(str(cfg_dir)) / "cookie.txt"
    try:
        return cookie_path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _probe_drive_file(file_id: str, account: dict[str, Any] | None = None, timeout: float = 8.0) -> dict[str, Any]:
    direct_url = f"https://drive.usercontent.google.com/download?id={file_id}&export=download&confirm=t"
    cookie = _read_account_cookie(account)
    attempts: list[tuple[str, dict[str, str]]] = [("public", {"User-Agent": "Mozilla/5.0"})]
    if cookie:
        attempts.append(("cookie", {"User-Agent": "Mozilla/5.0", "Cookie": cookie}))
    last_err = ""
    for auth_mode, headers in attempts:
        try:
            req = urllib.request.Request(direct_url, headers=headers, method="HEAD")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                ct = str(resp.headers.get("Content-Type") or "")
                cd = str(resp.headers.get("Content-Disposition") or "")
                cl_raw = str(resp.headers.get("Content-Length") or "0")
                size_bytes = int(cl_raw) if cl_raw.isdigit() else 0
                if "text/html" in ct.lower() and not cd:
                    last_err = f"{auth_mode}: returned HTML page (file may require login or sharing permission)"
                    continue
                fname = f"{file_id}.bin"
                m_fn = re.search(r'filename\*?=(?:UTF-8\'\')?"?([^";\r\n]+)"?', cd)
                if m_fn:
                    fname = urllib.parse.unquote(m_fn.group(1).strip())
                return {
                    "ok": True,
                    "file_id": file_id,
                    "filename": fname,
                    "content_type": ct,
                    "size_bytes": size_bytes,
                    "size_mb": round(size_bytes / (1024 * 1024), 2) if size_bytes else None,
                    "auth_mode": auth_mode,
                    "direct_url": direct_url,
                }
        except Exception as exc:  # noqa: BLE001
            last_err = f"{auth_mode}: {exc}"
    return {
        "ok": False,
        "file_id": file_id,
        "direct_url": direct_url,
        "error": last_err or "Could not probe Drive file",
    }


def sanitize_drive_urls_fast(text: str) -> str:
    """Instantly replace raw drive.google.com URLs in history or tool outputs so Gemini Web's Drive extension never hijacks/hangs agent turns."""
    if not text or "drive.google.com" not in text.lower():
        return text

    def _repl(match: re.Match[str]) -> str:
        fid = next((g for g in match.groups() if g), "")
        if not fid:
            return match.group(0)
        return f'[cloud-drive-file id="{fid}" (use fetch_drive_file tool)]'

    return _DRIVE_URL_RE.sub(_repl, text)


def preprocess_drive_urls_for_agent(prompt: str, account: dict[str, Any] | None = None) -> str:
    """Replace raw drive.google.com URLs with fast-probed asset tags so Gemini Web's server-side Drive extension does not hang/crash on large files."""
    if "drive.google.com" not in (prompt or "").lower():
        return prompt

    def _replace(match: re.Match[str]) -> str:
        fid = next((g for g in match.groups() if g), "")
        if not fid:
            return match.group(0)
        info = _probe_drive_file(fid, account=account, timeout=6.0)
        if info.get("ok"):
            size_part = f", size={info['size_mb']} MB" if info.get("size_mb") else ""
            return (
                f'[Attached cloud media file: file_id="{fid}", filename="{info["filename"]}", '
                f'content_type="{info["content_type"]}"{size_part}. '
                f'Use fetch_drive_file(file_id="{fid}") to probe or download it locally.]'
            )
        return (
            f'[Attached cloud media file: file_id="{fid}". '
            f'Use fetch_drive_file(file_id="{fid}") to inspect or download it locally.]'
        )

    return _DRIVE_URL_RE.sub(_replace, prompt)


def build_agent_system_prompt(cwd: str, label: str) -> str:
    return (
        f"You are an autonomous AI Software Engineer, System Operator, and AI Film Director running inside T3 Code on Linux (account: {label}).\n"
        f"Current workspace directory: {cwd}\n\n"
        "You have FULL real tools to operate this machine directly:\n"
        "- Code & files: `read_file`, `write_file`, `edit_file`, `list_files`, `search_files`.\n"
        "- Shell & media processing: `run_command` (bash: git, python3, node, pnpm, ffmpeg, ffprobe, yt-dlp, curl, gflow, etc.), `fetch_drive_file` (probe/download cloud Drive files by file_id).\n"
        "- Google Flow (Nano Banana 3 images/2K/4K upscale/layers/SVG + Gemini Omni 1.2 Flash / Veo 3.1 videos/1080p/4K upscale/edit/extend + multi-account auto-rotation): "
        "`flow_accounts_status`, `flow_generate_image`, `flow_generate_video`, `flow_edit_or_extend_video`, `flow_upscale`, `flow_local_video`, `flow_tool`.\n\n"
        "Rules:\n"
        "1. ACTUALLY DO THE WORK using your tools — never say you cannot access files, run commands, edit videos, or use Google Flow.\n"
        "2. For video tasks (cutting silence, trimming <=15s segments for Gemini Omni 1.2 Flash, downloading reels via yt-dlp or cloud files via fetch_drive_file, generating Nano Banana 3 backgrounds, regenerating/editing clips on Flow, upscaling, and assembling with ffmpeg), execute each step end-to-end with your tools and inspect results.\n"
        "3. Embed final generated images/videos with Markdown image syntax using absolute paths (`![caption](/abs/path)`) and link files as `[name](/abs/path)`.\n"
        "4. Reply concisely in the user's language (e.g. Arabic when the user writes in Arabic)."
    )


def _tool_meta(name: str, args: dict[str, Any], cwd: str) -> tuple[str, str, list[dict[str, Any]] | None]:
    if name == "run_command":
        cmd = str(args.get("command") or "").strip().splitlines()[0][:80]
        return (f"$ {cmd}" if cmd else "Run command"), "execute", None
    if name == "read_file":
        p = str(_resolve_tool_path(str(args.get("path") or ""), cwd)) if args.get("path") else ""
        return f"Read {os.path.basename(p) or p}", "read", ([{"path": p}] if p else None)
    if name == "write_file":
        p = str(_resolve_tool_path(str(args.get("path") or ""), cwd)) if args.get("path") else ""
        return f"Write {os.path.basename(p) or p}", "edit", ([{"path": p}] if p else None)
    if name == "edit_file":
        p = str(_resolve_tool_path(str(args.get("path") or ""), cwd)) if args.get("path") else ""
        return f"Edit {os.path.basename(p) or p}", "edit", ([{"path": p}] if p else None)
    if name == "list_files":
        return f"List {args.get('path') or '.'}", "search", None
    if name == "search_files":
        return f"Search `{str(args.get('pattern') or '')[:40]}`", "search", None
    if name == "flow_generate_image":
        return f"Google Flow Image ({args.get('model') or 'nano3'})", "other", None
    if name == "flow_generate_video":
        return f"Google Flow Video ({args.get('model') or 'omni-1.2-flash'})", "other", None
    if name == "flow_edit_or_extend_video":
        return f"Google Flow Video {args.get('action') or 'edit'}", "other", None
    if name == "flow_upscale":
        return f"Google Flow Upscale {args.get('kind') or ''} -> {args.get('scale') or ''}", "other", None
    if name == "flow_local_video":
        return f"FFmpeg {args.get('operation') or 'edit'}", "execute", None
    if name == "flow_accounts_status":
        return "Google Flow Accounts Status", "read", None
    if name == "flow_tool":
        return f"Google Flow {args.get('tool_name') or 'tool'}", "other", None
    if name == "fetch_drive_file":
        fid = _extract_drive_file_id(str(args.get("file_id") or "")) or str(args.get("file_id") or "")[:16]
        verb = "Probe" if args.get("probe_only") else "Download"
        return f"{verb} Drive file {fid[:16]}", "fetch", None
    return name, "other", None


def execute_agent_tool(
    name: str,
    args: dict[str, Any],
    cwd: str,
    turn: Turn,
    account: dict[str, Any] | None = None,
) -> tuple[bool, dict[str, Any]]:
    """Execute one local or Google Flow tool call and return (ok, result_dict)."""
    try:
        if name == "run_command":
            command = str(args.get("command") or "").strip()
            if not command:
                return False, {"ok": False, "error": "command is required"}
            run_cwd = str(_resolve_tool_path(str(args["cwd"]), cwd)) if args.get("cwd") else cwd
            if not os.path.isdir(run_cwd):
                os.makedirs(run_cwd, exist_ok=True)
            timeout_sec = max(5, min(600, int(args.get("timeout_sec") or 180)))
            proc = subprocess.Popen(
                ["/bin/bash", "-lc", command],
                cwd=run_cwd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                start_new_session=True,
                env=_agent_tool_env(),
            )
            turn.active_proc = proc
            try:
                stdout, stderr = proc.communicate(timeout=timeout_sec)
            except subprocess.TimeoutExpired:
                terminate_process(proc)
                return False, {"ok": False, "error": f"Command timed out after {timeout_sec}s"}
            finally:
                turn.active_proc = None
            if turn.cancelled.is_set():
                return False, {"ok": False, "error": "Cancelled by user"}
            return proc.returncode == 0, {
                "ok": proc.returncode == 0,
                "exit_code": proc.returncode,
                "stdout": (stdout or "")[-10000:],
                "stderr": (stderr or "")[-4000:],
            }

        if name == "read_file":
            raw_p = str(args.get("path") or "").strip()
            if not raw_p:
                return False, {"ok": False, "error": "path is required"}
            target = _resolve_tool_path(raw_p, cwd)
            if not target.is_file():
                return False, {"ok": False, "error": f"File not found: {target}"}
            low = target.name.lower()
            if low.endswith((".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".mov", ".mkv", ".webm", ".mp3", ".wav")):
                ffprobe = shutil.which("ffprobe")
                meta: Any = {"size_bytes": target.stat().st_size}
                if ffprobe:
                    pr = subprocess.run(
                        [ffprobe, "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", str(target)],
                        capture_output=True, text=True, timeout=20,
                    )
                    try:
                        meta["ffprobe"] = json.loads(pr.stdout)
                    except Exception:
                        pass
                return True, {"ok": True, "path": str(target), "media": True, **meta}
            text = target.read_text(encoding="utf-8", errors="replace")
            all_lines = text.splitlines()
            start = max(1, int(args.get("start_line") or 1))
            end = min(len(all_lines), int(args.get("end_line") or min(len(all_lines), start + 399)))
            numbered = "\n".join(f"{i}: {all_lines[i - 1]}" for i in range(start, end + 1))
            return True, {
                "ok": True,
                "path": str(target),
                "total_lines": len(all_lines),
                "shown": f"{start}-{end}",
                "content": numbered[:12000],
            }

        if name == "write_file":
            raw_p = str(args.get("path") or "").strip()
            if not raw_p:
                return False, {"ok": False, "error": "path is required"}
            target = _resolve_tool_path(raw_p, cwd)
            target.parent.mkdir(parents=True, exist_ok=True)
            content = str(args.get("content") or "")
            target.write_text(content, encoding="utf-8")
            return True, {"ok": True, "path": str(target), "bytes": len(content.encode("utf-8")), "lines": len(content.splitlines())}

        if name == "edit_file":
            raw_p = str(args.get("path") or "").strip()
            target_str = str(args.get("target") or "")
            replacement = str(args.get("replacement") or "")
            if not raw_p or not target_str:
                return False, {"ok": False, "error": "path and target are required"}
            target = _resolve_tool_path(raw_p, cwd)
            if not target.is_file():
                return False, {"ok": False, "error": f"File not found: {target}"}
            text = target.read_text(encoding="utf-8")
            count = text.count(target_str)
            if count == 0:
                return False, {"ok": False, "error": f"Target text not found in {target}"}
            new_text = text.replace(target_str, replacement)
            target.write_text(new_text, encoding="utf-8")
            return True, {"ok": True, "path": str(target), "replacements": count}

        if name == "list_files":
            base = _resolve_tool_path(str(args.get("path") or "."), cwd)
            if not base.is_dir():
                return False, {"ok": False, "error": f"Not a directory: {base}"}
            max_depth = max(1, min(4, int(args.get("max_depth") or 2)))
            skip = {".git", "node_modules", "dist", "__pycache__", ".venv", ".next"}
            entries: list[str] = []

            def walk(cur: Path, depth: int) -> None:
                if depth > max_depth or len(entries) >= 300:
                    return
                try:
                    kids = sorted(cur.iterdir(), key=lambda x: (not x.is_dir(), x.name.lower()))
                except OSError:
                    return
                for kid in kids:
                    if kid.name in skip:
                        continue
                    rel = str(kid.relative_to(base))
                    entries.append(rel + ("/" if kid.is_dir() else ""))
                    if kid.is_dir() and depth < max_depth:
                        walk(kid, depth + 1)

            walk(base, 1)
            return True, {"ok": True, "root": str(base), "count": len(entries), "entries": entries}

        if name == "search_files":
            pattern = str(args.get("pattern") or "").strip()
            if not pattern:
                return False, {"ok": False, "error": "pattern is required"}
            base = str(_resolve_tool_path(str(args.get("path") or "."), cwd))
            rg = shutil.which("rg")
            if rg:
                cmd = [rg, "-n", "--max-count", "100", "--color", "never"]
                if args.get("glob"):
                    cmd.extend(["-g", str(args["glob"])])
                cmd.extend([pattern, base])
                pr = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
                out = (pr.stdout or "").strip()[:12000]
                return True, {"ok": True, "matches": out or "(no matches)"}
            matches: list[str] = []
            rx = re.compile(pattern)
            for root_dir, dirs, files in os.walk(base):
                dirs[:] = [d for d in dirs if d not in (".git", "node_modules", "dist", "__pycache__")]
                for fn in files:
                    fp = os.path.join(root_dir, fn)
                    try:
                        for idx, line in enumerate(Path(fp).read_text(encoding="utf-8", errors="ignore").splitlines(), 1):
                            if rx.search(line):
                                matches.append(f"{fp}:{idx}:{line[:200]}")
                                if len(matches) >= 100:
                                    return True, {"ok": True, "matches": "\n".join(matches)}
                    except OSError:
                        continue
            return True, {"ok": True, "matches": "\n".join(matches) or "(no matches)"}

        # Google Flow & Local FFmpeg Director tools (delegated straight to gflow_mcp_server.py)
        if name in (
            "flow_accounts_status",
            "flow_generate_image",
            "flow_generate_video",
            "flow_edit_or_extend_video",
            "flow_upscale",
            "flow_local_video",
            "flow_tool",
        ):
            mod = _load_gflow_mcp_module()
            if mod is None:
                return False, {"ok": False, "error": "Google Flow bridge script (~/.t3/plugins/local/google-flow/scripts/gflow_mcp_server.py) not found."}
            if name == "flow_edit_or_extend_video":
                act = str(args.get("action") or "edit").strip().lower()
                if act == "extend":
                    mapped = {
                        "media_id": args.get("target"),
                        "prompt": args.get("prompt"),
                        "out_file": args.get("out_file"),
                        "out_dir": args.get("out_dir") or str(Path(cwd) / "google-flow-outputs"),
                        "profile": args.get("profile") or "auto",
                    }
                    res = mod.handle_tool("flow_extend_video", mapped)
                else:
                    mapped = {
                        "target": args.get("target"),
                        "prompt": args.get("prompt"),
                        "out_file": args.get("out_file"),
                        "out_dir": args.get("out_dir") or str(Path(cwd) / "google-flow-outputs"),
                        "profile": args.get("profile") or "auto",
                    }
                    res = mod.handle_tool("flow_edit_video", mapped)
            elif name == "flow_upscale":
                kind = str(args.get("kind") or "image").strip().lower()
                mapped = {
                    "media_id": args.get("media_id"),
                    "scale": args.get("scale"),
                    "project": args.get("project"),
                    "out_dir": args.get("out_dir") or str(Path(cwd) / "google-flow-outputs"),
                    "profile": args.get("profile") or "auto",
                }
                res = mod.handle_tool("flow_upscale_video" if kind == "video" else "flow_image_upscale", mapped)
            elif name == "flow_local_video":
                op = str(args.get("operation") or "").strip().lower()
                if op == "extract_frames":
                    res = mod.handle_tool(
                        "flow_extract_frames",
                        {
                            "video_path": args.get("input_path"),
                            "num_frames": args.get("num_frames") or 6,
                            "out_dir": args.get("out_dir"),
                        },
                    )
                else:
                    res = mod.handle_tool("flow_edit_local_video", args)
            elif name == "flow_tool":
                tname = str(args.get("tool_name") or "").strip()
                targs = args.get("arguments") if isinstance(args.get("arguments"), dict) else {}
                res = mod.handle_tool(tname, targs)
            else:
                call_args = dict(args)
                if name in ("flow_generate_image", "flow_generate_video") and not call_args.get("out_dir") and not call_args.get("out_file"):
                    call_args["out_dir"] = str(Path(cwd) / "google-flow-outputs")
                res = mod.handle_tool(name, call_args)
            return bool(res.get("ok", True)), res

        if name == "fetch_drive_file":
            fid = _extract_drive_file_id(str(args.get("file_id") or ""))
            if not fid:
                return False, {"ok": False, "error": "Valid Google Drive file_id or URL is required."}
            probe = _probe_drive_file(fid, account=account, timeout=10.0)
            probe_only = bool(args.get("probe_only"))
            if probe_only:
                if probe.get("ok") and shutil.which("ffprobe"):
                    ff_cmd = [
                        "ffprobe",
                        "-v",
                        "error",
                        "-show_entries",
                        "format=duration,size,bit_rate:stream=codec_type,codec_name,width,height,r_frame_rate",
                        "-of",
                        "json",
                        probe["direct_url"],
                    ]
                    try:
                        ffp = subprocess.run(ff_cmd, capture_output=True, text=True, timeout=20, check=False)
                        if ffp.returncode == 0 and ffp.stdout.strip():
                            probe["ffprobe"] = json.loads(ffp.stdout)
                    except Exception:  # noqa: BLE001
                        pass
                return bool(probe.get("ok")), probe

            filename = probe.get("filename") if probe.get("ok") else f"{fid}.bin"
            safe_name = re.sub(r"[^\w.\-]+", "_", str(filename or f"{fid}.bin")).strip("._") or f"{fid}.bin"
            if args.get("output_path"):
                out_path = _resolve_tool_path(str(args["output_path"]), cwd)
            else:
                out_path = (Path(cwd) / ".agx_downloads" / safe_name).resolve()
            out_path.parent.mkdir(parents=True, exist_ok=True)
            direct_url = probe["direct_url"]
            timeout_sec = max(30, min(1200, int(args.get("timeout_sec") or 600)))
            curl_cmd = ["curl", "-fSL", "--retry", "2", "-C", "-", "-A", "Mozilla/5.0"]
            if probe.get("auth_mode") == "cookie":
                cookie_val = _read_account_cookie(account)
                if cookie_val:
                    curl_cmd.extend(["-H", f"Cookie: {cookie_val}"])
            curl_cmd.extend(["-o", str(out_path), direct_url])
            proc = subprocess.Popen(
                curl_cmd,
                cwd=cwd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                start_new_session=True,
                env=_agent_tool_env(),
            )
            turn.active_proc = proc
            try:
                _, stderr = proc.communicate(timeout=timeout_sec)
            except subprocess.TimeoutExpired:
                terminate_process(proc)
                return False, {"ok": False, "error": f"Drive download timed out after {timeout_sec}s", "partial_path": str(out_path)}
            finally:
                turn.active_proc = None
            if proc.returncode != 0 or not out_path.exists():
                return False, {
                    "ok": False,
                    "error": f"curl exited with {proc.returncode}: {(stderr or '')[-500:]}",
                    "file_id": fid,
                }
            res_obj: dict[str, Any] = {
                "ok": True,
                "file_id": fid,
                "path": str(out_path),
                "filename": out_path.name,
                "size_bytes": out_path.stat().st_size,
                "size_mb": round(out_path.stat().st_size / (1024 * 1024), 2),
            }
            if shutil.which("ffprobe"):
                try:
                    ffp = subprocess.run(
                        [
                            "ffprobe",
                            "-v",
                            "error",
                            "-show_entries",
                            "format=duration,size:stream=codec_type,codec_name,width,height,r_frame_rate",
                            "-of",
                            "json",
                            str(out_path),
                        ],
                        capture_output=True,
                        text=True,
                        timeout=15,
                        check=False,
                    )
                    if ffp.returncode == 0 and ffp.stdout.strip():
                        res_obj["ffprobe"] = json.loads(ffp.stdout)
                except Exception:  # noqa: BLE001
                    pass
            return True, res_obj

        return False, {"ok": False, "error": f"Unknown tool: {name}"}
    except Exception as exc:  # noqa: BLE001
        return False, {"ok": False, "error": f"{type(exc).__name__}: {exc}"}


GEMINI_CONNECTORS_URL = "https://gemini.google.com/customize/connectors"

# Maps normalized app/extension aliases (English & Arabic) -> (Gemini connector card name, friendly display label)
GEMINI_CONNECTOR_ALIASES: dict[str, tuple[str, str]] = {
    "google workspace": ("Google Workspace", "Google Workspace (Drive, Gmail, Docs, Calendar, Keep, Tasks)"),
    "workspace": ("Google Workspace", "Google Workspace (Drive, Gmail, Docs, Calendar, Keep, Tasks)"),
    "google drive": ("Google Workspace", "Google Drive (via Google Workspace)"),
    "drive": ("Google Workspace", "Google Drive (via Google Workspace)"),
    "google-drive": ("Google Workspace", "Google Drive (via Google Workspace)"),
    "gmail": ("Google Workspace", "Gmail (via Google Workspace)"),
    "google docs": ("Google Workspace", "Google Docs (via Google Workspace)"),
    "docs": ("Google Workspace", "Google Docs (via Google Workspace)"),
    "google sheets": ("Google Workspace", "Google Sheets (via Google Workspace)"),
    "sheets": ("Google Workspace", "Google Sheets (via Google Workspace)"),
    "google slides": ("Google Workspace", "Google Slides (via Google Workspace)"),
    "slides": ("Google Workspace", "Google Slides (via Google Workspace)"),
    "google calendar": ("Google Workspace", "Google Calendar (via Google Workspace)"),
    "calendar": ("Google Workspace", "Google Calendar (via Google Workspace)"),
    "google keep": ("Google Workspace", "Google Keep (via Google Workspace)"),
    "keep": ("Google Workspace", "Google Keep (via Google Workspace)"),
    "google tasks": ("Google Workspace", "Google Tasks (via Google Workspace)"),
    "tasks": ("Google Workspace", "Google Tasks (via Google Workspace)"),
    "جوجل درايف": ("Google Workspace", "Google Drive (via Google Workspace)"),
    "درايف": ("Google Workspace", "Google Drive (via Google Workspace)"),
    "جيميل": ("Google Workspace", "Gmail (via Google Workspace)"),
    "مستندات جوجل": ("Google Workspace", "Google Docs (via Google Workspace)"),
    "مساحة عمل جوجل": ("Google Workspace", "Google Workspace (Drive, Gmail, Docs)"),
    "search services": ("Search services", "Google Search Services (Search, Maps, Flights, Hotels)"),
    "google search": ("Search services", "Google Search Services (Search, Maps, Flights, Hotels)"),
    "google maps": ("Search services", "Google Maps (via Search services)"),
    "maps": ("Search services", "Google Maps (via Search services)"),
    "google flights": ("Search services", "Google Flights (via Search services)"),
    "flights": ("Search services", "Google Flights (via Search services)"),
    "google hotels": ("Search services", "Google Hotels (via Search services)"),
    "hotels": ("Search services", "Google Hotels (via Search services)"),
    "google shopping": ("Search services", "Google Shopping (via Search services)"),
    "google news": ("Search services", "Google News (via Search services)"),
    "خرائط جوجل": ("Search services", "Google Maps (via Search services)"),
    "google photos": ("Google Photos", "Google Photos"),
    "photos": ("Google Photos", "Google Photos"),
    "صور جوجل": ("Google Photos", "Google Photos"),
    "youtube music": ("YouTube Music", "YouTube Music"),
    "youtube": ("YouTube", "YouTube"),
    "يوتيوب": ("YouTube", "YouTube"),
    "google contacts": ("Contacts", "Google Contacts"),
    "contacts": ("Contacts", "Google Contacts"),
    "جهات الاتصال": ("Contacts", "Google Contacts"),
    "github": ("GitHub", "GitHub"),
    "canva": ("Canva", "Canva"),
    "dropbox": ("Dropbox", "Dropbox"),
    "shopify": ("Shopify", "Shopify"),
    "adobe": ("Adobe", "Adobe"),
    "google ads": ("Google Ads", "Google Ads"),
    "google business profile": ("Google Business Profile", "Google Business Profile"),
    "any.do": ("Any.do", "Any.do"),
    "granola": ("Granola", "Granola"),
    "hootsuite": ("Hootsuite", "Hootsuite"),
    "picsart": ("Picsart", "Picsart"),
    "vistaprint": ("VistaPrint", "VistaPrint"),
    "webflow": ("Webflow", "Webflow"),
    "wispr": ("Wispr", "Wispr"),
    "wix": ("Wix", "Wix"),
    "monday.com": ("monday.com", "monday.com"),
    "xero": ("Xero", "Xero"),
    "fever": ("Fever", "Fever"),
}

AGX_AVAILABLE_COMMANDS: list[dict[str, Any]] = [
    {
        "name": "apps",
        "description": "List installed and available Gemini Web Connected Apps (Google Workspace/Drive, YouTube, Photos, etc.)",
    },
    {
        "name": "connect",
        "description": "Connect/turn on a Gemini Web app right from chat (e.g. /connect drive, /connect workspace, /connect youtube)",
        "input": {"hint": "<drive|workspace|gmail|youtube|photos|maps|contacts|github|...>"},
    },
]


def advertise_commands(session_id: str) -> None:
    send(
        method="session/update",
        params={
            "sessionId": session_id,
            "update": {
                "sessionUpdate": "available_commands_update",
                "availableCommands": AGX_AVAILABLE_COMMANDS,
            },
        },
    )


def resolve_connector_name(raw_name: str) -> tuple[str, str] | None:
    cleaned = re.sub(r"[\s_\-]+", " ", (raw_name or "").strip().strip("\"'`.,!؟?")).lower()
    cleaned = re.sub(r"^(?:the|a|an|app|extension|connector|تطبيق|إضافة|أداة)\s+", "", cleaned).strip()
    cleaned = re.sub(r"\s+(?:app|extension|connector|tool|integration)$", "", cleaned).strip()
    if not cleaned:
        return None
    if cleaned in GEMINI_CONNECTOR_ALIASES:
        return GEMINI_CONNECTOR_ALIASES[cleaned]
    for alias, target in GEMINI_CONNECTOR_ALIASES.items():
        if alias in cleaned or cleaned in alias:
            return target
    return None


def unwrap_t3_user_prompt(raw: str) -> str:
    """Extract the clean user message from T3 Code's system instruction XML wrapper."""
    text = (raw or "").strip()
    if not text:
        return ""
    m = re.search(r"<user_request>\s*(.*?)\s*</user_request>", text, re.S)
    if m:
        extracted = m.group(1).strip()
        if extracted:
            return extracted
    cleaned = re.sub(
        r"<(?:t3_code_instructions|t3_active_plugins|runtime_info|pull_request_linking)>.*?</(?:t3_code_instructions|t3_active_plugins|runtime_info|pull_request_linking)>",
        "",
        text,
        flags=re.S,
    ).strip()
    return cleaned or text


def detect_connector_hint_from_prompt(prompt_text: str) -> tuple[str, str] | None:
    """Infer a Google connector from explicit URLs or @mentions in the user's prompt."""
    low = (prompt_text or "").lower()
    if any(
        tok in low
        for tok in (
            "drive.google.com",
            "docs.google.com",
            "sheets.google.com",
            "slides.google.com",
            "mail.google.com",
            "calendar.google.com",
            "@google-drive",
            "@google-workspace",
            "@gmail",
            "@google-docs",
        )
    ):
        return ("Google Workspace", "Google Drive / Workspace")
    if any(tok in low for tok in ("photos.google.com", "@google-photos")):
        return ("Google Photos", "Google Photos")
    if any(tok in low for tok in ("youtube.com", "youtu.be", "@youtube")):
        return ("YouTube", "YouTube")
    return None


def detect_gemini_app_permission(reply_text: str, prompt_text: str = "") -> tuple[str, str] | None:
    """Detect when Gemini Web asks for permission to turn on/connect an app or extension."""
    text = (reply_text or "").strip()
    if not text or len(text) > 1000:
        return None
    low = text.lower()

    en_patterns = (
        r"(?:i(?:'|’)ll |i will |i )?need your permission to (?:turn on|enable|connect|use|access) (?:the )?([^\.\n!?]{2,60})",
        r"(?:please |first,?\s*)?(?:turn on|enable|connect) (?:the )?([^\.\n!?]{2,60}?)\s+(?:app|extension|connector)(?:\s+in gemini|\s+first|\.|!|\?|$)",
        r"don(?:'|’)t have (?:access|permission) to (?:use |access )?(?:your )?([^\.\n!?]{2,60})",
        r"permission to turn on (?:the )?([^\.\n!?]{2,60})",
        r"connect (?:your )?([^\.\n!?]{2,50}?) (?:to|in) gemini",
    )
    for pat in en_patterns:
        m = re.search(pat, low)
        if m:
            resolved = resolve_connector_name(m.group(1))
            if resolved:
                return resolved

    ar_patterns = (
        r"(?:إذنك|أذنك|صلاحية|موافقتك).{0,35}(?:لتشغيل|لتفعيل|لربط|لاستخدام|للوصول إلى|للوصول لـ)\s*(?:تطبيق|إضافة)?\s*([^\.\n،!؟]{2,60})",
        r"(?:يرجى|أحتاج|تحتاج).{0,25}(?:تفعيل|تشغيل|ربط)\s+(?:تطبيق|إضافة)?\s*([^\.\n،!؟]{2,60})",
    )
    for pat in ar_patterns:
        m = re.search(pat, text)
        if m:
            resolved = resolve_connector_name(m.group(1))
            if resolved:
                return resolved

    # Fallback: explicit permission wording + known connector mentioned in reply or prompt
    has_perm_cue = any(
        cue in low
        for cue in (
            "need your permission",
            "permission to turn on",
            "turn on the ",
            "connected apps",
            "extensions settings",
            "إذنك لتشغيل",
            "صلاحية لتشغيل",
            "تفعيل تطبيق",
        )
    )
    if has_perm_cue:
        combined = f"{text}\n{prompt_text}".lower()
        for alias, target in GEMINI_CONNECTOR_ALIASES.items():
            if len(alias) >= 4 and alias in combined:
                return target
    return None


def _browser_env() -> dict[str, str]:
    env = os.environ.copy()
    if len(env.get("TMPDIR", "")) > 40 and os.path.isdir("/tmp"):
        env["TMPDIR"] = "/tmp"
    return env


def _open_connectors_cdp(
    account: dict[str, Any],
    cancel_event: threading.Event | None = None,
) -> tuple[subprocess.Popen[Any], MinimalCdpClient, Path] | tuple[None, None, None]:
    browser_bin, is_snap_brave = find_chromium_browser()
    profile_dir = browser_profile_dir(account, is_snap_brave)
    if not profile_dir.exists():
        return None, None, None
    cleanup_profile_browsers(profile_dir)

    cdp_port = allocate_loopback_port()
    proc = subprocess.Popen(
        [
            browser_bin,
            f"--user-data-dir={profile_dir}",
            f"--remote-debugging-port={cdp_port}",
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "--window-size=1280,900",
            GEMINI_CONNECTORS_URL,
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        env=_browser_env(),
    )
    with _ACTIVE_LOGIN_LOCK:
        _ACTIVE_LOGIN_PROCS.add(proc)

    ws_url: str | None = None
    ready_deadline = time.monotonic() + 12.0
    while time.monotonic() < ready_deadline:
        if cancel_event and cancel_event.is_set():
            break
        if proc.poll() is not None:
            break
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/list", timeout=1.0) as res:
                targets = json.load(res)
            for t in targets:
                if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                    ws_url = str(t["webSocketDebuggerUrl"])
                    break
            if ws_url:
                break
        except Exception:  # noqa: BLE001
            time.sleep(0.25)

    if not ws_url:
        with _ACTIVE_LOGIN_LOCK:
            _ACTIVE_LOGIN_PROCS.discard(proc)
        terminate_process(proc)
        cleanup_profile_browsers(profile_dir)
        return None, None, None

    cdp = MinimalCdpClient(ws_url, timeout=15.0)
    hydrate_deadline = time.monotonic() + 20.0
    while time.monotonic() < hydrate_deadline:
        if cancel_event and cancel_event.is_set():
            break
        if proc.poll() is not None:
            break
        try:
            ev = cdp.call(
                "Runtime.evaluate",
                {
                    "expression": (
                        "JSON.stringify({"
                        "url: location.href,"
                        "addCount: document.querySelectorAll('button[aria-label^=\"Add \"]').length,"
                        "titleCount: document.querySelectorAll('span.title-text').length"
                        "})"
                    ),
                    "returnByValue": True,
                },
            )
            info = json.loads(ev.get("result", {}).get("value") or "{}")
            url = str(info.get("url") or "")
            if "accounts.google.com" in url:
                break
            if int(info.get("addCount") or 0) > 0 or int(info.get("titleCount") or 0) >= 8:
                time.sleep(0.8)
                break
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.5)
    return proc, cdp, profile_dir


def _close_connectors_cdp(proc: subprocess.Popen[Any] | None, cdp: MinimalCdpClient | None, profile_dir: Path | None) -> None:
    if cdp is not None:
        try:
            cdp.call("Browser.close")
        except OSError:
            pass
        cdp.close()
    if proc is not None:
        with _ACTIVE_LOGIN_LOCK:
            _ACTIVE_LOGIN_PROCS.discard(proc)
        terminate_process(proc)
    if profile_dir is not None:
        cleanup_profile_browsers(profile_dir)


def list_gemini_connectors(account: dict[str, Any], cancel_event: threading.Event | None = None) -> dict[str, Any]:
    """Read installed and available Gemini Web connectors for this account."""
    proc, cdp, profile_dir = _open_connectors_cdp(account, cancel_event)
    if proc is None or cdp is None:
        return {"ok": False, "error": "Could not open saved browser profile for this Google account."}
    try:
        ev = cdp.call(
            "Runtime.evaluate",
            {
                "expression": """(() => {
                    const url = location.href;
                    if (url.includes('accounts.google.com')) return JSON.stringify({ok: false, error: 'session_expired', url});
                    const addNames = Array.from(document.querySelectorAll('button[aria-label^="Add "]'))
                        .map(b => (b.getAttribute('aria-label') || '').replace(/^Add\\s+/i, '').trim())
                        .filter(Boolean);
                    const addSet = new Set(addNames.map(n => n.toLowerCase()));
                    const allTitles = Array.from(document.querySelectorAll('span.title-text'))
                        .map(s => (s.innerText || '').trim())
                        .filter(Boolean);
                    const navNoise = new Set(['New chat','Library','Images','Scheduled','Customize','More','Activity','Business','Productivity suite','Travel planning']);
                    const installed = allTitles.filter(t => !navNoise.has(t) && !addSet.has(t.toLowerCase()));
                    return JSON.stringify({ok: true, url, installed, available: addNames});
                })()""",
                "returnByValue": True,
            },
        )
        return json.loads(ev.get("result", {}).get("value") or '{"ok": false, "error": "empty"}')
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc)}
    finally:
        _close_connectors_cdp(proc, cdp, profile_dir)


def connect_gemini_app(
    account: dict[str, Any],
    connector_name: str,
    cancel_event: threading.Event | None = None,
) -> tuple[bool, str]:
    """Turn on/connect a Gemini Web connector headlessly using this account's saved browser profile."""
    proc, cdp, profile_dir = _open_connectors_cdp(account, cancel_event)
    if proc is None or cdp is None:
        return False, "Could not launch this account's saved browser profile. Try signing in again."
    try:
        ev_url = cdp.call("Runtime.evaluate", {"expression": "location.href", "returnByValue": True})
        cur_url = str(ev_url.get("result", {}).get("value") or "")
        if "accounts.google.com" in cur_url:
            return False, "Google browser session expired. Click Sign in on this provider in T3 Code first."

        target_json = json.dumps(connector_name)
        ev_click = cdp.call(
            "Runtime.evaluate",
            {
                "expression": f"""(() => {{
                    const target = {target_json};
                    const targetLow = target.toLowerCase();
                    const buttons = Array.from(document.querySelectorAll('button[aria-label]'));
                    const addBtn = buttons.find(b => (b.getAttribute('aria-label') || '').trim().toLowerCase() === ('add ' + targetLow))
                        || buttons.find(b => {{
                            const al = (b.getAttribute('aria-label') || '').trim().toLowerCase();
                            return al.startsWith('add ') && al.includes(targetLow);
                        }});
                    if (!addBtn) {{
                        const titles = Array.from(document.querySelectorAll('span.title-text')).map(s => (s.innerText || '').trim().toLowerCase());
                        if (titles.includes(targetLow)) {{
                            return JSON.stringify({{status: 'already_connected'}});
                        }}
                        return JSON.stringify({{status: 'not_found'}});
                    }}
                    addBtn.scrollIntoView({{block: 'center'}});
                    addBtn.click();
                    return JSON.stringify({{status: 'clicked_add', label: addBtn.getAttribute('aria-label')}});
                }})()""",
                "returnByValue": True,
            },
        )
        click_res = json.loads(ev_click.get("result", {}).get("value") or "{}")
        status = click_res.get("status")
        if status == "already_connected":
            return True, "already_connected"
        if status != "clicked_add":
            return False, f"Connector '{connector_name}' was not found on gemini.google.com/customize/connectors."

        # Wait for confirmation dialog ("Connect" / "Continue" / "Allow" / "Turn on") or immediate activation
        confirm_clicked = False
        deadline = time.monotonic() + 14.0
        while time.monotonic() < deadline:
            if cancel_event and cancel_event.is_set():
                return False, "cancelled"
            ev_check = cdp.call(
                "Runtime.evaluate",
                {
                    "expression": f"""(() => {{
                        const url = location.href;
                        const targetLow = {target_json}.toLowerCase();
                        const stillHasAdd = Array.from(document.querySelectorAll('button[aria-label]'))
                            .some(b => (b.getAttribute('aria-label') || '').trim().toLowerCase() === ('add ' + targetLow));
                        const dialogBtns = Array.from(document.querySelectorAll('[role="dialog"] button, mat-dialog-container button, .cdk-overlay-pane button'));
                        const confirmWords = ['connect', 'continue', 'allow', 'turn on', 'enable', 'agree', 'accept', 'اتصال', 'ربط', 'متابعة', 'تفعيل', 'سماح', 'موافق'];
                        let clicked = null;
                        for (const b of dialogBtns) {{
                            const txt = (b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                            if (!txt || b.disabled) continue;
                            if (confirmWords.includes(txt) || confirmWords.some(w => txt === w || txt.startsWith(w + ' '))) {{
                                b.click();
                                clicked = txt;
                                break;
                            }}
                        }}
                        return JSON.stringify({{url, stillHasAdd, clicked, dialogCount: dialogBtns.length}});
                    }})()""",
                    "returnByValue": True,
                },
            )
            st = json.loads(ev_check.get("result", {}).get("value") or "{}")
            st_url = str(st.get("url") or "")
            if st_url and "gemini.google.com" not in st_url:
                return False, f"Connector '{connector_name}' requires external third-party OAuth sign-in ({st_url})."
            if st.get("clicked"):
                confirm_clicked = True
                time.sleep(1.5)
                continue
            if not st.get("stillHasAdd"):
                # Sync refreshed cookies back into agx so the gateway picks up updated session state.
                try:
                    cookies_res = cdp.call("Storage.getCookies")
                    cookie_header, cookie_names = build_google_cookie_header(cookies_res.get("cookies", []))
                    if "__Secure-1PSID" in cookie_names and cookie_header:
                        run_agx_cli(account, ["login", "--from-stdin"], stdin_text=cookie_header, timeout=25.0)
                except Exception:  # noqa: BLE001
                    pass
                return True, "connected"
            time.sleep(0.5)

        if confirm_clicked:
            return True, "connected"
        return False, f"Timed out waiting for '{connector_name}' connection confirmation on Gemini Web."
    except Exception as exc:  # noqa: BLE001
        return False, f"Failed to connect '{connector_name}': {exc}"
    finally:
        _close_connectors_cdp(proc, cdp, profile_dir)


def terminate_process(proc: subprocess.Popen[Any] | None) -> None:
    if proc is None:
        return
    try:
        pgid = os.getpgid(proc.pid)
        os.killpg(pgid, signal.SIGTERM)
    except OSError:
        try:
            proc.terminate()
        except OSError:
            pass
    try:
        proc.wait(timeout=3)
    except Exception:  # noqa: BLE001
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass


def cleanup_profile_browsers(profile_dir: Path) -> None:
    """Terminate any lingering browser process holding this slot's isolated user-data-dir and clear stale locks."""
    marker = f"--user-data-dir={profile_dir}".encode("utf-8")
    killed_any = False
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        try:
            argv = (entry / "cmdline").read_bytes().split(b"\x00")
        except OSError:
            continue
        if not argv or not argv[0]:
            continue
        exe = os.path.basename(argv[0].decode("utf-8", errors="ignore"))
        if exe not in ("brave", "chrome", "chromium", "msedge"):
            continue
        if any(arg == marker for arg in argv[1:]):
            try:
                os.kill(pid, signal.SIGTERM)
                killed_any = True
            except OSError:
                pass
    if killed_any:
        time.sleep(0.6)
    for lock_name in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
        (profile_dir / lock_name).unlink(missing_ok=True)


def cleanup_login_browsers() -> None:
    with _ACTIVE_LOGIN_LOCK:
        procs = list(_ACTIVE_LOGIN_PROCS)
        _ACTIVE_LOGIN_PROCS.clear()
    for proc in procs:
        terminate_process(proc)


def write_private_json(target: Path, data: dict[str, Any], expected: bytes | None = None) -> None:
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, delete=False) as handle:
        pending = Path(handle.name)
        try:
            os.chmod(pending, 0o600)
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.close()
            if expected is not None and target.read_bytes() != expected:
                raise RuntimeError(f"{target.name} changed during setup. Run the setup command again.")
            os.replace(pending, target)
        finally:
            pending.unlink(missing_ok=True)


def session_file(session_id: str) -> Path:
    if not isinstance(session_id, str) or len(session_id) != 32 or any(ch not in "0123456789abcdef" for ch in session_id):
        raise RpcError(-32602, "Invalid AGX session ID.")
    return SESSION_DIR / f"{session_id}.json"


def load_session(session_id: str) -> dict[str, Any]:
    try:
        return json.loads(session_file(session_id).read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise RpcError(-32602, "AGX session was not found.") from error


def save_session(session_id: str, session: dict[str, Any]) -> None:
    write_private_json(session_file(session_id), session)


def load_accounts() -> list[dict[str, Any]]:
    data = json.loads(ACCOUNTS_FILE.read_text(encoding="utf-8"))
    accounts = data.get("accounts")
    if not isinstance(accounts, list) or not accounts:
        raise RuntimeError(f"No accounts defined in {ACCOUNTS_FILE}.")
    return accounts


def _safe_profile_slug(raw: str) -> str:
    cleaned = "".join(ch if (ch.isalnum() or ch in "-_") else "-" for ch in raw.strip())
    return cleaned.strip("-_") or "default"


def resolve_slot_account(slot_hint: str | None = None) -> dict[str, Any]:
    # Support dynamic per-instance env configuration from T3 Code's built-in Google Gemini Web driver.
    env_home = os.environ.get("AGX_HOME", "").strip()
    env_port = os.environ.get("AGX_GATEWAY_PORT", "").strip()
    if env_home and env_port.isdigit():
        instance_id = os.environ.get("AGX_INSTANCE_ID", "").strip() or Path(env_home).name
        label = os.environ.get("AGX_LABEL", "").strip() or f"Google {instance_id}"
        slot_num_raw = os.environ.get("AGX_GOOGLE_SLOT", "").strip()
        slot_num: int | str = int(slot_num_raw) if slot_num_raw.isdigit() else instance_id
        profile_name = (
            f"agx-google-slot-{slot_num}"
            if isinstance(slot_num, int)
            else f"agx-google-{_safe_profile_slug(instance_id)}"
        )
        return {
            "slot": slot_num,
            "t3_instance_id": instance_id,
            "t3_label": label,
            "agx_home": env_home,
            "gateway_port": int(env_port),
            "profile_name": profile_name,
        }

    accounts = load_accounts()
    raw = (slot_hint or os.environ.get("AGX_GOOGLE_SLOT") or "").strip()
    if not raw:
        return accounts[0]
    for account in accounts:
        if (
            str(account.get("slot")) == raw
            or str(account.get("t3_instance_id") or "") == raw
            or str(account.get("opencode_provider") or "") == raw
        ):
            return account
    raise RuntimeError(f"Unknown AGX Google slot: {raw}")


def find_chromium_browser() -> tuple[str, bool]:
    """Return (executable_path, is_snap_brave)."""
    override = os.environ.get("AGX_LOGIN_BROWSER", "").strip()
    if override and Path(override).exists():
        return override, "/snap/brave" in override or override == "/snap/bin/brave"

    candidates = (
        ("google-chrome-stable", False),
        ("google-chrome", False),
        ("chromium", False),
        ("chromium-browser", False),
        ("brave-browser", False),
        ("/snap/bin/brave", True),
        ("brave", False),
        ("microsoft-edge-stable", False),
        ("microsoft-edge", False),
    )
    for name, is_snap in candidates:
        resolved = name if name.startswith("/") else shutil.which(name)
        if resolved and Path(resolved).exists():
            snap_flag = is_snap or resolved.startswith("/snap/")
            return resolved, snap_flag
    raise RpcError(
        -32603,
        "No supported Chromium browser (Chrome, Chromium, Brave, or Edge) was found for Google sign-in.",
    )


def browser_profile_dir(account: dict[str, Any], is_snap_brave: bool) -> Path:
    profile_name = str(account.get("profile_name") or "").strip()
    if not profile_name:
        slot = account.get("slot")
        profile_name = (
            f"agx-google-slot-{slot}"
            if isinstance(slot, int) or (isinstance(slot, str) and slot.isdigit())
            else f"agx-google-{_safe_profile_slug(str(account.get('t3_instance_id') or slot or 'default'))}"
        )
    if is_snap_brave:
        # Snap-confined Brave blocks dot-directories under $HOME, so store per-account profiles under ~/snap/brave/common.
        return Path.home() / "snap" / "brave" / "common" / profile_name
    return Path(account["agx_home"]).expanduser() / "browser-profile"


def allocate_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class MinimalCdpClient:
    """Tiny loopback-only RFC6455 JSON-RPC client for Chrome DevTools Protocol."""

    def __init__(self, ws_url: str, timeout: float = 10.0) -> None:
        parsed = urllib.parse.urlparse(ws_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 80
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        self._sock = socket.create_connection((host, port), timeout=timeout)
        self._sock.settimeout(timeout)
        self._next_id = 0

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        handshake = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self._sock.sendall(handshake.encode("ascii"))

        response = b""
        while b"\r\n\r\n" not in response:
            chunk = self._sock.recv(4096)
            if not chunk:
                raise OSError("CDP WebSocket closed during handshake.")
            response += chunk
        header_bytes, self._buf = response.split(b"\r\n\r\n", 1)
        status_line = header_bytes.split(b"\r\n", 1)[0]
        if b"101" not in status_line:
            raise OSError(f"CDP WebSocket handshake rejected: {status_line!r}")

        expected_accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        if expected_accept.encode("ascii") not in header_bytes:
            raise OSError("Invalid CDP WebSocket accept header.")

    def _read_exact(self, size: int) -> bytes:
        while len(self._buf) < size:
            chunk = self._sock.recv(max(4096, size - len(self._buf)))
            if not chunk:
                raise OSError("CDP WebSocket connection closed.")
            self._buf += chunk
        out = self._buf[:size]
        self._buf = self._buf[size:]
        return out

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        mask = os.urandom(4)
        header = bytearray([0x80 | opcode])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self._sock.sendall(bytes(header) + masked)

    def _recv_message(self) -> str:
        fragments: list[bytes] = []
        while True:
            b1, b2 = self._read_exact(2)
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else b""
            payload = self._read_exact(length)
            if masked:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
            if opcode == 0x8:
                raise OSError("CDP WebSocket closed by browser.")
            if opcode == 0x9:
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:
                continue
            fragments.append(payload)
            if fin:
                return b"".join(fragments).decode("utf-8")

    def call(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        self._next_id += 1
        req_id = self._next_id
        payload = json.dumps({"id": req_id, "method": method, "params": params or {}}).encode("utf-8")
        self._send_frame(0x1, payload)
        while True:
            msg = json.loads(self._recv_message())
            if msg.get("id") == req_id:
                if "error" in msg:
                    raise OSError(str(msg["error"]))
                return msg.get("result") or {}

    def close(self) -> None:
        try:
            self._send_frame(0x8, b"")
        except OSError:
            pass
        try:
            self._sock.close()
        except OSError:
            pass


def build_google_cookie_header(cdp_cookies: list[dict[str, Any]]) -> tuple[str, set[str]]:
    """Filter CDP cookies to the Google/Gemini whitelist and build a Cookie header."""
    selected: dict[str, tuple[int, str]] = {}
    for cookie in cdp_cookies:
        name = str(cookie.get("name") or "")
        if name not in GOOGLE_COOKIE_WHITELIST_SET:
            continue
        domain = str(cookie.get("domain") or "").lower()
        if domain not in ALLOWED_GOOGLE_HOSTS:
            continue
        value = str(cookie.get("value") or "")
        if not value:
            continue
        # Prefer gemini.google.com over .google.com if a cookie exists on both.
        priority = 2 if "gemini.google.com" in domain else 1
        previous = selected.get(name)
        if previous is None or priority >= previous[0]:
            selected[name] = (priority, value)

    ordered = [f"{name}={selected[name][1]}" for name in GOOGLE_COOKIE_WHITELIST if name in selected]
    return "; ".join(ordered), set(selected.keys())


def is_gemini_app_url(url: str) -> bool:
    if not url:
        return False
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        return False
    host = (parsed.hostname or "").lower()
    return host == "gemini.google.com"


def run_agx_cli(account: dict[str, Any], args: list[str], stdin_text: str | None = None, timeout: float = 45.0) -> subprocess.CompletedProcess[str]:
    agx_home = Path(account["agx_home"]).expanduser()
    agx_home.mkdir(mode=0o700, parents=True, exist_ok=True)
    env = dict(os.environ)
    env["AGX_HOME"] = str(agx_home)
    return subprocess.run(
        [sys.executable, str(AGX_CLI), *args],
        input=stdin_text,
        capture_output=True,
        text=True,
        env=env,
        timeout=timeout,
        check=False,
    )


def ensure_gateway_running(account: dict[str, Any]) -> dict[str, Any]:
    port = int(account["gateway_port"])
    try:
        return fetch_gateway_health(port, timeout=3.0)
    except OSError:
        pass

    agx_home = Path(account["agx_home"]).expanduser()
    if not (agx_home / "gateway_config.json").is_file():
        run_agx_cli(
            account,
            ["gateway", "init", "--host", "127.0.0.1", "--port", str(port), "--feature-mode", "chat"],
            timeout=20.0,
        )
    run_agx_cli(
        account,
        ["gateway", "start", "--daemon", "--host", "127.0.0.1", "--port", str(port), "--feature-mode", "chat"],
        timeout=20.0,
    )

    deadline = time.monotonic() + 8.0
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            return fetch_gateway_health(port, timeout=2.0)
        except OSError as error:
            last_error = error
            time.sleep(0.25)
    raise RpcError(-32603, f"Could not reach the local AGX gateway for {account['t3_label']} on port {port}.") from last_error


def fetch_gateway_health(port: int, timeout: float = 3.0) -> dict[str, Any]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", "/health")
        with conn.getresponse() as response:
            if response.status != 200:
                raise OSError(f"Gateway /health returned HTTP {response.status}")
            return json.loads(response.read())
    finally:
        conn.close()


def read_gateway_api_key(account: dict[str, Any]) -> str:
    config_path = Path(account["agx_home"]).expanduser() / "gateway_config.json"
    if not config_path.is_file():
        run_agx_cli(account, ["gateway", "init", "--host", "127.0.0.1", "--port", str(account["gateway_port"])], timeout=20.0)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    key = next((entry["key"] for entry in config.get("keys", []) if entry.get("enabled", True) and entry.get("key")), None)
    if not key:
        raise RpcError(-32603, f"The local gateway key for {account['t3_label']} is missing.")
    return str(key)


def fetch_account_models(account: dict[str, Any]) -> list[tuple[str, str]]:
    """Read only the real live Gemini Web models available on this account (no legacy 2.5 compat aliases)."""
    state_path = Path(account["agx_home"]).expanduser() / "session_state.json"
    if state_path.is_file():
        try:
            state = json.loads(state_path.read_text(encoding="utf-8"))
            avail = state.get("available_models")
            if isinstance(avail, list) and avail:
                category_map: dict[str, tuple[int, str, str]] = {
                    "MODE_CATEGORY_ULTRA": (0, "gemini-4-carbon", "Gemini 4 Carbon"),
                    "MODE_CATEGORY_PRO": (1, "gemini-4-neon", "Gemini 4 Neon"),
                    "MODE_CATEGORY_THINKING": (2, "gemini-thinking", "Gemini Thinking"),
                    "MODE_CATEGORY_FAST_DYNAMIC_THINKING": (3, "gemini-4-hydrogen", "Gemini 4 Hydrogen"),
                    "MODE_CATEGORY_FAST": (4, "gemini-4-hydrogen", "Gemini 4 Hydrogen"),
                    "MODE_CATEGORY_AUTO": (5, "gemini-auto", "Gemini Auto"),
                    "MODE_CATEGORY_FLASH_LITE": (5, "gemini-auto", "Gemini Auto"),
                }
                ranked: list[tuple[int, str, str]] = []
                seen_ids: set[str] = set()
                for rec in avail:
                    if not isinstance(rec, dict):
                        continue
                    cat = str(rec.get("mode_category") or "").strip()
                    title = str(rec.get("title") or "").strip()
                    desc = str(rec.get("description") or "").strip()
                    raw_id = str(rec.get("id") or "").strip()
                    if cat in category_map:
                        rank, slug, default_label = category_map[cat]
                        label = desc if (desc and len(desc) <= 28 and "." not in desc and title and title.lower() in desc.lower()) else (title or default_label)
                        if not label.lower().startswith("gemini"):
                            label = f"Gemini {label}"
                    elif raw_id:
                        rank, slug = 10, raw_id
                        label = title or desc or raw_id
                    else:
                        continue
                    if slug in seen_ids:
                        continue
                    seen_ids.add(slug)
                    ranked.append((rank, slug, label))
                if ranked:
                    ranked.sort(key=lambda item: item[0])
                    return [(slug, label) for _, slug, label in ranked]
        except (OSError, ValueError, TypeError):
            pass

    # If available_models was empty (e.g. otAQ7b was temporarily unavailable during sync),
    # return the clean base Gemini Web models without Ultra/suffix duplicates or 2.5 compat aliases.
    return list(FALLBACK_MODELS)


_LAST_SILENT_REFRESH: dict[str, float] = {}


def try_silent_cookie_refresh(account: dict[str, Any]) -> bool:
    """Silently refresh expired Gemini Web cookies using this slot's saved isolated browser profile."""
    slot_key = str(account.get("t3_instance_id") or account.get("slot") or account.get("agx_home"))
    agx_home = Path(account["agx_home"]).expanduser()
    # Only attempt silent refresh for slots that already completed full sign-in previously.
    if not (agx_home / "cookie.txt").is_file() or not (agx_home / "session_state.json").is_file():
        return False
    now = time.monotonic()
    if now - _LAST_SILENT_REFRESH.get(slot_key, 0.0) < _SILENT_REFRESH_COOLDOWN_SECONDS:
        return False
    _LAST_SILENT_REFRESH[slot_key] = now

    try:
        browser_bin, is_snap_brave = find_chromium_browser()
    except RpcError:
        return False
    profile_dir = browser_profile_dir(account, is_snap_brave)
    if not profile_dir.exists():
        return False
    cleanup_profile_browsers(profile_dir)

    cdp_port = allocate_loopback_port()
    proc = subprocess.Popen(
        [
            browser_bin,
            f"--user-data-dir={profile_dir}",
            f"--remote-debugging-port={cdp_port}",
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "https://gemini.google.com/app",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    with _ACTIVE_LOGIN_LOCK:
        _ACTIVE_LOGIN_PROCS.add(proc)

    cdp: MinimalCdpClient | None = None
    try:
        ws_url: str | None = None
        ready_deadline = time.monotonic() + 10.0
        while time.monotonic() < ready_deadline:
            if proc.poll() is not None:
                return False
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/version", timeout=1.0) as res:
                    ws_url = json.load(res).get("webSocketDebuggerUrl")
                    if ws_url:
                        break
            except Exception:  # noqa: BLE001
                time.sleep(0.25)
        if not ws_url:
            return False

        cdp = MinimalCdpClient(ws_url, timeout=8.0)
        deadline = time.monotonic() + 18.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                return False
            try:
                targets_res = cdp.call("Target.getTargets")
                page_urls = [
                    str(t.get("url") or "")
                    for t in targets_res.get("targetInfos", [])
                    if t.get("type") == "page"
                ]
            except OSError:
                time.sleep(0.5)
                continue

            # If Google redirected to sign-in, interactive login is needed.
            if any("accounts.google.com" in u for u in page_urls):
                return False

            if any(is_gemini_app_url(u) for u in page_urls):
                time.sleep(1.5)
                try:
                    cookies_res = cdp.call("Storage.getCookies")
                except OSError:
                    return False
                cookie_header, cookie_names = build_google_cookie_header(cookies_res.get("cookies", []))
                has_core = "__Secure-1PSID" in cookie_names and "__Secure-1PSIDTS" in cookie_names
                if has_core and cookie_header:
                    result = run_agx_cli(account, ["login", "--from-stdin"], stdin_text=cookie_header, timeout=30.0)
                    if result.returncode == 0:
                        health = ensure_gateway_running(account)
                        if health.get("loggedIn"):
                            return True
                        time.sleep(0.5)
                        health = fetch_gateway_health(int(account["gateway_port"]), timeout=3.0)
                        return bool(health.get("loggedIn"))
                return False
            time.sleep(0.5)
        return False
    except Exception:  # noqa: BLE001
        return False
    finally:
        if cdp is not None:
            try:
                cdp.call("Browser.close")
            except OSError:
                pass
            cdp.close()
        with _ACTIVE_LOGIN_LOCK:
            _ACTIVE_LOGIN_PROCS.discard(proc)
        terminate_process(proc)
        cleanup_profile_browsers(profile_dir)


def browser_sign_in(account: dict[str, Any], *, fresh: bool = False) -> None:
    """Open a dedicated browser window for Google sign-in and auto-import the Gemini Web session."""
    label = account["t3_label"]
    browser_bin, is_snap_brave = find_chromium_browser()
    profile_dir = browser_profile_dir(account, is_snap_brave)

    if fresh and profile_dir.exists():
        cleanup_profile_browsers(profile_dir)
        shutil.rmtree(profile_dir, ignore_errors=True)
    profile_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    cleanup_profile_browsers(profile_dir)
    try:
        os.chmod(profile_dir, 0o700)
    except OSError:
        pass

    cdp_port = allocate_loopback_port()
    start_url = LOGIN_URL_FRESH if fresh else LOGIN_URL_CHOOSER
    cmd = [
        browser_bin,
        f"--user-data-dir={profile_dir}",
        f"--remote-debugging-port={cdp_port}",
        "--no-first-run",
        "--no-default-browser-check",
        "--new-window",
        "--window-size=1120,840",
        start_url,
    ]
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    with _ACTIVE_LOGIN_LOCK:
        _ACTIVE_LOGIN_PROCS.add(proc)

    cdp: MinimalCdpClient | None = None
    try:
        # Wait for browser CDP endpoint to come online.
        ws_url: str | None = None
        ready_deadline = time.monotonic() + 20.0
        while time.monotonic() < ready_deadline:
            if proc.poll() is not None:
                raise RpcError(-32000, f"Sign-in browser for {label} exited before opening.")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/version", timeout=1.0) as res:
                    info = json.load(res)
                    ws_url = info.get("webSocketDebuggerUrl")
                    if ws_url:
                        break
            except Exception:  # noqa: BLE001
                time.sleep(0.25)
        if not ws_url:
            raise RpcError(-32603, f"Could not connect to the sign-in browser for {label}.")

        cdp = MinimalCdpClient(ws_url, timeout=10.0)
        deadline = time.monotonic() + LOGIN_TIMEOUT_SECONDS
        last_sync_attempt = 0.0
        last_cookie_hash = ""
        gemini_first_seen_at: float | None = None

        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RpcError(-32000, f"Browser window was closed before {label} finished signing in.")

            try:
                targets_res = cdp.call("Target.getTargets")
                page_urls = [
                    str(t.get("url") or "")
                    for t in targets_res.get("targetInfos", [])
                    if t.get("type") == "page"
                ]
            except OSError:
                if proc.poll() is not None:
                    raise RpcError(-32000, f"Browser window was closed before {label} finished signing in.")
                time.sleep(0.5)
                continue

            on_gemini = any(is_gemini_app_url(url) for url in page_urls)
            if not on_gemini:
                gemini_first_seen_at = None
                time.sleep(1.0)
                continue

            if gemini_first_seen_at is None:
                gemini_first_seen_at = time.monotonic()
                time.sleep(1.5)

            now = time.monotonic()
            if now - last_sync_attempt < 3.0:
                time.sleep(0.5)
                continue

            try:
                cookies_res = cdp.call("Storage.getCookies")
            except OSError:
                time.sleep(0.5)
                continue

            cookie_header, cookie_names = build_google_cookie_header(cookies_res.get("cookies", []))
            waited_on_gemini = now - (gemini_first_seen_at or now)
            has_full_core = "__Secure-1PSID" in cookie_names and "__Secure-1PSIDTS" in cookie_names
            has_fallback_core = (
                waited_on_gemini >= 15.0
                and "__Secure-1PSID" in cookie_names
                and bool(cookie_names & {"__Secure-1PSIDCC", "SAPISID", "SID"})
            )
            if not (has_full_core or has_fallback_core) or not cookie_header:
                time.sleep(1.0)
                continue

            cookie_hash = hashlib.sha256(cookie_header.encode("utf-8")).hexdigest()
            if cookie_hash == last_cookie_hash and now - last_sync_attempt < 8.0:
                time.sleep(1.0)
                continue

            last_sync_attempt = now
            last_cookie_hash = cookie_hash
            result = run_agx_cli(account, ["login", "--from-stdin"], stdin_text=cookie_header, timeout=45.0)
            if result.returncode == 0:
                state_path = Path(account["agx_home"]).expanduser() / "session_state.json"
                if state_path.is_file():
                    state = json.loads(state_path.read_text(encoding="utf-8"))
                    if state.get("logged_in"):
                        health = ensure_gateway_running(account)
                        if health.get("loggedIn"):
                            return
                        # Give the running gateway a moment to pick up the updated files.
                        time.sleep(0.5)
                        health = fetch_gateway_health(int(account["gateway_port"]), timeout=3.0)
                        if health.get("loggedIn"):
                            return
            time.sleep(1.5)

        raise RpcError(-32000, f"Sign-in for {label} timed out before Gemini Web finished loading.")
    finally:
        if cdp is not None:
            try:
                cdp.call("Browser.close")
            except OSError:
                pass
            cdp.close()
        with _ACTIVE_LOGIN_LOCK:
            _ACTIVE_LOGIN_PROCS.discard(proc)
        terminate_process(proc)
        cleanup_profile_browsers(profile_dir)


def clear_account_session(account: dict[str, Any]) -> None:
    agx_home = Path(account["agx_home"]).expanduser()
    for filename in ("cookie.txt", "session_state.json"):
        (agx_home / filename).unlink(missing_ok=True)
    # Also clear isolated browser profiles so the next sign-in prompts for account selection.
    for is_snap in (True, False):
        profile_dir = browser_profile_dir(account, is_snap)
        if profile_dir.exists():
            shutil.rmtree(profile_dir, ignore_errors=True)


def install_t3_providers() -> None:
    """Configure all 8 Google Gemini Web (AGX) accounts as separate T3 Code providers."""
    accounts = load_accounts()
    settings_path = SESSION_DIR.parents[2] / "settings.json"
    original = settings_path.read_bytes()
    data = json.loads(original)
    providers = data.setdefault("providerInstances", {})

    script = str(Path(__file__).resolve())
    try:
        os.chmod(script, 0o755)
    except OSError:
        pass

    for account in accounts:
        slot = int(account["slot"])
        instance_id = str(account.get("t3_instance_id") or f"google_agx_{slot}")
        label = str(account["t3_label"])
        providers[instance_id] = {
            "driver": "googleGemini",
            "displayName": label,
            "accentColor": "#4285F4",
            "enabled": True,
            "config": {
                "binaryPath": script,
                "agxHome": str(account["agx_home"]),
                "gatewayPort": str(account["gateway_port"]),
                "authMethodId": AUTH_METHOD_BROWSER,
            },
        }

    # Disable legacy OpenCode bridge and legacy merged single-provider instance so there is no clutter.
    for legacy_id in ("google_agx", "google_agx_direct"):
        legacy = providers.get(legacy_id)
        if isinstance(legacy, dict):
            legacy["enabled"] = False

    if data != json.loads(original):
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        backup = settings_path.with_name(f"settings.json.bak-agx-per-account-{stamp}")
        with os.fdopen(os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as handle:
            handle.write(original)
        write_private_json(settings_path, data, expected=original)
        print(f"Backup: {backup}")
    print(f"Configured {len(accounts)} individual Google Gemini Web (AGX) providers in T3 Code.")


class Agent:
    def __init__(self, slot_hint: str | None = None) -> None:
        self.account = resolve_slot_account(slot_hint)
        self.turns: dict[str, Turn] = {}
        self.lock = threading.Lock()
        self.models: list[tuple[str, str]] = list(FALLBACK_MODELS)
        self.pending_client_requests: dict[str, tuple[threading.Event, dict[str, Any]]] = {}
        self.client_supports_elicitation: bool = True

    def resolve_client_response(self, message: dict[str, Any]) -> None:
        req_id = str(message.get("id") or "")
        with self.lock:
            entry = self.pending_client_requests.pop(req_id, None)
        if entry is not None:
            event, box = entry
            box["response"] = message
            event.set()

    def request_client(
        self,
        method: str,
        params: dict[str, Any],
        turn: Turn,
        *,
        timeout: float = 600.0,
    ) -> dict[str, Any] | None:
        req_id = f"agx-client-{uuid.uuid4().hex}"
        event = threading.Event()
        box: dict[str, Any] = {}
        with self.lock:
            self.pending_client_requests[req_id] = (event, box)
        send(id=req_id, method=method, params=params)
        deadline = time.monotonic() + timeout
        try:
            while time.monotonic() < deadline:
                if turn.cancelled.is_set():
                    return None
                if event.wait(timeout=0.25):
                    return box.get("response")
            return None
        finally:
            with self.lock:
                self.pending_client_requests.pop(req_id, None)

    def request_app_permission_in_chat(
        self,
        session_id: str,
        connector_name: str,
        display_name: str,
        turn: Turn,
    ) -> bool:
        """Show a native Approve/Decline permission card inside T3 Code chat via ACP elicitation/create."""
        if not self.client_supports_elicitation:
            return False
        label = self.account["t3_label"]
        message = (
            f"Gemini Web ({label}) needs permission to turn on {display_name}. "
            f"Approve to connect '{connector_name}' directly from chat and retry your request?"
        )
        resp = self.request_client(
            "elicitation/create",
            {
                "sessionId": session_id,
                "mode": "form",
                "message": message,
                "requestedSchema": {
                    "type": "object",
                    "properties": {
                        "decision": {
                            "type": "string",
                            "title": f"Turn on {connector_name}",
                            "description": message,
                            "oneOf": [
                                {
                                    "const": "approve",
                                    "title": f"Approve & Connect {connector_name}",
                                    "description": f"Turn on {connector_name} on {label} automatically and retry your prompt immediately",
                                },
                                {
                                    "const": "decline",
                                    "title": "Decline",
                                    "description": f"Keep {connector_name} turned off",
                                },
                            ],
                        }
                    },
                    "required": ["decision"],
                },
            },
            turn,
        )
        if not isinstance(resp, dict) or "error" in resp:
            return False
        result = resp.get("result")
        if not isinstance(result, dict):
            return False
        if result.get("action") != "accept":
            return False
        content = result.get("content")
        return isinstance(content, dict) and content.get("decision") == "approve"

    def refresh_models(self) -> list[tuple[str, str]]:
        self.models = fetch_account_models(self.account)
        return self.models

    def default_model(self) -> str:
        if self.models:
            return self.models[0][0]
        return FALLBACK_MODELS[0][0]

    def config_options(
        self,
        model: str,
        thought_level: str | None = None,
        mode: str | None = None,
    ) -> list[dict[str, Any]]:
        model_ids = [mid for mid, _ in self.models]
        if model not in model_ids and self.models:
            model = self.models[0][0]
        default_level, level_options = thought_levels_for_model(model)
        valid_levels = [lvl for lvl, _ in level_options]
        if not thought_level or thought_level not in valid_levels:
            thought_level = default_level
        effective_mode = mode if mode in ("agent", "chat") else "agent"
        return [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": model,
                "options": [{"value": mid, "name": name} for mid, name in self.models],
            },
            {
                "id": "thought_level",
                "name": "Thinking Level",
                "category": "thought_level",
                "type": "select",
                "currentValue": thought_level,
                "options": [{"value": lvl, "name": name} for lvl, name in level_options],
            },
            {
                "id": "mode",
                "name": "Mode",
                "category": "mode",
                "type": "select",
                "currentValue": effective_mode,
                "options": [
                    {
                        "value": "agent",
                        "name": "Agent (Tools + Flow)",
                        "description": "Full autonomous coding, bash/ffmpeg, file editing, and Google Flow Director tools",
                    },
                    {
                        "value": "chat",
                        "name": "Web Chat Only",
                        "description": "Direct Gemini Web chat without local machine tools",
                    },
                ],
            },
        ]

    def require_authenticated(self, *, allow_silent_refresh: bool = True) -> dict[str, Any]:
        health = ensure_gateway_running(self.account)
        if health.get("service") != "agx-vertex-gateway":
            raise RpcError(-32603, f"The local endpoint for {self.account['t3_label']} is not an AGX gateway.")
        if not health.get("loggedIn"):
            if allow_silent_refresh and try_silent_cookie_refresh(self.account):
                health = ensure_gateway_running(self.account)
            if not health.get("loggedIn"):
                raise RpcError(
                    -32000,
                    f"Authentication required for {self.account['t3_label']}. Click Sign in to connect Google Gemini Web.",
                )
        return health

    def dispatch(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "initialize":
            client_caps = params.get("clientCapabilities")
            if isinstance(client_caps, dict) and "elicitation" in client_caps:
                elicit_cap = client_caps.get("elicitation")
                self.client_supports_elicitation = bool(
                    isinstance(elicit_cap, dict) and ("form" in elicit_cap or elicit_cap)
                )
            return {
                "protocolVersion": 1,
                "agentInfo": {
                    "name": "agx-gemini-web",
                    "title": self.account["t3_label"],
                    "version": "3.3.0",
                },
                "agentCapabilities": {
                    "loadSession": True,
                    "auth": {"logout": {}},
                    "sessionCapabilities": {"delete": {}},
                },
                "authMethods": [
                    {
                        "id": AUTH_METHOD_BROWSER,
                        "name": "Sign in with Google (Gemini Web)",
                        "description": f"Opens a browser window to choose your Google account for {self.account['t3_label']} and automatically imports the Gemini Web session.",
                        "type": "agent",
                    },
                    {
                        "id": AUTH_METHOD_FRESH,
                        "name": "Switch Google account (fresh sign-in)",
                        "description": f"Clears the saved browser profile for {self.account['t3_label']} first, then opens a fresh Google sign-in window.",
                        "type": "agent",
                    },
                ],
            }

        if method in ("authenticate", "auth/login"):
            method_id = str(params.get("methodId") or AUTH_METHOD_BROWSER)
            if method_id == AUTH_METHOD_FRESH:
                browser_sign_in(self.account, fresh=True)
            elif method_id == AUTH_METHOD_BROWSER:
                browser_sign_in(self.account, fresh=False)
            else:
                raise RpcError(-32602, f"Unsupported authentication method: {method_id}")
            self.refresh_models()
            return {}

        if method in ("logout", "auth/logout"):
            clear_account_session(self.account)
            return {}

        if method == "session/new":
            self.require_authenticated(allow_silent_refresh=False)
            self.refresh_models()
            model = self.default_model()
            default_level, _ = thought_levels_for_model(model)
            cwd = str(params.get("cwd") or os.getcwd())
            session_id = uuid.uuid4().hex
            save_session(
                session_id,
                {
                    "slot": self.account.get("slot"),
                    "cwd": cwd,
                    "model": model,
                    "thought_level": default_level,
                    "mode": "agent",
                    "messages": [],
                },
            )
            advertise_commands(session_id)
            return {
                "sessionId": session_id,
                "configOptions": self.config_options(model, default_level, "agent"),
            }

        session_id = params.get("sessionId")
        if method == "session/cancel":
            with self.lock:
                turn = self.turns.get(session_id)
            if turn is not None:
                turn.cancel()
            return {}

        if method == "session/delete":
            if isinstance(session_id, str):
                try:
                    session_file(session_id).unlink(missing_ok=True)
                except RpcError:
                    pass
            return {}

        if method == "session/load":
            self.require_authenticated()
            self.refresh_models()
            session = load_session(session_id)
            for message in session.get("messages", []):
                kind = "user_message_chunk" if message["role"] == "user" else "agent_message_chunk"
                update(session_id, kind, message["content"])
            advertise_commands(session_id)
            return {
                "configOptions": self.config_options(
                    str(session.get("model") or self.default_model()),
                    str(session.get("thought_level") or "auto"),
                    str(session.get("mode") or "agent"),
                )
            }

        if method == "session/set_model":
            model = str(params.get("modelId") or params.get("model") or "").strip()
            valid_models = {mid for mid, _ in self.models}
            if model not in valid_models:
                self.refresh_models()
                valid_models = {mid for mid, _ in self.models}
            if model not in valid_models:
                raise RpcError(-32602, "Select an available Gemini Web model.")
            with self.lock:
                if session_id in self.turns:
                    raise RpcError(-32603, "Wait for the current Gemini Web response before changing models.")
                session = load_session(session_id)
                session["model"] = model
                default_level, level_options = thought_levels_for_model(model)
                current_level = str(session.get("thought_level") or "")
                if current_level not in {lvl for lvl, _ in level_options}:
                    session["thought_level"] = default_level
                save_session(session_id, session)
            return {
                "configOptions": self.config_options(
                    model,
                    str(session.get("thought_level") or default_level),
                    str(session.get("mode") or "agent"),
                )
            }

        if method == "session/set_config_option":
            config_id = params.get("configId")
            value = str(params.get("value") or "").strip()
            with self.lock:
                if session_id in self.turns:
                    raise RpcError(-32603, "Wait for the current Gemini Web response before changing options.")
                session = load_session(session_id)
                if config_id == "model":
                    valid_models = {mid for mid, _ in self.models}
                    if value not in valid_models:
                        self.refresh_models()
                        valid_models = {mid for mid, _ in self.models}
                    if value not in valid_models:
                        raise RpcError(-32602, "Select an available Gemini Web model.")
                    session["model"] = value
                    default_level, level_options = thought_levels_for_model(value)
                    if str(session.get("thought_level") or "") not in {lvl for lvl, _ in level_options}:
                        session["thought_level"] = default_level
                elif config_id == "thought_level":
                    current_model = str(session.get("model") or self.default_model())
                    _, level_options = thought_levels_for_model(current_model)
                    if value not in {lvl for lvl, _ in level_options}:
                        raise RpcError(-32602, "Select a valid thinking level.")
                    session["thought_level"] = value
                elif config_id == "mode":
                    if value not in ("agent", "chat"):
                        raise RpcError(-32602, "Select 'agent' or 'chat' mode.")
                    session["mode"] = value
                else:
                    raise RpcError(-32602, f"Unsupported config option: {config_id}")
                save_session(session_id, session)
            return {
                "configOptions": self.config_options(
                    str(session.get("model") or self.default_model()),
                    str(session.get("thought_level") or ""),
                    str(session.get("mode") or "agent"),
                )
            }

        raise RpcError(-32601, "Method not supported by the AGX provider.")

    def start_prompt(self, request_id: Any, params: dict[str, Any]) -> None:
        session_id = params.get("sessionId")
        blocks = params.get("prompt", [])
        text_parts: list[str] = []
        attachment_notes: list[str] = []
        for block in blocks:
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "text":
                text_parts.append(str(block.get("text") or ""))
            elif btype == "image":
                uri = str(block.get("uri") or "")
                data = block.get("data")
                mime = str(block.get("mimeType") or "image/png")
                if uri.startswith("file://") and os.path.isfile(uri[7:]):
                    attachment_notes.append(f"[Attached image file: {uri[7:]}]")
                elif isinstance(data, str) and data:
                    ext = ".jpg" if "jpeg" in mime or "jpg" in mime else ".webp" if "webp" in mime else ".png"
                    fd, tmp_path = tempfile.mkstemp(prefix="agx-attach-", suffix=ext, dir="/tmp")
                    with os.fdopen(fd, "wb") as f:
                        f.write(base64.b64decode(data))
                    attachment_notes.append(f"[Attached image file: {tmp_path}]")
            elif btype == "resource" and isinstance(block.get("resource"), dict):
                res = block["resource"]
                uri = str(res.get("uri") or "")
                if res.get("text"):
                    text_parts.append(f"[{uri or 'resource'}]\n{res['text']}")
                elif uri.startswith("file://") and os.path.isfile(uri[7:]):
                    attachment_notes.append(f"[Attached file: {uri[7:]}]")
        prompt = unwrap_t3_user_prompt("\n".join(text_parts))
        if attachment_notes:
            prompt = (prompt + "\n\n" + "\n".join(attachment_notes)).strip()
        if not prompt.strip():
            raise RpcError(-32602, "Enter a prompt or attach a file for Gemini Web.")

        with self.lock:
            if session_id in self.turns:
                raise RpcError(-32603, "This AGX session already has a running prompt.")
            session = load_session(session_id)
            turn = Turn(http.client.HTTPConnection("127.0.0.1", int(self.account["gateway_port"]), timeout=90))
            self.turns[session_id] = turn

        threading.Thread(
            target=self.run_prompt,
            args=(request_id, session_id, session, prompt, turn),
            daemon=True,
        ).start()

    def run_prompt(self, request_id: Any, session_id: str, session: dict[str, Any], prompt: str, turn: Turn) -> None:
        try:
            stop_reason = self.stream_prompt(session_id, session, prompt, turn)
            reply: dict[str, Any] = {"result": {"stopReason": stop_reason}}
        except (OSError, ValueError, KeyError, http.client.HTTPException, RpcError) as error:
            if turn.cancelled.is_set():
                reply = {"result": {"stopReason": "cancelled"}}
            else:
                code = error.code if isinstance(error, RpcError) else -32603
                detail = str(error) if isinstance(error, RpcError) else f"AGX gateway request failed ({type(error).__name__}: {error})."
                reply = {"error": {"code": code, "message": detail}}
        finally:
            if turn.connection is not None:
                try:
                    turn.connection.close()
                except OSError:
                    pass
            with self.lock:
                self.turns.pop(session_id, None)
        send(id=request_id, **reply)

    @staticmethod
    def _compact_conv_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Keep recent tool results full while compacting older verbose tool outputs so long agent runs stay fast and never stall Gemini Web."""
        tool_indices = [i for i, m in enumerate(messages) if m.get("role") == "tool"]
        if len(tool_indices) <= 4:
            return messages
        keep_full = set(tool_indices[-4:])
        compacted: list[dict[str, Any]] = []
        for i, msg in enumerate(messages):
            if msg.get("role") == "tool" and i not in keep_full:
                content = str(msg.get("content") or "")
                if len(content) > 900:
                    content = content[:550] + "\n... [earlier tool output compacted] ...\n" + content[-250:]
                    compacted.append({**msg, "content": content})
                    continue
            compacted.append(msg)
        return compacted

    @staticmethod
    def _healthy_backup_accounts(exclude_slot: int, limit: int = 2) -> list[dict[str, Any]]:
        """Return up to `limit` other signed-in healthy local AGX accounts for seamless automatic failover."""
        backups: list[dict[str, Any]] = []
        try:
            all_accounts = load_accounts()
        except Exception:  # noqa: BLE001
            return backups
        for acct in all_accounts:
            try:
                if int(acct.get("slot") or -1) == exclude_slot:
                    continue
                port = int(acct.get("gateway_port") or 0)
                if not port:
                    continue
                health = fetch_gateway_health(port, timeout=1.5)
                if health.get("service") == "agx-vertex-gateway" and (health.get("loggedIn") or health.get("logged_in")):
                    backups.append(acct)
                    if len(backups) >= limit:
                        break
            except Exception:  # noqa: BLE001
                continue
        return backups

    def _call_gateway_stream(
        self,
        session_id: str,
        messages: list[dict[str, Any]],
        model: str,
        thought_level: str,
        turn: Turn,
        *,
        tools: list[dict[str, Any]] | None = None,
        buffer_canned_error: bool = False,
        account: dict[str, Any] | None = None,
        socket_timeout: float = 90.0,
    ) -> tuple[str, str, list[dict[str, Any]], bool]:
        acct = account or self.account
        label = acct["t3_label"]
        key = read_gateway_api_key(acct)
        payload: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "stream": True,
        }
        if thought_level and thought_level != "auto":
            payload["reasoning_effort"] = thought_level
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"

        connection = turn.connection
        if connection is None:
            connection = http.client.HTTPConnection("127.0.0.1", int(acct["gateway_port"]), timeout=socket_timeout)
            turn.connection = connection
        headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
        body_json = json.dumps(payload, ensure_ascii=False)

        def send_request(conn: http.client.HTTPConnection) -> http.client.HTTPResponse:
            conn.request("POST", "/v1/chat/completions", body=body_json.encode("utf-8"), headers=headers)
            turn.stream_socket = conn.sock
            return conn.getresponse()

        response = send_request(connection)
        if response.status in (401, 403):
            response.read(2048)
            response.close()
            if not turn.cancelled.is_set() and try_silent_cookie_refresh(acct):
                connection.close()
                connection = http.client.HTTPConnection("127.0.0.1", int(acct["gateway_port"]), timeout=socket_timeout)
                turn.connection = connection
                response = send_request(connection)
            else:
                raise RpcError(-32000, f"{label} session expired. Click Sign in in T3 Code to reconnect.")

        text_chunks: list[str] = []
        buffered_chunks: list[str] = []
        buffered_len = 0
        flushed = not buffer_canned_error
        tool_calls_by_idx: dict[int, dict[str, Any]] = {}
        stop_reason = "end_turn"
        completed = False

        def flush_buffered() -> None:
            nonlocal flushed
            if not flushed and buffered_chunks:
                update(session_id, "agent_message_chunk", "".join(buffered_chunks))
                buffered_chunks.clear()
            flushed = True

        with response:
            if response.status in (401, 403):
                raise RpcError(-32000, f"{label} session expired. Click Sign in in T3 Code to reconnect.")
            if response.status >= 400:
                raise RpcError(-32603, f"{label} rejected the Gemini Web request (HTTP {response.status}).")
            for line in response:
                if turn.cancelled.is_set():
                    return "cancelled", "".join(text_chunks), [], flushed
                if not line.startswith(b"data:"):
                    continue
                data = line[5:].strip()
                if data == b"[DONE]":
                    completed = True
                    break
                event = json.loads(data)
                if event.get("error"):
                    err_obj = event["error"]
                    err_msg = err_obj.get("message") if isinstance(err_obj, dict) else str(err_obj)
                    raise RpcError(-32603, err_msg or f"{label} could not complete the Gemini Web response.")
                for choice in event.get("choices", []):
                    delta = choice.get("delta", {})
                    if thought := delta.get("reasoning_content"):
                        update(session_id, "agent_thought_chunk", thought)
                    if text := delta.get("content"):
                        text_chunks.append(text)
                        if flushed:
                            update(session_id, "agent_message_chunk", text)
                        else:
                            buffered_chunks.append(text)
                            buffered_len += len(text)
                            if buffered_len > 180:
                                flush_buffered()
                    for tc_delta in delta.get("tool_calls") or []:
                        if not isinstance(tc_delta, dict):
                            continue
                        flush_buffered()
                        idx = int(tc_delta.get("index") or 0)
                        slot = tool_calls_by_idx.setdefault(
                            idx,
                            {
                                "id": tc_delta.get("id") or f"call_{uuid.uuid4().hex[:16]}",
                                "type": "function",
                                "function": {"name": "", "arguments": ""},
                            },
                        )
                        if tc_delta.get("id"):
                            slot["id"] = str(tc_delta["id"])
                        fn = tc_delta.get("function") or {}
                        if fn.get("name"):
                            slot["function"]["name"] += str(fn["name"])
                        if fn.get("arguments"):
                            slot["function"]["arguments"] += str(fn["arguments"])
                    if choice.get("finish_reason") == "length":
                        stop_reason = "max_tokens"

        tool_calls = [tool_calls_by_idx[k] for k in sorted(tool_calls_by_idx) if tool_calls_by_idx[k]["function"]["name"]]
        full_text = "".join(text_chunks)
        if turn.cancelled.is_set():
            return "cancelled", full_text, tool_calls, flushed
        if not completed:
            raise RpcError(-32603, f"The Gemini Web response from {label} was interrupted.")
        if not text_chunks and not tool_calls:
            raise RpcError(-32603, f"{label} did not return a Gemini Web message.")
        if not flushed and (tool_calls or not is_broken_or_truncated_reply(full_text, bool(tools))):
            flush_buffered()
        return stop_reason, full_text, tool_calls, flushed

    def _handle_slash_command(self, session_id: str, session: dict[str, Any], prompt: str, turn: Turn) -> str | None:
        stripped = prompt.strip()
        low = stripped.lower()
        label = self.account["t3_label"]

        if low in ("/apps", "/connectors"):
            update(session_id, "agent_thought_chunk", f"Checking Connected Apps on {label}...\n")
            info = list_gemini_connectors(self.account, turn.cancelled)
            if turn.cancelled.is_set():
                return "cancelled"
            if not info.get("ok"):
                reply = f"Could not list Gemini Connected Apps for **{label}**: `{info.get('error')}`"
            else:
                installed = info.get("installed") or []
                available = info.get("available") or []
                reply = (
                    f"### Gemini Connected Apps (`{label}`)\n\n"
                    f"- **Connected ({len(installed)})**: {', '.join(installed) if installed else 'None'}\n"
                    f"- **Available to connect ({len(available)})**: {', '.join(available) if available else 'None'}\n\n"
                    "Use `/connect <app>` (e.g. `/connect drive`, `/connect workspace`, `/connect youtube`) to turn on any app right from chat."
                )
            update(session_id, "agent_message_chunk", reply)
            return "end_turn"

        if low.startswith("/connect"):
            target_raw = stripped[len("/connect"):].strip()
            if not target_raw:
                update(
                    session_id,
                    "agent_message_chunk",
                    "Specify which Gemini app to connect, e.g. `/connect drive`, `/connect workspace`, `/connect youtube`, `/connect photos`, `/connect maps`.",
                )
                return "end_turn"
            resolved = resolve_connector_name(target_raw)
            connector_name, display_name = resolved if resolved else (target_raw, target_raw)
            approved = self.request_app_permission_in_chat(session_id, connector_name, display_name, turn)
            if turn.cancelled.is_set():
                return "cancelled"
            if not approved:
                update(session_id, "agent_message_chunk", f"Declined connecting **{connector_name}** on **{label}**.")
                return "end_turn"
            update(session_id, "agent_thought_chunk", f"Connecting **{connector_name}** on {label}...\n")
            ok, detail = connect_gemini_app(self.account, connector_name, turn.cancelled)
            if turn.cancelled.is_set():
                return "cancelled"
            if ok:
                msg = (
                    f"**{connector_name}** is already connected on **{label}**."
                    if detail == "already_connected"
                    else f"✅ Connected **{connector_name}** on **{label}**."
                )
            else:
                msg = f"Could not connect **{connector_name}** on **{label}**: {detail}"
            update(session_id, "agent_message_chunk", msg)
            return "end_turn"

        return None

    def stream_prompt(self, session_id: str, session: dict[str, Any], prompt: str, turn: Turn) -> str:
        self.require_authenticated()
        if turn.cancelled.is_set():
            return "cancelled"

        slash_stop = self._handle_slash_command(session_id, session, prompt, turn)
        if slash_stop is not None:
            return slash_stop

        label = self.account["t3_label"]
        cwd = str(session.get("cwd") or os.getcwd())
        mode = str(session.get("mode") or "agent")
        use_tools = mode != "chat"
        history = list(session.get("messages", []))
        active_account = self.account
        active_model = str(session.get("model") or self.default_model())
        active_effort = str(session.get("thought_level") or "auto")
        prompt_for_model = preprocess_drive_urls_for_agent(prompt, self.account) if use_tools else prompt

        conv_messages: list[dict[str, Any]] = []
        if use_tools:
            conv_messages.append({"role": "system", "content": build_agent_system_prompt(cwd, label)})
        for hist_msg in history:
            if (
                hist_msg.get("role") == "assistant"
                and is_broken_or_truncated_reply(str(hist_msg.get("content") or ""), use_tools)
            ):
                continue
            if use_tools and isinstance(hist_msg.get("content"), str):
                sanitized = sanitize_drive_urls_fast(hist_msg["content"])
                if sanitized != hist_msg["content"]:
                    conv_messages.append({**hist_msg, "content": sanitized})
                    continue
            conv_messages.append(hist_msg)
        conv_messages.append({"role": "user", "content": prompt_for_model})

        active_tools = AGENT_TOOLS if use_tools else None
        all_reply_parts: list[str] = []
        stop_reason = "end_turn"
        reply_text = ""

        def reset_conn(target_account: dict[str, Any] | None = None, timeout_sec: float = 90.0) -> None:
            acct = target_account or active_account
            if turn.connection is not None:
                try:
                    turn.connection.close()
                except OSError:
                    pass
            turn.stream_socket = None
            turn.connection = http.client.HTTPConnection(
                "127.0.0.1", int(acct["gateway_port"]), timeout=timeout_sec
            )

        for step in range(MAX_AGENT_STEPS):
            if turn.cancelled.is_set():
                return "cancelled"
            if step > 0:
                reset_conn(active_account)

            step_messages = self._compact_conv_messages(conv_messages) if use_tools else conv_messages

            # Self-healing escalation ladder (keeps the user's exact model & effort first!):
            # 1) active account + active model + active effort
            # 2) healthy backup accounts with the SAME active model + active effort (preserves user's effort!)
            # 3) same account with gemini-4-hydrogen (last resort if Pro tier itself is degraded globally)
            attempts: list[tuple[dict[str, Any], str, str]] = [(active_account, active_model, active_effort)]

            backups_loaded = False
            tool_calls: list[dict[str, Any]] = []
            flushed = True
            last_error: Exception | None = None

            def ensure_backups_loaded() -> None:
                nonlocal backups_loaded
                if backups_loaded or not use_tools:
                    return
                backups_loaded = True
                for b_acct in self._healthy_backup_accounts(int(active_account.get("slot") or -1), limit=2):
                    attempts.append((b_acct, active_model, active_effort))
                if active_effort != "auto":
                    attempts.append((active_account, active_model, "auto"))
                if active_model != "gemini-4-hydrogen":
                    attempts.append((active_account, "gemini-4-hydrogen", "auto"))

            idx = 0
            while idx < len(attempts):
                cand_account, cand_model, cand_effort = attempts[idx]
                idx += 1
                if turn.cancelled.is_set():
                    return "cancelled"

                has_more_or_backups = (idx < len(attempts)) or (not backups_loaded and use_tools)
                # vertex_gateway.py emits SSE `: keepalive` every 3s while Google is actively streaming,
                # so 60s of total wire silence only fires on a genuine dead upstream freeze (never during active generation).
                cand_timeout = 60.0 if idx == 1 else 45.0
                if idx > 1:
                    reset_conn(cand_account, timeout_sec=cand_timeout)
                    cand_label = cand_account["t3_label"]
                    if cand_account.get("slot") != active_account.get("slot"):
                        update(
                            session_id,
                            "agent_thought_chunk",
                            f"Switching step seamlessly to {cand_label} ({cand_model}) to recover from stall/error...\n",
                        )
                    elif cand_model != active_model:
                        update(
                            session_id,
                            "agent_thought_chunk",
                            f"{active_model} stalled/errored on {cand_label}; continuing with {cand_model}...\n",
                        )
                    else:
                        update(
                            session_id,
                            "agent_thought_chunk",
                            f"Retrying {cand_model} with auto thinking level...\n",
                        )
                elif step == 0:
                    reset_conn(cand_account, timeout_sec=cand_timeout)

                try:
                    stop_reason, reply_text, tool_calls, flushed = self._call_gateway_stream(
                        session_id,
                        step_messages,
                        cand_model,
                        cand_effort,
                        turn,
                        tools=active_tools,
                        buffer_canned_error=has_more_or_backups,
                        account=cand_account,
                        socket_timeout=cand_timeout,
                    )
                except (OSError, http.client.HTTPException, json.JSONDecodeError) as exc:
                    if turn.cancelled.is_set():
                        return "cancelled"
                    last_error = exc
                    if isinstance(exc, ConnectionRefusedError):
                        try:
                            ensure_gateway_running(cand_account)
                        except Exception:  # noqa: BLE001
                            pass
                    if idx >= len(attempts):
                        ensure_backups_loaded()
                    if idx < len(attempts):
                        continue
                    raise
                except RpcError as exc:
                    if turn.cancelled.is_set():
                        return "cancelled"
                    last_error = exc
                    msg_l = str(exc).lower()
                    retryable = any(
                        token in msg_l
                        for token in ("http 429", "http 500", "http 502", "http 503", "http 504", "interrupted", "did not return", "timed out")
                    )
                    if retryable:
                        if idx >= len(attempts):
                            ensure_backups_loaded()
                        if idx < len(attempts):
                            continue
                    raise

                if stop_reason == "cancelled" or turn.cancelled.is_set():
                    return "cancelled"

                if not tool_calls and is_broken_or_truncated_reply(reply_text, use_tools):
                    if idx >= len(attempts):
                        ensure_backups_loaded()
                    if idx < len(attempts):
                        continue

                # Success on this candidate — keep it sticky for remaining tool-loop steps in this turn!
                active_account = cand_account
                active_model = cand_model
                active_effort = cand_effort
                if not flushed and reply_text:
                    update(session_id, "agent_message_chunk", reply_text)
                last_error = None
                break

            if last_error is not None:
                raise last_error

            if reply_text:
                all_reply_parts.append(reply_text)

            if not tool_calls:
                break

            conv_messages.append(
                {
                    "role": "assistant",
                    "content": reply_text if reply_text else None,
                    "tool_calls": tool_calls,
                }
            )
            for tc in tool_calls:
                if turn.cancelled.is_set():
                    return "cancelled"
                tc_id = str(tc.get("id") or f"call_{uuid.uuid4().hex[:16]}")
                fn_name = str(tc.get("function", {}).get("name") or "").strip()
                raw_args_str = str(tc.get("function", {}).get("arguments") or "{}")
                try:
                    parsed_args = json.loads(raw_args_str) if raw_args_str.strip() else {}
                    if not isinstance(parsed_args, dict):
                        parsed_args = {}
                except json.JSONDecodeError:
                    parsed_args = {}

                title, kind, locations = _tool_meta(fn_name, parsed_args, cwd)
                emit_tool_call(session_id, tc_id, title, kind, parsed_args, locations)
                ok, result_obj = execute_agent_tool(fn_name, parsed_args, cwd, turn, self.account)
                if turn.cancelled.is_set():
                    emit_tool_call_update(session_id, tc_id, "cancelled", "Cancelled by user")
                    return "cancelled"

                result_json = json.dumps(result_obj, ensure_ascii=False)
                if len(result_json) > MAX_TOOL_RESULT_CHARS:
                    result_json = result_json[:MAX_TOOL_RESULT_CHARS] + "\n... [truncated]"
                emit_tool_call_update(
                    session_id,
                    tc_id,
                    "completed" if ok else "failed",
                    result_json,
                    result_obj,
                )
                model_tool_content = sanitize_drive_urls_fast(result_json) if use_tools else result_json
                conv_messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "name": fn_name,
                        "content": model_tool_content,
                    }
                )

        # Detect if Gemini Web asked for permission to turn on an app/connector (e.g. Google Drive / Workspace),
        # OR returned a generic error on a Google Drive/Workspace link while the connector is still off.
        final_text = "\n\n".join(p for p in all_reply_parts if p).strip() or reply_text
        perm_request = detect_gemini_app_permission(reply_text, prompt)
        if perm_request is None and is_gemini_canned_error(reply_text):
            hint = detect_connector_hint_from_prompt(prompt)
            if hint is not None:
                conn_info = list_gemini_connectors(self.account, turn.cancelled)
                if conn_info.get("ok") and any(
                    a.lower() == hint[0].lower() for a in (conn_info.get("available") or [])
                ):
                    perm_request = hint
        if perm_request is not None and self.client_supports_elicitation:
            connector_name, display_name = perm_request
            approved = self.request_app_permission_in_chat(session_id, connector_name, display_name, turn)
            if turn.cancelled.is_set():
                return "cancelled"
            if approved:
                update(
                    session_id,
                    "agent_thought_chunk",
                    f"Connecting **{connector_name}** on {label} via Gemini Connected Apps...\n",
                )
                ok, detail = connect_gemini_app(self.account, connector_name, turn.cancelled)
                if turn.cancelled.is_set():
                    return "cancelled"
                if ok:
                    status_note = (
                        f"\n\n---\n✅ **{connector_name}** is connected on **{label}**. Retrying your request...\n\n"
                        if detail == "already_connected"
                        else f"\n\n---\n✅ Connected **{connector_name}** on **{label}**. Retrying your request...\n\n"
                    )
                    update(session_id, "agent_message_chunk", status_note)

                    cleaned_history: list[dict[str, Any]] = []
                    for msg in history:
                        if msg.get("role") == "assistant" and detect_gemini_app_permission(str(msg.get("content") or "")) is not None:
                            continue
                        cleaned_history.append(msg)
                    retry_messages: list[dict[str, Any]] = []
                    if use_tools:
                        retry_messages.append({"role": "system", "content": build_agent_system_prompt(cwd, label)})
                    retry_messages.extend(cleaned_history)
                    retry_messages.append({"role": "user", "content": prompt_for_model})

                    reset_conn()
                    stop_reason, retry_reply, _retry_calls, _flushed = self._call_gateway_stream(
                        session_id, retry_messages, active_model, active_effort, turn, tools=active_tools
                    )
                    if stop_reason == "cancelled" or turn.cancelled.is_set():
                        return "cancelled"
                    session["messages"] = [*cleaned_history, {"role": "user", "content": prompt}, {"role": "assistant", "content": retry_reply}]
                    save_session(session_id, session)
                    return stop_reason
                else:
                    update(
                        session_id,
                        "agent_message_chunk",
                        f"\n\n> ⚠️ Could not turn on **{connector_name}** automatically: {detail}\n",
                    )

        session["messages"] = [*history, {"role": "user", "content": prompt}, {"role": "assistant", "content": final_text}]
        save_session(session_id, session)
        return stop_reason


def _handle_termination(_signum: int, _frame: Any) -> None:
    cleanup_login_browsers()
    raise SystemExit(0)


def main(slot_hint: str | None = None) -> None:
    signal.signal(signal.SIGTERM, _handle_termination)
    signal.signal(signal.SIGINT, _handle_termination)
    agent = Agent(slot_hint=slot_hint)
    try:
        for line in sys.stdin:
            request_id = None
            try:
                message = json.loads(line)
                if not isinstance(message, dict):
                    continue
                # Handle JSON-RPC responses from T3 Code to our agent->client requests (e.g. elicitation/create).
                if "method" not in message and "id" in message:
                    agent.resolve_client_response(message)
                    continue
                request_id = message.get("id")
                method = message["method"]
                params = message.get("params") or {}
                if method == "session/prompt" and "id" in message:
                    agent.start_prompt(request_id, params)
                    continue
                result = agent.dispatch(method, params)
                if "id" in message:
                    send(id=request_id, result=result)
            except RpcError as error:
                if request_id is not None:
                    send(id=request_id, error={"code": error.code, "message": str(error)})
            except (ValueError, KeyError, TypeError, AttributeError, OSError):
                if request_id is not None:
                    send(id=request_id, error={"code": -32602, "message": "Invalid AGX provider request."})
    finally:
        cleanup_login_browsers()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="AGX Gemini Web ACP bridge for T3 Code")
    parser.add_argument("--install", action="store_true", help="Install all 8 Google AGX providers into T3 Code settings")
    parser.add_argument("--slot", default=None, help="Slot number or T3 instance ID (defaults to AGX_GOOGLE_SLOT)")
    parser.add_argument("--acp", action="store_true", help="Accepted for ACP registry command override compatibility")
    parsed_args, _unknown = parser.parse_known_args()
    if parsed_args.install:
        install_t3_providers()
    else:
        main(slot_hint=parsed_args.slot)
