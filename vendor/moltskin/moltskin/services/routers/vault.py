"""Secret vault credential management routes."""

from __future__ import annotations

from typing import Any, Iterable

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile

from ..core import db, security, vault as secret_vault

router = APIRouter()


def _vault_access_context(
    request: Request,
) -> tuple[Any, frozenset[str] | None, frozenset[str], bool]:
    auth = getattr(request.state, "auth", None)
    allowed_ids = security.allowed_profile_ids_for_auth(auth)
    agent_hdr = request.headers.get("x-moltskin-agent", "").strip()
    is_ext_ai = security.is_external_ai_caller(auth, agent_hdr)
    blocked_ids = security.blocked_ai_profile_ids() if is_ext_ai else frozenset()
    hide_totp = bool(agent_hdr and bool(db.get_setting("ai_block_external_secret_routes", True)))
    return auth, allowed_ids, blocked_ids, hide_totp


def _check_blocked_ai_profiles(blocked_ids: frozenset[str], profile_ids: Iterable[str]) -> None:
    if not blocked_ids:
        return
    for raw_pid in profile_ids:
        pid = str(raw_pid or "").strip()
        if pid and pid in blocked_ids:
            raise HTTPException(
                403,
                detail={
                    "code": "AI_PROFILE_LOCKED",
                    "message": f"环境 {pid} 已在「设置 → 安全与访问控制」中锁定禁止外部 AI 访问",
                },
            )


def _enforce_vault_item_access(
    request: Request,
    item_id: str,
    *,
    extra_profile_ids: Iterable[str] = (),
) -> str:
    auth, allowed_ids, blocked_ids, _ = _vault_access_context(request)
    try:
        bound_pid = secret_vault.get_item_profile_id(item_id)
    except KeyError as exc:
        raise HTTPException(404, detail={"code": "NOT_FOUND", "message": str(exc)}) from exc
    security.require_bound_profile_acl(allowed_ids, bound_pid, allow_unbound=False)
    extras = [str(p or "").strip() for p in extra_profile_ids if str(p or "").strip()]
    if extras:
        ok_acl, acl_code, acl_msg = security.check_profile_acl(auth, extras)
        if not ok_acl:
            raise HTTPException(403, detail={"code": acl_code or "PROFILE_ACL_DENIED", "message": acl_msg})
    _check_blocked_ai_profiles(blocked_ids, [bound_pid, *extras])
    return bound_pid


@router.get("/api/v1/vault")
def list_vault_items(request: Request, q: str = "", profile_id: str = "", platform: str = ""):
    auth, allowed_ids, blocked_ids, hide_totp = _vault_access_context(request)
    pid = (profile_id or "").strip()
    if pid:
        ok_acl, acl_code, acl_msg = security.check_profile_acl(auth, [pid])
        if not ok_acl:
            raise HTTPException(403, detail={"code": acl_code or "PROFILE_ACL_DENIED", "message": acl_msg})
        _check_blocked_ai_profiles(blocked_ids, [pid])
    return {
        "data": secret_vault.list_items(
            q=q,
            profile_id=pid,
            platform=platform,
            allowed_profile_ids=allowed_ids,
            blocked_profile_ids=blocked_ids,
            include_totp=not hide_totp,
        )
    }


@router.post("/api/v1/vault", status_code=201)
def create_vault_item(request: Request, payload: dict[str, Any]):
    _, _, blocked_ids, _ = _vault_access_context(request)
    pid = str(payload.get("profile_id") or "").strip()
    security.enforce_plugin_profile_acl(request, profile_ids=[pid], require_nonempty_profiles=True)
    _check_blocked_ai_profiles(blocked_ids, [pid])
    try:
        item = secret_vault.create_item(
            title=str(payload.get("title") or ""),
            platform=str(payload.get("platform") or ""),
            site_url=str(payload.get("site_url") or ""),
            username=str(payload.get("username") or ""),
            password=str(payload.get("password") or ""),
            totp_secret=str(payload.get("totp_secret") or ""),
            profile_id=pid,
            notes=str(payload.get("notes") or ""),
        )
    except ValueError as exc:
        raise HTTPException(422, detail={"code": "INVALID_VAULT_ITEM", "message": str(exc)}) from exc
    return {"data": item}


