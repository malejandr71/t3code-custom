"""Director tools for the Google Flow MCP server: account-based vision QA, last-frame
extraction and local 1080p upscale. Vision runs through Gemini Web using the signed-in
agx accounts (no API key) via ~/.local/opt/gflow-vision/gemini_vision.py.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

VISION_DIR = Path.home() / ".local/opt/gflow-vision"
VISION_PY = VISION_DIR / ".venv/bin/python"
VISION_SCRIPT = VISION_DIR / "gemini_vision.py"

TOOLS: list[dict[str, Any]] = [
    {
        "name": "flow_review_clip",
        "description": (
            "Automatic QA for a generated clip: ffmpeg technical checks (resolution, black frames, frozen "
            "frames, silence) plus a Gemini review that WATCHES the video with audio using the signed-in Google "
            "account (no API key). Compares against the expected shot description and optional character "
            "reference images. Returns compact JSON: pass, score, issues[{t,severity,what}], fix_prompt."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {"type": "string", "description": "Absolute path to the clip (.mp4)."},
                "expected": {"type": "string", "description": "What the shot must show (beats, characters, style, sound)."},
                "refs": {"type": "array", "items": {"type": "string"}, "description": "Optional character/style reference images (max 3)."},
                "min_score": {"type": "integer", "description": "Pass threshold 0-100 (default 85)."},
                "slot": {"type": "string", "description": "Gemini account slot or 'auto' (default)."},
            },
            "required": ["video_path", "expected"],
        },
    },
    {
        "name": "flow_vision_ask",
        "description": "Ask Gemini (signed-in account, no API key) any question about local images and/or a video. Returns its text answer.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "files": {"type": "array", "items": {"type": "string"}, "description": "Absolute paths of images/videos (max 4)."},
                "question": {"type": "string"},
                "slot": {"type": "string", "description": "Account slot or 'auto'."},
            },
            "required": ["files", "question"],
        },
    },
    {
        "name": "flow_last_frame",
        "description": "Extract the last frame (or the frame at at_sec) of a local video as a full-resolution PNG, ready to use as initial_frame to continue the shot.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "video_path": {"type": "string"},
                "at_sec": {"type": "number", "description": "Optional timestamp; default = last frame."},
                "out_file": {"type": "string", "description": "Optional output .png path."},
            },
            "required": ["video_path"],
        },
    },
    {
        "name": "flow_upscale_local",
        "description": "Credit-free local upscale of a video to 1920x1080 (lanczos + light sharpen, high-quality x264, audio kept). Use when Flow 1080p upscale is unavailable.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "input_path": {"type": "string"},
                "output_path": {"type": "string"},
            },
            "required": ["input_path", "output_path"],
        },
    },
]

NAMES = {t["name"] for t in TOOLS}


def _run(cmd: list[str], timeout: int = 600) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def _probe(path: str) -> dict[str, Any]:
    p = _run(["ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", path], 30)
    try:
        meta = json.loads(p.stdout or "{}")
    except json.JSONDecodeError:
        meta = {}
    v = next((s for s in meta.get("streams", []) if s.get("codec_type") == "video"), {})
    a = next((s for s in meta.get("streams", []) if s.get("codec_type") == "audio"), None)
    return {
        "duration": round(float((meta.get("format") or {}).get("duration") or 0), 3),
        "width": v.get("width"),
        "height": v.get("height"),
        "has_audio": a is not None,
    }


def _tech_checks(path: str) -> dict[str, Any]:
    info = _probe(path)
    filt = _run([
        "ffmpeg", "-hide_banner", "-nostats", "-i", path,
        "-vf", "blackdetect=d=0.4:pix_th=0.08,freezedetect=n=0.003:d=1.5",
        "-af", "silencedetect=n=-45dB:d=2", "-f", "null", "-",
    ], 300).stderr
    issues = []
    for m in re.finditer(r"black_start:([\d.]+) black_end:([\d.]+)", filt):
        issues.append({"t": float(m[1]), "severity": "high", "what": f"black frames {m[1]}-{m[2]}s"})
    for m in re.finditer(r"freeze_start: ([\d.]+)", filt):
        issues.append({"t": float(m[1]), "severity": "medium", "what": f"frozen picture from {m[1]}s"})
    for m in re.finditer(r"silence_start: ([\d.]+)", filt):
        issues.append({"t": float(m[1]), "severity": "low", "what": f"silence from {m[1]}s"})
    if not info["has_audio"]:
        issues.append({"t": 0, "severity": "medium", "what": "no audio track"})
    return {"info": info, "issues": issues}


def _vision(files: list[str], prompt: str, slot: str = "auto", timeout: int = 360) -> dict[str, Any]:
    if not VISION_PY.exists():
        return {"ok": False, "error": f"vision env missing: {VISION_PY}"}
    cmd = [str(VISION_PY), "-I", str(VISION_SCRIPT), "--json", "--slot", slot or "auto", "--timeout", str(timeout - 30), "--prompt", prompt]
    for f in files:
        cmd += ["--file", f]
    p = _run(cmd, timeout + 120)
    try:
        return json.loads(p.stdout.strip().splitlines()[-1])
    except Exception:  # noqa: BLE001
        return {"ok": False, "error": (p.stderr or p.stdout or "no output")[-600:]}


def _proxy(path: str, tmp: str) -> str:
    """Small review copy (keeps upload fast and quota low)."""
    out = os.path.join(tmp, "review.mp4")
    _run(["ffmpeg", "-v", "error", "-y", "-i", path, "-vf", "scale=854:-2,fps=12", "-c:v", "libx264",
          "-crf", "28", "-preset", "veryfast", "-c:a", "aac", "-b:a", "64k", out], 300)
    return out if os.path.exists(out) else path


def _extract_json(text: str) -> dict[str, Any] | None:
    m = re.search(r"\{.*\}", text or "", re.S)
    if not m:
        return None
    try:
        return json.loads(m.group(0))
    except json.JSONDecodeError:
        return None


REVIEW_PROMPT = """You are a strict QA reviewer for an anime film. Watch the WHOLE attached video with audio.
Any extra attached images are the official character/style reference sheets: the video must match them.
EXPECTED SHOT:
{expected}

