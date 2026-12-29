"""定时任务与自动化调度 API 路由。"""

from __future__ import annotations

import json
import re
import sqlite3
from typing import Any

from fastapi import APIRouter, HTTPException, Request

from ..core import bookmarks_warmup, config, db, scheduler, security, task_state
from .common import ScheduleCreate, ScheduleUpdate, new_id

router = APIRouter(tags=["schedules"])


def _serialize_schedule(row: sqlite3.Row) -> dict[str, Any]:
    data = scheduler.load_schedule(row)
    data["running"] = bool(data.pop("run_owner", 0))
    data.setdefault("mode", "daily")
    data.setdefault("interval_minutes", 60)
    data["warmup_preset"] = data.get("warmup_preset") or "social_global"
    data["enabled"] = bool(data["enabled"])
    try:
        data["last_result"] = json.loads(data["last_result"]) if data.get("last_result") else None
    except json.JSONDecodeError:
        data["last_result"] = None
    data["next_run_at"] = scheduler.next_run(data) if data["enabled"] else None
    return data


def _validate_schedule(fields: dict[str, Any]) -> None:
    act = fields.get("action")
    if act is not None and act not in scheduler.SCHEDULE_ACTIONS:
        raise HTTPException(
            422,
            detail={"code": "INVALID_ACTION", "message": f"不支持的任务动作：{act}"},
        )
    if "warmup_preset" in fields and fields["warmup_preset"] not in (*bookmarks_warmup.WARMUP_PRESETS.keys(), "custom"):
        raise HTTPException(422, detail={"code": "INVALID_WARMUP_PRESET", "message": "无效的养号预设"})
    if "time_of_day" in fields:
        if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", str(fields["time_of_day"])):
            raise HTTPException(422, detail={"code": "INVALID_TIME", "message": "时间格式应为 HH:MM"})
    if "target_type" in fields and fields["target_type"] not in ("all", "group", "ids"):
        raise HTTPException(422, detail={"code": "INVALID_TARGET", "message": "目标类型无效"})
    if "mode" in fields and fields["mode"] not in scheduler.SCHEDULE_MODES:
        raise HTTPException(422, detail={"code": "INVALID_MODE", "message": "触发方式无效"})
    if "interval_minutes" in fields:
        try:
            minutes = int(fields["interval_minutes"])
        except (TypeError, ValueError):
            raise HTTPException(422, detail={"code": "INVALID_INTERVAL", "message": "间隔必须是数字"})
        if not 1 <= minutes <= 1440:
            raise HTTPException(422, detail={"code": "INVALID_INTERVAL", "message": "间隔范围 1–1440 分钟"})

    cfg = fields.get("task_config")
    if isinstance(cfg, dict):
        if cfg.get("custom_urls"):
            raw_u = cfg["custom_urls"]
            u_list = (
                [x.strip() for x in raw_u.replace(",", "\n").splitlines() if x.strip()]
                if isinstance(raw_u, str)
                else [str(x).strip() for x in raw_u if str(x).strip()]
            )
            try:
                config.validate_startup_urls(u_list[:10])
            except ValueError as exc:
                raise HTTPException(422, detail={"code": "INVALID_CUSTOM_URLS", "message": str(exc)}) from exc
        if cfg.get("run_times"):
            rt_raw = cfg["run_times"]
            rt_list = (
                [t.strip() for t in rt_raw.replace("，", ",").split(",") if t.strip()]
                if isinstance(rt_raw, str)
                else [str(t).strip() for t in rt_raw if str(t).strip()]
            )
            for hm in rt_list:
                if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", hm):
                    raise HTTPException(422, detail={"code": "INVALID_RUN_TIMES", "message": f"多时段格式错误：{hm}（应为 HH:MM）"})
        if act == "ai_agent" and not str(cfg.get("agent_prompt") or "").strip():
            raise HTTPException(422, detail={"code": "MISSING_AGENT_PROMPT", "message": "请填写 AI 智能体定时指令内容"})
        if act == "custom_flow":
            raw_u = cfg.get("custom_urls") or []
            has_u = bool(raw_u.strip()) if isinstance(raw_u, str) else bool(len(raw_u))
            if not has_u:
                raise HTTPException(422, detail={"code": "MISSING_CUSTOM_URLS", "message": "请至少填写 1 个目标网址"})
    elif act in ("ai_agent", "custom_flow"):
        raise HTTPException(422, detail={"code": "MISSING_TASK_CONFIG", "message": "请完善定制任务参数"})


