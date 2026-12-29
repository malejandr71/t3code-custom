"""Top-level `moltskin` CLI for PyPI / uvx developers.

Commands:
    moltskin install [--version 159.0.8154.59] [--force]
    moltskin kernels
    moltskin launch [--profile NAME] [--proxy URL] [--url URL] [--headless]
    moltskin serve [--host 127.0.0.1] [--port 8765]
    moltskin mcp
    moltskin browser <args...>
    moltskin version
"""

from __future__ import annotations

import argparse
import json
import signal
import sys
import time

from moltskin._chromium import native as chromium_native

from . import __version__
from .services.core import config, kernel_manager
from .standalone import install_kernel, launch_browser, recommended_kernel_version


def _cmd_install(args: argparse.Namespace) -> int:
    ver = (args.version or "").strip() or recommended_kernel_version()
    build = install_kernel(ver, force=bool(args.force), show_progress=not args.quiet)
    print(f"Moltskin Chromium {build.version} ready ({len(build.capabilities)} native capabilities)")
    print(f"Binary: {build.binary}")
    return 0


def _cmd_kernels(args: argparse.Namespace) -> int:
    info = kernel_manager.list_kernels()
    if args.json:
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return 0
    print(f"Platform:    {info['platform']}")
    print(f"Kernels dir: {info['kernels_dir']}")
    print(f"Default:     {info['default_version'] or '(none installed — run `moltskin install`)'}")
    print()
    for item in info["kernels"]:
        mark = "*" if item["is_default"] else ("+" if item["installed"] else "-")
        status = (
            f"installed ({item['capabilities_count']} caps)"
            if item["installed"]
            else (f"available ({item['download_size_mb']:.0f} MB)" if item["download_available"] else "source-only")
        )
        print(f"  [{mark}] {item['version']:14s}  {item['channel_label']:22s}  {status}")
    return 0


def _cmd_launch(args: argparse.Namespace) -> int:
    browser = launch_browser(
        profile=args.profile or None,
        proxy=args.proxy or "",
        os_family=args.os,
        kernel_version=args.kernel or "",
        headless=bool(args.headless),
        language=args.language or "",
        timezone=args.timezone or "",
        window_size=args.window_size or "",
        webrtc_policy=args.webrtc_policy or "",
        webrtc_public_ip=args.webrtc_public_ip or "",
        do_not_track=args.do_not_track or "default",
        gpu_mode=args.gpu_mode or "default",
        startup_urls=tuple(args.url or ()),
        badge_text=args.badge or "",
        badge_color=args.badge_color or "",
        auto_install=not args.no_install,
        show_progress=not args.quiet,
    )
    stopping = False

    def _on_signal(_signum: int, _frame: object) -> None:
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGINT, _on_signal)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _on_signal)

    try:
        if args.json:
            print(
                json.dumps(
                    {
                        "pid": browser.pid,
                        "cdp_url": browser.cdp_url,
                        "ws_url": browser.ws_url,
                        "profile_dir": str(browser.profile_dir),
                        "chromium_version": browser.chromium_version,
                        "capabilities": len(browser.capabilities),
                    },
                    ensure_ascii=False,
                ),
                flush=True,
            )
        else:
            print(f"Moltskin Chromium {browser.chromium_version} running (PID {browser.pid})", flush=True)
            print(f"  CDP URL: {browser.cdp_url}", flush=True)
            print(f"  WS  URL: {browser.ws_url}", flush=True)
            print(f"  Profile: {browser.profile_dir}", flush=True)
            print("Press Ctrl+C to stop.", flush=True)
        while not stopping and browser.is_running():
            time.sleep(0.25)
    finally:
        browser.close()
    return 0


def _cmd_serve(args: argparse.Namespace) -> int:
    import uvicorn

    if args.port:
        config.PORT = int(args.port)
    uvicorn.run(
        "moltskin.services.core.main:app",
        host=args.host,
        port=int(args.port or config.PORT),
        log_level="warning" if args.quiet else "info",
    )
    return 0


def _cmd_mcp(args: argparse.Namespace) -> int:
    import os
    from .services.core.mcp_server import main as mcp_main

    mcp_argv: list[str] = [
        "--host",
        str(args.host),
        "--port",
        str(args.port),
    ]
    if args.transport is not None:
        mcp_argv.extend(["--transport", str(args.transport)])
    elif not os.environ.get("MOLTSKIN_MCP_TRANSPORT"):
        mcp_argv.extend(["--transport", "stdio"])
    if args.toolset is not None:
        mcp_argv.extend(["--toolset", str(args.toolset)])
    elif not os.environ.get("MOLTSKIN_MCP_TOOLSET"):
        mcp_argv.extend(["--toolset", "safe"])
    if args.auto_start:
        mcp_argv.append("--auto-start")
    mcp_main(mcp_argv)
    return 0


