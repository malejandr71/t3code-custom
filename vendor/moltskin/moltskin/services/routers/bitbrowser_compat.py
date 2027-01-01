"""BitBrowser Local API compatibility routes & opt-in 127.0.0.1:54345 bridge config."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, HTTPException, Request

from ..core import adspower_compat, bitbrowser_compat, db, security

router = APIRouter(tags=["compat-bitbrowser"])


def _allowed_profiles(request: Request) -> frozenset[str] | None:
    auth = getattr(request.state, "auth", None)
    allowed = security.allowed_profile_ids_for_auth(auth)
    agent_hdr = request.headers.get("x-moltskin-agent", "").strip()
    if security.is_external_ai_caller(auth, agent_hdr):
        blocked = security.blocked_ai_profile_ids()
        if blocked:
            if allowed is not None:
                return allowed - blocked
            with db.session() as conn:
                all_ids = {str(r["id"]) for r in conn.execute("SELECT id FROM profiles").fetchall()}
            return frozenset(all_ids - blocked)
    return allowed


def _check_update_payload_scopes(request: Request, payload: dict[str, Any] | None) -> None:
    auth_ctx = getattr(request.state, "auth", None)
    if auth_ctx is None or auth_ctx.is_master or "admin" in auth_ctx.scopes:
        return
    body = payload if isinstance(payload, dict) else {}
    if body.get("cookie") not in (None, "", []) and "cookies" not in auth_ctx.scopes:
        raise HTTPException(
            403,
            detail={
                "code": "SCOPE_DENIED",
                "message": "当前 token 缺少所需权限 scope: cookies",
                "required_scope": "cookies",
            },
        )
    has_cred_mutation = (
        ("password" in body and body.get("password") is not None)
        or ("faSecretKey" in body and body.get("faSecretKey") is not None)
    )
    if has_cred_mutation and "vault" not in auth_ctx.scopes:
        raise HTTPException(
            403,
            detail={
                "code": "SCOPE_DENIED",
                "message": "当前 token 缺少所需权限 scope: vault",
                "required_scope": "vault",
            },
        )


def _run_compat(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except (bitbrowser_compat.ProfileACLDeniedError, adspower_compat.ProfileACLDeniedError) as exc:
        raise HTTPException(
            403,
            detail={
                "code": "PROFILE_ACL_DENIED",
                "message": str(exc),
                "required_scope": "profile-acl",
            },
        ) from exc


@router.get("/api/v1/compat/bitbrowser/status")
def bitbrowser_compat_status():
    """查看 BitBrowser 兼容模式配置与本地兼容端口（127.0.0.1:54345）运行状态。"""
    return {"data": bitbrowser_compat.bridge.status()}


@router.put("/api/v1/compat/bitbrowser/config")
def update_bitbrowser_compat_config(payload: dict[str, Any] = Body(default_factory=dict)):
    """开启或关闭本地回环 BitBrowser 兼容端口（严格绑定 127.0.0.1，默认关闭）。"""
    current = bitbrowser_compat.load_bridge_config()
    enabled = bool(payload.get("enabled", current["enabled"]))
    try:
        port = int(payload.get("port", current["port"]))
    except (TypeError, ValueError) as exc:
        raise HTTPException(422, detail={"code": "INVALID_PORT", "message": "端口必须是有效整数"}) from exc

    if not (1024 <= port <= 65535):
        raise HTTPException(422, detail={"code": "INVALID_PORT", "message": "兼容端口必须在 1024-65535 之间"})

    if enabled:
        try:
            bitbrowser_compat.bridge.start(port)
        except ValueError as exc:
            raise HTTPException(409, detail={"code": "BRIDGE_BIND_FAILED", "message": str(exc)}) from exc
    else:
        bitbrowser_compat.bridge.stop()

    bitbrowser_compat.save_bridge_config(enabled, port)
    db.log("compat.bitbrowser.config", None, {"enabled": enabled, "port": port})
    return {"data": bitbrowser_compat.bridge.status()}


@router.post("/api/v1/compat/bitbrowser/health")
def compat_bb_health(payload: dict[str, Any] | None = Body(default=None)):
    return bitbrowser_compat.op_health(payload)


@router.post("/api/v1/compat/bitbrowser/browser/list")
def compat_bb_browser_list(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    return _run_compat(bitbrowser_compat.op_browser_list, payload, allowed_profile_ids=_allowed_profiles(request))


@router.post("/api/v1/compat/bitbrowser/browser/detail")
def compat_bb_browser_detail(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    return _run_compat(bitbrowser_compat.op_browser_detail, payload, allowed_profile_ids=_allowed_profiles(request))


@router.post("/api/v1/compat/bitbrowser/browser/open")
def compat_bb_browser_open(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    return _run_compat(bitbrowser_compat.op_browser_open, payload, allowed_profile_ids=_allowed_profiles(request))


@router.post("/api/v1/compat/bitbrowser/browser/close")
def compat_bb_browser_close(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    return _run_compat(bitbrowser_compat.op_browser_close, payload, allowed_profile_ids=_allowed_profiles(request))


@router.post("/api/v1/compat/bitbrowser/browser/update")
def compat_bb_browser_update(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    _check_update_payload_scopes(request, payload)
    return _run_compat(
        bitbrowser_compat.op_browser_update,
        payload,
        partial=False,
        allowed_profile_ids=_allowed_profiles(request),
    )


@router.post("/api/v1/compat/bitbrowser/browser/update/partial")
def compat_bb_browser_update_partial(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    _check_update_payload_scopes(request, payload)
    return _run_compat(
        bitbrowser_compat.op_browser_update,
        payload,
        partial=True,
        allowed_profile_ids=_allowed_profiles(request),
    )


@router.post("/api/v1/compat/bitbrowser/browser/delete")
def compat_bb_browser_delete(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    return _run_compat(bitbrowser_compat.op_browser_delete, payload, allowed_profile_ids=_allowed_profiles(request))


@router.post("/api/v1/compat/bitbrowser/browser/pids")
def compat_bb_browser_pids(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    return _run_compat(
        bitbrowser_compat.op_browser_pids,
        payload,
        alive_only=False,
        allowed_profile_ids=_allowed_profiles(request),
    )


@router.post("/api/v1/compat/bitbrowser/browser/pids/alive")
def compat_bb_browser_pids_alive(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    return _run_compat(
        bitbrowser_compat.op_browser_pids,
        payload,
        alive_only=True,
        allowed_profile_ids=_allowed_profiles(request),
    )


@router.post("/api/v1/compat/bitbrowser/windowbounds")
def compat_bb_windowbounds(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    return _run_compat(bitbrowser_compat.op_windowbounds, payload, allowed_profile_ids=_allowed_profiles(request))


# ---------------------------------------------------------------------------
# AdsPower Local API v1 兼容模式（鉴权路由 + 可选 127.0.0.1:50325 回环桥）
# ---------------------------------------------------------------------------


def _check_adspower_payload_scopes(request: Request, payload: dict[str, Any] | None) -> None:
    auth_ctx = getattr(request.state, "auth", None)
    if auth_ctx is None or auth_ctx.is_master or "admin" in auth_ctx.scopes:
        return
    body = payload if isinstance(payload, dict) else {}
    if body.get("cookie") not in (None, "", []) and "cookies" not in auth_ctx.scopes:
        raise HTTPException(
            403,
            detail={
                "code": "SCOPE_DENIED",
                "message": "当前 token 缺少所需权限 scope: cookies",
                "required_scope": "cookies",
            },
        )
    has_cred_mutation = (
        ("password" in body and body.get("password") is not None)
        or ("fakey" in body and body.get("fakey") is not None)
    )
    if has_cred_mutation and "vault" not in auth_ctx.scopes:
        raise HTTPException(
            403,
            detail={
                "code": "SCOPE_DENIED",
                "message": "当前 token 缺少所需权限 scope: vault",
                "required_scope": "vault",
            },
        )


@router.get("/api/v1/compat/adspower/config-status")
def adspower_compat_status():
    """查看 AdsPower 兼容模式配置与本地兼容端口（127.0.0.1:50325）运行状态。"""
    return {"data": adspower_compat.bridge.status()}


@router.put("/api/v1/compat/adspower/config")
def update_adspower_compat_config(payload: dict[str, Any] = Body(default_factory=dict)):
    """开启或关闭本地回环 AdsPower 兼容端口（严格绑定 127.0.0.1，默认关闭）。"""
    current = adspower_compat.load_bridge_config()
    enabled = bool(payload.get("enabled", current["enabled"]))
    try:
        port = int(payload.get("port", current["port"]))
    except (TypeError, ValueError) as exc:
        raise HTTPException(422, detail={"code": "INVALID_PORT", "message": "端口必须是有效整数"}) from exc

    if not (1024 <= port <= 65535):
        raise HTTPException(422, detail={"code": "INVALID_PORT", "message": "兼容端口必须在 1024-65535 之间"})

    try:
        adspower_compat.save_bridge_config(enabled, port)
        if enabled:
            adspower_compat.bridge.start(port)
        else:
            adspower_compat.bridge.stop()
    except ValueError as exc:
        raise HTTPException(409, detail={"code": "BRIDGE_BIND_FAILED", "message": str(exc)}) from exc

    db.log("compat.adspower.config", None, {"enabled": enabled, "port": port})
    return {"data": adspower_compat.bridge.status()}


@router.get("/api/v1/compat/adspower/status")
def compat_ap_status():
    return adspower_compat.op_status()


@router.get("/api/v1/compat/adspower/api/v1/browser/start")
def compat_ap_browser_start(request: Request):
    return _run_compat(
        adspower_compat.op_browser_start,
        dict(request.query_params),
        allowed_profile_ids=_allowed_profiles(request),
    )


@router.get("/api/v1/compat/adspower/api/v1/browser/stop")
def compat_ap_browser_stop(request: Request):
    return _run_compat(
        adspower_compat.op_browser_stop,
        dict(request.query_params),
        allowed_profile_ids=_allowed_profiles(request),
    )


@router.get("/api/v1/compat/adspower/api/v1/browser/active")
def compat_ap_browser_active(request: Request):
    return _run_compat(
        adspower_compat.op_browser_active,
        dict(request.query_params),
        allowed_profile_ids=_allowed_profiles(request),
    )


@router.get("/api/v1/compat/adspower/api/v1/user/list")
def compat_ap_user_list(request: Request):
    return _run_compat(
        adspower_compat.op_user_list,
        dict(request.query_params),
        allowed_profile_ids=_allowed_profiles(request),
    )


@router.post("/api/v1/compat/adspower/api/v1/user/create")
def compat_ap_user_create(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    _check_adspower_payload_scopes(request, payload)
    return adspower_compat.op_user_create(payload)


@router.post("/api/v1/compat/adspower/api/v1/user/update")
def compat_ap_user_update(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    _check_adspower_payload_scopes(request, payload)
    return _run_compat(
        adspower_compat.op_user_update,
        payload,
        allowed_profile_ids=_allowed_profiles(request),
    )


@router.post("/api/v1/compat/adspower/api/v1/user/delete")
def compat_ap_user_delete(request: Request, payload: dict[str, Any] | None = Body(default=None)):
    return _run_compat(
        adspower_compat.op_user_delete,
        payload,
        allowed_profile_ids=_allowed_profiles(request),
    )


@router.get("/api/v1/compat/adspower/api/v1/group/list")
def compat_ap_group_list(request: Request):
    return adspower_compat.op_group_list(dict(request.query_params))


@router.post("/api/v1/compat/adspower/api/v1/group/create")
def compat_ap_group_create(payload: dict[str, Any] | None = Body(default=None)):
    return adspower_compat.op_group_create(payload)


@router.post("/api/v1/compat/adspower/api/v1/group/update")
def compat_ap_group_update(payload: dict[str, Any] | None = Body(default=None)):
    return adspower_compat.op_group_update(payload)
