"""Native Chrome Translate local gateway & settings router."""

from __future__ import annotations

import asyncio
import json
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from ..core import translator

router = APIRouter()


def _require_native_translate_enabled() -> None:
    if not translator.get_translate_config().get("enabled", True):
        raise HTTPException(
            403,
            detail={"code": "TRANSLATE_DISABLED", "message": "原生整页翻译已关闭，拒绝外发翻译请求"},
        )


@router.get("/translate_a/l")
def get_chrome_translate_language_list(key: str = ""):
    """Serve Chromium's native `TranslateLanguageList` endpoint locally (zero Google calls)."""
    if not translator.verify_translate_token(key):
        raise HTTPException(401, detail={"code": "UNAUTHORIZED", "message": "无效的翻译访问令牌"})
    _require_native_translate_enabled()
    return translator.render_chrome_language_list()


@router.get("/api/v1/native-translate/element.js")
def get_native_translate_element_js(request: Request):
    """Serve Chromium's native Translate Isolated-World `element.js` shim."""
    tr_key = request.headers.get("x-moltskin-translate-key", "") or request.query_params.get("tk", "")
    if tr_key and not translator.verify_translate_token(tr_key):
        raise HTTPException(401, detail={"code": "UNAUTHORIZED", "message": "无效的翻译访问令牌"})
    if not tr_key and getattr(request.state, "auth", None) is None:
        raise HTTPException(401, detail={"code": "UNAUTHORIZED", "message": "无效的翻译访问令牌"})
    _require_native_translate_enabled()
    js_body = translator.render_native_element_js(bound_token=tr_key)
    return Response(
        content=js_body,
        media_type="application/javascript; charset=utf-8",
        headers={
            "Cache-Control": "no-store",
            "Cross-Origin-Resource-Policy": "cross-origin",
        },
    )


@router.options("/api/v1/native-translate/batch")
def options_native_translate_batch():
    """Handle CORS preflight for header-authenticated native Translate batch requests."""
    return Response(
        status_code=204,
        headers={
            "Cache-Control": "no-store",
            "Cross-Origin-Resource-Policy": "cross-origin",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, X-Moltskin-Translate-Key",
            "Access-Control-Max-Age": "600",
        },
    )


@router.post("/api/v1/native-translate/batch")
async def translate_native_batch(request: Request):
    """Batch-translate page text segments for Chromium's native Translate Isolated World.

    Requires `X-Moltskin-Translate-Key` header (never URL query `?tk=`) or authenticated session,
    and routes outbound network requests strictly through the requesting profile's bound proxy.
    """
    _require_native_translate_enabled()
    raw_body = await request.body()
    try:
        payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
    except (UnicodeDecodeError, ValueError) as exc:
        raise HTTPException(422, detail={"code": "INVALID_JSON", "message": "请求体必须是合法 JSON"}) from exc
    if not isinstance(payload, dict):
        raise HTTPException(422, detail={"code": "INVALID_JSON", "message": "请求体必须为对象"})

    tr_key = request.headers.get("x-moltskin-translate-key", "").strip()
    auth_ctx = getattr(request.state, "auth", None)
    token_pid = ""
    if tr_key:
        ok_tok, token_pid = translator.parse_translate_token(tr_key)
        if not ok_tok:
            raise HTTPException(401, detail={"code": "UNAUTHORIZED", "message": "无效的翻译访问令牌"})
    elif auth_ctx is not None:
        token_pid = str(payload.get("profile_id") or "").strip()
    else:
        raise HTTPException(401, detail={"code": "UNAUTHORIZED", "message": "无效的翻译访问令牌"})

    raw_texts = payload.get("texts")
    if not isinstance(raw_texts, list):
        raise HTTPException(422, detail={"code": "INVALID_TEXTS", "message": "texts 必须为字符串数组"})
    texts = [str(item or "") for item in raw_texts[:120]]
    source_lang = str(payload.get("source_lang") or "auto").strip()
    target_lang = str(payload.get("target_lang") or "").strip()
    engine = str(payload.get("engine") or "").strip()
    try:
        strict_px, px_url = (
            await asyncio.to_thread(translator.resolve_profile_proxy_url, token_pid)
            if token_pid
            else (False, None)
        )
        result = await asyncio.to_thread(
            translator.translate_batch,
            texts,
            target_lang=target_lang,
            source_lang=source_lang,
            engine=engine,
            proxy_url=px_url,
            strict_proxy=strict_px,
        )
        origin = request.headers.get("origin", "")
        headers = {"Cross-Origin-Resource-Policy": "cross-origin"}
        if origin:
            headers["Access-Control-Allow-Origin"] = "*"
            headers["Access-Control-Allow-Methods"] = "POST, OPTIONS"
            headers["Access-Control-Allow-Headers"] = "Content-Type, X-Moltskin-Translate-Key"
        return JSONResponse(content={"data": result}, headers=headers)
    except RuntimeError as exc:
        raise HTTPException(502, detail={"code": "TRANSLATE_FAILED", "message": str(exc)}) from exc


@router.get("/api/v1/translate/config")
def get_translate_settings():
    return {"data": translator.get_translate_config()}


@router.put("/api/v1/translate/config")
def put_translate_settings(payload: dict[str, Any]):
    try:
        cfg = translator.update_translate_config(
            enabled=bool(payload["enabled"]) if "enabled" in payload else None,
            engine=str(payload["engine"]) if "engine" in payload and payload["engine"] is not None else None,
            target_lang=(
                str(payload["target_lang"])
                if "target_lang" in payload and payload["target_lang"] is not None
                else None
            ),
            display_mode=(
                str(payload["display_mode"])
                if "display_mode" in payload and payload["display_mode"] is not None
                else None
            ),
        )
        return {"data": cfg}
    except ValueError as exc:
        raise HTTPException(422, detail={"code": "INVALID_TRANSLATE_CONFIG", "message": str(exc)}) from exc


@router.post("/api/v1/translate/test")
def test_translate_engine(payload: dict[str, Any] | None = None):
    body = payload or {}
    sample = str(body.get("text") or "Welcome to Moltskin Browser. Your workspace is ready.").strip()
    target_lang = str(body.get("target_lang") or "").strip()
    engine = str(body.get("engine") or "").strip()
    try:
        res = translator.translate_batch([sample], target_lang=target_lang, source_lang="auto", engine=engine)
        translated = res["translations"][0] if res["translations"] else sample
        return {
            "data": {
                "ok": True,
                "source": sample,
                "translated": translated,
                "engine": res["engine"],
                "target_lang": res.get("target_lang") or target_lang,
            }
        }
    except RuntimeError as exc:
        raise HTTPException(502, detail={"code": "TRANSLATE_TEST_FAILED", "message": str(exc)}) from exc


@router.post("/api/v1/translate/clear-cache")
def clear_translate_cache():
    removed = translator.clear_cache()
    return {"data": {"cleared": removed, "cache_entries": translator.get_cache_count()}}
