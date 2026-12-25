#!/usr/bin/env python3
"""ACP bridge for Google Flow (Nano Banana 3/2.1/Pro/2 Lite, Gemini Omni 1.2 Flash, Veo 3.1) in T3 Code.

Wraps `gflow` (ffroliva/gflow-cli) as a standard Agent Client Protocol (ACP) stdio
provider so Google Flow appears as a first-class multi-account provider in T3 Code:
- Dynamic model catalog pulled from `gflow models --profile <p> --json` (uses live Flow
  catalog per account with static fallback — never artificially caps account capabilities)
- Strict per-model ACP configOptions (`category: "model_config"` / `"thought_level"`) so
  image models (Nano Banana 3/2.1/Pro/Lite, Imagen 4) show image-native controls
  (Resolution 1K/2K/4K auto-upscale, all 14 aspect ratios, Outputs 1-4, Thinking level,
  Output Mode: Image / RGBA Layers / Layered SVG) and video models (Gemini Omni 1.2 Flash,
  Veo 3.1) show video-native controls (Aspect 16:9/9:16, full model durations, Gen Quality
  on Omni models, Upscale 1080p/4K/720p/270p GIF, Outputs 1-4)
- Automatic post-generation upscaling for BOTH images (2K/4K) and videos (1080p/4K/720p/270p)
- Full Flow slash commands: /upscale, /layers, /svg, /edit, /extend, /voice, /credits,
  /models, /capabilities, /history, /characters, /projects, /status, /gflow, /help
"""

from __future__ import annotations

import argparse
import base64
from datetime import date
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import http.client
import uuid
from pathlib import Path
from typing import Any

AGENT_VERSION = "2.0.0"

AUTH_METHOD_CHROME = "google-flow-browser-signin"
AUTH_METHOD_AUTO = "google-flow-browser-auto"

# Static fallback catalog matching gflow-cli when `gflow models --json` is unavailable.
FALLBACK_IMAGE_MODELS: list[dict[str, Any]] = [
    {
        "id": "nano-banana-3",
        "name": "Nano Banana 3",
        "kind": "image",
        "alias": "nano3",
        "ref_cap": 14,
        "retires_on": None,
        "supports_thinking": True,
    },
    {
        "id": "nano-banana-2.1",
        "name": "Nano Banana 2.1",
        "kind": "image",
        "alias": "nano2.1",
        "ref_cap": 10,
        "retires_on": None,
        "supports_thinking": True,
    },
    {
        "id": "nano-banana-pro",
        "name": "Nano Banana Pro",
        "kind": "image",
        "alias": "nano-pro",
        "ref_cap": 10,
        "retires_on": "2026-12-22",
        "supports_thinking": True,
    },
    {
        "id": "nano-banana-2-lite",
        "name": "Nano Banana 2 Lite",
        "kind": "image",
        "alias": "nano2-lite",
        "ref_cap": 3,
        "retires_on": None,
        "supports_thinking": True,
    },
    {
        "id": "imagen-4",
        "name": "Imagen 4",
        "kind": "image",
        "alias": "imagen4",
        "ref_cap": 3,
        "retires_on": None,
        "supports_thinking": False,
    },
]

FALLBACK_VIDEO_MODELS: list[dict[str, Any]] = [
    {
        "id": "gemini-omni-1.2-flash",
        "name": "Gemini Omni 1.2 Flash",
        "kind": "video",
        "alias": "omni-1.2-flash",
        "ref_cap": 7,
        "durations": [str(d) for d in range(3, 16)],
        "has_resolution": True,
        "retires_on": None,
    },
    {
        "id": "veo-3.1-lite",
        "name": "Veo 3.1 Lite",
        "kind": "video",
        "alias": "veo-lite",
        "ref_cap": 3,
        "durations": ["4", "6", "8"],
        "has_resolution": False,
        "retires_on": None,
    },
    {
        "id": "veo-3.1-lite-lp",
        "name": "Veo 3.1 Lite (Lower Priority)",
        "kind": "video",
        "alias": "veo-lite-lp",
        "ref_cap": 3,
        "durations": ["4", "6", "8"],
        "has_resolution": False,
        "retires_on": None,
    },
]

# Known gflow wire model name -> clean (acp_id, display_name, preferred_alias, extra)
KNOWN_IMAGE_MODEL_META: dict[str, tuple[str, str, str, bool]] = {
    "BELUGA_THINKING_MED": ("nano-banana-3", "Nano Banana 3", "nano3", True),
    "NARWHAL": ("nano-banana-2.1", "Nano Banana 2.1", "nano2.1", True),
    "GEM_PIX_2": ("nano-banana-pro", "Nano Banana Pro", "nano-pro", True),
    "HARBOR_SEAL": ("nano-banana-2-lite", "Nano Banana 2 Lite", "nano2-lite", True),
    "IMAGEN_3_5": ("imagen-4", "Imagen 4", "imagen4", False),
}

KNOWN_VIDEO_MODEL_META: dict[str, tuple[str, str, str, bool]] = {
    "omni_1_2_flash": ("gemini-omni-1.2-flash", "Gemini Omni 1.2 Flash", "omni-1.2-flash", True),
    "veo_3_1_lite": ("veo-3.1-lite", "Veo 3.1 Lite", "veo-lite", False),
    "veo_3_1_lite_lower_priority": ("veo-3.1-lite-lp", "Veo 3.1 Lite (Lower Priority)", "veo-lite-lp", False),
    "omni_flash": ("gemini-omni-flash", "Gemini Omni Flash", "omni-flash", True),
    "veo_3_1_fast": ("veo-3.1-fast", "Veo 3.1 Fast", "veo-fast", False),
    "veo_3_1_quality": ("veo-3.1-quality", "Veo 3.1 Quality", "veo-quality", False),
}

IMAGE_PRIORITY = [
    "nano-banana-3",
    "nano-banana-2.1",
    "nano-banana-pro",
    "nano-banana-2-lite",
    "imagen-4",
]
VIDEO_PRIORITY = [
    "gemini-omni-1.2-flash",
    "veo-3.1-lite",
    "veo-3.1-lite-lp",
    "veo-3.1-fast",
    "veo-3.1-quality",
    "gemini-omni-flash",
]

FALLBACK_IMAGE_ASPECTS = [
    "16:9", "9:16", "1:1", "4:3", "3:4", "21:9",
    "3:2", "2:3", "4:5", "5:4", "4:1", "1:4", "8:1", "1:8",
]
FALLBACK_VIDEO_ASPECTS = ["16:9", "9:16"]

IMAGE_RESOLUTIONS: list[tuple[str, str, str]] = [
    ("1k", "1K (Original)", "Native Google Flow image output (no extra upscale pass)"),
    ("2k", "2K (Auto Upscale)", "Generate image then automatically upscale to 2K via Google Flow"),
    ("4k", "4K Ultra (Auto Upscale)", "Generate image then automatically upscale to 4K via Google Flow (requires Flow Ultra)"),
]

IMAGE_OUTPUT_MODES: list[tuple[str, str, str]] = [
    ("image", "Image (t2i / i2i)", "Generate or edit standard PNG image(s)"),
    ("layers", "RGBA Layers", "Split an attached image (or newly generated image) into aligned transparent RGBA PNG layers"),
    ("svg", "Layered SVG", "Generate a structured layered vector SVG via Google Flow"),
]

IMAGE_THINKING_LEVELS: list[tuple[str, str, str]] = [
    ("auto", "Auto (Flow default)", "Leave Flow's image thinking setting untouched"),
    ("low", "Low", "Fast image thinking level"),
    ("medium", "Medium", "Balanced image thinking level"),
    ("high", "High", "Deepest image thinking level"),
]

VIDEO_GEN_RESOLUTIONS: list[tuple[str, str, str]] = [
    ("auto", "Auto (Flow default)", "Use Flow's default video generation resolution for this account"),
    ("720p", "720p", "Generate at 720p native resolution"),
    ("360p", "360p (Draft / Low Cost)", "Generate at 360p draft resolution (fewer credits)"),
]

VIDEO_UPSCALE_OPTIONS: list[tuple[str, str, str]] = [
    ("none", "Off (Native)", "Keep the native generated video without an upscale pass"),
    ("1080p", "1080p Full HD", "Automatically upscale generated video to 1080p Full HD via Google Flow"),
    ("4k", "4K Ultra", "Automatically upscale generated video to 4K 2160p via Google Flow (Ultra / spends credits)"),
    ("720p", "720p Export", "Export / upscale clip to 720p via Flow's download menu"),
    ("270p", "270p Animated GIF", "Export generated clip as a 270p animated GIF"),
]

OUTPUT_COUNTS = ["1", "2", "3", "4"]

AVAILABLE_COMMANDS: list[dict[str, Any]] = [
    {
        "name": "upscale",
        "description": "Upscale last (or given) image to 2k/4k or video to 1080p/4k/720p/270p",
        "input": {"hint": "[image|video] [media_id] <2k|4k|1080p|720p|270p>"},
    },
    {
        "name": "layers",
        "description": "Split attached/last image (or path/UUID) into aligned RGBA PNG layers",
        "input": {"hint": "[image_path_or_uuid] [layer split prompt]"},
    },
    {
        "name": "svg",
        "description": "Generate a structured layered SVG from a prompt (and optional attached image)",
        "input": {"hint": "<prompt>"},
    },
    {
        "name": "edit",
        "description": "Edit last video (or local path / Flow clip UUID) with a text prompt",
        "input": {"hint": "[video_path_or_uuid] <edit prompt>"},
    },
    {
        "name": "extend",
        "description": "Seamlessly extend last video (or Flow clip UUID / local file) with a prompt",
        "input": {"hint": "[video_path_or_uuid] <continuation prompt>"},
    },
    {
        "name": "voice",
        "description": "Synthesize speech (TTS) using Google Flow voices",
        "input": {"hint": "<text to speak>"},
    },
    {
        "name": "credits",
        "description": "Check live Google Flow credit balance for this account (0 credits)",
    },
    {
        "name": "models",
        "description": "Refresh and display live image & video models available on this Flow account",
    },
    {
        "name": "capabilities",
        "description": "Show all Google Flow capabilities supported by gflow-cli",
    },
    {
        "name": "history",
        "description": "List recent generated images & videos (with media IDs for upscale/extend/edit)",
        "input": {"hint": "[images|videos]"},
    },
    {
        "name": "characters",
        "description": "List Flow Character entities or voice presets",
        "input": {"hint": "[voices | project_id]"},
    },
    {
        "name": "projects",
        "description": "List Google Flow projects for this account",
    },
    {
        "name": "status",
        "description": "Verify Google Flow authentication session status for this profile",
    },
    {
        "name": "gflow",
        "description": "Run any advanced gflow CLI subcommand directly on this profile",
        "input": {"hint": "<gflow subcommand args...>"},
    },
    {
        "name": "help",
        "description": "Show all Google Flow capabilities, options, directives, and slash commands",
    },
]

SESSION_DIR = Path.home() / ".local" / "share" / "gflow-cli" / "t3-acp-sessions"
SESSION_DIR.mkdir(parents=True, exist_ok=True)


