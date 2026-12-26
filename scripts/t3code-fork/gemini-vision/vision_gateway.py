#!/usr/bin/env python3
"""Local multimodal API gateway backed by the signed-in Gemini Web accounts (no API key).

Speaks three common API dialects on 127.0.0.1 so any client can use it like a normal API:
  * OpenAI    POST /v1/chat/completions   (content parts: text, image_url, input_file/file/video_url)
  * Gemini    POST /v1beta/models/<m>:generateContent  (parts: text, inlineData, fileData)
  * Anthropic POST /v1/messages           (content blocks: text, image, document)
Media can be base64 data, a data: URL, an http(s) URL, or an absolute local file path.
GET /health and GET /v1/models are also provided.
"""
from __future__ import annotations

import asyncio
import base64
import json
import mimetypes
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gemini_vision as gv  # noqa: E402

HOST = os.environ.get("VISION_GW_HOST", "127.0.0.1")
PORT = int(os.environ.get("VISION_GW_PORT", "18190"))
TIMEOUT = int(os.environ.get("VISION_GW_TIMEOUT", "300"))
MODEL_ID = "gemini-web-vision"
MAX_BODY = 200 * 1024 * 1024
_LOCK = threading.Lock()  # gemini_vision uses a per-process cookie path env; serialize calls


class ApiError(Exception):
    def __init__(self, status: int, msg: str):
        super().__init__(msg)
        self.status = status


def _ext(mime: str) -> str:
    return mimetypes.guess_extension(mime or "") or {"video/mp4": ".mp4", "image/jpeg": ".jpg"}.get(mime, ".bin")


class Media:
    def __init__(self) -> None:
        self.dir = Path(tempfile.mkdtemp(prefix="vgw-"))
        self.files: list[str] = []

    def add_bytes(self, data: bytes, mime: str) -> None:
        p = self.dir / f"{uuid.uuid4().hex}{_ext(mime)}"
        p.write_bytes(data)
        self.files.append(str(p))

    def add_ref(self, ref: str, mime: str = "") -> None:
        ref = (ref or "").strip()
        if not ref:
            return
        if ref.startswith("data:"):
            m = re.match(r"data:([^;,]*)(;base64)?,(.*)", ref, re.S)
            if not m:
                raise ApiError(400, "bad data URL")
            raw = base64.b64decode(m.group(3)) if m.group(2) else m.group(3).encode()
            self.add_bytes(raw, m.group(1) or mime)
        elif ref.startswith(("http://", "https://")):
            with urllib.request.urlopen(ref, timeout=60) as r:  # noqa: S310
                self.add_bytes(r.read(MAX_BODY), r.headers.get_content_type() or mime)
        else:
            path = Path(ref.removeprefix("file://")).expanduser()
            if not path.is_file():
                raise ApiError(400, f"file not found: {path}")
            self.files.append(str(path))

    def add_b64(self, data: str, mime: str) -> None:
        self.add_bytes(base64.b64decode(data), mime)

    def cleanup(self) -> None:
        shutil.rmtree(self.dir, ignore_errors=True)


def _ask(prompt: str, media: Media, model: str | None) -> tuple[str, int | None]:
    if not prompt.strip() and not media.files:
        raise ApiError(400, "empty request")
    with _LOCK:
        text, slot, _ = asyncio.run(gv.run("auto", media.files, prompt, model, TIMEOUT))
    return text, slot


def _transcript(turns: list[tuple[str, str]]) -> str:
    """Flatten a multi-turn chat into one prompt for Gemini Web (single-shot)."""
    if len(turns) == 1 and turns[0][0] == "user":
        return turns[0][1]
    out = []
    for role, txt in turns:
        if txt.strip():
            out.append(f"[{role.upper()}]\n{txt.strip()}")
    return "\n\n".join(out) + "\n\n[ASSISTANT]\n"


def _model_arg(name: str | None) -> str | None:
    # Default routing is chosen by Gemini Web; only pass explicit gemini-web model names through.
    if name and name not in (MODEL_ID, "auto") and name.startswith("gemini-") and os.environ.get("VISION_GW_PASS_MODEL"):
        return name
    return None


# ---------------- dialects ----------------

def openai_chat(body: dict) -> dict:
    if body.get("tools") or body.get("tool_choice") not in (None, "none"):
        raise ApiError(400, "Vision Gateway does not support structured tool calls; use a tool-capable gateway.")
    media = Media()
    try:
        turns = []
        for msg in body.get("messages") or []:
            content = msg.get("content")
            parts: list[str] = []
            if isinstance(content, str):
                parts.append(content)
            for part in content if isinstance(content, list) else []:
                t = part.get("type")
                if t in ("text", "input_text"):
                    parts.append(part.get("text", ""))
                elif t in ("image_url", "input_image"):
                    iu = part.get("image_url")
                    media.add_ref(iu.get("url") if isinstance(iu, dict) else (iu or part.get("url", "")))
                elif t in ("video_url", "input_video"):
                    vu = part.get("video_url")
                    media.add_ref(vu.get("url") if isinstance(vu, dict) else (vu or part.get("url", "")))
                elif t in ("file", "input_file"):
                    f = part.get("file") or part
                    if f.get("file_data"):
                        media.add_ref(f["file_data"] if str(f["file_data"]).startswith("data:") else
                                      f"data:{f.get('mime_type', '')};base64,{f['file_data']}")
                    else:
                        media.add_ref(f.get("path") or f.get("url") or f.get("filename", ""))
            turns.append((msg.get("role", "user"), "\n".join(p for p in parts if p)))
        text, slot = _ask(_transcript(turns), media, _model_arg(body.get("model")))
        return {
            "id": f"chatcmpl-{uuid.uuid4().hex[:24]}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": body.get("model") or MODEL_ID,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
            "x_gemini_web_slot": slot,
        }
    finally:
        media.cleanup()