@router.get("/api/v1/schedules")
def list_schedules():
    with db.session() as conn:
        rows = conn.execute("SELECT * FROM schedules ORDER BY time_of_day, created_at").fetchall()
    return {"data": [_serialize_schedule(row) for row in rows]}


def _enforce_schedule_auth(
    request: Request | None,
    *,
    action: str,
    target_type: str,
    target_ids: list[str] | None,
    task_config: dict[str, Any] | None = None,
) -> None:
    if request is None:
        return
    auth_ctx = getattr(request.state, "auth", None)
    agent_hdr = request.headers.get("x-moltskin-agent", "").strip()
    is_admin = bool(auth_ctx is None or auth_ctx.is_master or "admin" in auth_ctx.scopes)
    is_ext_ai = security.is_external_ai_caller(auth_ctx, agent_hdr)

    cfg = task_config if isinstance(task_config, dict) else {}
    has_webhook = bool(str(cfg.get("webhook_url") or "").strip())
    if (action in ("ai_agent", "custom_flow") or has_webhook) and not is_admin:
        raise HTTPException(
            403,
            detail={
                "code": "SCOPE_DENIED",
                "message": "创建或执行 AI 智能体 / 自定义流程 / Webhook 定时任务需要 admin 权限",
                "required_scope": "admin",
            },
        )
    if is_ext_ai and target_type in ("all", "group"):
        raise HTTPException(
            403,
            detail={
                "code": "SCOPE_DENIED",
                "message": "外部 AI 或受限 token 不允许创建/执行全量或分组定时任务，请显式指定允许的环境 ID",
                "required_scope": "profile-acl",
            },
        )
    pids = [str(x).strip() for x in (target_ids or []) if str(x).strip()]
    if pids:
        ok_acl, acl_code, acl_msg = security.check_profile_acl(auth_ctx, pids)
        if not ok_acl:
            raise HTTPException(403, detail={"code": acl_code, "message": acl_msg, "required_scope": "profile-acl"})
        if is_ext_ai:
            blocked = security.blocked_ai_profile_ids()
            for pid in pids:
                if pid in blocked:
                    raise HTTPException(
                        403,
                        detail={
                            "code": "AI_PROFILE_PROTECTED",
                            "message": f"窗口 {pid} 已开启「禁止外部 AI 操控」保护锁，已拦截外部 AI 访问",
                        },
                    )


def create_schedule_record(payload: ScheduleCreate, *, request: Request | None = None) -> dict[str, Any]:
    fields = payload.model_dump()
    _validate_schedule(fields)
    act = fields["action"]
    norm_cfg = scheduler.normalize_task_config(fields.get("task_config"), act)
    norm_perms = scheduler.normalize_permissions(fields.get("permissions"), act)
    if request is not None:
        _enforce_schedule_auth(
            request,
            action=act,
            target_type=str(fields.get("target_type") or "all"),
            target_ids=fields.get("target_ids") or [],
            task_config=norm_cfg,
        )
    schedule_id = new_id("sch")
    ts = db.now()
    with db.session() as conn:
        conn.execute(
            "INSERT INTO schedules(id, name, action, mode, interval_minutes, warmup_preset, time_of_day, weekdays, "
            "target_type, target_ids, task_config, permissions, enabled, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                schedule_id,
                fields["name"],
                act,
                fields.get("mode", "daily"),
                int(fields.get("interval_minutes", 60)),
                fields.get("warmup_preset") or "social_global",
                fields["time_of_day"],
                json.dumps(sorted(set(fields["weekdays"] or [1, 2, 3, 4, 5, 6, 7]))),
                fields["target_type"],
                json.dumps(fields["target_ids"] or []),
                json.dumps(norm_cfg, ensure_ascii=False),
                json.dumps(norm_perms, ensure_ascii=False),
                1 if fields["enabled"] else 0,
                ts,
                ts,
            ),
        )
    db.log("schedule.create", schedule_id, {"name": fields["name"], "action": act})
    with db.session() as conn:
        row = conn.execute("SELECT * FROM schedules WHERE id=?", (schedule_id,)).fetchone()
    return _serialize_schedule(row)


@router.post("/api/v1/schedules", status_code=201)
def create_schedule(payload: ScheduleCreate, request: Request):
    return {"data": create_schedule_record(payload, request=request)}