class RpcError(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code


_write_lock = threading.Lock()


def send(**payload: Any) -> None:
    msg = {"jsonrpc": "2.0", **payload}
    line = json.dumps(msg, ensure_ascii=False)
    with _write_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def update(session_id: str, kind: str, text: str) -> None:
    if not text:
        return
    send(
        method="session/update",
        params={
            "sessionId": session_id,
            "update": {
                "sessionUpdate": kind,
                "content": {"type": "text", "text": text},
            },
        },
    )


def advertise_commands(session_id: str) -> None:
    send(
        method="session/update",
        params={
            "sessionId": session_id,
            "update": {
                "sessionUpdate": "available_commands_update",
                "availableCommands": AVAILABLE_COMMANDS,
            },
        },
    )


def find_gflow_bin() -> str | None:
    env_bin = os.environ.get("GFLOW_BIN", "").strip()
    if env_bin and os.path.isfile(env_bin) and os.access(env_bin, os.X_OK):
        return env_bin
    for candidate in (
        shutil.which("gflow"),
        str(Path.home() / ".local" / "bin" / "gflow"),
        "/usr/local/bin/gflow",
    ):
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def gflow_env(*, for_login: bool = False) -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("GFLOW_CLI_TELEMETRY", "0")
    if not for_login:
        # Never pop a visible browser window onto the user's desktop during generation/upscale/edit.
        env.setdefault("GFLOW_CLI_BROWSER_VISIBILITY", "headless")
    # Chromium puts SingletonSocket inside TMPDIR; Linux AF_UNIX sun_path is capped at 108 bytes,
    # so long agent TMPDIR paths crash Chromium on launch with "Socket path too long".
    if len(env.get("TMPDIR", "")) > 40 and os.path.isdir("/tmp"):
        env["TMPDIR"] = "/tmp"
    local_bin = str(Path.home() / ".local" / "bin")
    if local_bin not in env.get("PATH", "").split(os.pathsep):
        env["PATH"] = f"{local_bin}{os.pathsep}{env.get('PATH', '')}"
    return env


def wrap_invisible_display(cmd: list[str], env: dict[str, str]) -> tuple[list[str], dict[str, str]]:
    """If xvfb-run is installed, run headed fallback shapes invisibly off-screen without HeadlessChrome."""
    if env.get("GFLOW_ACP_VISIBLE_BROWSER") == "1":
        return cmd, env
    xvfb = shutil.which("xvfb-run")
    if xvfb and env.get("GFLOW_CLI_BROWSER_VISIBILITY") == "auto":
        clean_env = dict(env)
        clean_env.pop("WAYLAND_DISPLAY", None)
        return [xvfb, "-a", "-s", "-screen 0 1920x1080x24", *cmd], clean_env
    return cmd, env


def sanitize_profile(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "-", raw.strip()).strip("-")
    return cleaned or "default"


def session_file(session_id: str) -> Path:
    safe = re.sub(r"[^a-zA-Z0-9_-]+", "", session_id or "")
    if not safe:
        raise RpcError(-32602, "Invalid session id.")
    return SESSION_DIR / f"{safe}.json"


def save_session(session_id: str, data: dict[str, Any]) -> None:
    path = session_file(session_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def load_session(session_id: str) -> dict[str, Any]:
    path = session_file(session_id)
    if not path.exists():
        raise RpcError(-32602, f"Unknown Google Flow session: {session_id}")
    return json.loads(path.read_text(encoding="utf-8"))


def parse_gflow_json(stdout: str) -> Any:
    text = (stdout or "").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        for marker in ("{", "["):
            idx = text.find(marker)
            if idx != -1:
                try:
                    return json.loads(text[idx:])
                except json.JSONDecodeError:
                    pass
    return None


def list_profiles(gflow_bin: str) -> list[dict[str, Any]]:
    try:
        proc = subprocess.run(
            [gflow_bin, "auth", "list", "--json"],
            capture_output=True,
            text=True,
            timeout=15,
            env=gflow_env(),
        )
        parsed = parse_gflow_json(proc.stdout)
        if isinstance(parsed, list):
            return [item for item in parsed if isinstance(item, dict)]
    except Exception:
        pass
    return []


def _cli_profile_has_saved_session(gflow_bin: str, profile: str) -> tuple[bool, str | None]:
    for item in list_profiles(gflow_bin):
        name = str(item.get("name") or item.get("profile") or "").strip()
        if name == profile:
            email = item.get("google_account") or item.get("email") or item.get("account")
            if "cookies_present" in item:
                return bool(item["cookies_present"]), str(email) if email else None
            if item.get("logged_in") is False:
                return False, str(email) if email else None
            return True, str(email) if email else None
    return False, None


def _is_retired_past(retires_on: str | None) -> bool:
    if not retires_on:
        return False
    try:
        return date.fromisoformat(str(retires_on)[:10]) < date.today()
    except ValueError:
        return False


def _slugify_id(raw: str) -> str:
    return re.sub(r"[^a-z0-9._-]+", "-", raw.strip().lower()).strip("-") or "model"


def load_flow_catalog(
    gflow_bin: str | None,
    profile: str,
    *,
    refresh: bool = False,
) -> dict[str, Any]:
    """Load the live/cached model + aspect catalog from `gflow models --json`."""
    raw: dict[str, Any] | None = _daemon_models(profile, refresh)
    if gflow_bin and not raw:
        cmd = [gflow_bin, "models", "list", "--json"]
        if profile:
            cmd.extend(["--profile", profile])
        if refresh:
            cmd.append("--refresh")
        try:
            proc = subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=20 if refresh else 10,
                env=gflow_env(),
            )
            parsed = parse_gflow_json(proc.stdout)
            if isinstance(parsed, dict) and ("image" in parsed or "video" in parsed):
                raw = parsed
        except Exception:
            raw = None

    if not raw:
        models = [*FALLBACK_VIDEO_MODELS, *FALLBACK_IMAGE_MODELS]
        return {
            "models": models,
            "by_id": {m["id"]: m for m in models},
            "image_aspects": list(FALLBACK_IMAGE_ASPECTS),
            "video_aspects": list(FALLBACK_VIDEO_ASPECTS),
            "provenance": {"source": "fallback"},
        }

    image_aspects = [
        str(a.get("ratio"))
        for a in (raw.get("image", {}).get("aspects") or [])
        if isinstance(a, dict) and a.get("ratio")
    ] or list(FALLBACK_IMAGE_ASPECTS)
    # Put common ratios first while keeping every ratio Flow supports.
    preferred_aspect_order = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "3:2", "2:3", "4:5", "5:4"]
    image_aspects = [
        *[a for a in preferred_aspect_order if a in image_aspects],
        *[a for a in image_aspects if a not in preferred_aspect_order],
    ]

    video_aspects = [
        str(a.get("ratio"))
        for a in (raw.get("video", {}).get("aspects") or [])
        if isinstance(a, dict) and a.get("ratio")
    ] or list(FALLBACK_VIDEO_ASPECTS)
    if "16:9" in video_aspects:
        video_aspects = ["16:9", *[a for a in video_aspects if a != "16:9"]]

    video_models: list[dict[str, Any]] = []
    for entry in raw.get("video", {}).get("models") or []:
        if not isinstance(entry, dict):
            continue
        wire_name = str(entry.get("name") or "").strip()
        aliases = [str(a) for a in (entry.get("aliases") or []) if a]
        if not wire_name or not aliases:
            continue
        retires_on = entry.get("retires_on")
        retires_source = str(entry.get("retires_on_source") or "static")
        # Include every active model; hide models past static retirement unless live catalog still lists them without past retirement.
        if _is_retired_past(retires_on) and retires_source != "live":
            continue
        meta = KNOWN_VIDEO_MODEL_META.get(wire_name)
        if meta:
            acp_id, display_name, pref_alias, has_res = meta
            alias = pref_alias if pref_alias in aliases else aliases[0]
        else:
            acp_id = _slugify_id(aliases[0])
            display_name = str(entry.get("label") or wire_name.replace("_", " ").title())
            alias = aliases[0]
            has_res = "omni" in wire_name.lower() or "omni" in alias.lower()
        durations = [str(int(d)) for d in (entry.get("durations") or [4, 6, 8])]
        video_models.append(
            {
                "id": acp_id,
                "name": display_name,
                "kind": "video",
                "alias": alias,
                "aliases": aliases,
                "wire_name": wire_name,
                "ref_cap": int(entry.get("ref_cap") or 3),
                "durations": durations,
                "has_resolution": has_res,
                "retires_on": retires_on,
            }
        )

    image_models: list[dict[str, Any]] = []
    for entry in raw.get("image", {}).get("models") or []:
        if not isinstance(entry, dict):
            continue
        wire_name = str(entry.get("name") or "").strip()
        aliases = [str(a) for a in (entry.get("aliases") or []) if a]
        if not wire_name or not aliases:
            continue
        retires_on = entry.get("retires_on")
        retires_source = str(entry.get("retires_on_source") or "static")
        if _is_retired_past(retires_on) and retires_source != "live":
            continue
        meta = KNOWN_IMAGE_MODEL_META.get(wire_name)
        if meta:
            acp_id, display_name, pref_alias, supports_thinking = meta
            alias = pref_alias if pref_alias in aliases else aliases[0]
        else:
            acp_id = _slugify_id(aliases[0])
            raw_label = str(entry.get("label") or wire_name)
            display_name = re.sub(r"\s*\([^)]*\)\s*$", "", raw_label).strip() or wire_name
            alias = aliases[0]
            supports_thinking = True
        image_models.append(
            {
                "id": acp_id,
                "name": display_name,
                "kind": "image",
                "alias": alias,
                "aliases": aliases,
                "wire_name": wire_name,
                "ref_cap": int(entry.get("ref_cap") or 3),
                "retires_on": retires_on,
                "supports_thinking": supports_thinking,
            }
        )

    video_models.sort(
        key=lambda m: (
            VIDEO_PRIORITY.index(m["id"]) if m["id"] in VIDEO_PRIORITY else 999,
            m["name"],
        )
    )
    image_models.sort(
        key=lambda m: (
            IMAGE_PRIORITY.index(m["id"]) if m["id"] in IMAGE_PRIORITY else 999,
            m["name"],
        )
    )

    if not video_models:
        video_models = list(FALLBACK_VIDEO_MODELS)
    if not image_models:
        image_models = list(FALLBACK_IMAGE_MODELS)

    # Order: Nano Banana 3 first (or Gemini Omni 1.2 Flash + Nano Banana 3 at the top).
    # Keep Gemini Omni 1.2 Flash as default video and Nano Banana 3 right next to it!
    models = [*image_models, *video_models]
    # Also map all raw aliases & wire names so custom/explicit model requests always resolve.
    by_id: dict[str, dict[str, Any]] = {}
    alias_map: dict[str, dict[str, Any]] = {}
    for m in models:
        by_id[m["id"]] = m
        alias_map[m["id"].lower()] = m
        alias_map[m["alias"].lower()] = m
        for a in m.get("aliases") or []:
            alias_map[str(a).lower()] = m
        if m.get("wire_name"):
            alias_map[str(m["wire_name"]).lower()] = m

    # Also allow retired-in-static aliases if a user explicitly types model:veo-fast etc.
    for entry in (raw.get("video", {}).get("models") or []):
        if not isinstance(entry, dict):
            continue
        wire_name = str(entry.get("name") or "")
        aliases = [str(a) for a in (entry.get("aliases") or []) if a]
        if wire_name and aliases and aliases[0].lower() not in alias_map:
            meta = KNOWN_VIDEO_MODEL_META.get(wire_name)
            acp_id = meta[0] if meta else _slugify_id(aliases[0])
            display_name = meta[1] if meta else wire_name
            pref_alias = meta[2] if meta else aliases[0]
            has_res = meta[3] if meta else ("omni" in wire_name.lower())
            extra_m = {
                "id": acp_id,
                "name": display_name,
                "kind": "video",
                "alias": pref_alias,
                "aliases": aliases,
                "wire_name": wire_name,
                "ref_cap": int(entry.get("ref_cap") or 3),
                "durations": [str(int(d)) for d in (entry.get("durations") or [4, 6, 8])],
                "has_resolution": has_res,
                "retires_on": entry.get("retires_on"),
            }
            for k in [acp_id, pref_alias, wire_name, *aliases]:
                alias_map[str(k).lower()] = extra_m

    return {
        "models": models,
        "by_id": by_id,
        "alias_map": alias_map,
        "image_aspects": image_aspects,
        "video_aspects": video_aspects,
        "provenance": raw.get("provenance") or {"source": "static"},
    }


