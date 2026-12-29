"""全局智能内存池、闲置休眠换出与时间片调度 API 路由。"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from ..core import launcher, memory_governor

router = APIRouter(tags=["memory-pool"])


@router.get("/api/v1/memory-pool")
def get_memory_pool():
    launcher.reap_stale()
    return {"data": memory_governor.pool_status()}


@router.post("/api/v1/profiles/{profile_id}/hibernate")
def hibernate_profile_endpoint(profile_id: str, payload: dict[str, Any] | None = None):
    body = payload or {}
    res = memory_governor.hibernate_profile(
        profile_id,
        reason=str(body.get("reason") or "manual"),
        force=bool(body.get("force", True)),
    )
    return {"data": res}


@router.post("/api/v1/profiles/{profile_id}/pin-resident")
def pin_profile_resident_endpoint(profile_id: str, payload: dict[str, Any] | None = None):
    body = payload or {}
    pinned = bool(body.get("pinned_resident", True))
    return {"data": memory_governor.set_pinned_resident(profile_id, pinned)}


@router.post("/api/v1/memory-pool/reclaim")
def reclaim_idle_memory_endpoint(payload: dict[str, Any] | None = None):
    body = payload or {}
    min_idle = float(body.get("min_idle_sec") or 0.0)
    return {"data": memory_governor.reclaim_all_idle(min_idle_sec=min_idle)}
