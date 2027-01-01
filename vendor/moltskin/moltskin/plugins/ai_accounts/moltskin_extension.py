"""Moltskin Open-Core extension entry point for the AI Multi-Account & Quota Hub plugin."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

from fastapi import FastAPI

from moltskin.services.core import db
from moltskin.services.core.extensions_loader import MoltskinExtension

from . import router as plugin_router
from . import store, sync_worker

_WEB_DIR = Path(__file__).resolve().parent / "web"

_AGENT_TOOLS: tuple[dict[str, Any], ...] = (
    {
        "type": "function",
        "function": {
            "name": "ai_accounts_list",
            "description": (
                "查询 AI 叠号台账号池、各平台（如 muse / chatgpt / claude / gemini / grok / cue）"
                "登录态、实时剩余额度百分比、冷却倒计时与对应隔离窗口 profile_id。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "provider_id": {
                        "type": "string",
                        "description": "按 AI 平台筛选（如 all / muse / chatgpt / claude / gemini / grok / cue），默认 all",
                    },
                    "query": {
                        "type": "string",
                        "description": "按别名、邮箱、窗口名或代理搜索关键词（可选）",
                    },
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ai_accounts_refresh_quotas",
            "description": (
                "走协议无头刷新 AI 叠号台账号的真实剩余额度与登录态（支持单个 account_id 或按 provider_id 批量刷新，如 muse）。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "provider_id": {
                        "type": "string",
                        "description": "批量刷新的平台 ID（如 all / muse / chatgpt / claude），默认 all",
                    },
                    "account_id": {
                        "type": "string",
                        "description": "指定单个 AI 账号 ID 时仅刷新该账号（可选）",
                    },
                    "allow_network": {
                        "type": "boolean",
                        "description": "是否发起线上协议额度探测（默认 true）",
                    },
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ai_accounts_smart_switch",
            "description": (
                "按剩余额度与健康度自动挑出指定平台（如 muse）当前最可用的账号，并可选自动拉起其隔离浏览器窗口，"
                "返回 account.profile_id 以便后续直接操控网页生成内容。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "provider_id": {
                        "type": "string",
                        "description": "目标 AI 平台 ID（如 muse / chatgpt / claude / gemini / grok / cue）",
                    },
                    "exclude_account_id": {
                        "type": "string",
                        "description": "切换时跳过当前已限流/耗尽的账号 ID（可选）",
                    },
                    "open_browser": {
                        "type": "boolean",
                        "description": "选中后是否自动启动对应隔离浏览器窗口（默认 true）",
                    },
                },
                "required": ["provider_id"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ai_accounts_cooldown",
            "description": "将限流或额度耗尽的 AI 账号标记进入冷却期（minutes=0 可解除冷却），后续智能切号将自动跳过该号。",
            "parameters": {
                "type": "object",
                "properties": {
                    "account_id": {
                        "type": "string",
                        "description": "目标 AI 账号 ID（来自 ai_accounts_list 或 ai_accounts_smart_switch）",
                    },
                    "minutes": {
                        "type": "integer",
                        "description": "冷却分钟数（默认 15；传 0 清除冷却）",
                    },
                },
                "required": ["account_id"],
            },
        },
    },
)


def _tool_ai_accounts_list(args: dict[str, Any]) -> dict[str, Any]:
    prov = str(args.get("provider_id") or "all").strip().lower() or "all"
    query = str(args.get("query") or "").strip()
    state = store.list_workspace_state(provider_id=prov, query=query)
    accounts = state.get("accounts") or []
    return {
        "summary": f"AI 叠号台共匹配 {len(accounts)} 个账号（平台：{prov}）",
        "data": state,
    }


def _tool_ai_accounts_refresh_quotas(args: dict[str, Any]) -> dict[str, Any]:
    account_id = str(args.get("account_id") or "").strip()
    allow_net = bool(args.get("allow_network", True))
    if account_id:
        acc = store.refresh_account_quota(account_id, allow_network=allow_net)
        return {
            "summary": f"已刷新账号 {acc.get('display_name') or account_id} 额度：{acc.get('quota_text') or acc.get('auth_state')}",
            "data": acc,
        }
    prov = str(args.get("provider_id") or "all").strip().lower() or "all"
    res = store.refresh_all_quotas(provider_id=prov, allow_network=allow_net)
    return {
        "summary": f"已刷新 {res.get('refreshed', 0)} 个 AI 账号额度（失败 {res.get('failed', 0)} 个，平台：{prov}）",
        "data": res,
    }


def _tool_ai_accounts_smart_switch(args: dict[str, Any]) -> dict[str, Any]:
    prov = str(args.get("provider_id") or "").strip().lower()
    if not prov:
        raise ValueError("缺少 provider_id 参数")
    exclude_id = str(args.get("exclude_account_id") or "").strip()
    open_browser = bool(args.get("open_browser", True))
    res = store.smart_switch(prov, exclude_account_id=exclude_id, open_browser=open_browser)
    acc = res.get("account") or {}
    return {
        "summary": f"{res.get('reason') or '已选择账号'}：{acc.get('display_name') or acc.get('id')}（窗口 {acc.get('profile_id')}）",
        "data": res,
    }


def _tool_ai_accounts_cooldown(args: dict[str, Any]) -> dict[str, Any]:
    account_id = str(args.get("account_id") or "").strip()
    if not account_id:
        raise ValueError("缺少 account_id 参数")
    minutes = int(args.get("minutes", 15))
    acc = store.set_cooldown(account_id, minutes=minutes)
    action = f"进入冷却 {minutes} 分钟" if minutes > 0 else "解除冷却"
    return {
        "summary": f"账号 {acc.get('display_name') or account_id} 已{action}",
        "data": acc,
    }


def _register_mcp_tools(mcp: Any, request_fn: Callable[..., Any]) -> None:
    """Expose AI Multi-Account & Quota Hub tools to external MCP clients when the plugin is enabled."""

    @mcp.tool()
    def ai_accounts_list(provider_id: str = "all", query: str = "") -> dict[str, Any]:
        """List AI Account Hub pools (e.g. `muse`, `chatgpt`, `claude`, `gemini`, `grok`, `cue`) with auth status, remaining quota %, cooldowns, entry URLs, and bound `profile_id`."""
        return request_fn(
            "GET",
            "/ext/ai-accounts/state",
            params={"provider_id": (provider_id or "all").strip().lower(), "q": query or ""},
        )

    @mcp.tool()
    def ai_accounts_refresh_quotas(
        provider_id: str = "all",
        account_id: str = "",
        allow_network: bool = True,
    ) -> dict[str, Any]:
        """Refresh real protocol-level quota and auth state for one AI account (`account_id`) or all accounts under `provider_id` (e.g. `muse`) without launching browser windows."""
        aid = str(account_id or "").strip()
        if aid:
            return request_fn(
                "POST",
                f"/ext/ai-accounts/accounts/{aid}/refresh",
                json={"allow_network": bool(allow_network)},
            )
        return request_fn(
            "POST",
            "/ext/ai-accounts/refresh-all",
            json={"provider_id": (provider_id or "all").strip().lower(), "allow_network": bool(allow_network)},
        )

    @mcp.tool()
    def ai_accounts_smart_switch(
        provider_id: str,
        exclude_account_id: str = "",
        open_browser: bool = True,
    ) -> dict[str, Any]:
        """Pick the highest-remaining-quota healthy account for `provider_id` (e.g. `muse`) and optionally launch its isolated browser window.

        Returns `{account, switched, reason, candidates_checked, launched}` — pass `account.profile_id` directly to `open_or_reuse_tab`, `snapshot_page`, `run_browser_steps`, or `download_click`.
        """
        return request_fn(
            "POST",
            "/ext/ai-accounts/smart-switch",
            json={
                "provider_id": str(provider_id or "").strip().lower(),
                "exclude_account_id": str(exclude_account_id or "").strip(),
                "open_browser": bool(open_browser),
            },
        )

    @mcp.tool()
    def ai_accounts_cooldown(account_id: str, minutes: int = 15) -> dict[str, Any]:
        """Put an exhausted or rate-limited AI account into cooldown (`minutes=0` clears cooldown) so subsequent `ai_accounts_smart_switch` calls skip it automatically."""
        aid = str(account_id or "").strip()
        return request_fn(
            "POST",
            f"/ext/ai-accounts/accounts/{aid}/cooldown",
            json={"minutes": int(minutes)},
        )


def _on_startup(_app: FastAPI) -> None:
    with db.session() as conn:
        store.ensure_tables(conn)
    sync_worker.start()


def _on_shutdown(_app: FastAPI) -> None:
    sync_worker.stop()


def register() -> MoltskinExtension:
    return MoltskinExtension(
        id="ai_accounts",
        name="AI 多账号与额度工作台",
        version="0.1.0",
        description=(
            "多平台 AI 账号物理隔离、实时额度监控与智能切号，支持贴合真窗 3ms 级秒切、"
            "内嵌投屏视口与 Cookie 有效期预警"
        ),
        author="Moltskin",
        default_enabled=True,
        routers=(plugin_router.router,),
        api_prefixes=("/api/v1/ext/ai-accounts",),
        on_startup=_on_startup,
        on_shutdown=_on_shutdown,
        web_dir=_WEB_DIR,
        stylesheets=("ai_accounts",),
        scripts=("aia-state", "aia-views", "aia-embed", "aia-dock", "aia-modals", "ai_accounts"),
        svg_partials=("partials/sprites.html",),
        sidebar_partials=("partials/sidebar.html",),
        page_partials=("partials/page.html",),
        modal_partials=("partials/modals.html",),
        workspace_modes=(
            {
                "key": "ai_accounts",
                "label": "AI 叠号台",
                "sub": "多平台 AI 账号切号、实时额度监控、Cookie 有效期与内嵌隔离浏览器",
                "defaultPage": "ai-accounts",
                "pages": ["ai-accounts"],
                "special": True,
                "beta": False,
            },
        ),
        profile_modules=(
            {
                "key": "ai_accounts",
                "label": "AI 叠号台",
                "hint": "多平台 AI 账号切号与额度监控",
            },
        ),
        mcp_register=_register_mcp_tools,
        agent_tools=_AGENT_TOOLS,
        agent_tool_handlers=(
            ("ai_accounts_list", _tool_ai_accounts_list),
            ("ai_accounts_refresh_quotas", _tool_ai_accounts_refresh_quotas),
            ("ai_accounts_smart_switch", _tool_ai_accounts_smart_switch),
            ("ai_accounts_cooldown", _tool_ai_accounts_cooldown),
        ),
    )