@router.patch("/api/v1/vault/{item_id}")
def update_vault_item(request: Request, item_id: str, payload: dict[str, Any]):
    _, _, blocked_ids, _ = _vault_access_context(request)
    _enforce_vault_item_access(request, item_id)
    if "profile_id" in payload:
        new_pid = str(payload.get("profile_id") or "").strip()
        security.enforce_plugin_profile_acl(request, profile_ids=[new_pid], require_nonempty_profiles=True)
        _check_blocked_ai_profiles(blocked_ids, [new_pid])
    try:
        item = secret_vault.update_item(item_id, payload)
    except KeyError as exc:
        raise HTTPException(404, detail={"code": "NOT_FOUND", "message": str(exc)}) from exc
    except ValueError as exc:
        raise HTTPException(422, detail={"code": "INVALID_VAULT_ITEM", "message": str(exc)}) from exc
    return {"data": item}


@router.delete("/api/v1/vault/{item_id}")
def delete_vault_item(request: Request, item_id: str):
    _enforce_vault_item_access(request, item_id)
    try:
        secret_vault.delete_item(item_id)
    except KeyError as exc:
        raise HTTPException(404, detail={"code": "NOT_FOUND", "message": str(exc)}) from exc
    return {"data": {"deleted": item_id}}


@router.post("/api/v1/vault/{item_id}/reveal")
def reveal_vault_item(request: Request, item_id: str):
    _enforce_vault_item_access(request, item_id)
    try:
        return {"data": secret_vault.reveal_secret(item_id)}
    except KeyError as exc:
        raise HTTPException(404, detail={"code": "NOT_FOUND", "message": str(exc)}) from exc


@router.post("/api/v1/vault/{item_id}/autofill")
def autofill_vault_item(request: Request, item_id: str, payload: dict[str, Any] | None = None):
    body = payload or {}
    target_pid = str(body.get("profile_id") or "").strip()
    _enforce_vault_item_access(request, item_id, extra_profile_ids=[target_pid])
    try:
        res = secret_vault.autofill_item(
            item_id,
            profile_id=target_pid,
            submit=bool(body.get("submit", False)),
        )
    except KeyError as exc:
        raise HTTPException(404, detail={"code": "NOT_FOUND", "message": str(exc)}) from exc
    except ValueError as exc:
        raise HTTPException(422, detail={"code": "VAULT_AUTOFILL_ERROR", "message": str(exc)}) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, detail={"code": "VAULT_AUTOFILL_FAILED", "message": str(exc)}) from exc
    return {"data": res}


@router.post("/api/v1/vault/import-from-profiles")
def import_vault_from_profiles(request: Request):
    security.enforce_plugin_profile_acl(request, require_unscoped=True)
    return {"data": secret_vault.import_from_profiles()}


@router.post("/api/v1/vault/import-csv")
def import_vault_from_csv(
    request: Request,
    file: UploadFile = File(...),
    profile_id: str = Form(""),
    dry_run: bool = Form(False),
    match_revision: str = Form(""),
):
    pid = (profile_id or "").strip()
    auth, allowed_ids, blocked_ids, _ = _vault_access_context(request)
    if pid and auth is not None:
        ok_acl, acl_code, acl_msg = security.check_profile_acl(auth, [pid])
        if not ok_acl:
            raise HTTPException(403, detail={"code": acl_code or "PROFILE_ACL_DENIED", "message": acl_msg})
    _check_blocked_ai_profiles(blocked_ids, [pid])
    raw = file.file.read(5 * 1024 * 1024 + 1)
    try:
        res = secret_vault.import_password_csv(
            raw,
            profile_id=pid,
            dry_run=bool(dry_run),
            match_revision=match_revision,
            allowed_profile_ids=allowed_ids,
        )
    except ValueError as exc:
        raise HTTPException(422, detail={"code": "INVALID_PASSWORD_CSV", "message": str(exc)}) from exc
    return {"data": res}


@router.get("/api/v1/vault/generate-password")
def generate_vault_password(length: int = 18):
    return {"data": {"password": secret_vault.generate_password(length)}}