def gemini_generate(body: dict, model: str) -> dict:
    media = Media()
    try:
        turns = []
        si = body.get("systemInstruction") or body.get("system_instruction")
        if si:
            turns.append(("system", "\n".join(p.get("text", "") for p in si.get("parts", []))))
        for c in body.get("contents") or []:
            texts = []
            for p in c.get("parts") or []:
                if "text" in p:
                    texts.append(p["text"])
                inline = p.get("inlineData") or p.get("inline_data")
                if inline:
                    media.add_b64(inline["data"], inline.get("mimeType") or inline.get("mime_type", ""))
                fd = p.get("fileData") or p.get("file_data")
                if fd:
                    media.add_ref(fd.get("fileUri") or fd.get("file_uri", ""), fd.get("mimeType", ""))
            turns.append(("model" if c.get("role") == "model" else "user", "\n".join(texts)))
        text, slot = _ask(_transcript(turns), media, _model_arg(model))
        return {
            "candidates": [{"content": {"role": "model", "parts": [{"text": text}]}, "finishReason": "STOP", "index": 0}],
            "modelVersion": model,
            "usageMetadata": {"promptTokenCount": 0, "candidatesTokenCount": 0, "totalTokenCount": 0},
            "xGeminiWebSlot": slot,
        }
    finally:
        media.cleanup()


def anthropic_messages(body: dict) -> dict:
    media = Media()
    try:
        turns = []
        system = body.get("system")
        if isinstance(system, list):
            system = "\n".join(b.get("text", "") for b in system)
        if system:
            turns.append(("system", system))
        for msg in body.get("messages") or []:
            content = msg.get("content")
            texts = [content] if isinstance(content, str) else []
            for b in content if isinstance(content, list) else []:
                if b.get("type") == "text":
                    texts.append(b.get("text", ""))
                elif b.get("type") in ("image", "document", "video"):
                    src = b.get("source") or {}
                    if src.get("type") == "base64":
                        media.add_b64(src["data"], src.get("media_type", ""))
                    else:
                        media.add_ref(src.get("url") or src.get("path", ""))
            turns.append((msg.get("role", "user"), "\n".join(texts)))
        text, slot = _ask(_transcript(turns), media, _model_arg(body.get("model")))
        return {
            "id": f"msg_{uuid.uuid4().hex[:24]}",
            "type": "message",
            "role": "assistant",
            "model": body.get("model") or MODEL_ID,
            "content": [{"type": "text", "text": text}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 0, "output_tokens": 0},
            "x_gemini_web_slot": slot,
        }
    finally:
        media.cleanup()


class Handler(BaseHTTPRequestHandler):
    server_version = "gemini-web-vision-gateway/1.0"

    def log_message(self, fmt: str, *args) -> None:  # concise access log, no bodies
        sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def _send(self, status: int, obj: dict) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?")[0].rstrip("/")
        if path in ("", "/health"):
            self._send(200, {"ok": True, "model": MODEL_ID, "port": PORT})
        elif path in ("/v1/models", "/v1beta/models"):
            self._send(200, {"object": "list", "data": [{"id": MODEL_ID, "object": "model", "owned_by": "gemini-web"}],
                             "models": [{"name": f"models/{MODEL_ID}", "supportedGenerationMethods": ["generateContent"]}]})
        else:
            self._send(404, {"error": {"message": "not found"}})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?")[0]
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n > MAX_BODY:
                raise ApiError(413, "request too large")
            body = json.loads(self.rfile.read(n) or b"{}")
            if path.rstrip("/").endswith("/chat/completions"):
                if body.get("stream"):
                    raise ApiError(400, "stream=true is not supported; send stream=false")
                self._send(200, openai_chat(body))
            elif path.rstrip("/").endswith("/messages"):
                self._send(200, anthropic_messages(body))
            elif (m := re.search(r"/models/([^/:]+):generateContent$", path)):
                self._send(200, gemini_generate(body, m.group(1)))
            else:
                raise ApiError(404, f"unknown endpoint {path}")
        except ApiError as e:
            self._send(e.status, {"error": {"message": str(e), "code": e.status}})
        except Exception as e:  # noqa: BLE001
            self._send(502, {"error": {"message": f"{type(e).__name__}: {str(e)[:600]}", "code": 502}})


def main() -> None:
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    sys.stderr.write(f"gemini-web vision gateway on http://{HOST}:{PORT}\n")
    srv.serve_forever()


if __name__ == "__main__":
    main()
