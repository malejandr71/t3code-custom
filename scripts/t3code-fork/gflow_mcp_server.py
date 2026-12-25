#!/usr/bin/env python3
"""Zero-dependency stdio MCP server for Google Flow (`gflow-cli`) + local ffmpeg editing.

Designed for T3 Code agents (Claude Code, Antigravity, Codex) acting as autonomous
AI Film Directors & Video Editors:
- Drives Nano Banana 3 (images/layers/upscale) & Gemini Omni 1.2 Flash / Veo 3.1 (video)
- Automatic multi-account profile discovery & credit-aware rotation across Google Flow accounts
- Local ffmpeg frame/contact-sheet extraction for visual self-critique & prompt iteration
- Local credit-free ffmpeg video assembly, trimming, crossfades, audio mixing, and captions
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import http.client
import sys
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gflow_director  # noqa: E402

SERVER_INFO = {
    "name": "google-flow",
    "version": "2.0.0",
}

DEFAULT_PROTOCOL_VERSION = "2025-03-26"

PROFILE_PROPERTY = {
    "type": "string",
    "description": (
        "Google Flow profile name, or 'auto' (default) to automatically pick an "
        "authenticated profile with available credits and rotate on quota/rate-limit errors."
    ),
}

TOOLS: list[dict[str, Any]] = [
    {
        "name": "flow_accounts_status",
        "description": (
            "List all Google Flow profiles configured in T3 Code and gflow-cli, their sign-in "
            "status, emails, and current Google Flow credit balances (spends 0 credits)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "include_credits": {
                    "type": "boolean",
                    "description": "Query live Flow credit balances for signed-in profiles (default true).",
                },
            },
        },
    },
    {
        "name": "flow_login",
        "description": (
            "Open a Chrome window for one-time interactive Google Flow sign-in on a profile. "
            "Use when a profile is not authenticated or its session was revoked."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "profile": {"type": "string", "description": "Profile name to sign in."},
                "account": {"type": "string", "description": "Optional Google email to assert during sign-in."},
                "browser": {
                    "type": "string",
                    "enum": ["auto", "chrome", "internal"],
                    "description": "Browser strategy (default 'auto': uses Chrome if installed, otherwise Playwright Chromium).",
                },
            },
            "required": ["profile"],
        },
    },
    {
        "name": "flow_models",
        "description": (
            "Query live/cached Google Flow image and video models, aliases, aspect ratios, durations, "
            "and reference image caps available to a profile (spends 0 credits)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "profile": PROFILE_PROPERTY,
                "refresh": {
                    "type": "boolean",
                    "description": "Bypass 24h cache and query Flow's live model catalog for this account (default false).",
                },
            },
        },
    },
    {
        "name": "flow_generate_image",
        "description": (
            "Generate or edit images via Google Flow using any model available on the account "
            "(Nano Banana 3 default up to 14 refs, Nano Banana 2.1, Nano Banana Pro, Nano Banana 2 Lite, Imagen 4). "
            "Supports all 14 aspect ratios, thinking_level, character reference_entities, optional automatic 2K/4K upscale, "
            "and automatic multi-account rotation."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {"type": "string", "description": "Detailed image generation or editing prompt."},
                "model": {
                    "type": "string",
                    "description": "Image model alias (default 'nano3' = Nano Banana 3; also 'nano2.1', 'nano-pro', 'nano2-lite', 'imagen4', or any live Flow alias).",
                },
                "aspect": {
                    "type": "string",
                    "enum": ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "3:2", "2:3", "4:5", "5:4", "4:1", "1:4", "8:1", "1:8"],
                    "description": "Aspect ratio (default '16:9').",
                },
                "count": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 4,
                    "description": "Number of images to generate (1-4, default 1).",
                },
                "upscale": {
                    "type": "string",
                    "enum": ["1k", "2k", "4k"],
                    "description": "Target output resolution: '1k' (native), '2k' (auto-upscale to 2K), or '4k' (auto-upscale to 4K Ultra). Default '1k'.",
                },
                "thinking_level": {
                    "type": "string",
                    "enum": ["low", "medium", "high"],
                    "description": "Optional image thinking level in Flow's settings pane.",
                },
                "refs": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional local reference image paths or Flow media UUIDs for character/style consistency or i2i editing (up to 14 for nano3).",
                },
                "reference_entities": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional Flow CHARACTER entity IDs in the target project.",
                },
                "instruction": {"type": "string", "description": "Optional custom agent instruction (uses --ui-mode agentic)."},
                "ui_mode": {"type": "string", "enum": ["auto", "classic", "agentic"], "description": "Optional Flow UI mode."},
                "out_dir": {"type": "string", "description": "Directory to save generated PNGs."},
                "out_file": {"type": "string", "description": "Explicit output PNG file path (when count=1)."},
                "project": {"type": "string", "description": "Optional existing Flow project ID."},
                "project_name": {"type": "string", "description": "Optional title when creating a fresh Flow project."},
                "profile": PROFILE_PROPERTY,
            },
            "required": ["prompt"],
        },
    },
    {
        "name": "flow_image_layers",
        "description": "Split a generated or local image into aligned background + transparent RGBA PNG layers using Google Flow (Nano Banana 3 Image Extract).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "image": {"type": "string", "description": "Local image path or Flow media UUID."},
                "prompt": {"type": "string", "description": "Optional guidance describing which layers to separate."},
                "project": {"type": "string", "description": "Optional existing Flow project ID."},
                "out_dir": {"type": "string", "description": "Directory to save RGBA layer PNGs."},
                "profile": PROFILE_PROPERTY,
            },
            "required": ["image"],
        },
    },
    {
        "name": "flow_image_svg",
        "description": "Generate a structured layered SVG on Google Flow from a prompt and optional base/reference images.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {"type": "string", "description": "SVG design or layer decomposition prompt."},
                "aspect": {"type": "string", "enum": ["16:9", "9:16", "1:1", "4:3", "3:4"], "description": "Target SVG aspect ratio."},
                "image": {"type": "string", "description": "Optional base image (local path or Flow media UUID)."},
                "refs": {"type": "array", "items": {"type": "string"}, "description": "Optional additional reference images (up to 14 combined)."},
                "embed": {"type": "boolean", "description": "Inline layer PNG/JPEG bytes as base64 data URIs inside the SVG (default false)."},
                "project": {"type": "string", "description": "Optional existing Flow project ID."},
                "out_dir": {"type": "string", "description": "Directory to save the layered SVG and companion rasters."},
                "profile": PROFILE_PROPERTY,
            },
            "required": ["prompt"],
        },
    },
    {
        "name": "flow_image_upscale",
        "description": "Upscale a Google Flow generated image to 2K or 4K (Ultra) and save it locally.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "media_id": {"type": "string", "description": "Flow media UUID of the image to upscale."},
                "scale": {"type": "string", "enum": ["2k", "4k"], "description": "Target resolution: '2k' or '4k' (default '2k')."},
                "resolution": {"type": "string", "enum": ["2k", "4k"], "description": "Alias for scale ('2k' or '4k')."},
                "project": {"type": "string", "description": "Optional Flow project ID owning the image."},
                "out_dir": {"type": "string", "description": "Directory to save the upscaled PNG."},
                "profile": PROFILE_PROPERTY,
            },
            "required": ["media_id"],
        },
    },
    {
        "name": "flow_generate_video",
        "description": (
            "Generate a video via Google Flow using any model available on the account "
            "(Gemini Omni 1.2 Flash 3-15s with audio & up to 7 refs, Veo 3.1 Lite / LP, etc.). "
            "Supports t2v, i2v (initial_frame/end_frame), r2v (refs/reference_entities), optional automatic "
            "upscaling (1080p/4k/720p/270p GIF), and multi-account rotation."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {"type": "string", "description": "Cinematic video prompt (action, camera motion, lighting, dialogue/sound)."},
                "model": {
                    "type": "string",
                    "description": "Video model alias (default 'omni-1.2-flash'; also 'veo-lite', 'veo-lite-lp', or any live Flow video model alias).",
                },
                "aspect": {
                    "type": "string",
                    "enum": ["16:9", "9:16"],
                    "description": "Video aspect ratio (default '16:9').",
                },
                "duration": {
                    "type": "integer",
                    "minimum": 3,
                    "maximum": 15,
                    "description": "Optional clip length in seconds (3-15 for omni-1.2-flash; 4/6/8 for veo; omit for Flow's default).",
                },
                "resolution": {
                    "type": "string",
                    "enum": ["720p", "360p"],
                    "description": "Optional native video resolution for Omni models (omit for Flow's default).",
                },
                "upscale": {
                    "type": "string",
                    "enum": ["none", "1080p", "4k", "720p", "270p"],
                    "description": "Optional automatic post-generation upscale via Google Flow ('1080p', '4k', '720p', '270p' GIF, or 'none').",
                },
                "initial_frame": {"type": "string", "description": "Optional start frame local image path or Flow media UUID (i2v)."},
                "end_frame": {"type": "string", "description": "Optional end frame local image path or Flow media UUID (i2v interpolation)."},
                "refs": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional reference image paths for character/prop/environment consistency (up to 7 for omni-1.2-flash).",
                },
                "reference_entities": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional Flow Character entity IDs for cross-scene identity consistency.",
                },
                "count": {"type": "integer", "minimum": 1, "maximum": 4, "description": "Number of variations (default 1)."},
                "ui_mode": {"type": "string", "enum": ["auto", "classic", "agentic"], "description": "Optional Flow UI mode."},
                "max_credits": {"type": "integer", "minimum": 0, "description": "Optional credit cap guard before submit."},
                "out_dir": {"type": "string", "description": "Directory to save generated .mp4."},
                "out_file": {"type": "string", "description": "Explicit output .mp4 file path."},
                "project": {"type": "string", "description": "Optional existing Flow project ID."},
                "project_name": {"type": "string", "description": "Optional title when creating a new Flow project."},
                "profile": PROFILE_PROPERTY,
            },
            "required": ["prompt"],
        },
    },
    {
        "name": "flow_edit_video",
        "description": "Edit an existing local video file or Flow clip UUID with a text prompt (fix artifacts, change lighting/camera/action).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "target": {"type": "string", "description": "Local .mp4 path or Flow clip UUID."},
                "prompt": {"type": "string", "description": "Edit instruction prompt."},
                "out_file": {"type": "string", "description": "Optional explicit output .mp4 path."},
                "out_dir": {"type": "string", "description": "Optional output directory."},
                "profile": PROFILE_PROPERTY,
            },
            "required": ["target", "prompt"],
        },
    },
    {
        "name": "flow_extend_video",
        "description": "Extend an existing Flow video clip seamlessly with a continuation prompt.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "media_id": {"type": "string", "description": "Flow clip UUID to extend."},
                "prompt": {"type": "string", "description": "Continuation prompt."},
                "out_file": {"type": "string", "description": "Optional output .mp4 path."},
                "out_dir": {"type": "string", "description": "Optional output directory."},
                "profile": PROFILE_PROPERTY,
            },
            "required": ["media_id", "prompt"],
        },
    },
    {
        "name": "flow_upscale_video",
        "description": "Upscale a Google Flow video clip to 1080p Full HD or 4K Ultra (or export 720p / 270p animated GIF).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "media_id": {"type": "string", "description": "Flow clip UUID."},
                "scale": {"type": "string", "enum": ["1080p", "4k", "720p", "270p"], "description": "Target quality: '1080p', '4k', '720p', or '270p' GIF (default '1080p')."},
                "resolution": {"type": "string", "enum": ["1080p", "4k", "720p", "270p"], "description": "Alias for scale."},
                "project": {"type": "string", "description": "Optional Flow project ID owning the clip."},
                "out_dir": {"type": "string", "description": "Directory to save upscaled video."},
                "profile": PROFILE_PROPERTY,
            },
            "required": ["media_id"],
        },
    },
    {
        "name": "flow_voice_tts",
        "description": "Synthesize speech from text into a local audio file via `gflow voice tts`.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "Text to synthesize."},
                "voice": {"type": "string", "description": "Optional voice preset name."},
                "out_file": {"type": "string", "description": "Optional output audio file path."},
            },
            "required": ["text"],
        },
    },
    {
        "name": "flow_data_list",
        "description": "List locally recorded Google Flow media generations (images and/or videos) with their media IDs and paths.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["all", "images", "videos"], "description": "Filter media type (default 'all')."},
                "profile": PROFILE_PROPERTY,
            },
        },
    },
    {
        "name": "flow_character_manage",
        "description": "Create or list Google Flow Character entities for consistent identity across multiple shots.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "create"], "description": "Action to perform."},
                "project": {"type": "string", "description": "Flow project ID."},
                "name": {"type": "string", "description": "Character name (for create)."},
                "face_prompt": {"type": "string", "description": "Detailed face description (for create)."},
                "body_prompt": {"type": "string", "description": "Detailed body/outfit description (for create)."},
                "profile": PROFILE_PROPERTY,
            },
            "required": ["action"],
        },
    },
    {
        "name": "flow_extract_frames",
        "description": (
            "Inspect a local video using ffprobe + ffmpeg: returns metadata (duration, resolution, fps, audio) "
            "and extracts evenly-spaced PNG keyframes plus a tiled contact-sheet PNG so you can visually "
            "inspect the clip with read_file to catch prompt/rendering errors before accepting it."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {"type": "string", "description": "Absolute path to local video file."},
                "num_frames": {
                    "type": "integer",
                    "minimum": 2,
                    "maximum": 16,
                    "description": "Number of evenly-spaced frames to extract (default 6).",
                },
                "out_dir": {"type": "string", "description": "Optional directory to write inspection PNGs."},
            },
            "required": ["video_path"],
        },
    },
    {
        "name": "flow_edit_local_video",
        "description": (
            "Credit-free local video editing using ffmpeg: trim a clip, concatenate multiple clips "
            "(with optional crossfade), mix/replace background audio, burn SRT captions, resize, or change speed."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "operation": {
                    "type": "string",
                    "enum": ["trim", "concat", "add_audio", "captions", "speed", "resize"],
                    "description": "Editing operation to perform.",
                },
                "input_path": {"type": "string", "description": "Primary input video path (for trim, add_audio, captions, speed, resize)."},
                "inputs": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Ordered list of clip paths (for concat).",
                },
                "output_path": {"type": "string", "description": "Output .mp4 path."},
                "start_sec": {"type": "number", "description": "Start time in seconds (for trim)."},
                "end_sec": {"type": "number", "description": "End time in seconds (for trim)."},
                "crossfade_sec": {"type": "number", "description": "Crossfade duration in seconds between clips (for concat, default 0)."},
                "audio_path": {"type": "string", "description": "Audio file path (for add_audio)."},
                "audio_volume": {"type": "number", "description": "Added audio volume multiplier (default 0.35 when mixing, 1.0 when replacing)."},
                "replace_audio": {"type": "boolean", "description": "Replace existing audio instead of mixing (default false)."},
                "srt_path": {"type": "string", "description": "SubRip .srt file path (for captions)."},
                "speed_factor": {"type": "number", "description": "Playback speed factor e.g. 1.25 or 0.75 (for speed)."},
                "width": {"type": "integer", "description": "Target width in pixels (for resize, e.g. 1920)."},
                "height": {"type": "integer", "description": "Target height in pixels (for resize, e.g. 1080)."},
            },
            "required": ["operation", "output_path"],
        },
    },
    {
        "name": "flow_run_cli",
        "description": (
            "Run any advanced `gflow` CLI subcommand (e.g. movie, scene, audio, voice, download, "
            "project, media, doctor, video chain/assemble/transcribe) with optional automatic profile selection."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "args": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Arguments passed to `gflow` (without the leading 'gflow').",
                },
                "profile": PROFILE_PROPERTY,
                "cwd": {"type": "string", "description": "Optional working directory."},
                "timeout_sec": {"type": "integer", "description": "Timeout in seconds (default 600)."},
            },
            "required": ["args"],
        },
    },
]


def _find_bin(name: str) -> str | None:
    for candidate in (
        shutil.which(name),
        str(Path.home() / ".local" / "bin" / name),
        f"/usr/local/bin/{name}",
        f"/usr/bin/{name}",
    ):
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def _env(*, for_login: bool = False) -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("GFLOW_CLI_TELEMETRY", "0")
    if not for_login:
        # Keep all generation/upscale/edit calls invisible in the background (no popup browser window).
        env.setdefault("GFLOW_CLI_BROWSER_VISIBILITY", "headless")
    # Chromium puts SingletonSocket inside TMPDIR; Linux AF_UNIX sun_path is capped at 108 bytes.
    if len(env.get("TMPDIR", "")) > 40 and os.path.isdir("/tmp"):
        env["TMPDIR"] = "/tmp"
    local_bin = str(Path.home() / ".local" / "bin")
    if local_bin not in env.get("PATH", "").split(os.pathsep):
        env["PATH"] = f"{local_bin}{os.pathsep}{env.get('PATH', '')}"
    return env


def _parse_json_lenient(text: str) -> Any:
    s = (text or "").strip()
    if not s:
        return None
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        for ch in ("{", "["):
            idx = s.find(ch)
            if idx != -1:
                try:
                    return json.loads(s[idx:])
                except json.JSONDecodeError:
                    pass
    return None


def _t3_flow_instances() -> list[dict[str, Any]]:
    t3_home = Path(os.environ.get("T3CODE_HOME") or (Path.home() / ".t3"))
    settings_path = t3_home / "userdata" / "settings.json"
    if not settings_path.exists():
        return []
    try:
        data = json.loads(settings_path.read_text(encoding="utf-8"))
    except Exception:
        return []
    result: list[dict[str, Any]] = []
    for iid, inst in (data.get("providerInstances") or {}).items():
        if not isinstance(inst, dict) or inst.get("driver") != "googleFlow":
            continue
        if inst.get("enabled") is False:
            continue
        cfg = inst.get("config") if isinstance(inst.get("config"), dict) else {}
        raw_profile = str(cfg.get("profile") or iid).strip()
        profile = re.sub(r"[^a-zA-Z0-9_-]+", "-", raw_profile).strip("-") or "default"
        result.append(
            {
                "instanceId": iid,
                "displayName": inst.get("displayName") or iid,
                "profile": profile,
                "email": (cfg.get("accountEmail") or "").strip() or None,
            }
        )
    return result


def _is_backup_profile(name: str) -> bool:
    s = (name or "").strip()
    return ".bak-" in s or s.endswith(".bak")


def _gflow_profiles(gflow_bin: str) -> list[dict[str, Any]]:
    try:
        proc = subprocess.run(
            [gflow_bin, "auth", "list", "--json"],
            capture_output=True,
            text=True,
            timeout=20,
            env=_env(),
        )
        parsed = _parse_json_lenient(proc.stdout)
        if isinstance(parsed, list):
            return [
                p
                for p in parsed
                if isinstance(p, dict)
                and not _is_backup_profile(str(p.get("name") or p.get("profile") or ""))
            ]
    except Exception:
        pass
    return []


def _gflow_credits_map(gflow_bin: str) -> dict[str, Any]:
    try:
        proc = subprocess.run(
            [gflow_bin, "credits", "list", "--json"],
            capture_output=True,
            text=True,
            timeout=45,
            env=_env(),
        )
        parsed = _parse_json_lenient(proc.stdout)
        out: dict[str, Any] = {}
        if isinstance(parsed, list):
            for entry in parsed:
                if isinstance(entry, dict):
                    name = str(entry.get("profile") or entry.get("name") or "").strip()
                    if name:
                        out[name] = entry
        elif isinstance(parsed, dict):
            if "profiles" in parsed and isinstance(parsed["profiles"], list):
                for entry in parsed["profiles"]:
                    if isinstance(entry, dict):
                        name = str(entry.get("profile") or entry.get("name") or "").strip()
                        if name:
                            out[name] = entry
            else:
                for k, v in parsed.items():
                    out[str(k)] = v
        return out
    except Exception:
        return {}


def _extract_credit_number(entry: Any) -> int:
    if isinstance(entry, (int, float)):
        return int(entry)
    if isinstance(entry, dict):
        for k in ("credits", "balance", "remaining", "total", "available"):
            val = entry.get(k)
            if isinstance(val, (int, float)):
                return int(val)
    return -1


def _profile_is_signed_in(item: dict[str, Any] | None) -> bool:
    if not isinstance(item, dict):
        return False
    if "cookies_present" in item:
        return bool(item["cookies_present"])
    return item.get("logged_in") is not False


def _candidate_profiles(gflow_bin: str, requested: str | None) -> list[str]:
    req = (requested or "auto").strip()
    if req and req.lower() != "auto":
        return [req]

    saved = _gflow_profiles(gflow_bin)
    signed_in_names: list[str] = []
    for item in saved:
        name = str(item.get("name") or item.get("profile") or "").strip()
        if not name or not _profile_is_signed_in(item):
            continue
        signed_in_names.append(name)

    # Order T3-configured profiles first if signed in, then sort by credits descending when available
    t3_order = [item["profile"] for item in _t3_flow_instances()]
    ordered: list[str] = [p for p in t3_order if p in signed_in_names]
    for p in signed_in_names:
        if p not in ordered:
            ordered.append(p)

    if len(ordered) > 1:
        credits_map = _gflow_credits_map(gflow_bin)
        if credits_map:
            ordered.sort(
                key=lambda p: _extract_credit_number(credits_map.get(p)),
                reverse=True,
            )
    return ordered


def _is_rotatable_error(stderr: str, stdout: str, rc: int) -> bool:
    if rc == 0:
        return False
    combined = f"{stderr}\n{stdout}".lower()
    triggers = (
        "insufficient credits",
        "not enough credits",
        "out of credits",
        "credit balance",
        "quota",
        "rate limit",
        "429",
        "not logged in",
        "expired",
        "unauthenticated",
        "session",
        "max_credits",
    )
    return any(t in combined for t in triggers)


def _run_with_rotation(
    gflow_bin: str,
    build_cmd: Any,
    requested_profile: str | None,
    timeout_sec: int = 600,
    cwd: str | None = None,
) -> dict[str, Any]:
    candidates = _candidate_profiles(gflow_bin, requested_profile)
    if not candidates:
        configured = [i["profile"] for i in _t3_flow_instances()]
        hint = (
            f" Configured T3 Google Flow profiles: {configured}."
            if configured
            else ""
        )
        return {
            "ok": False,
            "error": (
                "No signed-in Google Flow profiles found."
                f"{hint} Sign in via T3 Code Settings → Providers → Google Flow, "
                "or call flow_login(profile='...')."
            ),
        }

    attempts: list[dict[str, Any]] = []
    for idx, prof in enumerate(candidates):
        cmd = build_cmd(prof)
        try:
            proc = subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                cwd=cwd,
                env=_env(),
            )
        except subprocess.TimeoutExpired:
            attempts.append({"profile": prof, "returncode": -1, "error": f"Timed out after {timeout_sec}s"})
            continue

        parsed = _parse_json_lenient(proc.stdout)
        if proc.returncode == 0:
            return {
                "ok": True,
                "profile": prof,
                "command": cmd,
                "result": parsed if parsed is not None else proc.stdout.strip(),
                "attempts": attempts + [{"profile": prof, "returncode": 0}],
            }

        attempts.append(
            {
                "profile": prof,
                "returncode": proc.returncode,
                "stderr": (proc.stderr or "").strip()[-800:],
                "stdout": (proc.stdout or "").strip()[-800:],
            }
        )
        # Rotate to next profile if requested 'auto' and error is quota/auth/rate-limit related
        if (requested_profile or "auto").strip().lower() == "auto" and idx + 1 < len(candidates):
            if _is_rotatable_error(proc.stderr or "", proc.stdout or "", proc.returncode):
                continue
        break

    return {
        "ok": False,
        "error": f"Google Flow command failed after {len(attempts)} attempt(s).",
        "attempts": attempts,
    }


def _collect_new_files(out_dir: Path, before: set[Path], payload: Any) -> list[str]:
    files: list[str] = []

    def walk(obj: Any) -> None:
        if isinstance(obj, str):
            p = os.path.expanduser(obj)
            if p.startswith("/") and os.path.isfile(p) and p not in files:
                files.append(p)
        elif isinstance(obj, dict):
            for v in obj.values():
                walk(v)
        elif isinstance(obj, list):
            for v in obj:
                walk(v)

    walk(payload)
    if out_dir.exists():
        for p in sorted(set(out_dir.glob("*")) - before, key=lambda x: x.stat().st_mtime):
            sp = str(p.resolve())
            if p.is_file() and sp not in files:
                files.append(sp)
    return files


def _handle_extract_frames(args: dict[str, Any]) -> dict[str, Any]:
    video_path = os.path.expanduser(str(args.get("video_path") or "")).strip()
    if not video_path or not os.path.isfile(video_path):
        return {"ok": False, "error": f"Video file not found: {video_path}"}
    ffmpeg = _find_bin("ffmpeg")
    ffprobe = _find_bin("ffprobe")
    if not ffmpeg or not ffprobe:
        return {"ok": False, "error": "ffmpeg/ffprobe not found in PATH."}

    num_frames = max(2, min(16, int(args.get("num_frames") or 6)))
    probe = subprocess.run(
        [
            ffprobe,
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            video_path,
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    meta = _parse_json_lenient(probe.stdout) or {}
    fmt = meta.get("format") or {}
    duration = float(fmt.get("duration") or 0.0)
    streams = meta.get("streams") or []
    vstream = next((s for s in streams if s.get("codec_type") == "video"), {})
    astream = next((s for s in streams if s.get("codec_type") == "audio"), None)

    vpath = Path(video_path).resolve()
    out_dir = Path(os.path.expanduser(str(args.get("out_dir") or ""))).resolve() if args.get("out_dir") else (vpath.parent / f"{vpath.stem}_inspect")
    out_dir.mkdir(parents=True, exist_ok=True)

    frames: list[str] = []
    if duration > 0.1:
        timestamps = [
            round(duration * (i + 0.5) / num_frames, 3) for i in range(num_frames)
        ]
    else:
        timestamps = [0.0]

    for idx, ts in enumerate(timestamps, start=1):
        fp = out_dir / f"frame_{idx:02d}_{ts:.2f}s.png"
        subprocess.run(
            [
                ffmpeg,
                "-y",
                "-ss",
                str(ts),
                "-i",
                str(vpath),
                "-frames:v",
                "1",
                "-vf",
                "scale='min(960,iw)':-2",
                str(fp),
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if fp.is_file():
            frames.append(str(fp))

    # Build a single tiled contact sheet for quick single-call visual inspection
    contact_sheet = out_dir / "contact_sheet.png"
    cols = 3 if num_frames >= 3 else num_frames
    rows = (len(frames) + cols - 1) // cols if frames else 1
    if frames:
        fps_rate = max(0.1, num_frames / max(duration, 0.5))
        subprocess.run(
            [
                ffmpeg,
                "-y",
                "-i",
                str(vpath),
                "-vf",
                f"fps={fps_rate:.4f},scale=480:-2,tile={cols}x{rows}",
                "-frames:v",
                "1",
                str(contact_sheet),
            ],
            capture_output=True,
            text=True,
            timeout=60,
        )

    return {
        "ok": True,
        "video_path": str(vpath),
        "duration_sec": round(duration, 3),
        "width": vstream.get("width"),
        "height": vstream.get("height"),
        "fps": vstream.get("r_frame_rate"),
        "video_codec": vstream.get("codec_name"),
        "has_audio": astream is not None,
        "audio_codec": astream.get("codec_name") if astream else None,
        "contact_sheet": str(contact_sheet) if contact_sheet.is_file() else None,
        "frames": frames,
        "tip": "Inspect contact_sheet (and any suspicious individual frames) with read_file to verify quality and continuity.",
    }


def _handle_edit_local_video(args: dict[str, Any]) -> dict[str, Any]:
    ffmpeg = _find_bin("ffmpeg")
    ffprobe = _find_bin("ffprobe")
    if not ffmpeg:
        return {"ok": False, "error": "ffmpeg not found in PATH."}

    op = str(args.get("operation") or "").strip()
    out_path = Path(os.path.expanduser(str(args.get("output_path") or ""))).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)

    if op == "trim":
        inp = os.path.expanduser(str(args.get("input_path") or ""))
        if not os.path.isfile(inp):
            return {"ok": False, "error": f"Input file not found: {inp}"}
        cmd = [ffmpeg, "-y"]
        if args.get("start_sec") is not None:
            cmd.extend(["-ss", str(args["start_sec"])])
        cmd.extend(["-i", inp])
        if args.get("end_sec") is not None:
            start = float(args.get("start_sec") or 0.0)
            dur = max(0.05, float(args["end_sec"]) - start)
            cmd.extend(["-t", str(dur)])
        cmd.extend(["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-b:a", "192k", str(out_path)])

    elif op == "concat":
        inputs = [os.path.expanduser(str(p)) for p in (args.get("inputs") or [])]
        if len(inputs) < 2:
            return {"ok": False, "error": "concat requires at least 2 input paths."}
        for p in inputs:
            if not os.path.isfile(p):
                return {"ok": False, "error": f"Input clip not found: {p}"}

        xfade = float(args.get("crossfade_sec") or 0.0)
        if xfade > 0 and ffprobe:
            # Measure clip durations & check audio presence
            durations: list[float] = []
            has_audio_all = True
            for p in inputs:
                pr = subprocess.run(
                    [ffprobe, "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", p],
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
                meta = _parse_json_lenient(pr.stdout) or {}
                durations.append(float((meta.get("format") or {}).get("duration") or 5.0))
                if not any(s.get("codec_type") == "audio" for s in (meta.get("streams") or [])):
                    has_audio_all = False

            cmd = [ffmpeg, "-y"]
            for p in inputs:
                cmd.extend(["-i", p])
            filter_parts: list[str] = []
            for i in range(len(inputs)):
                filter_parts.append(f"[{i}:v]fps=30,format=yuv420p,setsar=1[v{i}]")
            prev_v = "v0"
            offset = durations[0] - xfade
            for i in range(1, len(inputs)):
                nxt = f"vx{i}"
                filter_parts.append(f"[{prev_v}][v{i}]xfade=transition=fade:duration={xfade}:offset={max(0.1, offset):.3f}[{nxt}]")
                prev_v = nxt
                offset += durations[i] - xfade
            map_args = ["-map", f"[{prev_v}]"]
            if has_audio_all:
                prev_a = "0:a"
                for i in range(1, len(inputs)):
                    nxt_a = f"ax{i}"
                    filter_parts.append(f"[{prev_a}][{i}:a]acrossfade=d={xfade}[{nxt_a}]")
                    prev_a = nxt_a
                map_args.extend(["-map", f"[{prev_a}]"])
            cmd.extend(["-filter_complex", ";".join(filter_parts), *map_args, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", "-b:a", "192k", str(out_path)])
        else:
            list_file = out_path.with_suffix(".concat.txt")
            list_file.write_text(
                "\n".join(f"file '{os.path.abspath(p)}'" for p in inputs) + "\n",
                encoding="utf-8",
            )
            cmd = [
                ffmpeg,
                "-y",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                str(list_file),
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "18",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                str(out_path),
            ]

    elif op == "add_audio":
        inp = os.path.expanduser(str(args.get("input_path") or ""))
        aud = os.path.expanduser(str(args.get("audio_path") or ""))
        if not os.path.isfile(inp) or not os.path.isfile(aud):
            return {"ok": False, "error": f"Video or audio file missing: video={inp}, audio={aud}"}
        replace = bool(args.get("replace_audio"))
        vol = float(args.get("audio_volume") if args.get("audio_volume") is not None else (1.0 if replace else 0.35))
        if replace:
            cmd = [
                ffmpeg, "-y", "-i", inp, "-i", aud,
                "-map", "0:v:0", "-map", "1:a:0",
                "-filter:a", f"volume={vol}",
                "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", str(out_path),
            ]
        else:
            cmd = [
                ffmpeg, "-y", "-i", inp, "-i", aud,
                "-filter_complex", f"[1:a]volume={vol}[bg];[0:a][bg]amix=inputs=2:duration=first:dropout_transition=2[aout]",
                "-map", "0:v:0", "-map", "[aout]",
                "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", str(out_path),
            ]

    elif op == "captions":
        inp = os.path.expanduser(str(args.get("input_path") or ""))
        srt = os.path.expanduser(str(args.get("srt_path") or ""))
        if not os.path.isfile(inp) or not os.path.isfile(srt):
            return {"ok": False, "error": f"Video or SRT missing: video={inp}, srt={srt}"}
        escaped_srt = srt.replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")
        cmd = [
            ffmpeg, "-y", "-i", inp,
            "-vf", f"subtitles='{escaped_srt}'",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "copy", str(out_path),
        ]

    elif op == "speed":
        inp = os.path.expanduser(str(args.get("input_path") or ""))
        factor = max(0.25, min(4.0, float(args.get("speed_factor") or 1.0)))
        if not os.path.isfile(inp):
            return {"ok": False, "error": f"Input file not found: {inp}"}
        cmd = [
            ffmpeg, "-y", "-i", inp,
            "-filter_complex", f"[0:v]setpts={1.0 / factor:.4f}*PTS[v];[0:a]atempo={factor:.4f}[a]",
            "-map", "[v]", "-map", "[a]",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "aac", str(out_path),
        ]

    elif op == "resize":
        inp = os.path.expanduser(str(args.get("input_path") or ""))
        w = int(args.get("width") or 1920)
        h = int(args.get("height") or 1080)
        if not os.path.isfile(inp):
            return {"ok": False, "error": f"Input file not found: {inp}"}
        cmd = [
            ffmpeg, "-y", "-i", inp,
            "-vf", f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-c:a", "copy", str(out_path),
        ]
    else:
        return {"ok": False, "error": f"Unsupported operation: {op}"}

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
    if proc.returncode != 0:
        return {
            "ok": False,
            "error": f"ffmpeg failed (exit {proc.returncode})",
            "stderr": (proc.stderr or "").strip()[-1200:],
        }
    return {"ok": True, "operation": op, "output_path": str(out_path)}


def _handle_tool_cli(name: str, args: dict[str, Any]) -> dict[str, Any]:
    if name in gflow_director.NAMES:
        return gflow_director.handle(name, args)
    if name == "flow_extract_frames":
        return _handle_extract_frames(args)
    if name == "flow_edit_local_video":
        return _handle_edit_local_video(args)

    gflow_bin = _find_bin("gflow")
    if not gflow_bin:
        return {
            "ok": False,
            "error": "gflow-cli is not installed. Run `uv tool install gflow-cli` (or `./scripts/t3code-fork/install-google-flow.sh`).",
        }

    if name == "flow_accounts_status":
        saved = _gflow_profiles(gflow_bin)
        t3_instances = _t3_flow_instances()
        include_credits = args.get("include_credits", True) is not False
        credits_map = _gflow_credits_map(gflow_bin) if (include_credits and saved) else {}
        saved_by_name = {
            str(p.get("name") or p.get("profile") or "").strip(): p for p in saved
        }
        accounts: list[dict[str, Any]] = []
        seen: set[str] = set()
        for inst in t3_instances:
            prof = inst["profile"]
            seen.add(prof)
            sp = saved_by_name.get(prof)
            accounts.append(
                {
                    "profile": prof,
                    "instanceId": inst["instanceId"],
                    "displayName": inst["displayName"],
                    "email": inst["email"] or (sp.get("google_account") or sp.get("email") if sp else None),
                    "signed_in": _profile_is_signed_in(sp),
                    "credits": credits_map.get(prof),
                }
            )
        for prof, sp in saved_by_name.items():
            if prof and prof not in seen:
                accounts.append(
                    {
                        "profile": prof,
                        "instanceId": None,
                        "displayName": prof,
                        "email": sp.get("google_account") or sp.get("email") or sp.get("account"),
                        "signed_in": _profile_is_signed_in(sp),
                        "credits": credits_map.get(prof),
                    }
                )
        return {
            "ok": True,
            "gflow_bin": gflow_bin,
            "signed_in_count": sum(1 for a in accounts if a["signed_in"]),
            "total_configured": len(accounts),
            "accounts": accounts,
        }

    if name == "flow_models":
        req_profile = str(args.get("profile") or "").strip()
        cmd = [gflow_bin, "models", "list", "--json"]
        if req_profile and req_profile.lower() != "auto":
            cmd.extend(["--profile", req_profile])
        else:
            cands = _candidate_profiles(gflow_bin, "auto")
            if cands:
                cmd.extend(["--profile", cands[0]])
        if args.get("refresh"):
            cmd.append("--refresh")
        proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30, env=_env())
        parsed = _parse_json_lenient(proc.stdout)
        return {
            "ok": proc.returncode == 0,
            "returncode": proc.returncode,
            "result": parsed if parsed is not None else proc.stdout.strip(),
            "stderr": (proc.stderr or "").strip()[-800:],
        }

    if name == "flow_login":
        profile = str(args.get("profile") or "").strip()
        if not profile:
            return {"ok": False, "error": "profile is required."}
        browser = str(args.get("browser") or "auto").strip()
        cmd = [gflow_bin, "auth", "login", "--profile", profile, "--browser", browser]
        if args.get("account"):
            cmd.extend(["--account", str(args["account"]).strip()])
        proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=600, env=_env(for_login=True))
        return {
            "ok": proc.returncode == 0,
            "profile": profile,
            "returncode": proc.returncode,
            "stdout": (proc.stdout or "").strip()[-1000:],
            "stderr": (proc.stderr or "").strip()[-1000:],
        }

    if name == "flow_generate_image":
        prompt = str(args.get("prompt") or "").strip()
        if not prompt:
            return {"ok": False, "error": "prompt is required."}
        model = str(args.get("model") or "nano3").strip()
        aspect = str(args.get("aspect") or "16:9").strip()
        count = int(args.get("count") or 1)
        upscale_scale = str(args.get("upscale") or "1k").strip().lower()
        out_dir = Path(os.path.expanduser(str(args.get("out_dir") or (Path.home() / "gflow-cli" / "images")))).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        before = set(out_dir.glob("*"))

        def build(prof: str) -> list[str]:
            cmd = [gflow_bin, "image", "gen", "--profile", prof, "--model", model, "--aspect", aspect, "-n", str(count), "--json"]
            if args.get("out_file") and count == 1:
                out_f = Path(os.path.expanduser(str(args["out_file"]))).resolve()
                out_f.parent.mkdir(parents=True, exist_ok=True)
                cmd.extend(["--out-file", str(out_f)])
            else:
                cmd.extend(["--out", str(out_dir)])
            if args.get("thinking_level"):
                cmd.extend(["--thinking-level", str(args["thinking_level"])])
            if args.get("project"):
                cmd.extend(["--project", str(args["project"])])
            if args.get("project_name"):
                cmd.extend(["--project-name", str(args["project_name"])])
            for ent in (args.get("reference_entities") or []):
                cmd.extend(["--reference-entity", str(ent)])
            if args.get("instruction"):
                cmd.extend(["--instruction", str(args["instruction"]), "--ui-mode", "agentic"])
            elif args.get("ui_mode"):
                cmd.extend(["--ui-mode", str(args["ui_mode"])])
            for ref in (args.get("refs") or []):
                ref_s = str(ref)
                cmd.extend(["--ref", os.path.expanduser(ref_s) if not re.fullmatch(r"[0-9a-fA-F-]{32,36}", ref_s) else ref_s])
            cmd.append(prompt)
            return cmd

        res = _run_with_rotation(gflow_bin, build, args.get("profile"))
        if res.get("ok"):
            res["files"] = _collect_new_files(out_dir, before, res.get("result"))
            if args.get("out_file") and os.path.isfile(os.path.expanduser(str(args["out_file"]))):
                p = str(Path(os.path.expanduser(str(args["out_file"]))).resolve())
                if p not in res["files"]:
                    res["files"].insert(0, p)
            # Optional automatic 2K / 4K upscale
            if upscale_scale in ("2k", "4k") and isinstance(res.get("result"), dict):
                prof_used = res.get("profile")
                proj_id = res["result"].get("project_id")
                upscaled_files: list[str] = []
                upscale_errors: list[str] = []
                for item in (res["result"].get("images") or []):
                    mid = item.get("media_name") if isinstance(item, dict) else None
                    if not mid:
                        continue
                    up_before = set(out_dir.glob("*"))
                    up_cmd = [gflow_bin, "image", "upscale", "--profile", str(prof_used), "--scale", upscale_scale, "--out", str(out_dir), "--json"]
                    if proj_id:
                        up_cmd.extend(["--project", str(proj_id)])
                    up_cmd.append(str(mid))
                    up_proc = subprocess.run(up_cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=600, env=_env())
                    up_parsed = _parse_json_lenient(up_proc.stdout)
                    if up_proc.returncode == 0:
                        upscaled_files.extend(_collect_new_files(out_dir, up_before, up_parsed))
                    else:
                        upscale_errors.append((up_proc.stderr or up_proc.stdout or "").strip()[-400:])
                if upscaled_files:
                    res["upscaled_files"] = upscaled_files
                if upscale_errors:
                    res["upscale_errors"] = upscale_errors
        return res

    if name == "flow_image_layers":
        image = os.path.expanduser(str(args.get("image") or "")).strip()
        out_dir = Path(os.path.expanduser(str(args.get("out_dir") or (Path.home() / "gflow-cli" / "layers")))).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        before = set(out_dir.glob("*"))

        def build(prof: str) -> list[str]:
            cmd = [gflow_bin, "image", "layers", "--profile", prof, "--out-dir", str(out_dir), "--json"]
            if args.get("prompt"):
                cmd.extend(["--prompt", str(args["prompt"])])
            if args.get("project"):
                cmd.extend(["--project", str(args["project"])])
            cmd.append(image)
            return cmd

        res = _run_with_rotation(gflow_bin, build, args.get("profile"))
        if res.get("ok"):
            res["files"] = _collect_new_files(out_dir, before, res.get("result"))
        return res

    if name == "flow_image_svg":
        prompt = str(args.get("prompt") or "").strip()
        if not prompt:
            return {"ok": False, "error": "prompt is required."}
        out_dir = Path(os.path.expanduser(str(args.get("out_dir") or (Path.home() / "gflow-cli" / "svg")))).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        before = set(out_dir.glob("*"))

        def build(prof: str) -> list[str]:
            cmd = [gflow_bin, "image", "svg", "--profile", prof, "--out-dir", str(out_dir), "--json"]
            if args.get("aspect"):
                cmd.extend(["--aspect", str(args["aspect"])])
            if args.get("image"):
                cmd.extend(["--image", os.path.expanduser(str(args["image"]))])
            for ref in (args.get("refs") or []):
                cmd.extend(["--ref", os.path.expanduser(str(ref))])
            if args.get("embed"):
                cmd.append("--embed")
            if args.get("project"):
                cmd.extend(["--project", str(args["project"])])
            cmd.append(prompt)
            return cmd

        res = _run_with_rotation(gflow_bin, build, args.get("profile"))
        if res.get("ok"):
            res["files"] = _collect_new_files(out_dir, before, res.get("result"))
        return res

    if name == "flow_image_upscale":
        media_id = str(args.get("media_id") or "").strip()
        scale = str(args.get("scale") or args.get("resolution") or "2k").strip().lower()
        out_dir = Path(os.path.expanduser(str(args.get("out_dir") or (Path.home() / "gflow-cli" / "images")))).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        before = set(out_dir.glob("*"))

        def build(prof: str) -> list[str]:
            cmd = [gflow_bin, "image", "upscale", "--profile", prof, "--scale", scale, "--out", str(out_dir), "--json"]
            if args.get("project"):
                cmd.extend(["--project", str(args["project"])])
            cmd.append(media_id)
            return cmd

        res = _run_with_rotation(gflow_bin, build, args.get("profile"))
        if res.get("ok"):
            res["files"] = _collect_new_files(out_dir, before, res.get("result"))
        return res

    if name == "flow_generate_video":
        prompt = str(args.get("prompt") or "").strip()
        if not prompt:
            return {"ok": False, "error": "prompt is required."}
        model = str(args.get("model") or "omni-1.2-flash").strip()
        aspect = str(args.get("aspect") or "16:9").strip()
        duration = args.get("duration")
        resolution = args.get("resolution")
        upscale_scale = str(args.get("upscale") or "none").strip().lower()
        count = int(args.get("count") or 1)
        out_dir = Path(os.path.expanduser(str(args.get("out_dir") or (Path.home() / "gflow-cli" / "videos")))).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        before = set(out_dir.glob("*"))

        def build(prof: str) -> list[str]:
            cmd = [gflow_bin, "video", "gen", "--profile", prof, "--model", model, "--aspect", aspect, "--count", str(count), "--json"]
            if duration is not None:
                cmd.extend(["--duration", str(int(duration))])
            if resolution and model.startswith("omni"):
                cmd.extend(["--resolution", str(resolution)])
            if args.get("ui_mode"):
                cmd.extend(["--ui-mode", str(args["ui_mode"])])
            if args.get("max_credits") is not None:
                cmd.extend(["--max-credits", str(int(args["max_credits"]))])
            if args.get("out_file") and count == 1:
                out_f = Path(os.path.expanduser(str(args["out_file"]))).resolve()
                out_f.parent.mkdir(parents=True, exist_ok=True)
                cmd.extend(["--out-file", str(out_f)])
            else:
                cmd.extend(["--out-dir", str(out_dir)])
            if args.get("initial_frame"):
                cmd.extend(["--initial-frame", os.path.expanduser(str(args["initial_frame"]))])
            if args.get("end_frame"):
                cmd.extend(["--end-frame", os.path.expanduser(str(args["end_frame"]))])
            for ref in (args.get("refs") or []):
                cmd.extend(["--ref", os.path.expanduser(str(ref))])
            for ent in (args.get("reference_entities") or []):
                cmd.extend(["--reference-entity", str(ent)])
            if args.get("project"):
                cmd.extend(["--project", str(args["project"])])
            if args.get("project_name"):
                cmd.extend(["--project-name", str(args["project_name"])])
            cmd.append(prompt)
            return cmd

        res = _run_with_rotation(gflow_bin, build, args.get("profile"), timeout_sec=900)
        if res.get("ok"):
            res["files"] = _collect_new_files(out_dir, before, res.get("result"))
            if args.get("out_file") and os.path.isfile(os.path.expanduser(str(args["out_file"]))):
                p = str(Path(os.path.expanduser(str(args["out_file"]))).resolve())
                if p not in res["files"]:
                    res["files"].insert(0, p)
            if upscale_scale in ("1080p", "4k", "720p", "270p") and isinstance(res.get("result"), dict):
                prof_used = res.get("profile")
                proj_id = res["result"].get("project_id")
                mids = list(res["result"].get("media_ids") or [])
                if res["result"].get("media_id") and res["result"]["media_id"] not in mids:
                    mids.append(res["result"]["media_id"])
                upscaled_files: list[str] = []
                upscale_errors: list[str] = []
                for mid in mids:
                    up_before = set(out_dir.glob("*"))
                    up_cmd = [gflow_bin, "video", "upscale", "--profile", str(prof_used), "--scale", upscale_scale, "--out", str(out_dir), "--json"]
                    if proj_id:
                        up_cmd.extend(["--project", str(proj_id)])
                    up_cmd.append(str(mid))
                    up_proc = subprocess.run(up_cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=900, env=_env())
                    up_parsed = _parse_json_lenient(up_proc.stdout)
                    if up_proc.returncode == 0:
                        upscaled_files.extend(_collect_new_files(out_dir, up_before, up_parsed))
                    else:
                        upscale_errors.append((up_proc.stderr or up_proc.stdout or "").strip()[-400:])
                if upscaled_files:
                    res["upscaled_files"] = upscaled_files
                if upscale_errors:
                    res["upscale_errors"] = upscale_errors
        return res

    if name == "flow_edit_video":
        target = os.path.expanduser(str(args.get("target") or "")).strip()
        prompt = str(args.get("prompt") or "").strip()
        out_dir = Path(os.path.expanduser(str(args.get("out_dir") or (Path.home() / "gflow-cli" / "videos")))).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        before = set(out_dir.glob("*"))

        def build(prof: str) -> list[str]:
            cmd = [gflow_bin, "video", "edit", "--profile", prof, "--json"]
            if args.get("out_file"):
                cmd.extend(["--out-file", os.path.expanduser(str(args["out_file"]))])
            else:
                cmd.extend(["--out-dir", str(out_dir)])
            cmd.extend([target, prompt])
            return cmd

        res = _run_with_rotation(gflow_bin, build, args.get("profile"), timeout_sec=900)
        if res.get("ok"):
            res["files"] = _collect_new_files(out_dir, before, res.get("result"))
        return res

    if name == "flow_extend_video":
        media_id = str(args.get("media_id") or "").strip()
        prompt = str(args.get("prompt") or "").strip()
        out_dir = Path(os.path.expanduser(str(args.get("out_dir") or (Path.home() / "gflow-cli" / "videos")))).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        before = set(out_dir.glob("*"))

        def build(prof: str) -> list[str]:
            cmd = [gflow_bin, "video", "extend", "--profile", prof, "--json"]
            if args.get("out_file"):
                cmd.extend(["--out-file", os.path.expanduser(str(args["out_file"]))])
            else:
                cmd.extend(["--out-dir", str(out_dir)])
            cmd.extend([media_id, prompt])
            return cmd

        res = _run_with_rotation(gflow_bin, build, args.get("profile"), timeout_sec=900)
        if res.get("ok"):
            res["files"] = _collect_new_files(out_dir, before, res.get("result"))
        return res

    if name == "flow_upscale_video":
        media_id = str(args.get("media_id") or "").strip()
        scale = str(args.get("scale") or args.get("resolution") or "1080p").strip().lower()
        out_dir = Path(os.path.expanduser(str(args.get("out_dir") or (Path.home() / "gflow-cli" / "videos")))).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        before = set(out_dir.glob("*"))

        def build(prof: str) -> list[str]:
            cmd = [gflow_bin, "video", "upscale", "--profile", prof, "--scale", scale, "--out", str(out_dir), "--json"]
            if args.get("project"):
                cmd.extend(["--project", str(args["project"])])
            cmd.append(media_id)
            return cmd

        res = _run_with_rotation(gflow_bin, build, args.get("profile"), timeout_sec=900)
        if res.get("ok"):
            res["files"] = _collect_new_files(out_dir, before, res.get("result"))
        return res

    if name == "flow_voice_tts":
        text = str(args.get("text") or "").strip()
        if not text:
            return {"ok": False, "error": "text is required."}
        out_file = os.path.expanduser(str(args.get("out_file") or (Path.home() / "gflow-cli" / "audio" / "tts.mp3")))
        Path(out_file).parent.mkdir(parents=True, exist_ok=True)
        cmd = [gflow_bin, "voice", "tts", "--out", out_file]
        if args.get("voice"):
            cmd.extend(["--voice", str(args["voice"])])
        cmd.append(text)
        proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=180, env=_env())
        return {
            "ok": proc.returncode == 0,
            "returncode": proc.returncode,
            "file": out_file if os.path.isfile(out_file) else None,
            "stdout": (proc.stdout or "").strip()[-800:],
            "stderr": (proc.stderr or "").strip()[-800:],
        }

    if name == "flow_data_list":
        kind = str(args.get("kind") or "all").strip().lower()
        cmd = [gflow_bin, "data", "list"]
        if kind in ("images", "videos"):
            cmd.append(kind)
        req_profile = str(args.get("profile") or "").strip()
        if req_profile and req_profile.lower() != "auto":
            cmd.extend(["--profile", req_profile])
        cmd.append("--json")
        proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30, env=_env())
        parsed = _parse_json_lenient(proc.stdout)
        return {
            "ok": proc.returncode == 0,
            "returncode": proc.returncode,
            "result": parsed if parsed is not None else proc.stdout.strip(),
            "stderr": (proc.stderr or "").strip()[-800:],
        }

    if name == "flow_character_manage":
        action = str(args.get("action") or "list").strip()

        def build(prof: str) -> list[str]:
            if action == "create":
                cmd = [gflow_bin, "character", "create", "--profile", prof, "--json"]
                if args.get("project"):
                    cmd.extend(["--project", str(args["project"])])
                if args.get("name"):
                    cmd.extend(["--name", str(args["name"])])
                if args.get("face_prompt"):
                    cmd.extend(["--face-prompt", str(args["face_prompt"])])
                if args.get("body_prompt"):
                    cmd.extend(["--body-prompt", str(args["body_prompt"])])
                return cmd
            cmd = [gflow_bin, "character", "list", "--profile", prof, "--json"]
            if args.get("project"):
                cmd.extend(["--project", str(args["project"])])
            return cmd

        return _run_with_rotation(gflow_bin, build, args.get("profile"))

    if name == "flow_run_cli":
        cli_args = [str(a) for a in (args.get("args") or [])]
        if not cli_args:
            return {"ok": False, "error": "args must be a non-empty list."}
        timeout_sec = int(args.get("timeout_sec") or 600)
        cwd = os.path.expanduser(str(args["cwd"])) if args.get("cwd") else None
        if args.get("profile"):
            def build(prof: str) -> list[str]:
                if "--profile" in cli_args:
                    return [gflow_bin, *cli_args]
                return [gflow_bin, *cli_args, "--profile", prof]
            return _run_with_rotation(gflow_bin, build, args.get("profile"), timeout_sec=timeout_sec, cwd=cwd)
        proc = subprocess.run([gflow_bin, *cli_args], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout_sec, cwd=cwd, env=_env())
        parsed = _parse_json_lenient(proc.stdout)
        return {
            "ok": proc.returncode == 0,
            "returncode": proc.returncode,
            "result": parsed if parsed is not None else proc.stdout.strip(),
            "stderr": (proc.stderr or "").strip()[-1200:],
        }

    return {"ok": False, "error": f"Unknown tool: {name}"}


# ---------------------------------------------------------------------------
# Streamable HTTP MCP daemon client (`gflow serve`, default http://127.0.0.1:18099/mcp).
# The daemon is tried first; the gflow CLI is only a fallback, and credit-spending
# calls never fall back once a request may have reached the daemon.
# ---------------------------------------------------------------------------

def _env_float(key: str, default: float) -> float:
    try:
        return float(os.environ.get(key) or default)
    except ValueError:
        return default

DAEMON_URL = (os.environ.get('GFLOW_DAEMON_URL') or 'http://127.0.0.1:18099/mcp').strip()
DAEMON_CONNECT_TIMEOUT = _env_float('GFLOW_DAEMON_CONNECT_TIMEOUT_SEC', 2.0)
DAEMON_CACHE_TTL = _env_float('GFLOW_DAEMON_CACHE_TTL_SEC', 300.0)
DAEMON_LONG_DEADLINE = _env_float('GFLOW_DAEMON_VIDEO_DEADLINE_SEC', 900.0)
DAEMON_READ_TIMEOUT = _env_float('GFLOW_DAEMON_READ_TIMEOUT_SEC', 600.0)
DAEMON_PROTOCOL_VERSION = '2025-06-18'
TASKS_EXTENSION = 'io.modelcontextprotocol/tasks'

LOCAL_ONLY_TOOLS = {'flow_extract_frames', 'flow_edit_local_video', 'flow_login'}
READ_ONLY_TOOLS = {
    'flow_accounts_status', 'flow_models', 'flow_data_list',
    'gflow_get_credits', 'gflow_auth_status', 'gflow_check_media',
}
SPEND_PREFIXES = (
    'flow_generate_', 'flow_edit_video', 'flow_extend_video', 'flow_upscale_', 'flow_image_',
    'gflow_generate_', 'gflow_edit_', 'gflow_extend_', 'gflow_upscale_', 'gflow_movie_run',
)
LONG_RUNNING_PREFIXES = (
    'flow_generate_video', 'flow_edit_video', 'flow_extend_video', 'flow_upscale_video', 'flow_image_upscale',
    'gflow_generate_video', 'gflow_edit_video', 'gflow_extend_video', 'gflow_upscale_', 'gflow_movie_run',
)

def _is_read_only(name: str) -> bool:
    return name in READ_ONLY_TOOLS or name.startswith('gflow_list_')

def _is_spending(name: str) -> bool:
    return name.startswith(SPEND_PREFIXES)

def _is_long_running(name: str) -> bool:
    return name.startswith(LONG_RUNNING_PREFIXES)

class DaemonUnavailable(Exception):
    '''The daemon could not be reached before anything was submitted (CLI fallback is safe).'''

class DaemonInFlightError(Exception):
    '''A request may have reached the daemon but its outcome is unknown (never retry via CLI).'''

    def __init__(self, message: str, task_id: str | None = None, partial: Any = None) -> None:
        super().__init__(message)
        self.task_id = task_id
        self.partial = partial

class DaemonRpcError(Exception):
    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.data = data

class _DaemonClient:
    def __init__(self, url: str) -> None:
        parts = urllib.parse.urlsplit(url)
        self.url = url
        self.https = parts.scheme == 'https'
        self.host = parts.hostname or '127.0.0.1'
        self.port = parts.port or (443 if self.https else 80)
        self.path = (parts.path or '/mcp') + (('?' + parts.query) if parts.query else '')
        self.token = (os.environ.get('GFLOW_DAEMON_TOKEN') or os.environ.get('GFLOW_CLI_DAEMON_TOKEN') or '').strip()
        self.session_id: str | None = None
        self.protocol_version = DAEMON_PROTOCOL_VERSION
        self.initialized = False
        self.supports_tasks = False
        self.lock = threading.RLock()
        self._next_id = 0

    def _new_id(self) -> int:
        with self.lock:
            self._next_id += 1
            return self._next_id

    def _headers(self) -> dict[str, str]:
        h = {'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream'}
        if self.token:
            h['Authorization'] = 'Bearer ' + self.token
        if self.session_id:
            h['Mcp-Session-Id'] = self.session_id
        if self.initialized:
            h['MCP-Protocol-Version'] = self.protocol_version
        return h

    @staticmethod
    def _read_sse(resp: Any, want_id: Any) -> Any:
        data_lines: list[str] = []
        last: Any = None
        while True:
            raw = resp.readline()
            if not raw:
                break
            line = raw.decode('utf-8', 'replace').rstrip(chr(13) + chr(10))
            if line.startswith('data:'):
                data_lines.append(line[5:].lstrip())
                continue
            if line == '' and data_lines:
                msg = _parse_json_lenient(chr(10).join(data_lines))
                data_lines = []
                if isinstance(msg, dict) and msg.get('id') == want_id and ('result' in msg or 'error' in msg):
                    return msg
                if isinstance(msg, dict):
                    last = msg
        if data_lines:
            msg = _parse_json_lenient(chr(10).join(data_lines))
            if isinstance(msg, dict) and msg.get('id') == want_id:
                return msg
        return last

    def _post(self, payload: dict[str, Any], read_timeout: float) -> tuple[int, Any]:
        cls = http.client.HTTPSConnection if self.https else http.client.HTTPConnection
        conn = cls(self.host, self.port, timeout=DAEMON_CONNECT_TIMEOUT)
        try:
            try:
                conn.connect()
            except OSError as exc:
                raise DaemonUnavailable(f'connect to {self.url} failed: {exc}') from exc
            body = json.dumps(payload).encode('utf-8')
            try:
                if conn.sock is not None:
                    conn.sock.settimeout(read_timeout)
                conn.request('POST', self.path, body=body, headers=self._headers())
                resp = conn.getresponse()
            except (OSError, http.client.HTTPException) as exc:
                raise DaemonInFlightError(f'daemon request failed after submission: {exc}') from exc
            sid = resp.getheader('Mcp-Session-Id')
            if sid:
                self.session_id = sid
            status = int(resp.status)
            ctype = (resp.getheader('Content-Type') or '').lower()
            want_id = payload.get('id')
            try:
                if status == 202 or want_id is None:
                    resp.read()
                    return status, None
                if status >= 400:
                    return status, _parse_json_lenient(resp.read().decode('utf-8', 'replace'))
                if 'text/event-stream' in ctype:
                    return status, self._read_sse(resp, want_id)
                return status, _parse_json_lenient(resp.read().decode('utf-8', 'replace'))
            except (OSError, http.client.HTTPException) as exc:
                raise DaemonInFlightError(f'daemon response interrupted: {exc}') from exc
        finally:
            conn.close()

    def _initialize(self) -> None:
        self.session_id = None
        self.initialized = False
        req = {
            'jsonrpc': '2.0',
            'id': self._new_id(),
            'method': 'initialize',
            'params': {
                'protocolVersion': DAEMON_PROTOCOL_VERSION,
                'capabilities': {},
                'clientInfo': {'name': 't3-google-flow-mcp', 'version': SERVER_INFO['version']},
            },
        }
        try:
            status, msg = self._post(req, DAEMON_CONNECT_TIMEOUT)
        except DaemonInFlightError as exc:
            raise DaemonUnavailable(f'daemon initialize failed: {exc}') from exc
        if status >= 400 or not isinstance(msg, dict) or not isinstance(msg.get('result'), dict):
            raise DaemonUnavailable(f'daemon initialize rejected (HTTP {status}): {msg}')
        result = msg['result']
        self.protocol_version = str(result.get('protocolVersion') or DAEMON_PROTOCOL_VERSION)
        caps = result.get('capabilities') or {}
        exts = caps.get('extensions') or {}
        self.supports_tasks = TASKS_EXTENSION in exts or 'tasks' in caps
        self.initialized = True
        try:
            self._post({'jsonrpc': '2.0', 'method': 'notifications/initialized'}, DAEMON_CONNECT_TIMEOUT)
        except (DaemonUnavailable, DaemonInFlightError):
            pass

    def ensure(self) -> None:
        with self.lock:
            if not self.initialized:
                self._initialize()

    def request(self, method: str, params: dict[str, Any], read_timeout: float = DAEMON_READ_TIMEOUT) -> dict[str, Any]:
        self.ensure()
        for attempt in (0, 1):
            req = {'jsonrpc': '2.0', 'id': self._new_id(), 'method': method, 'params': params}
            status, msg = self._post(req, read_timeout)
            if status in (400, 404) and attempt == 0:
                # Stale/unknown session: the request was rejected, not processed. Re-initialize once.
                with self.lock:
                    self._initialize()
                continue
            if status in (401, 403):
                raise DaemonUnavailable(f'daemon rejected credentials (HTTP {status}); set GFLOW_DAEMON_TOKEN')
            if status >= 400:
                raise DaemonRpcError(-32000, f'daemon HTTP {status}', msg)
            if not isinstance(msg, dict):
                raise DaemonInFlightError(f'daemon returned no response for {method}')
            if 'error' in msg:
                err = msg.get('error') or {}
                raise DaemonRpcError(int(err.get('code') or -32603), str(err.get('message') or 'daemon error'), err.get('data'))
            res = msg.get('result')
            return res if isinstance(res, dict) else {}
        raise DaemonUnavailable('daemon session could not be re-established')

    def call_tool(self, name: str, arguments: dict[str, Any], *, long_running: bool = False) -> dict[str, Any]:
        self.ensure()
        deadline = time.monotonic() + DAEMON_LONG_DEADLINE
        params: dict[str, Any] = {'name': name, 'arguments': arguments}
        if long_running and self.supports_tasks:
            params['task'] = {'ttl': int(DAEMON_LONG_DEADLINE * 1000)}
        read_timeout = DAEMON_LONG_DEADLINE if long_running else DAEMON_READ_TIMEOUT
        result = self.request('tools/call', params, read_timeout=read_timeout)
        task = result.get('task')
        if isinstance(task, dict) and task.get('taskId') and 'content' not in result:
            return self._await_task(task, deadline)
        return result

    def _await_task(self, task: dict[str, Any], deadline: float) -> dict[str, Any]:
        task_id = str(task.get('taskId'))
        while True:
            status = str(task.get('status') or 'working')
            if status in ('completed', 'failed', 'cancelled'):
                break
            if status == 'input_required':
                raise DaemonInFlightError(f'daemon task {task_id} requires input', task_id=task_id, partial=task)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise DaemonInFlightError(
                    f'daemon task {task_id} did not finish within {int(DAEMON_LONG_DEADLINE)}s',
                    task_id=task_id,
                    partial=task,
                )
            interval = task.get('pollInterval')
            wait = float(interval) / 1000.0 if isinstance(interval, (int, float)) and interval > 0 else 2.0
            time.sleep(max(0.05, min(wait, remaining)))
            try:
                got = self.request('tasks/get', {'taskId': task_id}, read_timeout=30)
            except (DaemonUnavailable, DaemonRpcError) as exc:
                raise DaemonInFlightError(f'lost daemon while polling task {task_id}: {exc}', task_id=task_id, partial=task) from exc
            task = got.get('task') if isinstance(got.get('task'), dict) else got
        try:
            remaining = max(5.0, deadline - time.monotonic())
            return self.request('tasks/result', {'taskId': task_id}, read_timeout=remaining)
        except (DaemonUnavailable, DaemonRpcError) as exc:
            raise DaemonInFlightError(f'could not fetch result of task {task_id}: {exc}', task_id=task_id, partial=task) from exc

_DAEMON = _DaemonClient(DAEMON_URL)

_CACHE: dict[tuple[str, ...], tuple[float, Any]] = {}
_CACHE_LOCK = threading.Lock()

def _cache_get(key: tuple[str, ...]) -> Any:
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit is not None and time.monotonic() - hit[0] < DAEMON_CACHE_TTL:
            return hit[1]
        return None

def _cache_put(key: tuple[str, ...], value: Any) -> None:
    with _CACHE_LOCK:
        _CACHE[key] = (time.monotonic(), value)

def _cache_invalidate(*kinds: str) -> None:
    with _CACHE_LOCK:
        for key in list(_CACHE):
            if not kinds or key[0] in kinds:
                _CACHE.pop(key, None)

def _daemon_tool_payload(result: Any) -> dict[str, Any]:
    if not isinstance(result, dict):
        return {'ok': False, 'via': 'daemon', 'error': 'empty daemon result'}
    data = result.get('structuredContent')
    if data is None:
        texts = [
            str(c.get('text') or '')
            for c in (result.get('content') or [])
            if isinstance(c, dict) and c.get('type') == 'text'
        ]
        joined = chr(10).join(texts).strip()
        data = _parse_json_lenient(joined)
        if data is None:
            data = joined
    is_err = bool(result.get('isError'))
    out: dict[str, Any] = {'ok': not is_err, 'via': 'daemon', 'result': data}
    if is_err:
        out['error'] = (data.get('error') if isinstance(data, dict) else None) or 'Google Flow daemon reported an error.'
    return out

_ID_KEYS = ('task_id', 'taskId', 'media_id', 'media_ids', 'project_id', 'job_id', 'run_id')

def _collect_ids(obj: Any) -> dict[str, Any]:
    found: dict[str, Any] = {}

    def walk(o: Any, depth: int) -> None:
        if depth > 6:
            return
        if isinstance(o, dict):
            for k, v in o.items():
                key = 'task_id' if k == 'taskId' else k
                if k in _ID_KEYS and v not in (None, '', []):
                    found.setdefault(key, v)
                else:
                    walk(v, depth + 1)
        elif isinstance(o, list):
            for v in o:
                walk(v, depth + 1)

    walk(obj, 0)
    return found

def _payload_files(payload: Any) -> list[str]:
    files: list[str] = []

    def walk(obj: Any) -> None:
        if isinstance(obj, str):
            p = os.path.expanduser(obj)
            if p.startswith('/') and os.path.isfile(p) and p not in files:
                files.append(p)
        elif isinstance(obj, dict):
            for v in obj.values():
                walk(v)
        elif isinstance(obj, list):
            for v in obj:
                walk(v)

    walk(payload)
    return files

def _spend_inflight_error(name: str, exc: Exception) -> dict[str, Any]:
    ids = _collect_ids(getattr(exc, 'partial', None))
    if getattr(exc, 'task_id', None):
        ids.setdefault('task_id', getattr(exc, 'task_id'))
    return {
        'ok': False,
        'via': 'daemon',
        'in_flight': True,
        'error': (
            f'{name} was submitted to the Google Flow daemon but did not complete: {exc}. '
            'It was NOT retried via the gflow CLI to avoid spending credits twice. '
            'Check flow_data_list / gflow_check_media before retrying.'
        ),
        **ids,
    }

def _daemon_tools(refresh: bool = False) -> list[dict[str, Any]]:
    if not refresh:
        cached = _cache_get(('tools',))
        if cached is not None:
            return cached
    tools: list[dict[str, Any]] = []
    seen: set[str] = set()
    cursor: Any = None
    try:
        for _ in range(20):
            params: dict[str, Any] = {'cursor': cursor} if cursor else {}
            res = _DAEMON.request('tools/list', params, read_timeout=15)
            for t in res.get('tools') or []:
                n = t.get('name') if isinstance(t, dict) else None
                if isinstance(n, str) and n.startswith('gflow_') and n not in seen:
                    seen.add(n)
                    tools.append({k: v for k, v in t.items() if k != 'execution'})
            cursor = res.get('nextCursor')
            if not cursor:
                break
    except (DaemonUnavailable, DaemonInFlightError, DaemonRpcError):
        return []
    _cache_put(('tools',), tools)
    return tools

def _all_tools() -> list[dict[str, Any]]:
    out = list(TOOLS) + list(gflow_director.TOOLS)
    seen = {t['name'] for t in out}
    for t in _daemon_tools():
        if t['name'] not in seen:
            seen.add(t['name'])
            out.append(t)
    return out

def _cached_daemon_call(kind: str, tool: str, arguments: dict[str, Any], refresh: bool) -> dict[str, Any]:
    key_args = {k: v for k, v in arguments.items() if k != 'refresh'}
    key = (kind, tool, json.dumps(key_args, sort_keys=True, default=str))
    if not refresh:
        hit = _cache_get(key)
        if hit is not None:
            return dict(hit, cached=True)
    out = _daemon_tool_payload(_DAEMON.call_tool(tool, arguments))
    if out.get('ok'):
        _cache_put(key, out)
    return out

def _requested_profile(args: dict[str, Any]) -> str | None:
    p = str(args.get('profile') or '').strip()
    return p if p and p.lower() != 'auto' else None

def _abs(p: Any) -> str:
    return str(Path(os.path.expanduser(str(p))).resolve())

def _path_or_id(v: Any) -> str:
    s = str(v).strip()
    return _abs(s) if os.path.exists(os.path.expanduser(s)) else s

def _pick(args: dict[str, Any], target: dict[str, Any], *keys: str | tuple[str, str]) -> dict[str, Any]:
    for k in keys:
        src, dst = (k, k) if isinstance(k, str) else k
        v = args.get(src)
        if v is not None and v != '' and v != []:
            target[dst] = v
    return target

def _credits_by_profile(data: Any) -> dict[str, Any]:
    out: dict[str, Any] = {}
    entries: Any = data
    if isinstance(data, dict) and isinstance(data.get('profiles'), list):
        entries = data['profiles']
    elif isinstance(data, dict) and data.get('profile') and not isinstance(data.get('profile'), dict):
        name = str(data['profile'])
        return {} if _is_backup_profile(name) else {name: data}
    if isinstance(entries, list):
        for e in entries:
            if isinstance(e, dict):
                n = str(e.get('profile') or e.get('name') or '').strip()
                if n and not _is_backup_profile(n):
                    out[n] = e
    elif isinstance(entries, dict):
        for k, v in entries.items():
            ks = str(k)
            if not _is_backup_profile(ks):
                out[ks] = v
    return out


def _pick_auto_profile_daemon() -> str | None:
    """Pick the signed-in non-backup profile with the highest cached credit balance."""
    try:
        c = _cached_daemon_call('credits', 'gflow_get_credits', {'all_profiles': True}, False)
    except Exception:
        return None
    if not c.get('ok'):
        return None
    credits = _credits_by_profile(c.get('result'))
    best_name: str | None = None
    best_credits = -1
    for name, entry in credits.items():
        if _is_backup_profile(name):
            continue
        if isinstance(entry, dict):
            if entry.get('authenticated') is False:
                continue
            status = str(entry.get('status') or '').lower()
            if status and status not in ('ok', 'authenticated', 'signed_in', 'logged_in'):
                continue
        bal = _extract_credit_number(entry)
        if bal > best_credits:
            best_credits = bal
            best_name = name
    return best_name if best_credits > 0 else None


def _flow_models_daemon(args: dict[str, Any]) -> dict[str, Any]:
    a: dict[str, Any] = {}
    prof = _requested_profile(args)
    if prof:
        a['profile'] = prof
    refresh = bool(args.get('refresh'))
    if refresh:
        a['refresh'] = True
        _cache_invalidate('models')
    return _cached_daemon_call('models', 'gflow_list_models', a, refresh)

def _flow_accounts_daemon(args: dict[str, Any]) -> dict[str, Any]:
    include_credits = args.get('include_credits', True) is not False
    refresh = bool(args.get('refresh'))
    t3 = _t3_flow_instances()
    credits: dict[str, Any] = {}
    if include_credits:
        c = _cached_daemon_call('credits', 'gflow_get_credits', {'all_profiles': True}, refresh)
        credits = _credits_by_profile(c.get('result')) if c.get('ok') else {}
    saved = None if refresh else _cache_get(('profiles',))
    if saved is None:
        gflow_bin = _find_bin('gflow')
        saved = _gflow_profiles(gflow_bin) if gflow_bin else []
        _cache_put(('profiles',), saved)
    saved_names = [
        str(item.get('profile') or item.get('name') or '').strip()
        for item in saved
    ]
    profiles: list[str | None] = [
        p
        for p in dict.fromkeys([
            *[i['profile'] for i in t3],
            *[n for n in saved_names if n],
            *credits,
        ])
        if not _is_backup_profile(p)
    ] or [None]
    accounts: list[dict[str, Any]] = []
    for prof in profiles:
        name = prof or 'default'
        cred = credits.get(name) if prof else None
        cred_auth = isinstance(cred, dict) and cred.get('authenticated') is True
        if cred_auth:
            st = {'ok': True, 'result': cred}
            res = cred
        else:
            st = _cached_daemon_call('auth', 'gflow_auth_status', {'profile': prof} if prof else {}, refresh)
            res = st.get('result') if isinstance(st.get('result'), dict) else {}
            name = prof or str(res.get('profile') or 'default')
            cred = credits.get(name)
            cred_auth = isinstance(cred, dict) and cred.get('authenticated') is True
        inst = next((i for i in t3 if i['profile'] == prof), None)
        status = str(res.get('status') or '').lower()
        signed_in = (
            bool(st.get('ok'))
            and (
                status in ('authenticated', 'ok', 'signed_in', 'logged_in')
                or res.get('authenticated') is True
            )
        ) or cred_auth
        accounts.append(
            {
                'profile': name,
                'instanceId': inst['instanceId'] if inst else None,
                'displayName': inst['displayName'] if inst else name,
                'email': (
                    (inst['email'] if inst else None)
                    or res.get('user_email')
                    or res.get('email')
                    or (cred.get('email') if isinstance(cred, dict) else None)
                ),
                'status': status or (str(cred.get('status') or '').lower() if isinstance(cred, dict) else None),
                'signed_in': signed_in,
                'credits': cred,
            }
        )
    return {
        'ok': True,
        'via': 'daemon',
        'daemon_url': DAEMON_URL,
        'signed_in_count': sum(1 for a in accounts if a['signed_in']),
        'total_configured': len(accounts),
        'accounts': accounts,
    }

def _flow_to_daemon(name: str, args: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
    '''Map a credit-spending flow_* tool onto the native daemon tool, or None to use the CLI.'''
    a: dict[str, Any] = {}
    if name in ('flow_generate_image', 'flow_generate_video'):
        count = int(args.get('count') or 1)
        # Native generation accepts a file path for a single output. Preserve the CLI contract
        # for output directories and batches by selecting that transport before submission.
        if (args.get('out_dir') and not args.get('out_file')) or (
            count != 1 and (args.get('out_dir') or args.get('out_file'))
        ):
            return None
    if name == 'flow_generate_image':
        if args.get('instruction'):
            return None
        _pick(args, a, 'prompt', 'model', 'aspect', 'count', 'thinking_level', 'project', 'project_name', 'reference_entities', 'ui_mode')
        if args.get('refs'):
            a['reference_images'] = [
                str(r) if re.fullmatch(r'[0-9a-fA-F-]{32,36}', str(r)) else _abs(r) for r in args['refs']
            ]
        if args.get('out_file'):
            a['out_file'] = _abs(args['out_file'])
        up = str(args.get('upscale') or '').strip().lower()
        if up in ('2k', '4k'):
            a['resolution'] = up
        tool = 'gflow_generate_image'
    elif name == 'flow_generate_video':
        _pick(args, a, 'prompt', 'model', 'aspect', 'resolution', 'count', 'max_credits', 'project', 'project_name', 'reference_entities', 'ui_mode')
        if args.get('duration') is not None:
            a['duration'] = int(args['duration'])
        for k in ('initial_frame', 'end_frame', 'out_file'):
            if args.get(k):
                a[k] = _abs(args[k])
        if args.get('refs'):
            a['reference_images'] = [_abs(r) for r in args['refs']]
        tool = 'gflow_generate_video'
    elif name == 'flow_edit_video':
        if not args.get('target'):
            return None
        a['source'] = _path_or_id(args['target'])
        _pick(args, a, 'prompt')
        if args.get('out_file'):
            a['out_file'] = _abs(args['out_file'])
        tool = 'gflow_edit_video'
    elif name == 'flow_extend_video':
        if not args.get('media_id'):
            return None
        a['source'] = str(args['media_id']).strip()
        _pick(args, a, 'prompt')
        if args.get('out_file'):
            a['out_file'] = _abs(args['out_file'])
        tool = 'gflow_extend_video'
    elif name in ('flow_upscale_video', 'flow_image_upscale'):
        _pick(args, a, 'media_id', 'project')
        default_scale = '1080p' if name == 'flow_upscale_video' else '2k'
        a['scale'] = str(args.get('scale') or args.get('resolution') or default_scale).strip().lower()
        if args.get('out_dir'):
            a['out_dir'] = _abs(args['out_dir'])
        tool = 'gflow_upscale_video' if name == 'flow_upscale_video' else 'gflow_upscale_image'
    elif name == 'flow_image_layers':
        if not args.get('image'):
            return None
        a['source'] = _path_or_id(args['image'])
        _pick(args, a, 'prompt', 'project')
        if args.get('out_dir'):
            a['out_dir'] = _abs(args['out_dir'])
        tool = 'gflow_decompose_image_layers'
    elif name == 'flow_image_svg':
        _pick(args, a, 'prompt', 'aspect', 'embed', 'project')
        if args.get('image'):
            a['image'] = _abs(args['image'])
        if args.get('refs'):
            a['reference_images'] = [_abs(r) for r in args['refs']]
        if args.get('out_dir'):
            a['out_dir'] = _abs(args['out_dir'])
        tool = 'gflow_generate_svg_layers'
    else:
        return None
    prof = _requested_profile(args)
    if prof:
        a['profile'] = prof
    else:
        picked = _pick_auto_profile_daemon()
        if picked:
            a['profile'] = picked
    return tool, a

def _gflow_cli_read_fallback(name: str, args: dict[str, Any]) -> dict[str, Any] | None:
    gflow_bin = _find_bin('gflow')
    if not gflow_bin:
        return None
    prof = _requested_profile(args)
    pa = ['--profile', prof] if prof else []
    if name == 'gflow_list_models':
        sub = ['models', 'list', '--json', *pa] + (['--refresh'] if args.get('refresh') else [])
    elif name == 'gflow_get_credits':
        sub = ['credits', 'user', *pa, '--json'] if pa and not args.get('all_profiles') else ['credits', 'list', '--json']
    elif name == 'gflow_auth_status':
        sub = ['auth', 'status', *pa]
    elif name == 'gflow_list_projects':
        sub = ['project', 'list', *pa]
    else:
        return None
    try:
        proc = subprocess.run([gflow_bin, *sub], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60, env=_env())
    except subprocess.TimeoutExpired:
        return {'ok': False, 'via': 'cli', 'error': f'gflow {sub[0]} timed out'}
    parsed = _parse_json_lenient(proc.stdout)
    return {
        'ok': proc.returncode == 0,
        'via': 'cli',
        'returncode': proc.returncode,
        'result': parsed if parsed is not None else proc.stdout.strip(),
        'stderr': (proc.stderr or '').strip()[-800:],
    }

def _daemon_or_cli_read(name: str, args: dict[str, Any], fn: Any) -> dict[str, Any]:
    try:
        return fn()
    except (DaemonUnavailable, DaemonInFlightError, DaemonRpcError) as exc:
        out = _handle_tool_cli(name, args)
        if isinstance(out, dict):
            out.setdefault('via', 'cli')
            out.setdefault('daemon_error', str(exc))
        return out

def _forward_gflow(name: str, args: dict[str, Any]) -> dict[str, Any]:
    read_only = _is_read_only(name)
    refresh = bool(args.get('refresh'))
    fwd_args = dict(args)
    if str(fwd_args.get('profile') or '').strip().lower() == 'auto':
        picked = _pick_auto_profile_daemon()
        if picked:
            fwd_args['profile'] = picked
        else:
            fwd_args.pop('profile', None)
    cached_kinds = {'gflow_list_models': 'models', 'gflow_get_credits': 'credits', 'gflow_auth_status': 'auth'}
    try:
        if name in cached_kinds:
            if refresh:
                _cache_invalidate(cached_kinds[name])
            return _cached_daemon_call(cached_kinds[name], name, fwd_args, refresh)
        out = _daemon_tool_payload(_DAEMON.call_tool(name, fwd_args, long_running=_is_long_running(name)))
        if not read_only:
            _cache_invalidate('credits', 'accounts', 'auth')
        return out
    except DaemonUnavailable as exc:
        if read_only:
            cli = _gflow_cli_read_fallback(name, args)
            if cli is not None:
                cli['daemon_error'] = str(exc)
                return cli
        return {
            'ok': False,
            'error': f'Google Flow daemon at {DAEMON_URL} is unreachable ({exc}); nothing was submitted, so it is safe to retry.',
        }
    except DaemonInFlightError as exc:
        if _is_spending(name) or not read_only:
            _cache_invalidate('credits', 'accounts', 'auth')
            return _spend_inflight_error(name, exc)
        cli = _gflow_cli_read_fallback(name, args)
        return cli if cli is not None else {'ok': False, 'via': 'daemon', 'error': str(exc)}
    except DaemonRpcError as exc:
        return {'ok': False, 'via': 'daemon', 'error': str(exc), 'code': exc.code, 'data': exc.data}

def handle_tool(name: str, args: dict[str, Any]) -> dict[str, Any]:
    if name in gflow_director.NAMES or name in LOCAL_ONLY_TOOLS:
        out = _handle_tool_cli(name, args)
        if name == 'flow_login':
            _cache_invalidate('profiles', 'auth', 'credits', 'models', 'accounts')
        return out
    if name.startswith('gflow_'):
        return _forward_gflow(name, args)
    if name == 'flow_models':
        return _daemon_or_cli_read(name, args, lambda: _flow_models_daemon(args))
    if name == 'flow_accounts_status':
        return _daemon_or_cli_read(name, args, lambda: _flow_accounts_daemon(args))
    if name in ('flow_generate_image', 'flow_generate_video', 'flow_image_svg', 'flow_extend_video') and not str(args.get('prompt') or '').strip():
        return {'ok': False, 'error': 'prompt is required.'}
    mapped = _flow_to_daemon(name, args)
    if mapped is None:
        return _handle_tool_cli(name, args)
    tool, dargs = mapped
    try:
        result = _DAEMON.call_tool(tool, dargs, long_running=_is_long_running(name))
    except DaemonUnavailable:
        # Connect/initialize failed before anything was submitted: safe to use the CLI path.
        return _handle_tool_cli(name, args)
    except DaemonInFlightError as exc:
        _cache_invalidate('credits', 'accounts')
        return _spend_inflight_error(name, exc)
    except DaemonRpcError as exc:
        _cache_invalidate('credits', 'accounts')
        return {'ok': False, 'via': 'daemon', 'tool': tool, 'error': str(exc), 'code': exc.code, 'data': exc.data}
    _cache_invalidate('credits', 'accounts')
    out = _daemon_tool_payload(result)
    out['tool'] = tool
    out['files'] = _payload_files(out.get('result'))
    if name == 'flow_generate_video' and out.get('ok'):
        scale = str(args.get('upscale') or 'none').strip().lower()
        if scale in ('1080p', '4k', '720p', '270p'):
            ids = _collect_ids(out.get('result'))
            mids = ids.get('media_ids') or ids.get('media_id') or []
            if not isinstance(mids, list):
                mids = [mids]
            upscaled: list[str] = []
            errors: list[str] = []
            for mid in mids:
                ua: dict[str, Any] = {'media_id': str(mid), 'scale': scale}
                if ids.get('project_id'):
                    ua['project'] = str(ids['project_id'])
                if dargs.get('profile'):
                    ua['profile'] = dargs['profile']
                try:
                    r = _daemon_tool_payload(_DAEMON.call_tool('gflow_upscale_video', ua, long_running=True))
                except DaemonInFlightError as exc:
                    errors.append(str(_spend_inflight_error('gflow_upscale_video', exc)['error']))
                    continue
                except (DaemonUnavailable, DaemonRpcError) as exc:
                    errors.append(str(exc))
                    continue
                if r.get('ok'):
                    upscaled.extend(_payload_files(r.get('result')))
                else:
                    errors.append(str(r.get('error')))
            if upscaled:
                out['upscaled_files'] = upscaled
            if errors:
                out['upscale_errors'] = errors
    return out

def _write_msg(msg: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(msg, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            msg = json.loads(line)
            req_id = msg.get("id")
            method = msg.get("method")
            params = msg.get("params") or {}

            if method == "initialize":
                _write_msg(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "protocolVersion": params.get("protocolVersion") or DEFAULT_PROTOCOL_VERSION,
                            "capabilities": {"tools": {}},
                            "serverInfo": SERVER_INFO,
                        },
                    }
                )
            elif method == "notifications/initialized":
                continue
            elif method == "ping":
                if req_id is not None:
                    _write_msg({"jsonrpc": "2.0", "id": req_id, "result": {}})
            elif method == "tools/list":
                _write_msg({"jsonrpc": "2.0", "id": req_id, "result": {"tools": _all_tools()}})
            elif method == "tools/call":
                tname = str(params.get("name") or "")
                targs = params.get("arguments") or {}
                out = handle_tool(tname, targs if isinstance(targs, dict) else {})
                is_err = not bool(out.get("ok", True))
                _write_msg(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{"type": "text", "text": json.dumps(out, ensure_ascii=False, indent=2)}],
                            "isError": is_err,
                        },
                    }
                )
            elif req_id is not None:
                _write_msg(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32601, "message": f"Method not found: {method}"},
                    }
                )
        except Exception as exc:
            if req_id is not None:
                _write_msg(
                    {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32603, "message": f"Internal error: {exc}"},
                    }
                )


if __name__ == "__main__":
    main()