def _cmd_kernel_args(args: argparse.Namespace) -> int:
    import shlex
    from .standalone import build_kernel_args

    payload = build_kernel_args(
        os_family=args.os,
        seed=args.seed,
        language=args.language,
        timezone=args.timezone,
        window_size=args.window_size,
        proxy_server=args.proxy,
        webrtc_policy=args.webrtc_policy,
        webrtc_public_ip=args.webrtc_public_ip,
        geolocation=args.geolocation,
        local_fonts=args.local_fonts,
        canvas_noise=not args.no_canvas_noise,
        audio_noise=not args.no_audio_noise,
        headless=args.headless,
        profile_dir=args.profile_dir or None,
        kernel_version=args.kernel,
    )
    if args.format == "lines":
        for item in payload["args"]:
            print(item)
        return 0
    if args.format == "shell":
        parts = []
        if payload["env"].get("TZ"):
            parts.append(f"TZ={shlex.quote(payload['env']['TZ'])}")
        parts.append(shlex.quote(payload["binary"] or "chrome"))
        parts.extend(shlex.quote(item) for item in payload["args"])
        print(" ".join(parts))
        return 0
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


def _cmd_version(args: argparse.Namespace) -> int:
    try:
        build = chromium_native.resolve_build("")
    except (FileNotFoundError, ValueError, OSError):
        build = None
    if args.json:
        print(
            json.dumps(
                {
                    "moltskin": __version__,
                    "chromium": build.version if build else None,
                    "binary": str(build.binary) if build else None,
                    "capabilities": len(build.capabilities) if build else 0,
                    "data_dir": str(config.DATA_DIR),
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0
    print(f"Moltskin {__version__}")
    if build:
        print(f"Chromium {build.version} ({len(build.capabilities)} native capabilities) — {build.binary}")
    else:
        print("Chromium: not installed (run `moltskin install`)")
    return 0


def main(argv: list[str] | None = None) -> int:
    raw = list(sys.argv[1:] if argv is None else argv)
    if raw and raw[0] == "browser":
        from .browser_cli import main as browser_cli_main

        return int(browser_cli_main(raw[1:]))

    parser = argparse.ArgumentParser(
        prog="moltskin",
        description="Moltskin — Open-source anti-detect Chromium for multi-account isolation & AI Agents.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_inst = sub.add_parser("install", help="Download & SHA-256 verify the patched Moltskin Chromium kernel")
    p_inst.add_argument("--version", default="", help="Specific Chromium version (default: recommended 159)")
    p_inst.add_argument("--force", action="store_true", help="Re-download even if already installed")
    p_inst.add_argument("-q", "--quiet", action="store_true", help="Suppress download progress output")
    p_inst.set_defaults(func=_cmd_install)

    p_kern = sub.add_parser("kernels", help="List installed and downloadable Moltskin Chromium kernels")
    p_kern.add_argument("--json", action="store_true", help="Output JSON")
    p_kern.set_defaults(func=_cmd_kernels)

    p_kargs = sub.add_parser(
        "kernel-args",
        help="Generate coherent --moltskin-* launch flags for bare-kernel Playwright/Puppeteer/DrissionPage/Go/Rust integration",
    )
    p_kargs.add_argument("--os", default="auto", choices=("auto", "macos", "windows", "linux", "android", "ios"), help="Target OS fingerprint family")
    p_kargs.add_argument("--seed", default=None, help="Deterministic seed (integer or profile name) for reproducible hardware & noise flags")
    p_kargs.add_argument("--language", default="", help="Browser language (e.g. en-US, ja-JP)")
    p_kargs.add_argument("--timezone", default="", help="IANA timezone (emitted in env.TZ, e.g. America/New_York)")
    p_kargs.add_argument("--window-size", default="", help="Window size preset (e.g. 1440x900)")
    p_kargs.add_argument("--proxy", default="", help="Proxy server URL without credentials (e.g. socks5://127.0.0.1:1080)")
    p_kargs.add_argument("--webrtc-policy", default="", choices=("", "standard", "proxy", "forward", "local", "disabled"), help="WebRTC IP protection policy")
    p_kargs.add_argument("--webrtc-public-ip", default="", help="Exit IPv4/IPv6 to synthesize in WebRTC proxy mode")
    p_kargs.add_argument("--geolocation", default="", help="'blocked' or 'lat,lon[,accuracy]' (e.g. '37.7749,-122.4194,25')")
    p_kargs.add_argument("--local-fonts", default="restricted", choices=("restricted", "standard"), help="Local font policy (default: restricted)")
    p_kargs.add_argument("--no-canvas-noise", action="store_true", help="Disable deterministic Canvas/WebGL pixel noise flag")
    p_kargs.add_argument("--no-audio-noise", action="store_true", help="Disable deterministic AudioContext noise flag")
    p_kargs.add_argument("--profile-dir", default="", help="Optional --user-data-dir path to include in args")
    p_kargs.add_argument("--kernel", default="", help="Specific installed Chromium version")
    p_kargs.add_argument("--headless", action="store_true", help="Include --headless")
    p_kargs.add_argument("--format", default="json", choices=("json", "lines", "shell"), help="Output format (default: json)")
    p_kargs.set_defaults(func=_cmd_kernel_args)

    p_launch = sub.add_parser("launch", help="Launch a standalone stealth Chromium profile (no daemon required)")
    p_launch.add_argument("--profile", "-p", default="", help="Persistent profile name or directory path (default: temp)")
    p_launch.add_argument("--proxy", default="", help="Proxy URL (http/https/socks5, optional user:pass)")
    p_launch.add_argument("--os", default="auto", choices=("auto", "macos", "windows", "linux", "android", "ios"), help="Fingerprint OS family")
    p_launch.add_argument("--kernel", default="", help="Specific Chromium version")
    p_launch.add_argument("--headless", action="store_true", help="Launch in headless mode")
    p_launch.add_argument("--language", default="", help="Browser language (e.g. en-US, zh-CN)")
    p_launch.add_argument("--timezone", default="", help="IANA timezone (e.g. America/New_York)")
    p_launch.add_argument("--window-size", default="", help="Window size preset (e.g. 1440x900)")
    p_launch.add_argument(
        "--webrtc-policy",
        default="",
        choices=("", "standard", "proxy", "forward", "local", "disabled"),
        help="WebRTC IP protection policy (default: proxy when --proxy is set, else standard)",
    )
    p_launch.add_argument("--webrtc-public-ip", default="", help="Custom WebRTC public IPv4/IPv6 (proxy mode)")
    p_launch.add_argument("--do-not-track", default="default", choices=("default", "on", "off"), help="Do Not Track (DNT) setting")
    p_launch.add_argument("--gpu-mode", default="default", choices=("default", "enabled", "disabled"), help="GPU hardware acceleration mode")
    p_launch.add_argument("--url", action="append", help="Startup URL (repeatable)")
    p_launch.add_argument("--badge", default="", help="Native toolbar & Dock/Taskbar badge text")
    p_launch.add_argument("--badge-color", default="", help="Badge hex color, 'plain', or 'none'")
    p_launch.add_argument("--no-install", action="store_true", help="Fail instead of auto-downloading missing kernel")
    p_launch.add_argument("--json", action="store_true", help="Output JSON launch info")
    p_launch.add_argument("-q", "--quiet", action="store_true", help="Suppress progress output")
    p_launch.set_defaults(func=_cmd_launch)

    p_serve = sub.add_parser("serve", help="Run the local Moltskin FastAPI service")
    p_serve.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    p_serve.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765)")
    p_serve.add_argument("-q", "--quiet", action="store_true", help="Reduce HTTP log verbosity")
    p_serve.set_defaults(func=_cmd_serve)

    p_mcp = sub.add_parser("mcp", help="Run the Moltskin MCP server for Antigravity / Codex / Claude Code / Cursor")
    p_mcp.add_argument("--transport", default=None, choices=("stdio", "streamable-http", "sse"), help="MCP transport (default: MOLTSKIN_MCP_TRANSPORT or stdio)")
    p_mcp.add_argument("--toolset", default=None, choices=("safe", "core", "full"), help="Expose 'safe', 'core', or 'full' (default: MOLTSKIN_MCP_TOOLSET or full)")
    p_mcp.add_argument("--host", default="127.0.0.1", help="Host for streamable-http/sse transport")
    p_mcp.add_argument("--port", type=int, default=8766, help="Port for streamable-http/sse transport")
    p_mcp.add_argument("--auto-start", action="store_true", help="Auto-start local Moltskin daemon if stopped")
    p_mcp.set_defaults(func=_cmd_mcp)

    p_ver = sub.add_parser("version", help="Print Moltskin and Chromium kernel version")
    p_ver.add_argument("--json", action="store_true", help="Output JSON")
    p_ver.set_defaults(func=_cmd_version)

    args = parser.parse_args(raw)
    try:
        return int(args.func(args))
    except (ValueError, RuntimeError, FileNotFoundError, kernel_manager.KernelError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