Check: every expected beat happens; character identity/costume matches references; anatomy (faces, hands,
limbs), morphing, flicker, sudden jumps, unwanted text/watermarks; style consistency; audio matches the
scene (no unrelated speech, no glitches).
Reply with ONLY one JSON object, no prose:
{{"score": 0-100, "beats_ok": true|false,
 "issues": [{{"t": seconds, "severity": "high|medium|low", "what": "short description"}}],
 "fix_prompt": "a complete improved generation prompt that fixes every high/medium issue"}}"""


def handle(name: str, args: dict[str, Any]) -> dict[str, Any]:
    if not shutil.which("ffmpeg"):
        return {"ok": False, "error": "ffmpeg not found"}

    if name == "flow_last_frame":
        vp = os.path.expanduser(str(args.get("video_path") or ""))
        if not os.path.isfile(vp):
            return {"ok": False, "error": f"not found: {vp}"}
        out = os.path.expanduser(str(args.get("out_file") or "")) or str(Path(vp).with_suffix("")) + "_last.png"
        if args.get("at_sec") is not None:
            cmd = ["ffmpeg", "-v", "error", "-y", "-ss", str(args["at_sec"]), "-i", vp, "-frames:v", "1", out]
        else:
            cmd = ["ffmpeg", "-v", "error", "-y", "-sseof", "-0.25", "-i", vp, "-update", "1", "-q:v", "1", out]
        p = _run(cmd, 60)
        if not os.path.isfile(out):
            return {"ok": False, "error": p.stderr[-500:]}
        return {"ok": True, "frame": out, **{k: v for k, v in _probe(vp).items() if k in ("width", "height")}}

    if name == "flow_upscale_local":
        src = os.path.expanduser(str(args.get("input_path") or ""))
        dst = os.path.expanduser(str(args.get("output_path") or ""))
        if not os.path.isfile(src):
            return {"ok": False, "error": f"not found: {src}"}
        Path(dst).parent.mkdir(parents=True, exist_ok=True)
        p = _run(["ffmpeg", "-v", "error", "-y", "-i", src,
                  "-vf", "scale=1920:1080:flags=lanczos:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,unsharp=5:5:0.6,setsar=1",
                  "-c:v", "libx264", "-preset", "slow", "-crf", "16", "-pix_fmt", "yuv420p",
                  "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", dst], 1800)
        if p.returncode != 0:
            return {"ok": False, "error": p.stderr[-800:]}
        return {"ok": True, "output_path": dst, **_probe(dst)}

    if name == "flow_vision_ask":
        files = [os.path.expanduser(str(f)) for f in (args.get("files") or [])][:4]
        missing = [f for f in files if not os.path.isfile(f)]
        if missing:
            return {"ok": False, "error": f"not found: {missing}"}
        with tempfile.TemporaryDirectory() as tmp:
            files = [_proxy(f, tmp) if f.lower().endswith((".mp4", ".mov", ".webm", ".mkv")) else f for f in files]
            r = _vision(files, str(args.get("question") or "Describe this."), str(args.get("slot") or "auto"))
        return {"ok": bool(r.get("ok")), "answer": r.get("text"), "slot": r.get("slot"), "error": r.get("error")}

    if name == "flow_review_clip":
        vp = os.path.expanduser(str(args.get("video_path") or ""))
        if not os.path.isfile(vp):
            return {"ok": False, "error": f"not found: {vp}"}
        tech = _tech_checks(vp)
        refs = [os.path.expanduser(str(r)) for r in (args.get("refs") or [])][:3]
        refs = [r for r in refs if os.path.isfile(r)]
        with tempfile.TemporaryDirectory() as tmp:
            r = _vision([_proxy(vp, tmp), *refs], REVIEW_PROMPT.format(expected=str(args.get("expected") or "")),
                        str(args.get("slot") or "auto"))
        review = _extract_json(r.get("text") or "") if r.get("ok") else None
        min_score = int(args.get("min_score") or 85)
        issues = tech["issues"] + list((review or {}).get("issues") or [])
        score = int((review or {}).get("score") or 0)
        high = any(str(i.get("severity")) == "high" for i in issues)
        result = {
            "ok": True,
            "pass": bool(review) and score >= min_score and not high and bool(review.get("beats_ok", True)),
            "score": score,
            "video": tech["info"],
            "issues": issues,
            "fix_prompt": (review or {}).get("fix_prompt"),
            "vision_slot": r.get("slot"),
        }
        if not review:
            result["vision_error"] = r.get("error") or "reviewer did not return JSON"
            result["raw"] = (r.get("text") or "")[:1500]
        return result

    return {"ok": False, "error": f"unknown director tool {name}"}