@router.patch("/api/v1/schedules/{schedule_id}")
def update_schedule(schedule_id: str, payload: ScheduleUpdate, request: Request):
    fields = {k: v for k, v in payload.model_dump().items() if v is not None}
    version = fields.pop("version", None)
    _validate_schedule(fields)
    if not fields:
        raise HTTPException(422, detail={"code": "EMPTY_PAYLOAD", "message": "没有要更新的字段"})
    with db.session() as conn:
        conn.execute("BEGIN IMMEDIATE")
        cur = conn.execute("SELECT * FROM schedules WHERE id=?", (schedule_id,)).fetchone()
        if cur is None:
            raise HTTPException(404, detail={"code": "SCHEDULE_NOT_FOUND", "message": "定时任务不存在"})
        if cur["run_owner"] or (version is not None and cur["version"] != version):
            raise task_state.TaskConflict("定时任务正在执行或已发生变化，请刷新后重试")
        eff_action = str(fields.get("action") or cur["action"])
        eff_target_type = str(fields.get("target_type") or cur["target_type"])
        cur_target_ids = json.loads(cur["target_ids"] or "[]") if cur["target_ids"] else []
        eff_target_ids = fields.get("target_ids", cur_target_ids)
        cur_cfg = scheduler.normalize_task_config(cur["task_config"], str(cur["action"]))
        eff_cfg = (
            scheduler.normalize_task_config(fields["task_config"], eff_action)
            if "task_config" in fields
            else cur_cfg
        )
        _enforce_schedule_auth(
            request,
            action=eff_action,
            target_type=eff_target_type,
            target_ids=eff_target_ids if isinstance(eff_target_ids, list) else [],
            task_config=eff_cfg,
        )
        if "weekdays" in fields:
            fields["weekdays"] = json.dumps(sorted(set(fields["weekdays"])))
        if "target_ids" in fields:
            fields["target_ids"] = json.dumps(fields["target_ids"])
        if "task_config" in fields:
            fields["task_config"] = json.dumps(eff_cfg, ensure_ascii=False)
        if "permissions" in fields:
            fields["permissions"] = json.dumps(
                scheduler.normalize_permissions(fields["permissions"], eff_action),
                ensure_ascii=False,
            )
        if "enabled" in fields:
            fields["enabled"] = 1 if fields["enabled"] else 0
        fields["updated_at"] = db.now()
        assignments = ", ".join(f"{key}=?" for key in fields)
        updated = conn.execute(
            f"UPDATE schedules SET {assignments}, version=version+1 WHERE id=?", (*fields.values(), schedule_id)
        )
        if updated.rowcount != 1:
            raise task_state.TaskConflict("定时任务更新失败，请刷新后重试")
        row = conn.execute("SELECT * FROM schedules WHERE id=?", (schedule_id,)).fetchone()
    return {"data": _serialize_schedule(row)}


@router.delete("/api/v1/schedules/{schedule_id}")
def delete_schedule(schedule_id: str, version: int | None = None):
    with db.session() as conn:
        conn.execute("BEGIN IMMEDIATE")
        cur = conn.execute("SELECT run_owner, version FROM schedules WHERE id=?", (schedule_id,)).fetchone()
        if cur is None:
            raise HTTPException(404, detail={"code": "SCHEDULE_NOT_FOUND", "message": "定时任务不存在"})
        if cur["run_owner"] or (version is not None and cur["version"] != version):
            raise task_state.TaskConflict("定时任务正在执行或已发生变化，请刷新后重试")
        conn.execute("DELETE FROM schedules WHERE id=?", (schedule_id,))
    db.log("schedule.delete", schedule_id, {})
    return {"data": {"id": schedule_id, "deleted": True}}


@router.post("/api/v1/schedules/{schedule_id}/run")
def run_schedule_now(schedule_id: str, request: Request, version: int | None = None):
    with db.session() as conn:
        row = conn.execute(
            "SELECT version, action, target_type, target_ids, task_config FROM schedules WHERE id=?",
            (schedule_id,),
        ).fetchone()
    if row is None:
        raise HTTPException(404, detail={"code": "SCHEDULE_NOT_FOUND", "message": "定时任务不存在"})
    parsed_ids = json.loads(row["target_ids"] or "[]") if row["target_ids"] else []
    parsed_cfg = scheduler.normalize_task_config(row["task_config"], str(row["action"]))
    _enforce_schedule_auth(
        request,
        action=str(row["action"] or ""),
        target_type=str(row["target_type"] or "all"),
        target_ids=parsed_ids if isinstance(parsed_ids, list) else [],
        task_config=parsed_cfg,
    )
    result = scheduler.run_schedule({"id": schedule_id, "version": row["version"] if version is None else version})
    return {"data": result}
