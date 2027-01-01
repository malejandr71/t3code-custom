"""Upper-Layer Social Media Operations Suite (Calendar, Analytics/Shadowban Check & Radar).

Designed as a vertical operations shell on top of Moltskin's anti-detect browser kernel
and `memory_governor` time-sliced memory pool, with domain-extensible task tables ready
for E-Commerce (`domain='ecommerce'`) and Data Scraping (`domain='scraper'`).
"""

from __future__ import annotations

import base64
import hashlib
import mimetypes
import os
from pathlib import Path
import re
import shutil
import time
from typing import Any
import uuid

from .. import cdp, config



# ---------------------------------------------------------------------------

ALLOWED_MEDIA_EXTS: dict[str, str] = {
    ".mp4": "video",
    ".mov": "video",
    ".webm": "video",
    ".m4v": "video",
    ".jpg": "image",
    ".jpeg": "image",
    ".png": "image",
    ".webp": "image",
    ".gif": "image",
}
_SAFE_ASSET_RE = re.compile(r"^med_[a-f0-9]{12}_[A-Za-z0-9._-]+$")
_MAX_MEDIA_BYTES = 512 * 1024 * 1024  # 512 MB per local video/image


def media_dir() -> Path:
    d = config.DATA_DIR / "social_assets"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _sanitize_media_filename(name: str) -> tuple[str, str]:
    raw_base = Path(name or "asset").name
    ext = Path(raw_base).suffix.lower()
    if ext not in ALLOWED_MEDIA_EXTS:
        raise ValueError(f"不支持的社媒素材格式 '{ext or '无后缀'}'（支持 mp4/mov/webm/jpg/png/webp/gif）")
    stem = re.sub(r"[^A-Za-z0-9_-]+", "_", Path(raw_base).stem).strip("_")[:48] or "media"
    return f"{stem}{ext}", ALLOWED_MEDIA_EXTS[ext]


def _asset_info_from_stored(stored_path: Path, display_name: str | None = None) -> dict[str, Any]:
    ext = stored_path.suffix.lower()
    kind = ALLOWED_MEDIA_EXTS.get(ext, "image")
    mime = mimetypes.guess_type(stored_path.name)[0] or ("video/mp4" if kind == "video" else "image/png")
    fname = display_name or stored_path.name.split("_", 2)[-1]
    return {
        "id": stored_path.name,
        "filename": fname,
        "kind": kind,
        "mime": mime,
        "size_bytes": stored_path.stat().st_size,
        "url": f"/api/v1/social-ops/media/{stored_path.name}",
    }


def save_media_bytes(filename: str, content: bytes) -> dict[str, Any]:
    if not content:
        raise ValueError("上传的素材文件为空")
    if len(content) > _MAX_MEDIA_BYTES:
        raise ValueError("单个素材文件不能超过 512MB")
    safe_tail, _ = _sanitize_media_filename(filename)
    digest = hashlib.sha256(content).hexdigest()[:12]
    stored_name = f"med_{digest}_{safe_tail}"
    dest = media_dir() / stored_name
    if not dest.exists():
        tmp = dest.parent / f".{stored_name}.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}"
        try:
            tmp.write_bytes(content)
            os.replace(tmp, dest)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
    return _asset_info_from_stored(dest, display_name=Path(filename).name)


def ingest_local_media_file(file_path: str) -> dict[str, Any]:
    """Copy a local video/image (e.g. rendered by Claude Code or Codex) into Moltskin's media vault."""
    src = Path(str(file_path or "").strip()).expanduser().resolve()
    if not src.is_file():
        raise ValueError(f"本地素材文件不存在：{file_path}")
    size = src.stat().st_size
    if size <= 0:
        raise ValueError(f"本地素材文件为空：{file_path}")
    if size > _MAX_MEDIA_BYTES:
        raise ValueError("单个素材文件不能超过 512MB")
    safe_tail, _ = _sanitize_media_filename(src.name)
    h = hashlib.sha256()
    with src.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    digest = h.hexdigest()[:12]
    stored_name = f"med_{digest}_{safe_tail}"
    dest = media_dir() / stored_name
    if not dest.exists():
        tmp = dest.parent / f".{stored_name}.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}"
        try:
            shutil.copy2(src, tmp)
            os.replace(tmp, dest)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
    return _asset_info_from_stored(dest, display_name=src.name)