def extract_prompt_and_directives(prompt_blocks: Any) -> dict[str, Any]:
    """Parse ACP prompt blocks into clean text, attached media, and inline Flow directives."""
    texts: list[str] = []
    refs: list[str] = []
    video_files: list[str] = []

    if isinstance(prompt_blocks, str):
        texts.append(prompt_blocks)
    elif isinstance(prompt_blocks, list):
        for block in prompt_blocks:
            if not isinstance(block, dict):
                continue
            btype = str(block.get("type") or "")
            if btype == "text":
                t = str(block.get("text") or "")
                if t:
                    texts.append(t)
            elif btype == "image":
                data = block.get("data")
                mime = str(block.get("mimeType") or "image/png")
                uri = str(block.get("uri") or "")
                if uri.startswith("file://"):
                    p = uri[7:]
                    if os.path.isfile(p):
                        refs.append(p)
                elif isinstance(data, str) and data:
                    ext = ".jpg" if "jpeg" in mime or "jpg" in mime else ".webp" if "webp" in mime else ".png"
                    fd, tmp_path = tempfile.mkstemp(prefix="gflow-ref-", suffix=ext)
                    with os.fdopen(fd, "wb") as f:
                        f.write(base64.b64decode(data))
                    refs.append(tmp_path)
            elif btype == "resource":
                res = block.get("resource") if isinstance(block.get("resource"), dict) else block
                uri = str(res.get("uri") or "")
                if uri.startswith("file://"):
                    p = uri[7:]
                    low = p.lower()
                    if os.path.isfile(p):
                        if low.endswith((".png", ".jpg", ".jpeg", ".webp", ".gif")):
                            refs.append(p)
                        elif low.endswith((".mp4", ".mov", ".m4v", ".webm", ".avi", ".3gp")):
                            video_files.append(p)

    full_text = "\n".join(texts).strip()
    # Unwrap T3 Code's <t3_code_instructions>...<user_request>...</user_request> envelope so
    # Google Flow receives only the user's actual image/video prompt (not 8KB of T3 XML rules).
    m_req = re.search(r"<user_request>\s*(.*?)\s*</user_request>", full_text, re.S)
    if m_req and m_req.group(1).strip():
        full_text = m_req.group(1).strip()
    else:
        full_text = re.sub(
            r"<(?:t3_code_instructions|t3_active_plugins|runtime_info|pull_request_linking)>.*?</(?:t3_code_instructions|t3_active_plugins|runtime_info|pull_request_linking)>",
            "",
            full_text,
            flags=re.S,
        ).strip()

    def _pull_path_directive(prefix: str, text: str) -> tuple[list[str], str]:
        found: list[str] = []
        pattern = rf"(?:^|\s){prefix}:(?:\"([^\"]+)\"|'([^']+)'|([^\s\"']+))"

        def repl(m: re.Match[str]) -> str:
            candidate = (m.group(1) or m.group(2) or m.group(3) or "").strip()
            expanded = os.path.expanduser(candidate)
            if os.path.isfile(expanded) or re.fullmatch(r"[0-9a-fA-F-]{32,36}", candidate):
                found.append(expanded if os.path.isfile(expanded) else candidate)
                return ""
            return m.group(0)

        return found, re.sub(pattern, repl, text)

    def _pull_value_directive(prefix: str, text: str) -> tuple[list[str], str]:
        found: list[str] = []
        pattern = rf"(?:^|\s){prefix}:(?:\"([^\"]+)\"|'([^']+)'|([^\s\"']+))"

        def repl(m: re.Match[str]) -> str:
            val = (m.group(1) or m.group(2) or m.group(3) or "").strip()
            if val:
                found.append(val)
                return ""
            return m.group(0)

        return found, re.sub(pattern, repl, text)

    starts, full_text = _pull_path_directive("start", full_text)
    ends, full_text = _pull_path_directive("end", full_text)
    inline_refs, full_text = _pull_path_directive("ref", full_text)
    entities, full_text = _pull_value_directive("entity", full_text)
    projects, full_text = _pull_value_directive("project", full_text)
    project_names, full_text = _pull_value_directive("project_name", full_text)
    instructions, full_text = _pull_value_directive("instruction", full_text)
    ui_modes, full_text = _pull_value_directive("ui", full_text)
    model_overrides, full_text = _pull_value_directive("model", full_text)
    upscale_overrides, full_text = _pull_value_directive("upscale", full_text)

    refs.extend(inline_refs)
    seen: set[str] = set()
    unique_refs: list[str] = []
    for r in refs:
        if r not in seen:
            seen.add(r)
            unique_refs.append(r)

    return {
        "prompt": full_text.strip(),
        "refs": unique_refs,
        "video_files": video_files,
        "initial_frame": starts[0] if starts else None,
        "end_frame": ends[0] if ends else None,
        "entities": entities,
        "project": projects[0] if projects else None,
        "project_name": project_names[0] if project_names else None,
        "instruction": instructions[0] if instructions else None,
        "ui_mode": ui_modes[0] if ui_modes and ui_modes[0] in ("auto", "classic", "agentic") else None,
        "model_override": model_overrides[0] if model_overrides else None,
        "upscale_override": upscale_overrides[0].lower() if upscale_overrides else None,
    }


def collect_paths_from_payload(payload: Any) -> list[str]:
    paths: list[str] = []

    def walk(obj: Any) -> None:
        if isinstance(obj, str):
            if (obj.startswith("/") or obj.startswith("~")) and os.path.isfile(os.path.expanduser(obj)):
                p = str(Path(os.path.expanduser(obj)).resolve())
                if p not in paths:
                    paths.append(p)
        elif isinstance(obj, dict):
            for k, v in obj.items():
                if k in (
                    "path", "file", "file_path", "output_path", "local_path",
                    "local_paths", "out_file", "files", "paths", "outputs",
                    "items", "results", "media", "images", "layers", "svg_path",
                ):
                    walk(v)
                elif isinstance(v, (dict, list)):
                    walk(v)
        elif isinstance(obj, list):
            for item in obj:
                walk(item)

    walk(payload)
    return paths


def extract_media_ids(payload: Any, kind: str) -> tuple[list[str], str | None]:
    """Extract generated Flow media UUIDs and owning project_id from gflow --json output."""
    ids: list[str] = []
    project_id: str | None = None
    if isinstance(payload, dict):
        if payload.get("project_id"):
            project_id = str(payload["project_id"])
        if kind == "image":
            for item in payload.get("images") or []:
                if isinstance(item, dict):
                    mid = item.get("media_name") or item.get("media_id")
                    if mid and str(mid) not in ids:
                        ids.append(str(mid))
        else:
            for mid in payload.get("media_ids") or []:
                if mid and str(mid) not in ids:
                    ids.append(str(mid))
            mid = payload.get("media_id")
            if mid and str(mid) not in ids:
                ids.append(str(mid))
            for item in payload.get("results") or []:
                if isinstance(item, dict) and item.get("media_id"):
                    m = str(item["media_id"])
                    if m not in ids:
                        ids.append(m)
    return ids, project_id


def extract_error_summary(stdout: str, stderr: str) -> str:
    parsed = parse_gflow_json(stdout)
    if isinstance(parsed, dict) and isinstance(parsed.get("error"), dict):
        err = parsed["error"]
        parts = [
            err.get("title"),
            err.get("detail"),
            err.get("remediation_hint"),
        ]
        msg = " — ".join(str(p).strip() for p in parts if p)
        if msg:
            return msg
    raw = (stderr or stdout or "").strip()
    return raw[-1200:]


# ---------------------------------------------------------------------------
# Streamable HTTP MCP daemon client (`gflow serve`, default http://127.0.0.1:18099/mcp).
# Every gflow invocation is routed through the daemon first. The CLI is used only when
# the daemon is unreachable before submission, or for commands/flags it cannot express.
# Credit-spending calls never fall back to the CLI once a request may have reached it.
# ---------------------------------------------------------------------------

def _d_env_float(key: str, default: float) -> float:
    try:
        return float(os.environ.get(key) or default)
    except ValueError:
        return default

DAEMON_URL = (os.environ.get('GFLOW_DAEMON_URL') or 'http://127.0.0.1:18099/mcp').strip()
DAEMON_CONNECT_TIMEOUT = _d_env_float('GFLOW_DAEMON_CONNECT_TIMEOUT_SEC', 2.0)
DAEMON_CACHE_TTL = _d_env_float('GFLOW_DAEMON_CACHE_TTL_SEC', 300.0)
DAEMON_LONG_DEADLINE = _d_env_float('GFLOW_DAEMON_VIDEO_DEADLINE_SEC', 900.0)
DAEMON_READ_TIMEOUT = _d_env_float('GFLOW_DAEMON_READ_TIMEOUT_SEC', 600.0)
DAEMON_PROTOCOL_VERSION = '2025-06-18'
DAEMON_TASKS_EXTENSION = 'io.modelcontextprotocol/tasks'

def _d_is_spending(tool: str) -> bool:
    return tool.startswith(('gflow_generate_', 'gflow_edit_', 'gflow_extend_', 'gflow_upscale_', 'gflow_movie_run', 'gflow_decompose_'))

def _d_is_long(tool: str) -> bool:
    return tool.startswith(('gflow_generate_video', 'gflow_edit_video', 'gflow_extend_video', 'gflow_upscale_', 'gflow_movie_run'))

def _d_json(text: str) -> Any:
    s = (text or '').strip()
    if not s:
        return None
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        return None

class _DUnavailable(Exception):
    '''Daemon unreachable before anything was submitted (CLI fallback is safe).'''

class _DInFlight(Exception):
    '''Request may have reached the daemon; outcome unknown (never retry via CLI).'''

    def __init__(self, message: str, task_id: str | None = None, partial: Any = None) -> None:
        super().__init__(message)
        self.task_id = task_id
        self.partial = partial

class _DRpcError(Exception):
    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.data = data

class _AcpDaemonClient:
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
                msg = _d_json(chr(10).join(data_lines))
                data_lines = []
                if isinstance(msg, dict) and msg.get('id') == want_id and ('result' in msg or 'error' in msg):
                    return msg
                if isinstance(msg, dict):
                    last = msg
        if data_lines:
            msg = _d_json(chr(10).join(data_lines))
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
                raise _DUnavailable(f'connect to {self.url} failed: {exc}') from exc
            try:
                if conn.sock is not None:
                    conn.sock.settimeout(read_timeout)
                conn.request('POST', self.path, body=json.dumps(payload).encode('utf-8'), headers=self._headers())
                resp = conn.getresponse()
            except (OSError, http.client.HTTPException) as exc:
                raise _DInFlight(f'daemon request failed after submission: {exc}') from exc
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
                    return status, _d_json(resp.read().decode('utf-8', 'replace'))
                if 'text/event-stream' in ctype:
                    return status, self._read_sse(resp, want_id)
                return status, _d_json(resp.read().decode('utf-8', 'replace'))
            except (OSError, http.client.HTTPException) as exc:
                raise _DInFlight(f'daemon response interrupted: {exc}') from exc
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
                'clientInfo': {'name': 't3-google-flow-acp', 'version': AGENT_VERSION},
            },
        }
        try:
            status, msg = self._post(req, DAEMON_CONNECT_TIMEOUT)
        except _DInFlight as exc:
            raise _DUnavailable(f'daemon initialize failed: {exc}') from exc
        if status >= 400 or not isinstance(msg, dict) or not isinstance(msg.get('result'), dict):
            raise _DUnavailable(f'daemon initialize rejected (HTTP {status})')
        result = msg['result']
        self.protocol_version = str(result.get('protocolVersion') or DAEMON_PROTOCOL_VERSION)
        caps = result.get('capabilities') or {}
        self.supports_tasks = DAEMON_TASKS_EXTENSION in (caps.get('extensions') or {}) or 'tasks' in caps
        self.initialized = True
        try:
            self._post({'jsonrpc': '2.0', 'method': 'notifications/initialized'}, DAEMON_CONNECT_TIMEOUT)
        except (_DUnavailable, _DInFlight):
            pass

    def ensure(self) -> None:
        with self.lock:
            if not self.initialized:
                self._initialize()

    def request(self, method: str, params: dict[str, Any], read_timeout: float = DAEMON_READ_TIMEOUT) -> dict[str, Any]:
        self.ensure()
        for attempt in (0, 1):
            status, msg = self._post({'jsonrpc': '2.0', 'id': self._new_id(), 'method': method, 'params': params}, read_timeout)
            if status in (400, 404) and attempt == 0:
                with self.lock:
                    self._initialize()
                continue
            if status in (401, 403):
                raise _DUnavailable(f'daemon rejected credentials (HTTP {status}); set GFLOW_DAEMON_TOKEN')
            if status >= 400:
                raise _DRpcError(-32000, f'daemon HTTP {status}', msg)
            if not isinstance(msg, dict):
                raise _DInFlight(f'daemon returned no response for {method}')
            if 'error' in msg:
                err = msg.get('error') or {}
                raise _DRpcError(int(err.get('code') or -32603), str(err.get('message') or 'daemon error'), err.get('data'))
            res = msg.get('result')
            return res if isinstance(res, dict) else {}
        raise _DUnavailable('daemon session could not be re-established')

    def call_tool(self, name: str, arguments: dict[str, Any], *, long_running: bool = False) -> dict[str, Any]:
        self.ensure()
        deadline = time.monotonic() + DAEMON_LONG_DEADLINE
        params: dict[str, Any] = {'name': name, 'arguments': arguments}
        if long_running and self.supports_tasks:
            params['task'] = {'ttl': int(DAEMON_LONG_DEADLINE * 1000)}
        result = self.request('tools/call', params, read_timeout=DAEMON_LONG_DEADLINE if long_running else DAEMON_READ_TIMEOUT)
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
                raise _DInFlight(f'daemon task {task_id} requires input', task_id=task_id, partial=task)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise _DInFlight(f'daemon task {task_id} did not finish within {int(DAEMON_LONG_DEADLINE)}s', task_id=task_id, partial=task)
            interval = task.get('pollInterval')
            wait = float(interval) / 1000.0 if isinstance(interval, (int, float)) and interval > 0 else 2.0
            time.sleep(max(0.05, min(wait, remaining)))
            try:
                got = self.request('tasks/get', {'taskId': task_id}, read_timeout=30)
            except (_DUnavailable, _DRpcError) as exc:
                raise _DInFlight(f'lost daemon while polling task {task_id}: {exc}', task_id=task_id, partial=task) from exc
            task = got.get('task') if isinstance(got.get('task'), dict) else got
        try:
            return self.request('tasks/result', {'taskId': task_id}, read_timeout=max(5.0, deadline - time.monotonic()))
        except (_DUnavailable, _DRpcError) as exc:
            raise _DInFlight(f'could not fetch result of task {task_id}: {exc}', task_id=task_id, partial=task) from exc

_ACP_DAEMON = _AcpDaemonClient(DAEMON_URL)
_D_CACHE: dict[tuple[str, ...], tuple[float, Any]] = {}
_D_CACHE_LOCK = threading.Lock()

def _daemon_cache_invalidate(*kinds: str) -> None:
    with _D_CACHE_LOCK:
        for key in list(_D_CACHE):
            if not kinds or key[0] in kinds:
                _D_CACHE.pop(key, None)

