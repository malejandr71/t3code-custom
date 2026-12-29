"""CLI subcommands and argparse entrypoint for ``moltskin-browser``."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import time
from typing import Any

import httpx
from moltskin.client import MoltskinClient, MoltskinError, detect_caller_agent
from moltskin.input_mode import InputMode, normalize_input_mode

from . import _facade_attr
from .installer import (
    _cmd_skill,
    _normalize_mcp_toolset,
    install_mcp_configs,
    install_skills,
    resolve_mcp_target_agents,
)
from .profiles import (
    _call_social_calendar,
    _compute_serial_map,
    _filter_profile_summaries,
    _format_profile_summary,
    _format_social_calendar_table,
    _list_all_full_profiles,
    _read_text_arg,
    _resolve_profile_id,
    _resolve_profile_ids,
)
from .runner import run_script
from .schema import BrowserCLIError, format_api_help
from .session_social import MoltskinBrowserSession

# ---- CLI entrypoint ---------------------------------------------------------

def _cmd_status(args: argparse.Namespace) -> int:
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token) as client:
        engine = client.engine_info()
        profiles = client.list_profiles()
        kernels_info: list[dict[str, Any]] = []
        try:
            kdata = client._request("GET", "/kernels")
            kernels_info = [
                {
                    "version": k.get("version"),
                    "channel": k.get("channel"),
                    "installed": bool(k.get("installed")),
                    "is_default": bool(k.get("is_default")),
                }
                for k in (kdata.get("kernels") or [])
            ]
        except Exception:  # noqa: BLE001
            pass
        default_browser_info = None
        try:
            db_state = client.get_default_browser()
            db_prof = db_state.get("profile") if isinstance(db_state, dict) else None
            if isinstance(db_prof, dict):
                default_browser_info = {
                    "id": db_prof.get("id"),
                    "name": db_prof.get("name"),
                    "running": bool(db_prof.get("status") == "running" or db_prof.get("running")),
                }
        except Exception:  # noqa: BLE001
            pass
        payload = {
            "service_url": client.base_url,
            "engine": engine.get("mode") or engine.get("version") or "ready",
            "caller_agent": detect_caller_agent(getattr(args, "agent", None)) or "cli",
            "default_browser": default_browser_info,
            "profiles_total": len(profiles),
            "running_profiles": [
                {
                    "id": p.get("id"),
                    "name": p.get("name"),
                    "agent_control": p.get("agent_control"),
                }
                for p in profiles
                if p.get("running") or p.get("status") == "running"
            ],
            "kernels": kernels_info,
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


def _cmd_profiles(args: argparse.Namespace) -> int:
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token) as client:
        profiles = _list_all_full_profiles(client, include_personal=True)
        serial_map = _compute_serial_map(profiles)
        items = [_format_profile_summary(p, serial_map) for p in profiles]
        items = _filter_profile_summaries(
            items,
            group=str(getattr(args, "group", "") or ""),
            tag=str(getattr(args, "tag", "") or ""),
            running_only=bool(getattr(args, "running", False)),
        )
        print(json.dumps(items, ensure_ascii=False, indent=2))
    return 0


def _resolve_cli_input_mode(args: argparse.Namespace) -> InputMode:
    if getattr(args, "fast", False) and getattr(args, "human", False):
        raise ValueError("Cannot pass both --fast and --human.")
    if getattr(args, "fast", False):
        return "fast"
    if getattr(args, "human", False):
        return "human"
    return normalize_input_mode(getattr(args, "mode", "auto"), default="auto")


def _cmd_run(args: argparse.Namespace) -> int:
    if args.code is not None:
        code = args.code
    elif args.file:
        code = Path(args.file).read_text(encoding="utf-8")
    else:
        if sys.stdin.isatty():
            print("Reading script from stdin (or pass -c CODE / -f FILE). Use Ctrl-D to run.", file=sys.stderr)
        code = sys.stdin.read()

    if not code.strip():
        print("No script provided on stdin.", file=sys.stderr)
        return 2

    input_mode = _resolve_cli_input_mode(args)
    agent_src = detect_caller_agent(getattr(args, "agent", None)) or "cli"
    session_key = str(getattr(args, "session", "") or os.environ.get("MOLTSKIN_SESSION_ID", "") or agent_src).strip()
    draft_only = True if getattr(args, "draft_only", False) else None
    has_creation_opts = bool(
        getattr(args, "create", False)
        or getattr(args, "proxy", "")
        or getattr(args, "kernel", "")
        or (getattr(args, "os_family", "auto") not in ("", "auto"))
    )
    allow_create = has_creation_opts and not getattr(args, "no_create", False)
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token, agent_source=agent_src) as client:
        session = MoltskinBrowserSession(
            client,
            input_mode=input_mode,
            persist_refs=True,
            session_key=session_key,
            draft_only=draft_only,
        )
        if args.profile:
            session.use_profile(
                args.profile,
                create=allow_create,
                kernel=args.kernel or "",
                proxy=args.proxy or "",
                os_family=getattr(args, "os_family", "auto") or "auto",
            )
        _facade_attr("run_script", run_script)(code, session)
    return 0


def _cmd_site(args: argparse.Namespace) -> int:
    from moltskin import site_cli

    fmt = getattr(args, "format", "json") or "json"
    if args.platform == "list" or not args.action:
        print(site_cli.format_site_output(site_cli.list_site_directory(), fmt))
        return 0

    query = " ".join(args.query or []).strip()
    # Try sub-second Tier-1 public API fast path before connecting to local daemon
    if not args.profile and not args.proxy:
        fast = site_cli._try_direct_fast_path(
            (args.platform or "").strip().lower(),
            (args.action or "").strip().lower(),
            query,
            args.limit,
            t0=time.monotonic(),
        )
        if fast is not None:
            print(site_cli.format_site_output(fast, fmt))
            return 0

    input_mode = _resolve_cli_input_mode(args)
    agent_src = detect_caller_agent(getattr(args, "agent", None)) or "cli"
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token, agent_source=agent_src) as client:
        session = MoltskinBrowserSession(client, input_mode=input_mode)
        res = site_cli.run_site_action(
            session,
            args.platform,
            args.action,
            query=query,
            profile=args.profile or "",
            limit=args.limit,
            kernel=args.kernel or "",
            proxy=args.proxy or "",
            wait_seconds=args.timeout,
        )
    print(site_cli.format_site_output(res, fmt))
    return 0


def _cmd_open(args: argparse.Namespace) -> int:
    agent_src = detect_caller_agent(getattr(args, "agent", None)) or "cli"
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token, agent_source=agent_src) as client:
        res = client.launch_default_browser(url=args.url or "", focus=not args.background, actor=agent_src)
        print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def _cmd_autofill(args: argparse.Namespace) -> int:
    if args.email_otp and args.sms_otp:
        raise ValueError("Cannot pass both --email-otp and --sms-otp.")
    agent_src = detect_caller_agent(getattr(args, "agent", None)) or "cli"
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token, agent_source=agent_src) as client:
        pid = _resolve_profile_id(client, args.profile)
        if args.email_otp:
            res = client.autofill_email_otp(
                pid,
                target_id=args.target_id or "",
                submit=args.submit,
                timeout_sec=args.timeout,
            )
        elif args.sms_otp:
            res = client.autofill_sms_otp(
                pid,
                target_id=args.target_id or "",
                submit=args.submit,
                timeout_sec=args.timeout,
            )
        else:
            res = client.autofill(
                pid,
                submit=args.submit,
                target_id=args.target_id or "",
                platform=args.platform or "",
                speed=args.speed,
            )
        print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def _cmd_totp(args: argparse.Namespace) -> int:
    agent_src = detect_caller_agent(getattr(args, "agent", None)) or "cli"
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token, agent_source=agent_src) as client:
        pid = _resolve_profile_id(client, args.profile)
        res = client.get_totp(pid, platform=args.platform or "")
        print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def _cmd_paste_human(args: argparse.Namespace) -> int:
    text = _read_text_arg(args.text, args.text_file, allow_stdin=True)
    if not text:
        raise ValueError("Provide text via --text, --text-file, or stdin.")
    agent_src = detect_caller_agent(getattr(args, "agent", None)) or "cli"
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token, agent_source=agent_src) as client:
        pid = _resolve_profile_id(client, args.profile)
        res = client.paste_human(
            pid,
            text,
            selector=args.selector or "",
            clear=args.clear,
            submit=args.submit,
            target_id=args.target_id or "",
            speed=args.speed,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def _cmd_warmup(args: argparse.Namespace) -> int:
    agent_src = detect_caller_agent(getattr(args, "agent", None)) or "cli"
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token, agent_source=agent_src) as client:
        pids = _resolve_profile_ids(client, args.profiles)
        if not pids:
            raise ValueError("Provide at least one profile via --profile / --profiles.")
        urls = [u.strip() for u in (args.urls or []) if u and u.strip()] or None
        if len(pids) == 1:
            res = client.warmup_profile(
                pids[0],
                preset=args.preset,
                urls=urls,
                dwell_seconds=args.dwell,
                scroll_rounds=args.scroll_rounds,
            )
        else:
            res = client.warmup_batch(
                pids,
                preset=args.preset,
                urls=urls,
                dwell_seconds=args.dwell,
                scroll_rounds=args.scroll_rounds,
            )
        print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def _cmd_broadcast(args: argparse.Namespace) -> int:
    texts: list[str] = list(args.window_text or [])
    if args.texts_file:
        raw_txt = Path(args.texts_file).expanduser().read_text(encoding="utf-8").strip()
        if raw_txt.startswith("["):
            parsed = json.loads(raw_txt)
            if not isinstance(parsed, list):
                raise ValueError("--texts-file JSON must be an array of strings.")
            texts.extend(str(item) for item in parsed if str(item).strip())
        else:
            texts.extend(line.strip() for line in raw_txt.splitlines() if line.strip())
    text = _read_text_arg(args.text, args.text_file, allow_stdin=False)
    agent_src = detect_caller_agent(getattr(args, "agent", None)) or "cli"
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token, agent_source=agent_src) as client:
        pids = _resolve_profile_ids(client, args.profiles) if args.profiles else None
        res = client.broadcast_windows(
            args.action,
            profile_ids=pids,
            url=args.url or "",
            text=text,
            texts_per_window=texts or None,
            selector=args.selector or "",
            delta_y=args.delta_y,
            clear=args.clear,
            submit=args.submit,
            speed=args.speed,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def _cmd_arrange(args: argparse.Namespace) -> int:
    agent_src = detect_caller_agent(getattr(args, "agent", None)) or "cli"
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token, agent_source=agent_src) as client:
        pids = _resolve_profile_ids(client, args.profiles) if args.profiles else None
        res = client.arrange_windows(
            layout=args.layout,
            profile_ids=pids,
            screen_width=args.screen_width,
            screen_height=args.screen_height,
            columns=args.columns,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def _cmd_social(args: argparse.Namespace) -> int:
    agent_src = detect_caller_agent(getattr(args, "agent", None)) or "cli"
    action = args.social_action
    with _facade_attr("MoltskinClient", MoltskinClient)(base_url=args.base_url, token=args.token, agent_source=agent_src) as client:
        if action == "stage":
            res = client.stage_social_media(args.file_path)
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        if action == "schedule":
            body = _read_text_arg(args.body, args.body_file, allow_stdin=False)
            pid = _resolve_profile_id(client, args.profile) if args.profile else None
            res = _call_social_calendar(
                lambda: client.schedule_social_post(
                    args.title,
                    content_body=body,
                    media_paths=args.media or None,
                    media_urls=args.media_url or None,
                    profile_id=pid,
                    platform=args.platform,
                    scheduled_at=args.at or "",
                    target_url=args.target_url or "",
                    jitter_minutes=args.jitter,
                    slice_duration_min=args.slice_min,
                    swap_out_after=not args.no_swap_out,
                    publish_mode="draft" if args.draft else "auto",
                    run_now=args.run_now,
                )
            )
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        if action == "fanout":
            body = _read_text_arg(args.body, args.body_file, allow_stdin=False)
            pids = _resolve_profile_ids(client, args.profiles)
            if not pids:
                raise ValueError("Provide at least one profile via --profiles.")
            res = _call_social_calendar(
                lambda: client.fanout_social_post(
                    args.title,
                    pids,
                    content_body=body,
                    media_paths=args.media or None,
                    media_urls=args.media_url or None,
                    platform=args.platform or "",
                    scheduled_at=args.at or "",
                    target_url=args.target_url or "",
                    stagger_minutes=args.stagger,
                    jitter_minutes=args.jitter,
                    auto_match_platform=not args.no_auto_match,
                    slice_duration_min=args.slice_min,
                    swap_out_after=not args.no_swap_out,
                    publish_mode="draft" if args.draft else "auto",
                )
            )
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        if action == "batch":
            raw_json = (
                Path(args.file).expanduser().read_text(encoding="utf-8")
                if args.file and args.file != "-"
                else sys.stdin.read()
            )
            if not raw_json.strip():
                raise ValueError("Provide a JSON array of items via --file or stdin.")
            parsed = json.loads(raw_json)
            raw_items = parsed.get("items") if isinstance(parsed, dict) else parsed
            if not isinstance(raw_items, list) or not raw_items:
                raise ValueError("Batch input must be a non-empty JSON array (or {\"items\": [...]}).")
            resolved_items: list[dict[str, Any]] = []
            for raw in raw_items:
                if not isinstance(raw, dict):
                    raise ValueError("Each batch item must be a JSON object.")
                entry = dict(raw)
                prof_ref = str(entry.pop("profile", "") or "").strip()
                if prof_ref and not entry.get("profile_id"):
                    entry["profile_id"] = _resolve_profile_id(client, prof_ref)
                resolved_items.append(entry)
            default_pid = _resolve_profile_id(client, args.profile) if args.profile else None
            res = _call_social_calendar(
                lambda: client.batch_schedule_social_posts(
                    resolved_items,
                    profile_id=default_pid,
                    platform=args.platform,
                    start_at=args.start_at or "",
                    interval_minutes=args.interval,
                    jitter_minutes=args.jitter,
                    swap_out_after=not args.no_swap_out,
                    publish_mode="draft" if args.draft else "auto",
                )
            )
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        if action == "list":
            pid = _resolve_profile_id(client, args.profile) if args.profile else ""
            tasks = _call_social_calendar(
                lambda: client.list_social_calendar(month=args.month or "", profile_id=pid, status=args.status)
            )
            if args.format == "table":
                print(_format_social_calendar_table(tasks))
            else:
                print(json.dumps(tasks, ensure_ascii=False, indent=2))
            return 0

        if action == "run":
            res = _call_social_calendar(lambda: client.run_social_calendar_task(args.task_id))
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        if action == "delete":
            res = _call_social_calendar(lambda: client.delete_social_calendar_task(args.task_id))
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        if action == "pause":
            pid = _resolve_profile_id(client, args.profile) if args.profile else None
            res = _call_social_calendar(lambda: client.emergency_pause_social_calendar(profile_id=pid))
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        if action == "resume":
            res = _call_social_calendar(lambda: client.resume_paused_social_calendar())
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        raise ValueError(f"Unsupported social subcommand: {action}")


def _scopes_for_mcp_toolset(toolset: str) -> list[str]:
    mode = _normalize_mcp_toolset(toolset, default="safe")
    if mode == "full":
        return ["browser-control", "evaluate", "cookies"]
    if mode == "core":
        return ["browser-control", "evaluate"]
    return ["browser-control"]


def _mint_cli_mcp_tokens(
    targets: list[str] | None,
    *,
    toolset: str,
    base_url: str | None = None,
    token: str | None = None,
) -> dict[str, str]:
    """Mint revocable least-privilege ``msk_`` tokens from the local daemon during CLI install.

    Raises ``BrowserCLIError`` when the daemon is offline or does not return a
    scoped token: callers must never silently write an unscoped MCP config,
    because the MCP server would then fall back to the master ``api.token``.
    """
    agent_ids = _facade_attr("resolve_mcp_target_agents", resolve_mcp_target_agents)(targets=targets)
    if not agent_ids:
        return {}
    scopes = _scopes_for_mcp_toolset(toolset)
    minted: dict[str, str] = {}
    try:
        with _facade_attr("MoltskinClient", MoltskinClient)(base_url=base_url, token=token, timeout=3.0, agent_source="") as client:
            for aid in agent_ids:
                res = client._request(
                    "POST",
                    "/auth/tokens",
                    json={"name": f"MCP · {aid}", "scopes": scopes},
                )
                tok = str((res or {}).get("token") or "").strip()
                if not tok.startswith("msk_"):
                    raise BrowserCLIError(
                        "MCP_TOKEN_MINT_FAILED",
                        f"daemon did not return a scoped msk_ token for agent '{aid}'",
                    )
                minted[aid] = tok
    except BrowserCLIError:
        raise
    except Exception as exc:  # noqa: BLE001 - daemon offline or request rejected
        raise BrowserCLIError(
            "MCP_TOKEN_MINT_FAILED",
            "Cannot mint a least-privilege MCP token because the Moltskin daemon is unreachable "
            f"or rejected the request ({exc}). Start Moltskin / run `moltskin serve` and retry; "
            "pass --no-scoped-token only if you explicitly accept an MCP config that falls back "
            "to the master token."
        ) from exc
    return minted


def _cmd_install_skills(args: argparse.Namespace) -> int:
    targets = [t.strip().lower() for t in args.targets.split(",") if t.strip()] if args.targets else None
    with_mcp = bool(getattr(args, "with_mcp", False))
    toolset = str(getattr(args, "toolset", "safe") or "safe")
    tokens_map: dict[str, str] = {}
    if with_mcp and not getattr(args, "no_scoped_token", False):
        # Mint before installing anything so an offline daemon aborts cleanly.
        tokens_map = _mint_cli_mcp_tokens(
            targets, toolset=toolset, base_url=args.base_url, token=args.token
        )
    result = _facade_attr("install_skills", install_skills)(targets=targets, install_bin=not args.no_bin)
    if with_mcp:
        result["mcp"] = _facade_attr("install_mcp_configs", install_mcp_configs)(
            targets=targets,
            toolset=toolset,
            tokens_by_agent=tokens_map,
        )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def _cmd_install_mcp(args: argparse.Namespace) -> int:
    targets = [t.strip().lower() for t in args.targets.split(",") if t.strip()] if args.targets else None
    toolset = str(getattr(args, "toolset", "safe") or "safe")
    tokens_map = (
        {}
        if getattr(args, "no_scoped_token", False)
        else _mint_cli_mcp_tokens(
            targets, toolset=toolset, base_url=args.base_url, token=args.token
        )
    )
    result = _facade_attr("install_mcp_configs", install_mcp_configs)(
        targets=targets,
        toolset=toolset,
        auto_start=not getattr(args, "no_auto_start", False),
        tokens_by_agent=tokens_map,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="moltskin-browser",
        description="Code-driven batch browser CLI for Claude Code, Codex, Antigravity, Cursor & Windsurf.",
    )
    parser.add_argument("--base-url", default=None, help="Override Moltskin Core API URL")
    parser.add_argument("--token", default=None, help="Override Moltskin API token (prefer MOLTSKIN_TOKEN env var)")
    parser.add_argument("--agent", default=None, help="Override caller agent badge (antigravity|claude|codex|cursor|windsurf|openclaw|cli)")
    parser.add_argument("--session", default="", help="Session ID to isolate active-tab state across concurrent agents")
    sub = parser.add_subparsers(dest="command", required=True)

    p_status = sub.add_parser("status", help="Check Moltskin daemon, default browser, kernels and running profiles")
    p_status.set_defaults(func=_cmd_status)

    p_open = sub.add_parser("open", help="Launch or focus the Default Main Browser (optionally opening a URL)")
    p_open.add_argument("url", nargs="?", default="", help="Optional http(s) URL to open in a new tab")
    p_open.add_argument("--background", action="store_true", help="Do not steal foreground focus")
    p_open.set_defaults(func=_cmd_open)

    p_profiles = sub.add_parser("profiles", help="List existing fingerprint profiles in the control panel")
    p_profiles.add_argument("--running", action="store_true", help="Only show currently running profiles")
    p_profiles.add_argument("--group", "-g", default="", help="Filter by group name or group_id (e.g. '跨境品牌店铺')")
    p_profiles.add_argument("--tag", "-t", default="", help="Filter by profile tag")
    p_profiles.set_defaults(func=_cmd_profiles)

    p_help = sub.add_parser("help", help="Print the compact batch helper API reference")
    p_help.add_argument("topic", nargs="?", default="", help="Optional topic (profiles|tabs|inspect|interact|social|util)")
    p_help.set_defaults(func=lambda a: (print(format_api_help(a.topic)), 0)[1])

    p_run = sub.add_parser("run", help="Execute a batch browser script from stdin, -c, or -f")
    p_run.add_argument("--profile", "-p", default="", help="Profile name, ID, or #serial_number (e.g. '#2') to select/launch")
    p_run.add_argument("--create", action="store_true", help="Auto-create --profile if it does not exist (also implied by --proxy/--kernel/--os)")
    p_run.add_argument("--no-create", action="store_true", help="Fail if --profile does not already exist in the control panel")
    p_run.add_argument("--draft-only", action="store_true", help="Hard safety lock: block clicking publish/send/checkout buttons while allowing draft saves")
    p_run.add_argument("--session", default=argparse.SUPPRESS, help="Session ID to isolate active-tab state across concurrent agents")
    p_run.add_argument("--os", dest="os_family", default="auto", choices=("auto", "macos", "windows", "linux"), help="OS fingerprint preset when auto-creating a profile")
    p_run.add_argument("--kernel", default="", help="Chromium kernel version when auto-creating a profile (e.g. 159.0.8154.113)")
    p_run.add_argument("--proxy", default="", help="Proxy URI or pool ID (px_...) when auto-creating a profile")
    p_run.add_argument(
        "--mode",
        default="auto",
        choices=("auto", "fast", "human"),
        help="Input mode: auto (biometric on social/high-risk sites, fast on normal tasks), fast, or human",
    )
    p_run.add_argument("--fast", action="store_true", help="Shorthand for --mode fast (direct CDP input + no inter-action pause)")
    p_run.add_argument("--human", action="store_true", help="Shorthand for --mode human (always use biometric trajectories, typing & pacing)")
    p_run.add_argument("-c", "--code", default=None, help="Inline Python snippet")
    p_run.add_argument("-f", "--file", default="", help="Path to Python script file")
    p_run.set_defaults(func=_cmd_run)

    p_site = sub.add_parser(
        "site",
        help="11-platform structured CLI (youtube|x|tiktok|instagram|linkedin|amazon|reddit|threads|facebook|github|hn|list)",
    )
    p_site.add_argument("platform", help="Platform key/alias (youtube|x|tiktok|ig|linkedin|amazon|reddit|th|fb|github|hn) or 'list'")
    p_site.add_argument("action", nargs="?", default="", help="Platform action (e.g. search|trending|transcript|comments|product|thread|profile|hot|video|jobs|repo|top)")
    p_site.add_argument("query", nargs="*", help="Optional search query, URL, handle, or ASIN")
    p_site.add_argument("--profile", "-p", default="", help="Profile name or ID (auto-selects matching profile if omitted)")
    p_site.add_argument("--limit", "-n", type=int, default=8, help="Max structured items to return (default 8)")
    p_site.add_argument("--format", "-f", choices=("json", "md", "table"), default="json", help="Output format: json (default), md, or table")
    p_site.add_argument("--timeout", type=float, default=10.0, help="Max seconds to wait for results (default 10)")
    p_site.add_argument("--kernel", default="", help="Chromium kernel version when auto-creating a profile")
    p_site.add_argument("--proxy", default="", help="Proxy URL when auto-creating a profile")
    p_site.add_argument(
        "--mode",
        default="auto",
        choices=("auto", "fast", "human"),
        help="Input mode: auto (biometric on social/high-risk sites, fast on normal tasks), fast, or human",
    )
    p_site.add_argument("--fast", action="store_true", help="Shorthand for --mode fast (direct CDP input + no inter-action pause)")
    p_site.add_argument("--human", action="store_true", help="Shorthand for --mode human (always use biometric trajectories, typing & pacing)")
    p_site.set_defaults(func=_cmd_site)

    p_autofill = sub.add_parser("autofill", help="Human-type saved login credentials / 2FA / email or SMS OTP into the active page")
    p_autofill.add_argument("--profile", "-p", required=True, help="Profile name or ID (must be running on the target page)")
    p_autofill.add_argument("--submit", action="store_true", help="Press Enter / submit after filling")
    p_autofill.add_argument("--platform", default="", help="Optional platform key when a profile binds multiple accounts")
    p_autofill.add_argument("--target-id", default="", help="Optional specific tab target_id")
    p_autofill.add_argument("--speed", type=float, default=1.15, help="Typing speed multiplier (default 1.15)")
    p_autofill.add_argument("--email-otp", action="store_true", help="Fetch and fill the latest bound email OTP instead of password login")
    p_autofill.add_argument("--sms-otp", action="store_true", help="Fetch and fill the latest bound SMS OTP instead of password login")
    p_autofill.add_argument("--timeout", type=float, default=12.0, help="Seconds to wait for email/SMS OTP (default 12)")
    p_autofill.set_defaults(func=_cmd_autofill)

    p_totp = sub.add_parser("totp", help="Generate the current 6-digit RFC 6238 2FA TOTP code for a profile")
    p_totp.add_argument("--profile", "-p", required=True, help="Profile name or ID")
    p_totp.add_argument("--platform", default="", help="Optional platform key")
    p_totp.set_defaults(func=_cmd_totp)

    p_paste = sub.add_parser("paste-human", help="Type text character-by-character with biometric cadence (avoids Ctrl+V paste events)")
    p_paste.add_argument("--profile", "-p", required=True, help="Profile name or ID")
    p_paste.add_argument("--text", "-t", default=None, help="Text to type (or use --text-file / stdin)")
    p_paste.add_argument("--text-file", default="", help="Read text to type from a UTF-8 file")
    p_paste.add_argument("--selector", "-s", default="", help="Optional CSS selector to focus before typing")
    p_paste.add_argument("--clear", action="store_true", help="Clear existing field value before typing")
    p_paste.add_argument("--submit", action="store_true", help="Submit after typing")
    p_paste.add_argument("--target-id", default="", help="Optional specific tab target_id")
    p_paste.add_argument("--speed", type=float, default=1.2, help="Typing speed multiplier (default 1.2)")
    p_paste.set_defaults(func=_cmd_paste_human)

    p_warmup = sub.add_parser("warmup", help="Run Cookie Robot warm-up on one or more profiles to build organic browsing history")
    p_warmup.add_argument(
        "--profile",
        "--profiles",
        "-p",
        dest="profiles",
        action="append",
        required=True,
        help="Profile name(s) or ID(s) (repeatable or comma-separated)",
    )
    p_warmup.add_argument("--preset", default="social_global", help="Warm-up preset: social_global, ecommerce_us, tech_creator")
    p_warmup.add_argument("--url", dest="urls", action="append", default=[], help="Custom http(s) URL to visit (repeatable; overrides preset)")
    p_warmup.add_argument("--dwell", type=float, default=2.0, help="Seconds to dwell per URL (default 2.0)")
    p_warmup.add_argument("--scroll-rounds", type=int, default=2, help="Scroll rounds per URL (default 2)")
    p_warmup.set_defaults(func=_cmd_warmup)

    p_broadcast = sub.add_parser("broadcast", help="Synchronize an action across multiple open windows")
    p_broadcast.add_argument("action", choices=("navigate", "paste_same", "paste_unique", "scroll"), help="Synchronized action")
    p_broadcast.add_argument(
        "--profiles",
        "--profile",
        "-p",
        dest="profiles",
        action="append",
        default=[],
        help="Target profile name(s) or ID(s) (repeatable or comma-separated; defaults to all running windows)",
    )
    p_broadcast.add_argument("--url", default="", help="URL for action=navigate")
    p_broadcast.add_argument("--text", "-t", default=None, help="Shared text for action=paste_same")
    p_broadcast.add_argument("--text-file", default="", help="Read shared text from UTF-8 file for action=paste_same")
    p_broadcast.add_argument("--window-text", action="append", default=[], help="Per-window text for action=paste_unique (repeatable)")
    p_broadcast.add_argument("--texts-file", default="", help="JSON array or line-separated file of per-window texts for action=paste_unique")
    p_broadcast.add_argument("--selector", "-s", default="", help="Optional CSS selector to focus before typing/scrolling")
    p_broadcast.add_argument("--delta-y", type=float, default=500.0, help="Vertical scroll delta for action=scroll (default 500)")
    p_broadcast.add_argument("--clear", action="store_true", help="Clear existing field before typing")
    p_broadcast.add_argument("--submit", action="store_true", help="Submit after typing")
    p_broadcast.add_argument("--speed", type=float, default=1.3, help="Typing speed multiplier (default 1.3)")
    p_broadcast.set_defaults(func=_cmd_broadcast)

    p_arrange = sub.add_parser("arrange", help="Tile or cascade open browser windows on screen")
    p_arrange.add_argument("--layout", default="grid", choices=("grid", "horizontal", "cascade"), help="Window layout (default grid)")
    p_arrange.add_argument(
        "--profiles",
        "--profile",
        "-p",
        dest="profiles",
        action="append",
        default=[],
        help="Target profile name(s) or ID(s) (defaults to all running windows)",
    )
    p_arrange.add_argument("--screen-width", type=int, default=1728, help="Available screen width in px (default 1728)")
    p_arrange.add_argument("--screen-height", type=int, default=1040, help="Available screen height in px (default 1040)")
    p_arrange.add_argument("--columns", type=int, default=0, help="Grid column count (0 = auto)")
    p_arrange.set_defaults(func=_cmd_arrange)

    p_social = sub.add_parser("social", help="Social Operations Calendar: stage media, schedule, multi-window fanout, batch, list & run")
    social_sub = p_social.add_subparsers(dest="social_action", required=True)

    p_s_stage = social_sub.add_parser("stage", help="Ingest a local video/image into Moltskin's media vault")
    p_s_stage.add_argument("file_path", help="Local path to .mp4/.mov/.webm/.png/.jpg/.webp/.gif")
    p_s_stage.set_defaults(func=_cmd_social)

    p_s_sched = social_sub.add_parser("schedule", help="Schedule a single social post in the Social Calendar")
    p_s_sched.add_argument("--title", required=True, help="Post title / task summary")
    p_s_sched.add_argument("--body", default=None, help="Post caption / hashtags")
    p_s_sched.add_argument("--body-file", default="", help="Read caption / hashtags from UTF-8 file")
    p_s_sched.add_argument("--media", action="append", default=[], help="Local media path to auto-stage (repeatable)")
    p_s_sched.add_argument("--media-url", action="append", default=[], help="Already-staged /api/v1/social-ops/media/... URL (repeatable)")
    p_s_sched.add_argument("--profile", "-p", default="", help="Target profile name or ID")
    p_s_sched.add_argument("--platform", default="TikTok", help="Platform name (e.g. TikTok, Xiaohongshu, X, Instagram, YouTube, Douyin)")
    p_s_sched.add_argument("--at", default="", help="Scheduled local time YYYY-MM-DDTHH:MM (defaults to now)")
    p_s_sched.add_argument("--target-url", default="", help="Optional custom creator upload URL")
    p_s_sched.add_argument("--jitter", type=int, default=12, help="Random schedule jitter in minutes (default 12)")
    p_s_sched.add_argument("--slice-min", type=int, default=10, help="Time-slice duration in minutes (default 10)")
    p_s_sched.add_argument("--draft", action="store_true", help="Save as draft instead of auto-publishing")
    p_s_sched.add_argument("--no-swap-out", action="store_true", help="Keep window running after execution instead of swapping out")
    p_s_sched.add_argument("--run-now", action="store_true", help="Immediately execute the scheduled post after creating it")
    p_s_sched.set_defaults(func=_cmd_social)

    p_s_fanout = social_sub.add_parser("fanout", help="Fan out one post across multiple windows with staggered timing")
    p_s_fanout.add_argument("--title", required=True, help="Post title / task summary")
    p_s_fanout.add_argument(
        "--profiles",
        "--profile",
        "-p",
        dest="profiles",
        action="append",
        required=True,
        help="Target profile names or IDs (repeatable or comma-separated, max 30)",
    )
    p_s_fanout.add_argument("--body", default=None, help="Post caption / hashtags")
    p_s_fanout.add_argument("--body-file", default="", help="Read caption / hashtags from UTF-8 file")
    p_s_fanout.add_argument("--media", action="append", default=[], help="Local media path to auto-stage (repeatable)")
    p_s_fanout.add_argument("--media-url", action="append", default=[], help="Already-staged media URL (repeatable)")
    p_s_fanout.add_argument("--platform", default="", help="Fallback platform when a profile has no bound social_platform")
    p_s_fanout.add_argument("--at", default="", help="First window start time YYYY-MM-DDTHH:MM (defaults to now)")
    p_s_fanout.add_argument("--target-url", default="", help="Optional custom creator upload URL")
    p_s_fanout.add_argument("--stagger", type=int, default=15, help="Minutes between consecutive windows (default 15)")
    p_s_fanout.add_argument("--jitter", type=int, default=12, help="Random jitter in minutes (default 12)")
    p_s_fanout.add_argument("--no-auto-match", action="store_true", help="Do not auto-match each window's bound social platform")
    p_s_fanout.add_argument("--slice-min", type=int, default=10, help="Time-slice duration in minutes (default 10)")
    p_s_fanout.add_argument("--draft", action="store_true", help="Save as draft instead of auto-publishing")
    p_s_fanout.add_argument("--no-swap-out", action="store_true", help="Keep windows running after execution")
    p_s_fanout.set_defaults(func=_cmd_social)

    p_s_batch = social_sub.add_parser("batch", help="Batch-schedule up to 60 posts from a JSON file or stdin")
    p_s_batch.add_argument("--file", "-f", default="-", help="JSON file path (array or {items:[...]}); '-' reads stdin")
    p_s_batch.add_argument("--profile", "-p", default="", help="Default profile name or ID for items without profile/profile_id")
    p_s_batch.add_argument("--platform", default="TikTok", help="Default platform (default TikTok)")
    p_s_batch.add_argument("--start-at", default="", help="First slot time YYYY-MM-DDTHH:MM")
    p_s_batch.add_argument("--interval", type=int, default=720, help="Minutes between items without scheduled_at (default 720)")
    p_s_batch.add_argument("--jitter", type=int, default=12, help="Random jitter in minutes (default 12)")
    p_s_batch.add_argument("--draft", action="store_true", help="Save as draft instead of auto-publishing")
    p_s_batch.add_argument("--no-swap-out", action="store_true", help="Keep windows running after execution")
    p_s_batch.set_defaults(func=_cmd_social)

    p_s_list = social_sub.add_parser("list", help="List scheduled or completed Social Calendar tasks")
    p_s_list.add_argument("--month", default="", help="Filter by month YYYY-MM")
    p_s_list.add_argument("--profile", "-p", default="", help="Filter by profile name or ID")
    p_s_list.add_argument("--status", default="all", help="Filter by status (all|scheduled|completed|failed|paused|draft)")
    p_s_list.add_argument("--format", "-f", choices=("json", "table"), default="json", help="Output format (default json)")
    p_s_list.set_defaults(func=_cmd_social)

    p_s_run = social_sub.add_parser("run", help="Immediately execute a scheduled Social Calendar task")
    p_s_run.add_argument("task_id", help="Calendar task ID")
    p_s_run.set_defaults(func=_cmd_social)

    p_s_del = social_sub.add_parser("delete", help="Delete a Social Calendar task")
    p_s_del.add_argument("task_id", help="Calendar task ID")
    p_s_del.set_defaults(func=_cmd_social)

    p_s_pause = social_sub.add_parser("pause", help="Emergency-pause all scheduled posts (optionally for one profile)")
    p_s_pause.add_argument("--profile", "-p", default="", help="Optional profile name or ID to pause")
    p_s_pause.set_defaults(func=_cmd_social)

    p_s_resume = social_sub.add_parser("resume", help="Resume emergency-paused Social Calendar tasks")
    p_s_resume.set_defaults(func=_cmd_social)

    p_skill = sub.add_parser("skill", help="Print the live version-matched AI agent usage guide")
    p_skill.set_defaults(func=_cmd_skill)

    p_inst = sub.add_parser("install-skills", help="Install moltskin-browser skill for Claude Code, Codex, Antigravity, Cursor, Windsurf & OpenClaw")
    p_inst.add_argument("--targets", default="", help="Comma-separated subset: claude,codex,antigravity,cursor,windsurf,openclaw")
    p_inst.add_argument("--no-bin", action="store_true", help="Skip installing ~/.local/bin/moltskin-browser wrapper")
    p_inst.add_argument("--with-mcp", action="store_true", help="Also configure Moltskin MCP server for selected agents")
    p_inst.add_argument("--toolset", default="safe", choices=("safe", "core", "full"), help="MCP toolset when --with-mcp is set (default: safe)")
    p_inst.add_argument("--no-scoped-token", action="store_true", help="Skip auto-minting a least-privilege msk_ token (MCP then falls back to the local master token)")
    p_inst.set_defaults(func=_cmd_install_skills)

    p_mcp_inst = sub.add_parser("install-mcp", help="Configure Moltskin MCP server for Antigravity, Codex, Claude Code, Cursor & Windsurf")
    p_mcp_inst.add_argument("--targets", default="", help="Comma-separated subset: claude,codex,antigravity,cursor,windsurf")
    p_mcp_inst.add_argument("--toolset", default="safe", choices=("safe", "core", "full"), help="Expose 'safe' (least-privilege, default), 'core' (~32 tools), or 'full'")
    p_mcp_inst.add_argument("--no-auto-start", action="store_true", help="Do not pass --auto-start to MCP server")
    p_mcp_inst.add_argument("--no-scoped-token", action="store_true", help="Skip auto-minting a least-privilege msk_ token (MCP then falls back to the local master token)")
    p_mcp_inst.set_defaults(func=_cmd_install_mcp)

    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except httpx.ConnectError as exc:
        print(
            f"ERROR: DAEMON_OFFLINE: Cannot connect to Moltskin daemon ({exc}). Start Moltskin Desktop or run `moltskin serve`.",
            file=sys.stderr,
        )
        return 4
    except httpx.TimeoutException as exc:
        print(f"ERROR: REQUEST_TIMEOUT: {exc}", file=sys.stderr)
        return 3
    except (BrowserCLIError, MoltskinError, ValueError, FileNotFoundError, OSError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