def get_media_file_path(asset_id: str) -> tuple[Path, str]:
    clean = (asset_id or "").strip()
    if not _SAFE_ASSET_RE.match(clean):
        raise KeyError("素材 ID 无效")
    target = (media_dir() / clean).resolve()
    if target.parent != media_dir().resolve() or not target.is_file():
        raise KeyError("素材文件不存在")
    mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
    return target, mime


_SAFE_EVIDENCE_RE = re.compile(r"^ev_[A-Za-z0-9_-]+\.(png|jpg|jpeg)$")


def evidence_dir() -> Path:
    d = config.DATA_DIR / "social_evidence"
    d.mkdir(parents=True, exist_ok=True)
    return d


def get_evidence_file_path(filename: str) -> tuple[Path, str]:
    clean = (filename or "").strip()
    if not _SAFE_EVIDENCE_RE.match(clean):
        raise KeyError("现场截图 ID 无效")
    target = (evidence_dir() / clean).resolve()
    if target.parent != evidence_dir().resolve() or not target.is_file():
        raise KeyError("现场截图文件不存在")
    mime = mimetypes.guess_type(target.name)[0] or "image/png"
    return target, mime


def _capture_task_evidence_screenshot(profile_dir: Path, task_id: str) -> str:
    """Best-effort live CDP screenshot right after post execution so operators can verify what went out."""
    try:
        shot = cdp.screenshot(profile_dir, timeout=5.0)
        b64 = str((shot or {}).get("data_base64") or "")
        if not b64:
            return ""
        raw = base64.b64decode(b64)
        if not raw:
            return ""
        safe_tid = re.sub(r"[^A-Za-z0-9_-]+", "_", str(task_id or "task"))[:40]
        fname = f"ev_{safe_tid}_{int(time.time())}.png"
        (evidence_dir() / fname).write_bytes(raw)
        return fname
    except Exception:  # noqa: BLE001
        return ""


def resolve_media_local_paths(media_urls: list[str]) -> list[str]:
    """Resolve stored `/api/v1/social-ops/media/...` URLs (or local paths) back to real files for CDP upload."""
    resolved: list[str] = []
    prefix = "/api/v1/social-ops/media/"
    for item in media_urls or []:
        raw = str(item or "").strip()
        if not raw:
            continue
        if raw.startswith(prefix):
            asset_id = raw[len(prefix) :].split("?", 1)[0]
            try:
                p, _ = get_media_file_path(asset_id)
                resolved.append(str(p))
            except KeyError:
                continue
        elif not raw.startswith(("http://", "https://")):
            cand = Path(raw).expanduser()
            if cand.is_file():
                resolved.append(str(cand.resolve()))
    return resolved


def _normalize_media_urls_input(payload: dict[str, Any]) -> list[str]:
    urls: list[str] = []
    raw_urls = payload.get("media_urls")
    if isinstance(raw_urls, list):
        for u in raw_urls:
            s = str(u or "").strip()
            if not s:
                continue
            if s.startswith(("/api/v1/social-ops/media/", "http://", "https://")):
                urls.append(s)
            else:
                staged = ingest_local_media_file(s)
                urls.append(staged["url"])
    raw_paths = payload.get("media_paths")
    if isinstance(raw_paths, list):
        for fp in raw_paths:
            s = str(fp or "").strip()
            if not s:
                continue
            staged = ingest_local_media_file(s)
            if staged["url"] not in urls:
                urls.append(staged["url"])
    return urls


def _describe_media_url(u: str) -> dict[str, str]:
    clean = str(u or "").split("?", 1)[0]
    fname = clean.rsplit("/", 1)[-1]
    if fname.startswith("med_") and fname.count("_") >= 2:
        fname = fname.split("_", 2)[2]
    ext = Path(fname).suffix.lower()
    kind = ALLOWED_MEDIA_EXTS.get(ext, "video" if ext in {".mp4", ".mov", ".webm"} else "image")
    return {"url": u, "filename": fname, "kind": kind}


def _classify_attention_kind(status: str, summary: str) -> str:
    st = (status or "").strip()
    msg = (summary or "").strip()
    if st in ("failed", "pending_approval") and re.search(r"(验证码|人机|captcha)", msg, re.I):
        return "captcha_waiting"
    if st == "failed" and re.search(r"(登录态|重新登录|login)", msg, re.I):
        return "login_expired"
    if st == "pending_approval":
        return "draft_waiting"
    if st == "cancelled" and (msg.startswith("[自动熔断]") or msg.startswith("[紧急暂停]")):
        return "circuit_paused"
    if st == "failed":
        return "failed"
    return ""