def _daemon_payload(result: Any) -> dict[str, Any]:
    if not isinstance(result, dict):
        return {'ok': False, 'error': 'empty daemon result'}
    data = result.get('structuredContent')
    if data is None:
        texts = [str(c.get('text') or '') for c in (result.get('content') or []) if isinstance(c, dict) and c.get('type') == 'text']
        joined = chr(10).join(texts).strip()
        data = _d_json(joined)
        if data is None:
            data = joined
    ok = not bool(result.get('isError'))
    out: dict[str, Any] = {'ok': ok, 'result': data}
    if not ok:
        out['error'] = (data.get('error') if isinstance(data, dict) else None) or (data if isinstance(data, str) else 'Google Flow daemon reported an error.')
    return out

def _daemon_cached_call(kind: str, tool: str, arguments: dict[str, Any], refresh: bool) -> dict[str, Any]:
    key = (kind, tool, json.dumps({k: v for k, v in arguments.items() if k != 'refresh'}, sort_keys=True, default=str))
    if refresh:
        _daemon_cache_invalidate(kind)
    else:
        with _D_CACHE_LOCK:
            hit = _D_CACHE.get(key)
            if hit is not None and time.monotonic() - hit[0] < DAEMON_CACHE_TTL:
                return hit[1]
    out = _daemon_payload(_ACP_DAEMON.call_tool(tool, arguments))
    if out.get('ok'):
        with _D_CACHE_LOCK:
            _D_CACHE[key] = (time.monotonic(), out)
    return out

def _d_collect_ids(obj: Any) -> dict[str, Any]:
    found: dict[str, Any] = {}
    keys = ('task_id', 'taskId', 'media_id', 'media_ids', 'project_id', 'job_id', 'run_id')

    def walk(o: Any, depth: int) -> None:
        if depth > 6:
            return
        if isinstance(o, dict):
            for k, v in o.items():
                if k in keys and v not in (None, '', []):
                    found.setdefault('task_id' if k == 'taskId' else k, v)
                else:
                    walk(v, depth + 1)
        elif isinstance(o, list):
            for v in o:
                walk(v, depth + 1)

    walk(obj, 0)
    return found

_D_VALUE_FLAGS = {
    '--profile': 'profile', '--model': 'model', '--aspect': 'aspect', '--count': 'count', '-n': 'count',
    '--duration': 'duration', '--resolution': 'resolution', '--out-file': 'out_file', '--out-dir': 'out_dir',
    '--out': 'out_dir', '--initial-frame': 'initial_frame', '--end-frame': 'end_frame', '--project': 'project',
    '--project-name': 'project_name', '--thinking-level': 'thinking_level', '--ui-mode': 'ui_mode',
    '--max-credits': 'max_credits', '--scale': 'scale', '--prompt': 'prompt', '--image': 'image',
}
_D_LIST_FLAGS = {'--ref': 'reference_images', '--reference-entity': 'reference_entities'}
_D_BOOL_FLAGS = {'--json': None, '--refresh': 'refresh', '--embed': 'embed'}
_D_INT_KEYS = {'count', 'duration', 'max_credits'}
_D_PATH_KEYS = {'out_file', 'out_dir', 'initial_frame', 'end_frame', 'image', 'source'}
_D_COMMON = {'profile', 'project', 'project_name', 'prompt', 'reference_images', 'out_file', 'aspect', 'max_credits'}
# (argv[0], argv[1]) -> (daemon tool, positional arg names, cache kind or None, read_only, allowed arg keys)
_D_ROUTES: dict[tuple[str, str], tuple[str, tuple[str, ...], str | None, bool, set[str]]] = {
    ('image', 'gen'): ('gflow_generate_image', ('prompt',), None, False, {'aspect', 'count', 'model', 'out_file', 'profile', 'project', 'project_name', 'prompt', 'reference_entities', 'reference_images', 'resolution', 'thinking_level', 'ui_mode'}),
    ('video', 'gen'): ('gflow_generate_video', ('prompt',), None, False, {'aspect', 'count', 'duration', 'end_frame', 'initial_frame', 'max_credits', 'model', 'out_file', 'profile', 'project', 'project_name', 'prompt', 'reference_entities', 'reference_images', 'resolution', 'ui_mode'}),
    ('image', 'upscale'): ('gflow_upscale_image', ('media_id',), None, False, {'media_id', 'out_dir', 'profile', 'project', 'scale'}),
    ('video', 'upscale'): ('gflow_upscale_video', ('media_id',), None, False, {'media_id', 'out_dir', 'profile', 'project', 'scale'}),
    ('video', 'edit'): ('gflow_edit_video', ('source', 'prompt'), None, False, {'aspect', 'count', 'max_credits', 'model', 'out_file', 'profile', 'project', 'project_name', 'prompt', 'reference_images', 'resolution', 'source'}),
    ('video', 'extend'): ('gflow_extend_video', ('source', 'prompt'), None, False, {'aspect', 'duration', 'max_credits', 'out_file', 'profile', 'project', 'project_name', 'prompt', 'reference_images', 'source'}),
    ('image', 'svg'): ('gflow_generate_svg_layers', ('prompt',), None, False, {'aspect', 'embed', 'image', 'out_dir', 'profile', 'project', 'prompt', 'reference_images'}),
    ('image', 'layers'): ('gflow_decompose_image_layers', ('source',), None, False, {'out_dir', 'profile', 'project', 'prompt', 'source'}),
    ('credits', 'user'): ('gflow_get_credits', (), 'credits', True, {'profile', 'refresh'}),
    ('credits', 'list'): ('gflow_get_credits', (), 'credits', True, {'all_profiles', 'profile', 'refresh'}),
    ('auth', 'status'): ('gflow_auth_status', (), 'auth', True, {'profile'}),
    ('models', 'list'): ('gflow_list_models', (), 'models', True, {'profile', 'refresh'}),
    ('project', 'list'): ('gflow_list_projects', (), None, True, {'profile'}),
}

def _parse_gflow_argv(argv: list[str]) -> tuple[str, dict[str, Any], str | None, bool] | None:
    '''Translate a gflow CLI argv (without the binary) into a daemon tool call, or None for CLI.'''
    if len(argv) < 2:
        return None
    route = _D_ROUTES.get((argv[0], argv[1]))
    if route is None:
        return None
    tool, pos_names, cache_kind, read_only, allowed = route
    args: dict[str, Any] = {}
    positionals: list[str] = []
    i = 2
    while i < len(argv):
        a = argv[i]
        if a in _D_VALUE_FLAGS:
            if i + 1 >= len(argv):
                return None
            key, val = _D_VALUE_FLAGS[a], argv[i + 1]
            i += 2
            if key in _D_INT_KEYS:
                try:
                    args[key] = int(val)
                except ValueError:
                    return None
            else:
                args[key] = val
            continue
        if a in _D_LIST_FLAGS:
            if i + 1 >= len(argv):
                return None
            args.setdefault(_D_LIST_FLAGS[a], []).append(argv[i + 1])
            i += 2
            continue
        if a in _D_BOOL_FLAGS:
            if _D_BOOL_FLAGS[a]:
                args[_D_BOOL_FLAGS[a]] = True
            i += 1
            continue
        if a.startswith('-') and len(a) > 1:
            return None  # unknown flag: let the CLI handle it (nothing submitted)
        positionals.append(a)
        i += 1
    if len(positionals) != len(pos_names):
        return None
    args.update(zip(pos_names, positionals))
    if (argv[0], argv[1]) == ('credits', 'list'):
        args['all_profiles'] = True
    if 'out_dir' in args and 'out_dir' not in allowed:
        args.pop('out_dir')  # daemon picks its own output dir; files are reported in the payload
    if any(k not in allowed for k in args):
        return None
    for k in list(args):
        if k in _D_PATH_KEYS and isinstance(args[k], str) and os.path.exists(os.path.expanduser(args[k])):
            args[k] = str(Path(os.path.expanduser(args[k])).resolve())
    if 'reference_images' in args:
        args['reference_images'] = [
            str(Path(os.path.expanduser(r)).resolve()) if os.path.exists(os.path.expanduser(r)) else r for r in args['reference_images']
        ]
    return tool, args, cache_kind, read_only

def _daemon_route_cmd(cmd: list[str]) -> tuple[int, str, str] | None:
    '''Run a gflow argv through the daemon. Returns (rc, stdout, stderr), or None to use the CLI.'''
    if not cmd or os.environ.get('GFLOW_ACP_DISABLE_DAEMON'):
        return None
    spec = _parse_gflow_argv([str(c) for c in cmd[1:]])
    if spec is None:
        return None
    tool, args, cache_kind, read_only = spec
    try:
        if cache_kind:
            out = _daemon_cached_call(cache_kind, tool, args, bool(args.get('refresh')))
        else:
            out = _daemon_payload(_ACP_DAEMON.call_tool(tool, args, long_running=_d_is_long(tool)))
    except _DUnavailable:
        return None
    except _DInFlight as exc:
        if read_only:
            return None
        _daemon_cache_invalidate('credits')
        ids = _d_collect_ids(exc.partial)
        if exc.task_id:
            ids.setdefault('task_id', exc.task_id)
        msg = (
            f'{tool} was submitted to the Google Flow daemon but did not complete: {exc}. '
            f'It was NOT retried via the gflow CLI to avoid spending credits twice. IDs: {json.dumps(ids)}'
        )
        return 75, json.dumps({'status': 'fail', 'in_flight': True, 'error': msg, **ids}), msg
    except _DRpcError as exc:
        if read_only:
            return None
        _daemon_cache_invalidate('credits')
        return 1, '', f'Google Flow daemon error ({exc.code}): {exc}'
    if _d_is_spending(tool):
        _daemon_cache_invalidate('credits')
    data = out.get('result')
    stdout = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
    if out.get('ok'):
        return 0, stdout, ''
    return 1, stdout, str(out.get('error'))

def _daemon_models(profile: str, refresh: bool) -> dict[str, Any] | None:
    a: dict[str, Any] = {'profile': profile} if profile else {}
    if refresh:
        a['refresh'] = True
    try:
        out = _daemon_cached_call('models', 'gflow_list_models', a, refresh)
    except (_DUnavailable, _DInFlight, _DRpcError):
        return None
    data = out.get('result') if out.get('ok') else None
    return data if isinstance(data, dict) and ('image' in data or 'video' in data) else None

def profile_has_saved_session(gflow_bin: str, profile: str) -> tuple[bool, str | None]:
    try:
        out = _daemon_cached_call('auth', 'gflow_auth_status', {'profile': profile}, False)
    except (_DUnavailable, _DInFlight, _DRpcError):
        return _cli_profile_has_saved_session(gflow_bin, profile)
    data = out.get('result') if isinstance(out.get('result'), dict) else {}
    if out.get('ok') and str(data.get('status') or '').lower() in ('authenticated', 'ok', 'signed_in', 'logged_in'):
        return True, data.get('user_email') or data.get('email')
    return _cli_profile_has_saved_session(gflow_bin, profile)

class ActiveTurn:
    def __init__(self) -> None:
        self.cancelled = threading.Event()
        self.proc: subprocess.Popen[str] | None = None

    def cancel(self) -> None:
        self.cancelled.set()
        proc = self.proc
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass


