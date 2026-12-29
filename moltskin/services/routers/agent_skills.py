"""External AI Agent skill & MCP discovery + least-privilege one-click installation routes."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException

from moltskin import browser_cli
from ..core import db, security

router = APIRouter()

SETTING_AUTO_SYNC = "agent_skill_auto_sync"
SETTING_BANNER_DISMISSED = "agent_skill_banner_dismissed"

MCP_PERMISSION_PRESETS: dict[str, list[str]] = {
    "safe": ["browser-control"],
    "core": ["browser-control", "evaluate"],
    "full": ["browser-control", "evaluate", "cookies"],
}


def _resolve_mcp_scopes(toolset: str, raw_scopes: Any = None) -> list[str]:
    if isinstance(raw_scopes, list) and raw_scopes:
        allowed = [
            str(s).strip()
            for s in raw_scopes
            if str(s).strip() in security.VALID_SCOPES and str(s).strip() not in ("admin", "update", "vault")
        ]
        if allowed:
            return sorted(set(allowed))
    return list(MCP_PERMISSION_PRESETS.get(toolset, MCP_PERMISSION_PRESETS["safe"]))


def _install_mcp_with_least_privilege(
    *,
    targets: list[str] | None,
    toolset: str,
    use_scoped_token: bool = True,
    raw_scopes: Any = None,
    raw_profile_ids: Any = None,
    expires_in_seconds: int | None = None,
) -> dict[str, Any]:
    eff_toolset = toolset if toolset in MCP_PERMISSION_PRESETS else "safe"
    tokens_by_agent: dict[str, str] = {}
    minted_meta: list[dict[str, Any]] = []
    if use_scoped_token:
        agent_ids = browser_cli.resolve_mcp_target_agents(targets=targets)
        eff_scopes = _resolve_mcp_scopes(eff_toolset, raw_scopes)
        eff_profile_ids = (
            [str(p).strip() for p in raw_profile_ids if str(p or "").strip()]
            if isinstance(raw_profile_ids, list)
            else []
        )
        for aid in agent_ids:
            tok_item = security.mint_or_rotate_agent_mcp_token(
                aid,
                scopes=eff_scopes,
                profile_ids=eff_profile_ids or None,
                expires_in_seconds=expires_in_seconds,
            )
            tokens_by_agent[aid] = str(tok_item["token"])
            minted_meta.append(
                {
                    "agent": aid,
                    "id": tok_item["id"],
                    "name": tok_item["name"],
                    "token_prefix": tok_item["token_prefix"],
                    "scopes": tok_item["scopes"],
                    "profile_ids": tok_item["profile_ids"],
                    "expires_at": tok_item["expires_at"],
                }
            )
    mcp_res = browser_cli.install_mcp_configs(
        targets=targets,
        toolset=eff_toolset,
        tokens_by_agent=tokens_by_agent,
    )
    return {**mcp_res, "minted_tokens": minted_meta}


def _with_skill_prefs(detected: dict[str, Any]) -> dict[str, Any]:
    return {
        **detected,
        "auto_sync": bool(db.get_setting(SETTING_AUTO_SYNC, False)),
        "banner_dismissed": bool(db.get_setting(SETTING_BANNER_DISMISSED, False)),
    }


@router.get("/api/v1/agent-skills")
def get_agent_skills():
    return {"data": _with_skill_prefs(browser_cli.detect_agent_skills())}


@router.post("/api/v1/agent-skills/preferences")
def update_agent_skill_preferences(payload: dict[str, Any] | None = None):
    body = payload or {}
    if "auto_sync" in body:
        db.set_setting(SETTING_AUTO_SYNC, bool(body["auto_sync"]))
    if "banner_dismissed" in body:
        db.set_setting(SETTING_BANNER_DISMISSED, bool(body["banner_dismissed"]))
    return {"data": _with_skill_prefs(browser_cli.detect_agent_skills())}


@router.post("/api/v1/agent-skills/install")
def install_agent_skills(payload: dict[str, Any] | None = None):
    body = payload or {}
    raw_targets = body.get("targets")
    targets: list[str] | None = None
    if isinstance(raw_targets, list):
        targets = [str(t).strip().lower() for t in raw_targets if str(t).strip()]
    install_mcp = bool(body.get("install_mcp", True))
    toolset = str(body.get("toolset") or "safe").strip().lower()
    use_scoped = bool(body.get("use_scoped_token", True))
    exp_raw = body.get("expires_in_seconds")
    exp_sec = int(exp_raw) if isinstance(exp_raw, int) and exp_raw > 0 else None
    try:
        res = browser_cli.install_skills(targets=targets, install_bin=True)
        mcp_res = None
        if install_mcp:
            mcp_res = _install_mcp_with_least_privilege(
                targets=targets,
                toolset=toolset,
                use_scoped_token=use_scoped,
                raw_scopes=body.get("scopes"),
                raw_profile_ids=body.get("profile_ids"),
                expires_in_seconds=exp_sec,
            )
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            422, detail={"code": "AGENT_SKILL_INSTALL_ERROR", "message": str(exc)}
        ) from exc
    if "auto_sync" in body:
        db.set_setting(SETTING_AUTO_SYNC, bool(body["auto_sync"]))
    else:
        db.set_setting(SETTING_AUTO_SYNC, True)
    db.set_setting(SETTING_BANNER_DISMISSED, True)
    out: dict[str, Any] = {**_with_skill_prefs(browser_cli.detect_agent_skills()), "result": res}
    if mcp_res is not None:
        out["mcp_result"] = mcp_res
    return {"data": out}


@router.post("/api/v1/agent-skills/install-mcp")
def install_agent_mcp(payload: dict[str, Any] | None = None):
    body = payload or {}
    raw_targets = body.get("targets")
    targets: list[str] | None = None
    if isinstance(raw_targets, list):
        targets = [str(t).strip().lower() for t in raw_targets if str(t).strip()]
    toolset = str(body.get("toolset") or "safe").strip().lower()
    use_scoped = bool(body.get("use_scoped_token", True))
    exp_raw = body.get("expires_in_seconds")
    exp_sec = int(exp_raw) if isinstance(exp_raw, int) and exp_raw > 0 else None
    try:
        mcp_res = _install_mcp_with_least_privilege(
            targets=targets,
            toolset=toolset,
            use_scoped_token=use_scoped,
            raw_scopes=body.get("scopes"),
            raw_profile_ids=body.get("profile_ids"),
            expires_in_seconds=exp_sec,
        )
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            422, detail={"code": "AGENT_MCP_INSTALL_ERROR", "message": str(exc)}
        ) from exc
    return {"data": {**_with_skill_prefs(browser_cli.detect_agent_skills()), "result": mcp_res}}


@router.post("/api/v1/agent-skills/uninstall")
def uninstall_agent_skills(payload: dict[str, Any] | None = None):
    body = payload or {}
    raw_targets = body.get("targets")
    targets: list[str] | None = None
    if isinstance(raw_targets, list):
        targets = [str(t).strip().lower() for t in raw_targets if str(t).strip()]
    remove_mcp = bool(body.get("remove_mcp", False))
    try:
        res = browser_cli.uninstall_skills(targets=targets, remove_mcp=remove_mcp)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            422, detail={"code": "AGENT_SKILL_UNINSTALL_ERROR", "message": str(exc)}
        ) from exc
    detected = browser_cli.detect_agent_skills()
    if targets is None or not any(a.get("installed") for a in detected.get("agents") or []):
        db.set_setting(SETTING_AUTO_SYNC, False)
    return {"data": {**_with_skill_prefs(detected), "result": res}}
