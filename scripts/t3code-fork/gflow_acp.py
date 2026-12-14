#!/usr/bin/env python3
"""ACP bridge for Google Flow (Nano Banana 3, Gemini Omni 1.2 Flash, Veo 3.1) in T3 Code.

Wraps `gflow` (ffroliva/gflow-cli) as a standard Agent Client Protocol (ACP) stdio
provider so Google Flow appears as a first-class multi-account provider in T3 Code
with one-click browser sign-in, model selection, aspect/duration/resolution controls,
and inline image/video rendering.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any

AUTH_METHOD_CHROME = "google-flow-browser-signin"
AUTH_METHOD_AUTO = "google-flow-browser-auto"

MODELS: list[tuple[str, str, str, str]] = [
    # (acp_model_id, display_name, kind, gflow_alias)
    ("gemini-omni-1.2-flash", "Gemini Omni 1.2 Flash", "video", "omni-1.2-flash"),
    ("nano-banana-3", "Nano Banana 3", "image", "nano3"),
    ("nano-banana-2.1", "Nano Banana 2.1", "image", "nano2.1"),
    ("veo-3.1-lite", "Veo 3.1 Lite", "video", "veo-lite"),
    ("imagen-4", "Imagen 4", "image", "imagen4"),
]

MODEL_BY_ID: dict[str, tuple[str, str, str]] = {
    mid: (name, kind, alias) for mid, name, kind, alias in MODELS
}

IMAGE_ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "3:2", "2:3", "4:5", "5:4"]
VIDEO_ASPECTS = ["16:9", "9:16"]
OMNI_DURATIONS = ["5", "8", "10", "12", "15"]
VEO_DURATIONS = ["4", "6", "8"]
OMNI_RESOLUTIONS = ["720p", "360p"]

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


def gflow_env() -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("GFLOW_CLI_TELEMETRY", "0")
    local_bin = str(Path.home() / ".local" / "bin")
    if local_bin not in env.get("PATH", "").split(os.pathsep):
        env["PATH"] = f"{local_bin}{os.pathsep}{env.get('PATH', '')}"
    return env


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


def list_profiles(gflow_bin: str) -> list[dict[str, Any]]:
    try:
        proc = subprocess.run(
            [gflow_bin, "auth", "list", "--json"],
            capture_output=True,
            text=True,
            timeout=15,
            env=gflow_env(),
        )
        if proc.returncode == 0 and proc.stdout.strip():
            parsed = json.loads(proc.stdout)
            if isinstance(parsed, list):
                return [item for item in parsed if isinstance(item, dict)]
    except Exception:
        pass
    return []


def profile_has_saved_session(gflow_bin: str, profile: str) -> tuple[bool, str | None]:
    for item in list_profiles(gflow_bin):
        name = str(item.get("name") or item.get("profile") or "").strip()
        if name == profile:
            email = item.get("email") or item.get("account")
            logged_in = item.get("logged_in")
            if logged_in is False:
                return False, str(email) if email else None
            return True, str(email) if email else None
    return False, None


def extract_prompt_and_media(prompt_blocks: Any) -> tuple[str, list[str], str | None, str | None]:
    """Parse ACP prompt blocks into clean text + reference / start / end image paths."""
    texts: list[str] = []
    refs: list[str] = []
    initial_frame: str | None = None
    end_frame: str | None = None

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
                    if os.path.isfile(p) and p.lower().endswith((".png", ".jpg", ".jpeg", ".webp")):
                        refs.append(p)

    full_text = "\n".join(texts).strip()

    # Extract explicit directives: start:/path.png, end:/path.png, ref:/path.png
    def _pull_directive(pattern: str, text: str) -> tuple[list[str], str]:
        found: list[str] = []

        def repl(m: re.Match[str]) -> str:
            candidate = m.group(1).strip().strip("\"'")
            if os.path.isfile(candidate):
                found.append(candidate)
                return ""
            return m.group(0)

        cleaned = re.sub(pattern, repl, text)
        return found, cleaned

    starts, full_text = _pull_directive(r"(?:^|\s)start:([^\s\"']+\.(?:png|jpe?g|webp))", full_text)
    ends, full_text = _pull_directive(r"(?:^|\s)end:([^\s\"']+\.(?:png|jpe?g|webp))", full_text)
    inline_refs, full_text = _pull_directive(r"(?:^|\s)ref:([^\s\"']+\.(?:png|jpe?g|webp))", full_text)
    if starts:
        initial_frame = starts[0]
    if ends:
        end_frame = ends[0]
    refs.extend(inline_refs)

    # Deduplicate refs while keeping order
    seen: set[str] = set()
    unique_refs: list[str] = []
    for r in refs:
        if r not in seen:
            seen.add(r)
            unique_refs.append(r)

    return full_text.strip(), unique_refs, initial_frame, end_frame


def parse_gflow_json(stdout: str) -> Any:
    text = stdout.strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        # Sometimes gflow prints preamble lines before JSON; parse last JSON block.
        for marker in ("{", "["):
            idx = text.find(marker)
            if idx != -1:
                try:
                    return json.loads(text[idx:])
                except json.JSONDecodeError:
                    pass
    return None


def collect_paths_from_payload(payload: Any) -> list[str]:
    paths: list[str] = []

    def walk(obj: Any) -> None:
        if isinstance(obj, str):
            if (obj.startswith("/") or obj.startswith("~")) and os.path.isfile(os.path.expanduser(obj)):
                p = os.path.expanduser(obj)
                if p not in paths:
                    paths.append(p)
        elif isinstance(obj, dict):
            for k, v in obj.items():
                if k in ("path", "file", "file_path", "output_path", "local_path", "out_file", "files", "paths", "outputs", "items", "results", "media"):
                    walk(v)
                elif isinstance(v, (dict, list)):
                    walk(v)
        elif isinstance(obj, list):
            for item in obj:
                walk(item)

    walk(payload)
    return paths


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
                f"{self.label}{acct_hint} is not signed in to Google Flow yet. Click Sign in in T3 Code to open Chrome and connect this account.",
            )
        return gflow_bin

    def config_options(
        self,
        model: str,
        aspect: str,
        duration: str,
        resolution: str,
    ) -> list[dict[str, Any]]:
        if model not in MODEL_BY_ID:
            model = "gemini-omni-1.2-flash"
        _, kind, _ = MODEL_BY_ID[model]

        options: list[dict[str, Any]] = [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": model,
                "options": [{"value": mid, "name": name} for mid, name, _, _ in MODELS],
            }
        ]

        allowed_aspects = VIDEO_ASPECTS if kind == "video" else IMAGE_ASPECTS
        if aspect not in allowed_aspects:
            aspect = "16:9"
        options.append(
            {
                "id": "aspect",
                "name": "Aspect Ratio",
                "category": "other",
                "type": "select",
                "currentValue": aspect,
                "options": [{"value": a, "name": a} for a in allowed_aspects],
            }
        )

        if kind == "video":
            allowed_durations = OMNI_DURATIONS if model == "gemini-omni-1.2-flash" else VEO_DURATIONS
            if duration not in allowed_durations:
                duration = "8"
            options.append(
                {
                    "id": "duration",
                    "name": "Duration",
                    "category": "other",
                    "type": "select",
                    "currentValue": duration,
                    "options": [{"value": d, "name": f"{d}s"} for d in allowed_durations],
                }
            )
            if model == "gemini-omni-1.2-flash":
                if resolution not in OMNI_RESOLUTIONS:
                    resolution = "720p"
                options.append(
                    {
                        "id": "resolution",
                        "name": "Resolution",
                        "category": "other",
                        "type": "select",
                        "currentValue": resolution,
                        "options": [{"value": r, "name": r} for r in OMNI_RESOLUTIONS],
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
            env=gflow_env(),
        )
        if proc.returncode != 0:
            detail = (proc.stdout or "").strip()[-600:]
            raise RpcError(
                -32000,
                f"Google Flow sign-in failed for {self.label} (exit {proc.returncode}). {detail}",
            )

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
                    "version": "1.0.0",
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
            model = "gemini-omni-1.2-flash"
            aspect = "16:9"
            duration = "8"
            resolution = "720p"
            save_session(
                session_id,
                {
                    "profile": self.profile,
                    "cwd": cwd,
                    "model": model,
                    "aspect": aspect,
                    "duration": duration,
                    "resolution": resolution,
                    "messages": [],
                },
            )
            return {
                "sessionId": session_id,
                "configOptions": self.config_options(model, aspect, duration, resolution),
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
            return {
                "configOptions": self.config_options(
                    str(session.get("model") or "gemini-omni-1.2-flash"),
                    str(session.get("aspect") or "16:9"),
                    str(session.get("duration") or "8"),
                    str(session.get("resolution") or "720p"),
                )
            }

        if method == "session/set_model":
            model = str(params.get("modelId") or params.get("model") or "").strip()
            if model not in MODEL_BY_ID:
                raise RpcError(-32602, f"Unknown Google Flow model: {model}")
            with self.lock:
                if session_id in self.turns:
                    raise RpcError(-32603, "Wait for the current Google Flow generation to finish.")
                session = load_session(session_id)
                session["model"] = model
                save_session(session_id, session)
            return {
                "configOptions": self.config_options(
                    model,
                    str(session.get("aspect") or "16:9"),
                    str(session.get("duration") or "8"),
                    str(session.get("resolution") or "720p"),
                )
            }

        if method == "session/set_config_option":
            config_id = str(params.get("configId") or "")
            value = str(params.get("value") or "").strip()
            with self.lock:
                if session_id in self.turns:
                    raise RpcError(-32603, "Wait for the current Google Flow generation to finish.")
                session = load_session(session_id)
                if config_id == "model":
                    if value not in MODEL_BY_ID:
                        raise RpcError(-32602, f"Unknown Google Flow model: {value}")
                    session["model"] = value
                elif config_id == "aspect":
                    if value not in IMAGE_ASPECTS:
                        raise RpcError(-32602, f"Unsupported aspect ratio: {value}")
                    session["aspect"] = value
                elif config_id == "duration":
                    if value not in set(OMNI_DURATIONS + VEO_DURATIONS):
                        raise RpcError(-32602, f"Unsupported duration: {value}")
                    session["duration"] = value
                elif config_id == "resolution":
                    if value not in OMNI_RESOLUTIONS:
                        raise RpcError(-32602, f"Unsupported resolution: {value}")
                    session["resolution"] = value
                else:
                    raise RpcError(-32602, f"Unsupported config option: {config_id}")
                save_session(session_id, session)
            return {
                "configOptions": self.config_options(
                    str(session.get("model") or "gemini-omni-1.2-flash"),
                    str(session.get("aspect") or "16:9"),
                    str(session.get("duration") or "8"),
                    str(session.get("resolution") or "720p"),
                )
            }

        raise RpcError(-32601, f"Method not found: {method}")

    def start_prompt(self, request_id: Any, params: dict[str, Any]) -> None:
        session_id = str(params.get("sessionId") or "")
        turn = ActiveTurn()
        with self.lock:
            if session_id in self.turns:
                send(id=request_id, error={"code": -32603, "message": "A Google Flow generation is already running in this session."})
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

    def _execute_prompt(self, session_id: str, params: dict[str, Any], turn: ActiveTurn) -> str:
        gflow_bin = self.require_authenticated()
        session = load_session(session_id)
        prompt_text, refs, initial_frame, end_frame = extract_prompt_and_media(params.get("prompt"))
        if not prompt_text:
            raise RpcError(-32602, "Provide a prompt describing the image or video to generate in Google Flow.")

        model_id = str(session.get("model") or "gemini-omni-1.2-flash")
        model_name, kind, gflow_alias = MODEL_BY_ID.get(
            model_id, ("Gemini Omni 1.2 Flash", "video", "omni-1.2-flash")
        )
        aspect = str(session.get("aspect") or "16:9")
        duration = str(session.get("duration") or "8")
        resolution = str(session.get("resolution") or "720p")

        # Built-in utility slash commands
        low = prompt_text.strip().lower()
        if low in ("/credits", "credits"):
            proc = subprocess.run(
                [gflow_bin, "credits", "user", "--profile", self.profile, "--json"],
                capture_output=True,
                text=True,
                timeout=60,
                env=gflow_env(),
            )
            body = (proc.stdout or proc.stderr or "").strip()
            reply = f"**Google Flow Credits (`{self.profile}`)**\n\n```json\n{body}\n```"
            update(session_id, "agent_message_chunk", reply)
            return "end_turn"

        if low in ("/status", "status"):
            proc = subprocess.run(
                [gflow_bin, "auth", "status", "--profile", self.profile],
                capture_output=True,
                text=True,
                timeout=30,
                env=gflow_env(),
            )
            body = (proc.stdout or proc.stderr or "").strip()
            reply = f"**Google Flow Status (`{self.profile}`)** — exit `{proc.returncode}`\n\n```\n{body}\n```"
            update(session_id, "agent_message_chunk", reply)
            return "end_turn"

        # Output directory
        cwd = str(session.get("cwd") or os.getcwd())
        if self.output_dir_override:
            out_dir = Path(os.path.expanduser(self.output_dir_override))
        else:
            out_dir = Path(cwd) / "google-flow-outputs"
        out_dir.mkdir(parents=True, exist_ok=True)

        if kind == "image":
            if aspect not in IMAGE_ASPECTS:
                aspect = "16:9"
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
                "--out",
                str(out_dir),
                "--json",
            ]
            for r in refs[:14]:
                cmd.extend(["--ref", r])
            cmd.append(prompt_text)
        else:
            if aspect not in VIDEO_ASPECTS:
                aspect = "16:9"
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
                "--out-dir",
                str(out_dir),
                "--json",
            ]
            if model_id == "gemini-omni-1.2-flash":
                if duration in OMNI_DURATIONS:
                    cmd.extend(["--duration", duration])
                if resolution in OMNI_RESOLUTIONS:
                    cmd.extend(["--resolution", resolution])
            elif duration in VEO_DURATIONS:
                cmd.extend(["--duration", duration])

            if initial_frame:
                cmd.extend(["--initial-frame", initial_frame])
            if end_frame:
                cmd.extend(["--end-frame", end_frame])
            for r in refs[:7]:
                cmd.extend(["--ref", r])
            cmd.append(prompt_text)

        update(
            session_id,
            "agent_thought_chunk",
            f"Generating with **{model_name}** (`{gflow_alias}`, profile `{self.profile}`, aspect `{aspect}`"
            + (f", {duration}s, {resolution}" if kind == "video" else "")
            + ")...\n",
        )

        before_files = set(out_dir.glob("*"))
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=gflow_env(),
        )
        turn.proc = proc
        stdout, stderr = proc.communicate()

        if turn.cancelled.is_set():
            return "cancelled"

        if proc.returncode != 0:
            err_msg = (stderr or stdout or "").strip()[-1200:]
            if any(tok in err_msg.lower() for tok in ("not logged in", "expired", "unauthenticated", "no profile", "sign in")):
                raise RpcError(-32000, f"{self.label} session expired. Click Sign in in T3 Code.\n{err_msg}")
            raise RpcError(-32603, f"Google Flow generation failed (exit {proc.returncode}):\n{err_msg}")

        payload = parse_gflow_json(stdout)
        files = collect_paths_from_payload(payload)
        # Fallback: detect newly created files in out_dir
        after_files = sorted(set(out_dir.glob("*")) - before_files, key=lambda p: p.stat().st_mtime)
        for p in after_files:
            sp = str(p.resolve())
            if sp not in files and p.is_file():
                files.append(sp)

        lines: list[str] = [
            f"Generated with **{model_name}** (profile `{self.profile}`):",
            "",
        ]
        for fpath in files:
            fname = os.path.basename(fpath)
            lines.append(f"![{fname}]({fpath})")
            lines.append(f"- File: [{fname}]({fpath})")
        if not files:
            lines.append("Generation completed. Raw output:")
            lines.append(f"```json\n{(stdout or '').strip()[:2500]}\n```")

        reply = "\n".join(lines)
        update(session_id, "agent_message_chunk", reply)
        session["messages"] = [
            *session.get("messages", []),
            {"role": "user", "content": prompt_text},
            {"role": "assistant", "content": reply},
        ]
        save_session(session_id, session)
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
                send(id=request_id, error={"code": -32602, "message": f"Invalid Google Flow ACP request: {exc}"})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Google Flow ACP bridge for T3 Code")
    parser.add_argument("--profile", default=None, help="gflow profile name")
    parser.add_argument("--acp", action="store_true", help="ACP compatibility flag")
    args, _ = parser.parse_known_args()
    main(profile_arg=args.profile)