class GoogleFlowAgent:
    def __init__(self, profile_arg: str | None = None) -> None:
        raw_profile = (
            profile_arg
            or os.environ.get("GFLOW_ACP_PROFILE")
            or os.environ.get("GFLOW_CLI_PROFILE")
            or os.environ.get("GFLOW_ACP_INSTANCE_ID")
            or "default"
        )
        self.profile = sanitize_profile(raw_profile)
        self.account_email = os.environ.get("GFLOW_ACP_ACCOUNT", "").strip() or None
        self.label = os.environ.get("GFLOW_ACP_LABEL", "").strip() or f"Google Flow ({self.profile})"
        self.browser = os.environ.get("GFLOW_ACP_BROWSER", "auto").strip() or "auto"
        self.output_dir_override = os.environ.get("GFLOW_ACP_OUTPUT_DIR", "").strip() or None
        self.lock = threading.Lock()
        self.turns: dict[str, ActiveTurn] = {}
        self._catalog_cache: dict[str, Any] | None = None

    def get_catalog(self, *, refresh: bool = False) -> dict[str, Any]:
        if refresh or self._catalog_cache is None:
            self._catalog_cache = load_flow_catalog(find_gflow_bin(), self.profile, refresh=refresh)
        return self._catalog_cache

    def default_model_id(self) -> str:
        catalog = self.get_catalog()
        if "nano-banana-3" in catalog["by_id"]:
            return "nano-banana-3"
        if "gemini-omni-1.2-flash" in catalog["by_id"]:
            return "gemini-omni-1.2-flash"
        return catalog["models"][0]["id"]

    def resolve_model(self, model_id_or_alias: str | None) -> dict[str, Any]:
        catalog = self.get_catalog()
        if model_id_or_alias:
            key = model_id_or_alias.strip()
            if key in catalog["by_id"]:
                return catalog["by_id"][key]
            low = key.lower()
            if low in catalog.get("alias_map", {}):
                return catalog["alias_map"][low]
        return catalog["by_id"][self.default_model_id()]

    def require_gflow(self) -> str:
        gflow_bin = find_gflow_bin()
        if not gflow_bin:
            raise RpcError(
                -32603,
                "gflow-cli is not installed. Run `uv tool install gflow-cli` (or `./scripts/t3code-fork/install-google-flow.sh`) and retry.",
            )
        return gflow_bin

    def require_authenticated(self) -> str:
        gflow_bin = self.require_gflow()
        has_session, _email = profile_has_saved_session(gflow_bin, self.profile)
        if not has_session:
            acct_hint = f" ({self.account_email})" if self.account_email else ""
            raise RpcError(
                -32000,
                f"{self.label}{acct_hint} is not signed in to Google Flow yet. Click Sign in in T3 Code to open the browser and connect this account.",
            )
        return gflow_bin

    def config_options(self, session: dict[str, Any]) -> list[dict[str, Any]]:
        catalog = self.get_catalog()
        model_info = self.resolve_model(str(session.get("model") or self.default_model_id()))
        model_id = model_info["id"]
        kind = model_info["kind"]

        options: list[dict[str, Any]] = [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": model_id,
                "options": [
                    {
                        "value": m["id"],
                        "name": m["name"],
                        "description": (
                            f"Image model · up to {m['ref_cap']} refs · 1K / 2K / 4K upscale"
                            if m["kind"] == "image"
                            else f"Video model · {m['durations'][0]}–{m['durations'][-1]}s · up to {m['ref_cap']} refs · 1080p / 4K upscale"
                        ),
                    }
                    for m in catalog["models"]
                ],
            }
        ]

        if kind == "image":
            # Image Resolution / Auto-Upscale (1K original, 2K upscale, 4K Ultra upscale)
            img_res = str(session.get("image_resolution") or "1k")
            if img_res not in {v for v, _, _ in IMAGE_RESOLUTIONS}:
                img_res = "1k"
            options.append(
                {
                    "id": "resolution",
                    "name": "Resolution",
                    "description": "Output resolution: 1K native, or automatic 2K / 4K Google Flow upscale after generation",
                    "category": "model_config",
                    "type": "select",
                    "currentValue": img_res,
                    "options": [
                        {"value": v, "name": label, "description": desc}
                        for v, label, desc in IMAGE_RESOLUTIONS
                    ],
                }
            )

            # All 14 Flow image aspect ratios
            allowed_aspects = catalog["image_aspects"]
            img_aspect = str(session.get("image_aspect") or "16:9")
            if img_aspect not in allowed_aspects:
                img_aspect = "16:9" if "16:9" in allowed_aspects else allowed_aspects[0]
            options.append(
                {
                    "id": "aspect",
                    "name": "Aspect Ratio",
                    "description": "Google Flow image aspect ratio",
                    "category": "model_config",
                    "type": "select",
                    "currentValue": img_aspect,
                    "options": [{"value": a, "name": a} for a in allowed_aspects],
                }
            )

            # Output count (1-4 images)
            count = str(session.get("count") or "1")
            if count not in OUTPUT_COUNTS:
                count = "1"
            options.append(
                {
                    "id": "count",
                    "name": "Outputs",
                    "description": "Number of images to generate per prompt (1-4)",
                    "category": "model_config",
                    "type": "select",
                    "currentValue": count,
                    "options": [
                        {"value": c, "name": f"{c} image" if c == "1" else f"{c} images"}
                        for c in OUTPUT_COUNTS
                    ],
                }
            )

            # Image thinking level (low / medium / high / auto)
            if model_info.get("supports_thinking", True):
                thinking = str(session.get("thinking_level") or "auto")
                if thinking not in {v for v, _, _ in IMAGE_THINKING_LEVELS}:
                    thinking = "auto"
                options.append(
                    {
                        "id": "thinking_level",
                        "name": "Thinking",
                        "description": "Image thinking level in Flow's settings pane",
                        "category": "thought_level",
                        "type": "select",
                        "currentValue": thinking,
                        "options": [
                            {"value": v, "name": label, "description": desc}
                            for v, label, desc in IMAGE_THINKING_LEVELS
                        ],
                    }
                )

            # Image output mode (Standard Image, RGBA Layers, Layered SVG)
            out_mode = str(session.get("output_mode") or "image")
            if out_mode not in {v for v, _, _ in IMAGE_OUTPUT_MODES}:
                out_mode = "image"
            options.append(
                {
                    "id": "output_mode",
                    "name": "Mode",
                    "description": "Image generation, RGBA layer extraction, or layered SVG export",
                    "category": "model_config",
                    "type": "select",
                    "currentValue": out_mode,
                    "options": [
                        {"value": v, "name": label, "description": desc}
                        for v, label, desc in IMAGE_OUTPUT_MODES
                    ],
                }
            )
        else:
            # Video Aspect Ratio (16:9 / 9:16)
            allowed_aspects = catalog["video_aspects"]
            vid_aspect = str(session.get("video_aspect") or "16:9")
            if vid_aspect not in allowed_aspects:
                vid_aspect = "16:9" if "16:9" in allowed_aspects else allowed_aspects[0]
            options.append(
                {
                    "id": "aspect",
                    "name": "Aspect Ratio",
                    "description": "Google Flow video aspect ratio",
                    "category": "model_config",
                    "type": "select",
                    "currentValue": vid_aspect,
                    "options": [{"value": a, "name": a} for a in allowed_aspects],
                }
            )

            # Full per-model duration list + Auto (Flow default)
            model_durations = list(model_info.get("durations") or ["4", "6", "8"])
            allowed_durations = ["auto", *model_durations]
            duration = str(session.get("duration") or "auto")
            if duration not in allowed_durations:
                duration = "auto"
            options.append(
                {
                    "id": "duration",
                    "name": "Duration",
                    "description": f"Clip duration in seconds ({model_durations[0]}s–{model_durations[-1]}s) or Auto for Flow's default",
                    "category": "model_config",
                    "type": "select",
                    "currentValue": duration,
                    "options": [
                        {"value": "auto", "name": "Auto (Flow default)"},
                        *[{"value": d, "name": f"{d}s"} for d in model_durations],
                    ],
                }
            )

            # Generation quality (only on Omni models whose Flow settings have a resolution row)
            if model_info.get("has_resolution"):
                vid_res = str(session.get("video_resolution") or "auto")
                if vid_res not in {v for v, _, _ in VIDEO_GEN_RESOLUTIONS}:
                    vid_res = "auto"
                options.append(
                    {
                        "id": "resolution",
                        "name": "Gen Quality",
                        "description": "Native generation quality for Omni Flash (Auto uses Flow's default)",
                        "category": "model_config",
                        "type": "select",
                        "currentValue": vid_res,
                        "options": [
                            {"value": v, "name": label, "description": desc}
                            for v, label, desc in VIDEO_GEN_RESOLUTIONS
                        ],
                    }
                )

            # Video Upscale (works across ALL video models — 1080p, 4K Ultra, 720p, 270p GIF)
            vid_upscale = str(session.get("video_upscale") or "none")
            if vid_upscale not in {v for v, _, _ in VIDEO_UPSCALE_OPTIONS}:
                vid_upscale = "none"
            options.append(
                {
                    "id": "upscale",
                    "name": "Upscale",
                    "description": "Automatic post-generation video upscale via Google Flow (1080p, 4K Ultra, 720p, 270p GIF)",
                    "category": "model_config",
                    "type": "select",
                    "currentValue": vid_upscale,
                    "options": [
                        {"value": v, "name": label, "description": desc}
                        for v, label, desc in VIDEO_UPSCALE_OPTIONS
                    ],
                }
            )

            # Output count (1-4 videos)
            count = str(session.get("count") or "1")
            if count not in OUTPUT_COUNTS:
                count = "1"
            options.append(
                {
                    "id": "count",
                    "name": "Outputs",
                    "description": "Number of video variations to generate (1-4; multiplies credits)",
                    "category": "model_config",
                    "type": "select",
                    "currentValue": count,
                    "options": [
                        {"value": c, "name": f"{c} video" if c == "1" else f"{c} videos"}
                        for c in OUTPUT_COUNTS
                    ],
                }
            )

        return options

    def run_login(self, browser: str) -> None:
        gflow_bin = self.require_gflow()
        cmd = [gflow_bin, "auth", "login", "--profile", self.profile, "--browser", browser]
        if self.account_email:
            cmd.extend(["--account", self.account_email])
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=600,
            env=gflow_env(for_login=True),
        )
        if proc.returncode != 0:
            detail = (proc.stdout or "").strip()[-600:]
            raise RpcError(
                -32000,
                f"Google Flow sign-in failed for {self.label} (exit {proc.returncode}). {detail}",
            )
        # Refresh catalog after successful login so live account models are loaded.
        self._catalog_cache = None

    def run_logout(self) -> None:
        gflow_bin = find_gflow_bin()
        if not gflow_bin:
            return
        subprocess.run(
            [gflow_bin, "auth", "logout", "--profile", self.profile, "--yes"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=30,
            env=gflow_env(),
        )

    def dispatch(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "initialize":
            acct_hint = f" ({self.account_email})" if self.account_email else ""
            return {
                "protocolVersion": 1,
                "agentInfo": {
                    "name": "google-flow-acp",
                    "title": self.label,
                    "version": AGENT_VERSION,
                },
                "agentCapabilities": {
                    "loadSession": True,
                    "auth": {"logout": {}},
                    "sessionCapabilities": {"delete": {}},
                },
                "authMethods": [
                    {
                        "id": AUTH_METHOD_CHROME,
                        "name": "Sign in to Google Flow (Browser)",
                        "description": f"Opens a browser window ({self.browser}) to sign in{acct_hint} for profile '{self.profile}' and save the Google Flow session.",
                        "type": "agent",
                    },
                    {
                        "id": AUTH_METHOD_AUTO,
                        "name": "Sign in to Google Flow (Auto browser)",
                        "description": f"Uses gflow's automatic browser selection (Chrome if installed, otherwise Playwright Chromium) to sign in{acct_hint} for profile '{self.profile}'.",
                        "type": "agent",
                    },
                ],
            }

        if method in ("authenticate", "auth/login", "logout", "auth/logout"):
            _daemon_cache_invalidate()
        if method in ("authenticate", "auth/login"):
            method_id = str(params.get("methodId") or AUTH_METHOD_CHROME)
            if method_id == AUTH_METHOD_CHROME:
                self.run_login(self.browser)
            elif method_id == AUTH_METHOD_AUTO:
                self.run_login("auto")
            else:
                raise RpcError(-32602, f"Unsupported authentication method: {method_id}")
            return {}

        if method in ("logout", "auth/logout"):
            self.run_logout()
            return {}

        if method == "session/new":
            self.require_authenticated()
            cwd = str(params.get("cwd") or os.getcwd())
            session_id = uuid.uuid4().hex
            session = {
                "profile": self.profile,
                "cwd": cwd,
                "model": self.default_model_id(),
                "image_aspect": "16:9",
                "video_aspect": "16:9",
                "image_resolution": "1k",
                "video_resolution": "auto",
                "video_upscale": "none",
                "duration": "auto",
                "count": "1",
                "thinking_level": "auto",
                "output_mode": "image",
                "last_media_id": None,
                "last_media_kind": None,
                "last_project_id": None,
                "last_file_path": None,
                "messages": [],
            }
            save_session(session_id, session)
            advertise_commands(session_id)
            return {
                "sessionId": session_id,
                "configOptions": self.config_options(session),
            }

        session_id = str(params.get("sessionId") or "")

        if method == "session/cancel":
            with self.lock:
                turn = self.turns.get(session_id)
            if turn is not None:
                turn.cancel()
            return {}

        if method == "session/delete":
            if session_id:
                try:
                    session_file(session_id).unlink(missing_ok=True)
                except RpcError:
                    pass
            return {}

        if method == "session/load":
            self.require_authenticated()
            session = load_session(session_id)
            for msg in session.get("messages", []):
                kind = "user_message_chunk" if msg.get("role") == "user" else "agent_message_chunk"
                update(session_id, kind, str(msg.get("content") or ""))
            advertise_commands(session_id)
            return {
                "configOptions": self.config_options(session),
            }

        if method == "session/set_model":
            raw_model = str(params.get("modelId") or params.get("model") or "").strip()
            catalog = self.get_catalog()
            if raw_model not in catalog["by_id"] and raw_model.lower() not in catalog.get("alias_map", {}):
                raise RpcError(-32602, f"Unknown Google Flow model: {raw_model}")
            resolved = self.resolve_model(raw_model)
            with self.lock:
                if session_id in self.turns:
                    raise RpcError(-32603, "Wait for the current Google Flow generation to finish.")
                session = load_session(session_id)
                session["model"] = resolved["id"]
                save_session(session_id, session)
            return {"configOptions": self.config_options(session)}

        if method == "session/set_config_option":
            config_id = str(params.get("configId") or "")
            value = str(params.get("value") or "").strip()
            catalog = self.get_catalog()
            with self.lock:
                if session_id in self.turns:
                    raise RpcError(-32603, "Wait for the current Google Flow generation to finish.")
                session = load_session(session_id)
                model_info = self.resolve_model(str(session.get("model") or self.default_model_id()))
                kind = model_info["kind"]

                if config_id == "model":
                    if value not in catalog["by_id"] and value.lower() not in catalog.get("alias_map", {}):
                        raise RpcError(-32602, f"Unknown Google Flow model: {value}")
                    session["model"] = self.resolve_model(value)["id"]
                elif config_id == "aspect":
                    if kind == "image":
                        if value not in catalog["image_aspects"]:
                            raise RpcError(-32602, f"Unsupported image aspect ratio: {value}")
                        session["image_aspect"] = value
                    else:
                        if value not in catalog["video_aspects"]:
                            raise RpcError(-32602, f"Unsupported video aspect ratio: {value}")
                        session["video_aspect"] = value
                elif config_id == "duration":
                    allowed = {"auto", *(model_info.get("durations") or [str(d) for d in range(3, 16)])}
                    if value not in allowed:
                        raise RpcError(-32602, f"Unsupported duration: {value}")
                    session["duration"] = value
                elif config_id == "resolution":
                    if kind == "image":
                        if value not in {v for v, _, _ in IMAGE_RESOLUTIONS}:
                            raise RpcError(-32602, f"Unsupported image resolution: {value}")
                        session["image_resolution"] = value
                    else:
                        if value not in {v for v, _, _ in VIDEO_GEN_RESOLUTIONS}:
                            raise RpcError(-32602, f"Unsupported video resolution: {value}")
                        session["video_resolution"] = value
                elif config_id == "upscale":
                    if value not in {v for v, _, _ in VIDEO_UPSCALE_OPTIONS}:
                        raise RpcError(-32602, f"Unsupported video upscale option: {value}")
                    session["video_upscale"] = value
                elif config_id == "count":
                    if value not in OUTPUT_COUNTS:
                        raise RpcError(-32602, f"Unsupported output count: {value}")
                    session["count"] = value
                elif config_id == "thinking_level":
                    if value not in {v for v, _, _ in IMAGE_THINKING_LEVELS}:
                        raise RpcError(-32602, f"Unsupported thinking level: {value}")
                    session["thinking_level"] = value
                elif config_id == "output_mode":
                    if value not in {v for v, _, _ in IMAGE_OUTPUT_MODES}:
                        raise RpcError(-32602, f"Unsupported output mode: {value}")
                    session["output_mode"] = value
                else:
                    raise RpcError(-32602, f"Unsupported config option: {config_id}")
                save_session(session_id, session)
            return {"configOptions": self.config_options(session)}

        raise RpcError(-32601, f"Method not found: {method}")

    def start_prompt(self, request_id: Any, params: dict[str, Any]) -> None:
        session_id = str(params.get("sessionId") or "")
        turn = ActiveTurn()
        with self.lock:
            if session_id in self.turns:
                send(
                    id=request_id,
                    error={"code": -32603, "message": "A Google Flow generation is already running in this session."},
                )
                return
            self.turns[session_id] = turn

        def worker() -> None:
            try:
                stop_reason = self._execute_prompt(session_id, params, turn)
                send(id=request_id, result={"stopReason": stop_reason})
            except RpcError as err:
                send(id=request_id, error={"code": err.code, "message": str(err)})
            except Exception as exc:
                send(id=request_id, error={"code": -32603, "message": f"Google Flow error: {exc}"})
            finally:
                with self.lock:
                    self.turns.pop(session_id, None)

        threading.Thread(target=worker, daemon=True).start()

    def _run_gflow(
        self,
        cmd: list[str],
        turn: ActiveTurn,
        *,
        cwd: str | None = None,
    ) -> tuple[int, str, str]:
        routed = _daemon_route_cmd(cmd)
        if routed is not None:
            return routed
        run_cmd, run_env = wrap_invisible_display(cmd, gflow_env())
        proc = subprocess.Popen(
            run_cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=cwd,
            env=run_env,
        )
        turn.proc = proc
        stdout, stderr = proc.communicate()
        turn.proc = None
        return proc.returncode, stdout or "", stderr or ""

    def _check_auth_error(self, rc: int, stdout: str, stderr: str) -> None:
        if rc == 0:
            return
        err_msg = extract_error_summary(stdout, stderr)
        low = f"{err_msg}\n{stderr}\n{stdout}".lower()
        if any(tok in low for tok in ("not logged in", "expired", "unauthenticated", "no profile", "reauth", "sign in")):
            raise RpcError(-32000, f"{self.label} session expired. Click Sign in in T3 Code.\n{err_msg}")
        raise RpcError(-32603, f"Google Flow command failed (exit {rc}):\n{err_msg}")

    def _out_dir(self, session: dict[str, Any]) -> Path:
        cwd = str(session.get("cwd") or os.getcwd())
        if self.output_dir_override:
            out_dir = Path(os.path.expanduser(self.output_dir_override))
        else:
            out_dir = Path(cwd) / "google-flow-outputs"
        out_dir.mkdir(parents=True, exist_ok=True)
        return out_dir

    def _handle_slash_command(
        self,
        session_id: str,
        session: dict[str, Any],
        gflow_bin: str,
        parsed: dict[str, Any],
        turn: ActiveTurn,
    ) -> str | None:
        prompt_text = parsed["prompt"]
        stripped = prompt_text.strip()
        low = stripped.lower()
        out_dir = self._out_dir(session)

        if low in ("/help", "help"):
            reply = (
                f"### Google Flow (`{self.profile}`)\n\n"
                "**Controls in Composer:**\n"
                "- **Image models** (Nano Banana 3 / 2.1 / Pro / 2 Lite, Imagen 4): `Resolution` (`1K`, `2K Auto Upscale`, `4K Ultra Auto Upscale`), all 14 `Aspect Ratio`s, `Outputs` (1–4), `Thinking` (`Auto/Low/Medium/High`), `Mode` (`Image`, `RGBA Layers`, `Layered SVG`).\n"
                "- **Video models** (Gemini Omni 1.2 Flash, Veo 3.1 Lite / LP): `Aspect Ratio` (`16:9`, `9:16`), full `Duration` (`Auto` or `3s–15s` / `4–8s`), `Gen Quality` (`Auto/720p/360p` on Omni), `Upscale` (`Off`, `1080p Full HD`, `4K Ultra`, `720p`, `270p GIF`), `Outputs` (1–4).\n\n"
                "**Slash Commands:**\n"
                "- `/upscale [image|video] [media_id] <2k|4k|1080p|720p|270p>` — upscale the last (or specified) image or video\n"
                "- `/layers [path_or_uuid] [prompt]` — extract aligned transparent RGBA PNG layers\n"
                "- `/svg <prompt>` — generate a structured layered SVG\n"
                "- `/edit [video_path_or_uuid] <prompt>` — edit a video clip with a text prompt\n"
                "- `/extend [video_path_or_uuid] <prompt>` — seamlessly extend a video clip\n"
                "- `/voice <text>` — synthesize speech via `gflow voice tts`\n"
                "- `/credits` — live Google Flow credit balance\n"
                "- `/models` — refresh & show live models for this account\n"
                "- `/capabilities` — full `gflow` capabilities matrix\n"
                "- `/history [images|videos]` — list recent generated media with IDs\n"
                "- `/characters [voices|project_id]` — list Flow Characters or TTS voice presets\n"
                "- `/projects` — list Flow projects\n"
                "- `/status` — verify Flow session status\n"
                "- `/gflow <args...>` — run any `gflow` CLI command directly on this profile\n\n"
                "**Inline Directives (usable in any prompt):**\n"
                "`start:/path.png` `end:/path.png` `ref:/path.png` `entity:<char_id>` `project:<id>` `project_name:\"Title\"` `instruction:\"...\"` `ui:classic|agentic|auto` `model:<alias>` `upscale:<2k|4k|1080p>`"
            )
            update(session_id, "agent_message_chunk", reply)
            return "end_turn"

        if low in ("/credits", "credits"):
            rc, out, err = self._run_gflow([gflow_bin, "credits", "user", "--profile", self.profile, "--json"], turn)
            if turn.cancelled.is_set():
                return "cancelled"
            body = (out or err).strip()
            update(session_id, "agent_message_chunk", f"**Google Flow Credits (`{self.profile}`)**\n\n```json\n{body}\n```")
            return "end_turn"

        if low in ("/status", "status"):
            rc, out, err = self._run_gflow([gflow_bin, "auth", "status", "--profile", self.profile], turn)
            if turn.cancelled.is_set():
                return "cancelled"
            body = (out or err).strip()
            update(session_id, "agent_message_chunk", f"**Google Flow Status (`{self.profile}`)** — exit `{rc}`\n\n```\n{body}\n```")
            return "end_turn"

        if low in ("/models", "/models refresh"):
            self.get_catalog(refresh=True)
            rc, out, err = self._run_gflow([gflow_bin, "models", "list", "--profile", self.profile, "--refresh"], turn)
            if turn.cancelled.is_set():
                return "cancelled"
            body = (out or err).strip()
            update(session_id, "agent_message_chunk", f"**Google Flow Live Models (`{self.profile}`)**\n\n```\n{body}\n```")
            return "end_turn"

        if low == "/capabilities":
            rc, out, err = self._run_gflow([gflow_bin, "capabilities"], turn)
            if turn.cancelled.is_set():
                return "cancelled"
            body = (out or err).strip()
            update(session_id, "agent_message_chunk", f"**Google Flow Capabilities**\n\n```\n{body}\n```")
            return "end_turn"

        if low == "/projects":
            rc, out, err = self._run_gflow([gflow_bin, "project", "list", "--profile", self.profile], turn)
            if turn.cancelled.is_set():
                return "cancelled"
            update(session_id, "agent_message_chunk", f"**Google Flow Projects (`{self.profile}`)**\n\n```\n{(out or err).strip()}\n```")
            return "end_turn"

        if low.startswith("/history") or low.startswith("/recent"):
            parts = stripped.split()
            sub = parts[1].lower() if len(parts) > 1 and parts[1].lower() in ("images", "videos", "all") else "all"
            cmd = [gflow_bin, "data", "list"]
            if sub != "all":
                cmd.append(sub)
            cmd.extend(["--profile", self.profile])
            rc, out, err = self._run_gflow(cmd, turn)
            if turn.cancelled.is_set():
                return "cancelled"
            update(session_id, "agent_message_chunk", f"**Recent Google Flow Media (`{self.profile}`)**\n\n```\n{(out or err).strip()[:4000]}\n```")
            return "end_turn"

        if low.startswith("/characters"):
            parts = stripped.split()
            if len(parts) > 1 and parts[1].lower() == "voices":
                cmd = [gflow_bin, "character", "voices"]
            else:
                cmd = [gflow_bin, "character", "list", "--profile", self.profile]
                if len(parts) > 1:
                    cmd.extend(["--project", parts[1]])
            rc, out, err = self._run_gflow(cmd, turn)
            if turn.cancelled.is_set():
                return "cancelled"
            update(session_id, "agent_message_chunk", f"**Google Flow Characters (`{self.profile}`)**\n\n```\n{(out or err).strip()[:4000]}\n```")
            return "end_turn"

        if low.startswith("/upscale"):
            tokens = stripped.split()[1:]
            kind_hint: str | None = None
            media_id: str | None = None
            scale: str | None = None
            project_id: str | None = parsed.get("project")

            for tok in tokens:
                tl = tok.lower()
                if tl in ("image", "img", "photo"):
                    kind_hint = "image"
                elif tl in ("video", "vid", "clip"):
                    kind_hint = "video"
                elif tl in ("2k", "4k", "1080p", "720p", "270p"):
                    scale = tl
                elif re.fullmatch(r"[0-9a-fA-F-]{32,36}", tok):
                    media_id = tok

            if not media_id:
                media_id = session.get("last_media_id")
                if not project_id:
                    project_id = session.get("last_project_id")
            if not media_id:
                raise RpcError(
                    -32602,
                    "No media ID specified and no recent generation in this session. Use `/upscale <media_id> 2k` (image) or `/upscale <media_id> 1080p` (video), or run `/history` to list media IDs.",
                )

            if not kind_hint:
                if scale in ("1080p", "720p", "270p"):
                    kind_hint = "video"
                elif scale == "2k":
                    kind_hint = "image"
                else:
                    kind_hint = str(session.get("last_media_kind") or "image")

            if not scale:
                scale = "2k" if kind_hint == "image" else "1080p"

            update(session_id, "agent_thought_chunk", f"Upscaling {kind_hint} `{media_id}` to `{scale}` (profile `{self.profile}`)...\n")
            before_files = set(out_dir.glob("*"))
            cmd = [
                gflow_bin,
                kind_hint,
                "upscale",
                "--profile",
                self.profile,
                "--scale",
                scale,
                "--out",
                str(out_dir),
                "--json",
            ]
            if project_id:
                cmd.extend(["--project", project_id])
            cmd.append(media_id)
            rc, out, err = self._run_gflow(cmd, turn)
            if turn.cancelled.is_set():
                return "cancelled"
            self._check_auth_error(rc, out, err)
            payload = parse_gflow_json(out)
            files = self._collect_outputs(out_dir, before_files, payload)
            reply = self._format_media_reply(
                f"Upscaled {kind_hint} `{media_id}` to **{scale.upper()}** (profile `{self.profile}`):",
                files,
                out,
            )
            update(session_id, "agent_message_chunk", reply)
            self._record_messages(session_id, session, prompt_text, reply)
            return "end_turn"

        if low.startswith("/layers"):
            rest = stripped[len("/layers"):].strip()
            source: str | None = parsed["refs"][0] if parsed["refs"] else None
            layer_prompt: str | None = None
            if rest:
                first_tok, *tail = shlex.split(rest)
                expanded = os.path.expanduser(first_tok)
                if os.path.isfile(expanded) or re.fullmatch(r"[0-9a-fA-F-]{32,36}", first_tok):
                    source = expanded if os.path.isfile(expanded) else first_tok
                    layer_prompt = " ".join(tail).strip() or None
                else:
                    layer_prompt = rest
            if not source:
                source = session.get("last_media_id") or session.get("last_file_path")
            if not source:
                raise RpcError(-32602, "Attach an image, pass a file path/media UUID, or generate an image first before calling `/layers`.")
            layer_dir = out_dir / f"layers-{uuid.uuid4().hex[:8]}"
            layer_dir.mkdir(parents=True, exist_ok=True)
            update(session_id, "agent_thought_chunk", f"Extracting RGBA layers from `{source}` (profile `{self.profile}`)...\n")
            cmd = [gflow_bin, "image", "layers", "--profile", self.profile, "--out-dir", str(layer_dir), "--json"]
            if layer_prompt:
                cmd.extend(["--prompt", layer_prompt])
            if parsed.get("project"):
                cmd.extend(["--project", parsed["project"]])
            cmd.append(source)
            rc, out, err = self._run_gflow(cmd, turn)
            if turn.cancelled.is_set():
                return "cancelled"
            self._check_auth_error(rc, out, err)
            payload = parse_gflow_json(out)
            files = self._collect_outputs(layer_dir, set(), payload)
            reply = self._format_media_reply(
                f"Extracted RGBA layers (profile `{self.profile}`):",
                files,
                out,
            )
            update(session_id, "agent_message_chunk", reply)
            self._record_messages(session_id, session, prompt_text, reply)
            return "end_turn"

        if low.startswith("/svg"):
            svg_prompt = stripped[len("/svg"):].strip()
            if not svg_prompt:
                raise RpcError(-32602, "Provide a prompt after `/svg`, e.g. `/svg minimalist poster`.")
            svg_dir = out_dir / f"svg-{uuid.uuid4().hex[:8]}"
            svg_dir.mkdir(parents=True, exist_ok=True)
            img_aspect = str(session.get("image_aspect") or "16:9")
            svg_aspect = img_aspect if img_aspect in ("1:1", "9:16", "16:9", "3:4", "4:3") else "16:9"
            update(session_id, "agent_thought_chunk", f"Generating layered SVG (aspect `{svg_aspect}`, profile `{self.profile}`)...\n")
            cmd = [gflow_bin, "image", "svg", "--profile", self.profile, "--aspect", svg_aspect, "--out-dir", str(svg_dir), "--json"]
            if parsed["refs"]:
                cmd.extend(["--image", parsed["refs"][0]])
                for extra_ref in parsed["refs"][1:14]:
                    cmd.extend(["--ref", extra_ref])
            if parsed.get("project"):
                cmd.extend(["--project", parsed["project"]])
            cmd.append(svg_prompt)
            rc, out, err = self._run_gflow(cmd, turn)
            if turn.cancelled.is_set():
                return "cancelled"
            self._check_auth_error(rc, out, err)
            payload = parse_gflow_json(out)
            files = self._collect_outputs(svg_dir, set(), payload)
            reply = self._format_media_reply(f"Generated layered SVG (profile `{self.profile}`):", files, out)
            update(session_id, "agent_message_chunk", reply)
            self._record_messages(session_id, session, prompt_text, reply)
            return "end_turn"

        if low.startswith("/edit ") or low.startswith("/extend "):
            is_extend = low.startswith("/extend ")
            verb = "extend" if is_extend else "edit"
            rest = stripped[len(f"/{verb}"):].strip()
            target: str | None = parsed["video_files"][0] if parsed["video_files"] else None
            edit_prompt = rest
            if rest and not target:
                try:
                    parts = shlex.split(rest)
                except ValueError:
                    parts = rest.split()
                if parts:
                    cand = os.path.expanduser(parts[0])
                    if os.path.isfile(cand) or re.fullmatch(r"[0-9a-fA-F-]{32,36}", parts[0]):
                        target = cand if os.path.isfile(cand) else parts[0]
                        edit_prompt = " ".join(parts[1:]).strip()
            if not target:
                target = session.get("last_media_id") if session.get("last_media_kind") == "video" else session.get("last_file_path")
            if not target or not edit_prompt:
                raise RpcError(-32602, f"Usage: `/{verb} [video_path_or_uuid] <prompt>` (or run right after generating a video).")
            update(session_id, "agent_thought_chunk", f"Running `gflow video {verb}` on `{target}` (profile `{self.profile}`)...\n")
            before_files = set(out_dir.glob("*"))
            cmd = [gflow_bin, "video", verb, "--profile", self.profile, "--json"]
            if is_extend:
                out_file = out_dir / f"extended-{uuid.uuid4().hex[:8]}.mp4"
                cmd.extend(["--out-file", str(out_file), "--yes"])
            else:
                cmd.extend(["--out-dir", str(out_dir)])
            for r in parsed["refs"][:5]:
                cmd.extend(["--ref", r])
            if parsed.get("project"):
                cmd.extend(["--project", parsed["project"]])
            cmd.extend([target, edit_prompt])
            rc, out, err = self._run_gflow(cmd, turn)
            if turn.cancelled.is_set():
                return "cancelled"
            self._check_auth_error(rc, out, err)
            payload = parse_gflow_json(out)
            files = self._collect_outputs(out_dir, before_files, payload)
            mids, pid = extract_media_ids(payload, "video")
            if mids:
                session["last_media_id"] = mids[0]
                session["last_media_kind"] = "video"
            if pid:
                session["last_project_id"] = pid
            if files:
                session["last_file_path"] = files[0]
            reply = self._format_media_reply(
                f"Video `{verb}` complete (profile `{self.profile}`" + (f", media `{mids[0]}`" if mids else "") + "):",
                files,
                out,
            )
            update(session_id, "agent_message_chunk", reply)
            self._record_messages(session_id, session, prompt_text, reply)
            return "end_turn"

        if low.startswith("/voice "):
            tts_text = stripped[len("/voice"):].strip()
            if not tts_text:
                raise RpcError(-32602, "Provide text to synthesize after `/voice`.")
            before_files = set(out_dir.glob("*"))
            out_audio = out_dir / f"voice-{uuid.uuid4().hex[:8]}.mp3"
            update(session_id, "agent_thought_chunk", f"Synthesizing speech via `gflow voice tts`...\n")
            cmd = [gflow_bin, "voice", "tts", "--out", str(out_audio), tts_text]
            rc, out, err = self._run_gflow(cmd, turn)
            if turn.cancelled.is_set():
                return "cancelled"
            if rc != 0:
                raise RpcError(-32603, f"Voice TTS failed (exit {rc}):\n{extract_error_summary(out, err)}")
            files = self._collect_outputs(out_dir, before_files, parse_gflow_json(out))
            if out_audio.is_file() and str(out_audio.resolve()) not in files:
                files.insert(0, str(out_audio.resolve()))
            reply = self._format_media_reply("Synthesized speech:", files, out)
            update(session_id, "agent_message_chunk", reply)
            self._record_messages(session_id, session, prompt_text, reply)
            return "end_turn"

        if low.startswith("/gflow "):
            arg_str = stripped[len("/gflow"):].strip()
            if not arg_str:
                raise RpcError(-32602, "Provide gflow arguments after `/gflow`, e.g. `/gflow doctor`.")
            cli_args = shlex.split(arg_str)
            cmd = [gflow_bin, *cli_args]
            # Automatically pass --profile when caller didn't specify one and subcommand is profile-scoped.
            profile_cmds = {"image", "video", "credits", "project", "character", "data", "generations", "media", "scene", "movie", "instructions", "models"}
            if cli_args and cli_args[0] in profile_cmds and "--profile" not in cli_args:
                cmd.extend(["--profile", self.profile])
            update(session_id, "agent_thought_chunk", f"Running `gflow {' '.join(cli_args)}`...\n")
            before_files = set(out_dir.glob("*"))
            rc, out, err = self._run_gflow(cmd, turn, cwd=str(session.get("cwd") or os.getcwd()))
            if turn.cancelled.is_set():
                return "cancelled"
            files = self._collect_outputs(out_dir, before_files, parse_gflow_json(out))
            lines = [f"**`gflow {' '.join(cli_args)}`** — exit `{rc}`", ""]
            for fp in files:
                fn = os.path.basename(fp)
                lines.append(f"![{fn}]({fp})")
                lines.append(f"- File: [{fn}]({fp})")
            combined = (out or err or "").strip()
            if combined:
                lines.append(f"```\n{combined[:4000]}\n```")
            reply = "\n".join(lines)
            update(session_id, "agent_message_chunk", reply)
            self._record_messages(session_id, session, prompt_text, reply)
            return "end_turn"

        return None

    def _collect_outputs(self, out_dir: Path, before_files: set[Path], payload: Any) -> list[str]:
        files = collect_paths_from_payload(payload)
        if out_dir.exists():
            after_files = sorted(set(out_dir.glob("*")) - before_files, key=lambda p: p.stat().st_mtime)
            for p in after_files:
                sp = str(p.resolve())
                if sp not in files and p.is_file():
                    files.append(sp)
        return files

    def _format_media_reply(self, header: str, files: list[str], raw_stdout: str, notes: list[str] | None = None) -> str:
        lines: list[str] = [header, ""]
        for fpath in files:
            fname = os.path.basename(fpath)
            lines.append(f"![{fname}]({fpath})")
            lines.append(f"- File: [{fname}]({fpath})")
        if notes:
            lines.append("")
            for note in notes:
                lines.append(f"> {note}")
        if not files:
            lines.append("Operation completed. Raw output:")
            lines.append(f"```json\n{(raw_stdout or '').strip()[:2500]}\n```")
        return "\n".join(lines)

    def _record_messages(self, session_id: str, session: dict[str, Any], user_text: str, reply: str) -> None:
        session["messages"] = [
            *session.get("messages", []),
            {"role": "user", "content": user_text},
            {"role": "assistant", "content": reply},
        ]
        save_session(session_id, session)

    def _execute_prompt(self, session_id: str, params: dict[str, Any], turn: ActiveTurn) -> str:
        gflow_bin = self.require_authenticated()
        session = load_session(session_id)
        parsed = extract_prompt_and_directives(params.get("prompt"))
        prompt_text = parsed["prompt"]
        refs = parsed["refs"]
        initial_frame = parsed["initial_frame"]
        end_frame = parsed["end_frame"]

        if not prompt_text and not refs:
            raise RpcError(-32602, "Provide a prompt describing the image or video to generate in Google Flow (or `/help`).")

        # Handle slash commands first
        slash_result = self._handle_slash_command(session_id, session, gflow_bin, parsed, turn)
        if slash_result is not None:
            return slash_result

        catalog = self.get_catalog()
        model_info = self.resolve_model(parsed.get("model_override") or str(session.get("model") or self.default_model_id()))
        model_id = model_info["id"]
        model_name = model_info["name"]
        kind = model_info["kind"]
        gflow_alias = model_info["alias"]
        ref_cap = int(model_info.get("ref_cap") or (14 if kind == "image" else 7))
        count = str(session.get("count") or "1")
        if count not in OUTPUT_COUNTS:
            count = "1"

        out_dir = self._out_dir(session)
        notes: list[str] = []

        if kind == "image":
            out_mode = str(session.get("output_mode") or "image")
            aspect = str(session.get("image_aspect") or "16:9")
            if aspect not in catalog["image_aspects"]:
                aspect = "16:9"
            img_res = parsed.get("upscale_override") or str(session.get("image_resolution") or "1k")
            if img_res not in ("1k", "2k", "4k"):
                img_res = "1k"
            thinking = str(session.get("thinking_level") or "auto")

            # Direct SVG mode
            if out_mode == "svg":
                svg_dir = out_dir / f"svg-{uuid.uuid4().hex[:8]}"
                svg_dir.mkdir(parents=True, exist_ok=True)
                svg_aspect = aspect if aspect in ("1:1", "9:16", "16:9", "3:4", "4:3") else "16:9"
                update(session_id, "agent_thought_chunk", f"Generating layered SVG with Google Flow (aspect `{svg_aspect}`, profile `{self.profile}`)...\n")
                cmd = [gflow_bin, "image", "svg", "--profile", self.profile, "--aspect", svg_aspect, "--out-dir", str(svg_dir), "--json"]
                if refs:
                    cmd.extend(["--image", refs[0]])
                    for r in refs[1:14]:
                        cmd.extend(["--ref", r])
                if parsed.get("project"):
                    cmd.extend(["--project", parsed["project"]])
                cmd.append(prompt_text)
                rc, out, err = self._run_gflow(cmd, turn)
                if turn.cancelled.is_set():
                    return "cancelled"
                self._check_auth_error(rc, out, err)
                files = self._collect_outputs(svg_dir, set(), parse_gflow_json(out))
                reply = self._format_media_reply(f"Generated layered SVG (profile `{self.profile}`):", files, out)
                update(session_id, "agent_message_chunk", reply)
                self._record_messages(session_id, session, prompt_text, reply)
                return "end_turn"

            # Direct RGBA Layers extraction if user attached a reference image in layers mode
            if out_mode == "layers" and refs:
                layer_dir = out_dir / f"layers-{uuid.uuid4().hex[:8]}"
                layer_dir.mkdir(parents=True, exist_ok=True)
                update(session_id, "agent_thought_chunk", f"Splitting attached image into RGBA layers (profile `{self.profile}`)...\n")
                cmd = [gflow_bin, "image", "layers", "--profile", self.profile, "--out-dir", str(layer_dir), "--json"]
                if prompt_text:
                    cmd.extend(["--prompt", prompt_text])
                if parsed.get("project"):
                    cmd.extend(["--project", parsed["project"]])
                cmd.append(refs[0])
                rc, out, err = self._run_gflow(cmd, turn)
                if turn.cancelled.is_set():
                    return "cancelled"
                self._check_auth_error(rc, out, err)
                files = self._collect_outputs(layer_dir, set(), parse_gflow_json(out))
                reply = self._format_media_reply(f"Extracted RGBA layers (profile `{self.profile}`):", files, out)
                update(session_id, "agent_message_chunk", reply)
                self._record_messages(session_id, session, prompt_text, reply)
                return "end_turn"

            cmd = [
                gflow_bin,
                "image",
                "gen",
                "--profile",
                self.profile,
                "--model",
                gflow_alias,
                "--aspect",
                aspect,
                "-n",
                count,
                "--out",
                str(out_dir),
                "--json",
            ]
            if thinking in ("low", "medium", "high") and model_info.get("supports_thinking", True):
                cmd.extend(["--thinking-level", thinking])
            if parsed.get("project"):
                cmd.extend(["--project", parsed["project"]])
            if parsed.get("project_name"):
                cmd.extend(["--project-name", parsed["project_name"]])
            for ent in parsed.get("entities") or []:
                cmd.extend(["--reference-entity", ent])
            if parsed.get("instruction"):
                cmd.extend(["--instruction", parsed["instruction"], "--ui-mode", "agentic"])
            elif parsed.get("ui_mode"):
                cmd.extend(["--ui-mode", parsed["ui_mode"]])
            for r in refs[:ref_cap]:
                cmd.extend(["--ref", r])
            cmd.append(prompt_text)

            thought_parts = [f"profile `{self.profile}`", f"aspect `{aspect}`", f"resolution `{img_res.upper()}`"]
            if count != "1":
                thought_parts.append(f"{count} images")
            if thinking != "auto":
                thought_parts.append(f"thinking `{thinking}`")
            update(session_id, "agent_thought_chunk", f"Generating with **{model_name}** (`{gflow_alias}`, {', '.join(thought_parts)})...\n")

            before_files = set(out_dir.glob("*"))
            rc, out, err = self._run_gflow(cmd, turn)
            if turn.cancelled.is_set():
                return "cancelled"
            self._check_auth_error(rc, out, err)

            payload = parse_gflow_json(out)
            files = self._collect_outputs(out_dir, before_files, payload)
            media_ids, project_id = extract_media_ids(payload, "image")
            if media_ids:
                session["last_media_id"] = media_ids[0]
                session["last_media_kind"] = "image"
            if project_id:
                session["last_project_id"] = project_id
            if files:
                session["last_file_path"] = files[0]

            # Auto-upscale generated image(s) to 2K or 4K when selected
            upscaled_files: list[str] = []
            if img_res in ("2k", "4k") and media_ids:
                for mid in media_ids:
                    if turn.cancelled.is_set():
                        return "cancelled"
                    update(session_id, "agent_thought_chunk", f"Upscaling image `{mid}` to **{img_res.upper()}**...\n")
                    up_before = set(out_dir.glob("*"))
                    up_cmd = [
                        gflow_bin,
                        "image",
                        "upscale",
                        "--profile",
                        self.profile,
                        "--scale",
                        img_res,
                        "--out",
                        str(out_dir),
                        "--json",
                    ]
                    if project_id:
                        up_cmd.extend(["--project", project_id])
                    up_cmd.append(mid)
                    u_rc, u_out, u_err = self._run_gflow(up_cmd, turn)
                    if turn.cancelled.is_set():
                        return "cancelled"
                    if u_rc == 0:
                        up_payload = parse_gflow_json(u_out)
                        up_paths = self._collect_outputs(out_dir, up_before, up_payload)
                        upscaled_files.extend(up_paths)
                    else:
                        notes.append(f"Auto-upscale to {img_res.upper()} for `{mid}` was not completed by Flow: {extract_error_summary(u_out, u_err)}")

            # If mode == layers and we generated a fresh image, also split it into RGBA layers
            if out_mode == "layers" and media_ids:
                layer_dir = out_dir / f"layers-{uuid.uuid4().hex[:8]}"
                layer_dir.mkdir(parents=True, exist_ok=True)
                update(session_id, "agent_thought_chunk", f"Extracting RGBA layers from generated image `{media_ids[0]}`...\n")
                l_cmd = [gflow_bin, "image", "layers", "--profile", self.profile, "--out-dir", str(layer_dir), "--json"]
                if project_id:
                    l_cmd.extend(["--project", project_id])
                l_cmd.append(media_ids[0])
                l_rc, l_out, l_err = self._run_gflow(l_cmd, turn)
                if l_rc == 0:
                    files.extend(self._collect_outputs(layer_dir, set(), parse_gflow_json(l_out)))
                else:
                    notes.append(f"Layer extraction failed: {extract_error_summary(l_out, l_err)}")

            final_files = upscaled_files if upscaled_files else files
            if upscaled_files:
                session["last_file_path"] = upscaled_files[0]
            res_tag = f" · **{img_res.upper()} upscaled**" if upscaled_files else ""
            id_tag = f" · media `{media_ids[0]}`" if media_ids else ""
            reply = self._format_media_reply(
                f"Generated with **{model_name}** (profile `{self.profile}`{res_tag}{id_tag}):",
                final_files,
                out,
                notes=notes,
            )
            update(session_id, "agent_message_chunk", reply)
            self._record_messages(session_id, session, prompt_text, reply)
            return "end_turn"

        # Video generation path
        aspect = str(session.get("video_aspect") or "16:9")
        if aspect not in catalog["video_aspects"]:
            aspect = "16:9"
        duration = str(session.get("duration") or "auto")
        vid_res = str(session.get("video_resolution") or "auto")
        vid_upscale = parsed.get("upscale_override") or str(session.get("video_upscale") or "none")
        if vid_upscale not in {v for v, _, _ in VIDEO_UPSCALE_OPTIONS}:
            vid_upscale = "none"

        cmd = [
            gflow_bin,
            "video",
            "gen",
            "--profile",
            self.profile,
            "--model",
            gflow_alias,
            "--aspect",
            aspect,
            "--count",
            count,
            "--out-dir",
            str(out_dir),
            "--json",
        ]
        model_durations = list(model_info.get("durations") or ["4", "6", "8"])
        if duration != "auto" and duration in model_durations:
            cmd.extend(["--duration", duration])
        if model_info.get("has_resolution") and vid_res in ("720p", "360p"):
            cmd.extend(["--resolution", vid_res])
        if parsed.get("project"):
            cmd.extend(["--project", parsed["project"]])
        if parsed.get("project_name"):
            cmd.extend(["--project-name", parsed["project_name"]])
        if parsed.get("ui_mode"):
            cmd.extend(["--ui-mode", parsed["ui_mode"]])
        if initial_frame:
            cmd.extend(["--initial-frame", initial_frame])
        if end_frame:
            cmd.extend(["--end-frame", end_frame])
        # If no explicit initial_frame/end_frame, pass attached refs (up to model's ref_cap)
        if not initial_frame:
            for r in refs[:ref_cap]:
                cmd.extend(["--ref", r])
        for ent in parsed.get("entities") or []:
            cmd.extend(["--reference-entity", ent])
        cmd.append(prompt_text)

        thought_parts = [f"profile `{self.profile}`", f"aspect `{aspect}`"]
        if duration != "auto":
            thought_parts.append(f"{duration}s")
        if model_info.get("has_resolution") and vid_res != "auto":
            thought_parts.append(vid_res)
        if vid_upscale != "none":
            thought_parts.append(f"upscale `{vid_upscale}`")
        if count != "1":
            thought_parts.append(f"{count} clips")
        update(session_id, "agent_thought_chunk", f"Generating video with **{model_name}** (`{gflow_alias}`, {', '.join(thought_parts)})...\n")

        before_files = set(out_dir.glob("*"))
        rc, out, err = self._run_gflow(cmd, turn)
        if turn.cancelled.is_set():
            return "cancelled"
        self._check_auth_error(rc, out, err)

        payload = parse_gflow_json(out)
        files = self._collect_outputs(out_dir, before_files, payload)
        media_ids, project_id = extract_media_ids(payload, "video")
        if media_ids:
            session["last_media_id"] = media_ids[0]
            session["last_media_kind"] = "video"
        if project_id:
            session["last_project_id"] = project_id
        if files:
            session["last_file_path"] = files[0]

        # Auto-upscale video(s) when requested
        upscaled_files: list[str] = []
        if vid_upscale != "none" and media_ids:
            for mid in media_ids:
                if turn.cancelled.is_set():
                    return "cancelled"
                update(session_id, "agent_thought_chunk", f"Upscaling video `{mid}` to **{vid_upscale.upper()}**...\n")
                up_before = set(out_dir.glob("*"))
                up_cmd = [
                    gflow_bin,
                    "video",
                    "upscale",
                    "--profile",
                    self.profile,
                    "--scale",
                    vid_upscale,
                    "--out",
                    str(out_dir),
                    "--json",
                ]
                if project_id:
                    up_cmd.extend(["--project", project_id])
                up_cmd.append(mid)
                u_rc, u_out, u_err = self._run_gflow(up_cmd, turn)
                if turn.cancelled.is_set():
                    return "cancelled"
                if u_rc == 0:
                    up_payload = parse_gflow_json(u_out)
                    up_paths = self._collect_outputs(out_dir, up_before, up_payload)
                    upscaled_files.extend(up_paths)
                else:
                    notes.append(f"Auto-upscale to {vid_upscale} for `{mid}` was not completed by Flow: {extract_error_summary(u_out, u_err)}")

        final_files = upscaled_files if upscaled_files else files
        if upscaled_files:
            session["last_file_path"] = upscaled_files[0]
        up_tag = f" · **{vid_upscale.upper()} upscaled**" if upscaled_files else ""
        id_tag = f" · media `{media_ids[0]}`" if media_ids else ""
        reply = self._format_media_reply(
            f"Generated with **{model_name}** (profile `{self.profile}`{up_tag}{id_tag}):",
            final_files,
            out,
            notes=notes,
        )
        update(session_id, "agent_message_chunk", reply)
        self._record_messages(session_id, session, prompt_text, reply)
        return "end_turn"


def main(profile_arg: str | None = None) -> None:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGINT, lambda *_: sys.exit(0))
    agent = GoogleFlowAgent(profile_arg=profile_arg)
    for line in sys.stdin:
        request_id = None
        try:
            message = json.loads(line)
            request_id = message.get("id")
            method = message["method"]
            params = message.get("params") or {}
            if method == "session/prompt" and "id" in message:
                agent.start_prompt(request_id, params)
                continue
            result = agent.dispatch(method, params)
            if "id" in message:
                send(id=request_id, result=result)
        except RpcError as err:
            if request_id is not None:
                send(id=request_id, error={"code": err.code, "message": str(err)})
        except Exception as exc:
            if request_id is not None:
                send(id=request_id, error={"code": -32603, "message": f"Internal error: {exc}"})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Google Flow ACP bridge for T3 Code")
    parser.add_argument("--profile", default=None, help="gflow-cli profile name")
    parsed_args = parser.parse_args()
    main(profile_arg=parsed_args.profile)
