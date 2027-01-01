"""Agent skill & MCP configuration installer and live skill guide renderer."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
from typing import Any

from . import _facade_attr
from .schema import ROOT, SKILL_SOURCE_DIR, _PACKAGED_SKILL_DIR

# ---- Skill & MCP installer --------------------------------------------------

AGENT_META: tuple[dict[str, Any], ...] = (
    {"id": "claude", "name": "Claude Code", "home_dir": ".claude", "mcp_format": "json"},
    {"id": "codex", "name": "Codex CLI", "home_dir": ".codex", "alt_home_dirs": (".agents",), "mcp_format": "toml"},
    {"id": "antigravity", "name": "Antigravity", "home_dir": ".gemini", "mcp_format": "json"},
    {"id": "cursor", "name": "Cursor", "home_dir": ".cursor", "mcp_format": "json"},
    {"id": "windsurf", "name": "Windsurf", "home_dir": ".codeium/windsurf", "mcp_format": "json"},
    {"id": "openclaw", "name": "OpenClaw", "home_dir": ".openclaw", "mcp_format": ""},
)


def _resolve_skill_source_dir() -> Path:
    src = _facade_attr("SKILL_SOURCE_DIR", SKILL_SOURCE_DIR)
    if (src / "SKILL.md").is_file():
        return src
    if (_PACKAGED_SKILL_DIR / "SKILL.md").is_file():
        return _PACKAGED_SKILL_DIR
    return _facade_attr("SKILL_SOURCE_DIR", SKILL_SOURCE_DIR)


def default_skill_targets(home: Path | None = None) -> dict[str, Path]:
    h = home or Path.home()
    return {
        "claude": h / ".claude" / "skills" / "moltskin-browser",
        "codex": h / ".codex" / "skills" / "moltskin-browser",
        "antigravity": h / ".gemini" / "config" / "skills" / "moltskin-browser",
        "cursor": h / ".cursor" / "skills" / "moltskin-browser",
        "windsurf": h / ".codeium" / "windsurf" / "skills" / "moltskin-browser",
        "openclaw": h / ".openclaw" / "skills" / "moltskin-browser",
    }


def _extra_skill_targets(home: Path | None = None) -> dict[str, list[Path]]:
    """Additional modern Agent Skills paths mirrored on install (e.g. Codex ~/.agents/skills)."""
    h = home or Path.home()
    return {
        "codex": [h / ".agents" / "skills" / "moltskin-browser"],
    }


def default_mcp_config_paths(home: Path | None = None) -> dict[str, Path]:
    h = home or Path.home()
    return {
        "claude": h / ".claude.json",
        "codex": h / ".codex" / "config.toml",
        "antigravity": h / ".gemini" / "antigravity" / "mcp_config.json",
        "cursor": h / ".cursor" / "mcp.json",
        "windsurf": h / ".codeium" / "windsurf" / "mcp_config.json",
    }


def _skill_bin_path(home: Path) -> Path:
    name = "moltskin-browser.cmd" if sys.platform == "win32" else "moltskin-browser"
    return home / ".local" / "bin" / name


def _mcp_bin_path(home: Path) -> Path:
    name = "moltskin-mcp.cmd" if sys.platform == "win32" else "moltskin-mcp"
    return home / ".local" / "bin" / name


def _write_cli_wrapper(bin_path: Path, module_name: str) -> None:
    bin_path.parent.mkdir(parents=True, exist_ok=True)
    py_exec = _facade_attr("_find_python_executable", _find_python_executable)()
    py_home = os.environ.get("PYTHONHOME", "")
    ld_lib = os.environ.get("LD_LIBRARY_PATH", "")
    if sys.platform == "win32":
        wrapper = (
            "@echo off\r\n"
            "chcp 65001 >nul\r\n"
            f'set "PYTHONPATH={_facade_attr("ROOT", ROOT)};%PYTHONPATH%"\r\n'
            f'"{py_exec}" -m {module_name} %*\r\n'
        )
        bin_path.write_text(wrapper, encoding="utf-8", newline="")
    else:
        lines = ["#!/usr/bin/env bash", "set -euo pipefail", f'export PYTHONPATH="{ROOT}:${{PYTHONPATH:-}}"']
        if py_home:
            lines.append(f'export PYTHONHOME="{py_home}"')
        if ld_lib:
            lines.append(f'export LD_LIBRARY_PATH="{ld_lib}:${{LD_LIBRARY_PATH:-}}"')
        lines.append(f'exec "{py_exec}" -m {module_name} "$@"')
        bin_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        bin_path.chmod(bin_path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _normalize_mcp_toolset(toolset: str | None, *, default: str = "safe") -> str:
    val = str(toolset or "").strip().lower()
    if val in ("safe", "core", "full"):
        return val
    return default


def _inspect_mcp_config(agent_id: str, cfg_path: Path) -> dict[str, Any]:
    empty = {"installed": False, "toolset": "", "scoped": False, "token_prefix": ""}
    if not cfg_path.is_file():
        return empty
    try:
        raw = cfg_path.read_text(encoding="utf-8")
    except OSError:
        return empty
    if agent_id == "codex":
        m_sec = re.search(r"(?ms)^\[mcp_servers\.moltskin\]\s*\n(.*?)(?=^\[|\Z)", raw)
        if not m_sec:
            return empty
        body = m_sec.group(1)
        m_ts = re.search(r'"--toolset"\s*,\s*"(safe|core|full)"', body)
        toolset = m_ts.group(1) if m_ts else "full"
        m_env = re.search(r"(?ms)^\[mcp_servers\.moltskin\.env\]\s*\n(.*?)(?=^\[|\Z)", raw)
        tok = ""
        if m_env:
            m_tok = re.search(r'^\s*MOLTSKIN_TOKEN\s*=\s*"([^"]+)"', m_env.group(1), re.MULTILINE)
            if m_tok:
                tok = m_tok.group(1).strip()
        scoped = tok.startswith("msk_")
        return {
            "installed": True,
            "toolset": toolset,
            "scoped": scoped,
            "token_prefix": tok[:12] if scoped else "",
        }
    try:
        data = json.loads(raw) if raw.strip() else {}
    except ValueError:
        return empty
    servers = data.get("mcpServers") if isinstance(data, dict) else None
    entry = servers.get("moltskin") if isinstance(servers, dict) else None
    if not isinstance(entry, dict):
        return empty
    args_list = entry.get("args") if isinstance(entry.get("args"), list) else []
    toolset = "full"
    for i, item in enumerate(args_list):
        if item == "--toolset" and i + 1 < len(args_list):
            cand = str(args_list[i + 1]).strip().lower()
            if cand in ("safe", "core", "full"):
                toolset = cand
            break
    env_dict = entry.get("env") if isinstance(entry.get("env"), dict) else {}
    tok = str(env_dict.get("MOLTSKIN_TOKEN") or "").strip()
    scoped = tok.startswith("msk_")
    return {
        "installed": True,
        "toolset": toolset,
        "scoped": scoped,
        "token_prefix": tok[:12] if scoped else "",
    }


def _is_mcp_configured(agent_id: str, cfg_path: Path) -> bool:
    return bool(_inspect_mcp_config(agent_id, cfg_path)["installed"])


def _build_mcp_server_entry(
    home: Path,
    *,
    toolset: str = "safe",
    auto_start: bool = True,
    token: str | None = None,
) -> dict[str, Any]:
    mcp_bin = _mcp_bin_path(home)
    if not mcp_bin.exists():
        _write_cli_wrapper(mcp_bin, "moltskin.services.core.mcp_server")
    eff_toolset = _normalize_mcp_toolset(toolset, default="safe")
    args = ["--toolset", eff_toolset]
    if auto_start:
        args.append("--auto-start")
    entry: dict[str, Any] = {"command": str(mcp_bin), "args": args}
    clean_tok = str(token or "").strip()
    if clean_tok:
        entry["env"] = {"MOLTSKIN_TOKEN": clean_tok}
    return entry


def _mcp_command_preview(home: Path, *, toolset: str = "safe") -> str:
    mcp_bin = _mcp_bin_path(home)
    eff_toolset = _normalize_mcp_toolset(toolset, default="safe")
    if mcp_bin.exists():
        return f'claude mcp add moltskin -- "{mcp_bin}" --toolset {eff_toolset} --auto-start'
    py_exec = _facade_attr("_find_python_executable", _find_python_executable)()
    mcp_script = ROOT / "moltskin" / "services" / "core" / "mcp_server.py"
    return f'claude mcp add moltskin -- "{py_exec}" "{mcp_script}" --toolset {eff_toolset} --auto-start'


def detect_agent_skills(home: Path | None = None) -> dict[str, Any]:
    h = home or Path.home()
    src_dir = _resolve_skill_source_dir()
    src_skill = src_dir / "SKILL.md"
    src_bytes = src_skill.read_bytes() if src_skill.is_file() else b""
    targets = default_skill_targets(h)
    extras = _extra_skill_targets(h)
    mcp_paths = _facade_attr("default_mcp_config_paths", default_mcp_config_paths)(h)
    bin_path = _skill_bin_path(h)
    mcp_bin = _mcp_bin_path(h)
    agents: list[dict[str, Any]] = []
    for meta in AGENT_META:
        aid = meta["id"]
        dest = targets[aid]
        extra_list = extras.get(aid, [])
        detected = (h / meta["home_dir"]).exists() or any((h / d).exists() for d in meta.get("alt_home_dirs", ()))
        symlink_broken = dest.is_symlink() and not dest.exists()
        dest_skill = dest / "SKILL.md"
        installed = dest_skill.is_file()
        outdated = False
        if installed and src_bytes and not dest.is_symlink():
            try:
                outdated = dest_skill.read_bytes() != src_bytes
            except OSError:
                outdated = False
        mcp_cfg = mcp_paths.get(aid)
        mcp_supported = bool(meta.get("mcp_format")) and mcp_cfg is not None
        mcp_info = (
            _inspect_mcp_config(aid, mcp_cfg)
            if (mcp_supported and mcp_cfg is not None)
            else {"installed": False, "toolset": "", "scoped": False, "token_prefix": ""}
        )
        agents.append(
            {
                "id": aid,
                "name": meta["name"],
                "detected": detected,
                "installed": installed,
                "skill_outdated": outdated,
                "symlink_broken": symlink_broken,
                "skill_path": str(dest),
                "extra_skill_paths": [str(p) for p in extra_list],
                "mcp_supported": mcp_supported,
                "mcp_installed": bool(mcp_info["installed"]),
                "mcp_toolset": str(mcp_info["toolset"]),
                "mcp_scoped": bool(mcp_info["scoped"]),
                "mcp_token_prefix": str(mcp_info["token_prefix"]),
                "mcp_config_path": str(mcp_cfg) if mcp_cfg is not None else "",
            }
        )
    return {
        "skill_source": str(src_dir),
        "bin_path": str(bin_path),
        "bin_installed": bin_path.exists(),
        "bin_in_path": bool(shutil.which("moltskin-browser")),
        "mcp_bin_path": str(mcp_bin),
        "mcp_bin_installed": mcp_bin.exists(),
        "mcp_command": _mcp_command_preview(h),
        "agents": agents,
    }


def _find_python_executable() -> str:
    for rel in ((".venv", "bin", "python"), (".venv", "Scripts", "python.exe")):
        venv_py = ROOT.joinpath(*rel)
        if venv_py.exists():
            return str(venv_py)
    return sys.executable


def _link_or_copy_skill(src_dir: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_symlink() or dest.exists():
        if dest.is_symlink():
            dest.unlink()
        elif dest.is_dir():
            shutil.copytree(src_dir, dest, dirs_exist_ok=True)
            return
        else:
            dest.unlink()
    if sys.platform == "win32":
        shutil.copytree(src_dir, dest, dirs_exist_ok=True)
    else:
        try:
            dest.symlink_to(src_dir)
        except OSError:
            shutil.copytree(src_dir, dest, dirs_exist_ok=True)


def _ensure_bin_dir_on_user_path(bin_dir: Path) -> bool:
    """Best-effort user-level PATH registration for ~/.local/bin (real installs only, zero sudo)."""
    bin_str = str(bin_dir)
    path_entries = [p.strip() for p in os.environ.get("PATH", "").split(os.pathsep) if p.strip()]
    norm_target = os.path.normcase(os.path.normpath(bin_str))
    already_in_env = any(os.path.normcase(os.path.normpath(p)) == norm_target for p in path_entries)
    if not already_in_env:
        os.environ["PATH"] = f"{bin_str}{os.pathsep}{os.environ.get('PATH', '')}".rstrip(os.pathsep)

    if sys.platform == "win32":
        try:
            import ctypes
            import winreg

            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment", 0, winreg.KEY_READ | winreg.KEY_WRITE) as key:
                try:
                    cur_val, val_type = winreg.QueryValueEx(key, "Path")
                except FileNotFoundError:
                    cur_val, val_type = "", winreg.REG_EXPAND_SZ
                parts = [p.strip() for p in str(cur_val or "").split(";") if p.strip()]
                has_entry = any(
                    os.path.normcase(os.path.normpath(os.path.expandvars(p))) == norm_target for p in parts
                )
                if not has_entry:
                    parts.append(bin_str)
                    winreg.SetValueEx(key, "Path", 0, val_type or winreg.REG_EXPAND_SZ, ";".join(parts))
                    try:
                        ctypes.windll.user32.SendMessageTimeoutW(0xFFFF, 0x001A, 0, "Environment", 0x0002, 1000, None)
                    except Exception:  # noqa: BLE001
                        pass
            return True
        except Exception:  # noqa: BLE001
            return already_in_env

    if already_in_env:
        return True

    export_line = 'export PATH="$HOME/.local/bin:$PATH"'
    user_home = Path.home()
    shell_name = Path(os.environ.get("SHELL", "")).name
    rc_candidates: list[Path] = []
    if sys.platform == "darwin" or shell_name == "zsh":
        rc_candidates.append(user_home / ".zshrc")
    if shell_name == "bash" or (user_home / ".bashrc").is_file():
        rc_candidates.append(user_home / ".bashrc")
    updated = False
    for rc in rc_candidates:
        try:
            existing = rc.read_text(encoding="utf-8") if rc.is_file() else ""
            if ".local/bin" not in existing:
                prefix = "\n" if existing and not existing.endswith("\n") else ""
                rc.write_text(f"{existing}{prefix}# Added by Moltskin Browser CLI\n{export_line}\n", encoding="utf-8")
            updated = True
        except OSError:
            continue
    return updated


def install_skills(
    *,
    targets: list[str] | None = None,
    home: Path | None = None,
    install_bin: bool = True,
) -> dict[str, Any]:
    src_dir = _resolve_skill_source_dir()
    if not (src_dir / "SKILL.md").exists():
        raise FileNotFoundError(f"Skill source not found: {src_dir / 'SKILL.md'}")

    all_targets = default_skill_targets(home)
    extras = _extra_skill_targets(home)
    h = home or Path.home()
    meta_by_id = {m["id"]: m for m in AGENT_META}
    if targets:
        selected = {k: all_targets[k] for k in targets if k in all_targets}
    else:
        # Always install for claude, codex, antigravity; include others when their home config dir exists.
        selected = {
            k: v
            for k, v in all_targets.items()
            if k in ("claude", "codex", "antigravity")
            or (h / meta_by_id[k]["home_dir"]).exists()
            or any((h / d).exists() for d in meta_by_id[k].get("alt_home_dirs", ()))
        }

    installed: dict[str, str] = {}
    for name, dest in selected.items():
        _link_or_copy_skill(src_dir, dest)
        installed[name] = str(dest)
        for extra_dest in extras.get(name, []):
            _link_or_copy_skill(src_dir, extra_dest)

    bin_path_str = ""
    mcp_bin_str = ""
    path_configured = False
    if install_bin:
        bin_path = _skill_bin_path(h)
        _write_cli_wrapper(bin_path, "moltskin.browser_cli")
        bin_path_str = str(bin_path)
        mcp_bin = _mcp_bin_path(h)
        _write_cli_wrapper(mcp_bin, "moltskin.services.core.mcp_server")
        mcp_bin_str = str(mcp_bin)
        if home is None:
            path_configured = _ensure_bin_dir_on_user_path(bin_path.parent)

    return {
        "skill_source": str(src_dir),
        "installed": installed,
        "bin": bin_path_str,
        "mcp_bin": mcp_bin_str,
        "path_configured": path_configured,
    }


def resolve_mcp_target_agents(
    *,
    targets: list[str] | None = None,
    home: Path | None = None,
) -> list[str]:
    """Return the exact agent IDs that ``install_mcp_configs`` will configure."""
    h = home or Path.home()
    mcp_paths = _facade_attr("default_mcp_config_paths", default_mcp_config_paths)(h)
    meta_by_id = {m["id"]: m for m in AGENT_META}
    if targets:
        return [k for k in mcp_paths if k in targets]
    return [
        k
        for k in mcp_paths
        if (h / meta_by_id[k]["home_dir"]).exists()
        or any((h / d).exists() for d in meta_by_id[k].get("alt_home_dirs", ()))
        or k in ("claude", "codex", "antigravity")
    ]


def install_mcp_configs(
    *,
    targets: list[str] | None = None,
    home: Path | None = None,
    toolset: str = "core",
    auto_start: bool = True,
    tokens_by_agent: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Safely register Moltskin MCP server into Antigravity, Codex, Claude Code, Cursor & Windsurf configs."""
    h = home or Path.home()
    mcp_paths = _facade_attr("default_mcp_config_paths", default_mcp_config_paths)(h)
    selected_ids = _facade_attr("resolve_mcp_target_agents", resolve_mcp_target_agents)(targets=targets, home=h)
    selected = {k: mcp_paths[k] for k in selected_ids if k in mcp_paths}
    eff_toolset = _normalize_mcp_toolset(toolset, default="core")
    tok_map = tokens_by_agent or {}

    base_entry = _facade_attr("_build_mcp_server_entry", _build_mcp_server_entry)(h, toolset=eff_toolset, auto_start=auto_start)
    configured: dict[str, str] = {}
    for aid, cfg_path in selected.items():
        cfg_path.parent.mkdir(parents=True, exist_ok=True)
        agent_tok = str(tok_map.get(aid) or tok_map.get("*") or "").strip()
        agent_entry = _facade_attr("_build_mcp_server_entry", _build_mcp_server_entry)(
            h, toolset=eff_toolset, auto_start=auto_start, token=agent_tok or None
        )
        if aid == "codex":
            existing = cfg_path.read_text(encoding="utf-8") if cfg_path.is_file() else ""
            args_toml = ", ".join(json.dumps(a) for a in agent_entry["args"])
            block = (
                "[mcp_servers.moltskin]\n"
                f"command = {json.dumps(agent_entry['command'])}\n"
                f"args = [{args_toml}]\n"
            )
            if agent_tok:
                block += (
                    "\n[mcp_servers.moltskin.env]\n"
                    f"MOLTSKIN_TOKEN = {json.dumps(agent_tok)}\n"
                )
            # Strip any prior [mcp_servers.moltskin] and [mcp_servers.moltskin.env] blocks idempotently
            cleaned = re.sub(r"(?ms)^\[mcp_servers\.moltskin\.env\]\s*\n.*?(?=^\[|\Z)", "", existing)
            section_re = re.compile(r"(?ms)^\[mcp_servers\.moltskin\]\s*\n.*?(?=^\[|\Z)")
            if section_re.search(cleaned):
                updated = section_re.sub(lambda _m: block + "\n", cleaned, count=1)
            else:
                updated = cleaned.rstrip() + ("\n\n" if cleaned.strip() else "") + block
            cfg_path.write_text(updated, encoding="utf-8")
        else:
            data: dict[str, Any] = {}
            if cfg_path.is_file():
                raw = cfg_path.read_text(encoding="utf-8").strip()
                if raw:
                    parsed = json.loads(raw)
                    if isinstance(parsed, dict):
                        data = parsed
            servers = data.get("mcpServers")
            if not isinstance(servers, dict):
                servers = {}
                data["mcpServers"] = servers
            servers["moltskin"] = dict(agent_entry)
            cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        if agent_tok and sys.platform != "win32":
            try:
                cfg_path.chmod(0o600)
            except OSError:
                pass
        configured[aid] = str(cfg_path)
    return {
        "configured": configured,
        "entry": base_entry,
        "toolset": eff_toolset,
        "scoped_agents": sorted(aid for aid in configured if str(tok_map.get(aid) or tok_map.get("*") or "").startswith("msk_")),
    }


def uninstall_skills(
    *,
    targets: list[str] | None = None,
    home: Path | None = None,
    remove_mcp: bool = False,
) -> dict[str, Any]:
    h = home or Path.home()
    all_targets = default_skill_targets(h)
    extras = _extra_skill_targets(h)
    mcp_paths = _facade_attr("default_mcp_config_paths", default_mcp_config_paths)(h)
    names = [t for t in (targets or list(all_targets.keys())) if t in all_targets]
    removed: list[str] = []
    removed_mcp: list[str] = []
    for name in names:
        for dest in [all_targets[name], *extras.get(name, [])]:
            if dest.is_symlink():
                dest.unlink(missing_ok=True)
                removed.append(str(dest))
            elif dest.is_dir():
                shutil.rmtree(dest, ignore_errors=True)
                removed.append(str(dest))
        if remove_mcp and name in mcp_paths and mcp_paths[name].is_file():
            cfg_path = mcp_paths[name]
            try:
                if name == "codex":
                    raw = cfg_path.read_text(encoding="utf-8")
                    updated = re.sub(r"(?ms)^\[mcp_servers\.moltskin\.env\]\s*\n.*?(?=^\[|\Z)", "", raw)
                    updated = re.sub(r"(?ms)^\[mcp_servers\.moltskin\]\s*\n.*?(?=^\[|\Z)", "", updated)
                    if updated != raw:
                        cfg_path.write_text(updated.rstrip() + "\n", encoding="utf-8")
                        removed_mcp.append(str(cfg_path))
                else:
                    data = json.loads(cfg_path.read_text(encoding="utf-8"))
                    if isinstance(data, dict) and isinstance(data.get("mcpServers"), dict) and "moltskin" in data["mcpServers"]:
                        del data["mcpServers"]["moltskin"]
                        cfg_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                        removed_mcp.append(str(cfg_path))
            except Exception:  # noqa: BLE001
                pass
    return {"removed": removed, "removed_mcp": removed_mcp}


def sync_installed_skills_on_startup(*, home: Path | None = None) -> dict[str, Any]:
    """Refresh already-installed skill links/copies and CLI wrappers after app upgrades.

    Strictly non-invasive: only repairs or updates agent skill directories that the
    user previously opted into (installed or broken-symlinked). Never touches unopted
    agent directories or any MCP config / token files.
    """
    src_dir = _resolve_skill_source_dir()
    src_skill = src_dir / "SKILL.md"
    if not src_skill.is_file():
        return {"refreshed": [], "bin_refreshed": False}
    src_bytes = src_skill.read_bytes()
    h = home or Path.home()
    all_targets = default_skill_targets(h)
    extras = _extra_skill_targets(h)
    refreshed: list[str] = []
    for name, dest in all_targets.items():
        paths = [dest, *extras.get(name, [])]
        any_present = any(p.is_symlink() or (p / "SKILL.md").is_file() for p in paths)
        if not any_present:
            continue
        for p in paths:
            needs_refresh = (
                (p.is_symlink() and not p.exists())
                or (p.is_symlink() and p.resolve() != src_dir.resolve())
                or (not p.is_symlink() and (not (p / "SKILL.md").is_file() or (p / "SKILL.md").read_bytes() != src_bytes))
            )
            if needs_refresh:
                _link_or_copy_skill(src_dir, p)
                refreshed.append(str(p))

    bin_refreshed = False
    bin_path = _skill_bin_path(h)
    if bin_path.exists() or bin_path.is_symlink() or refreshed:
        _write_cli_wrapper(bin_path, "moltskin.browser_cli")
        bin_refreshed = True
    mcp_bin = _mcp_bin_path(h)
    if mcp_bin.exists() or mcp_bin.is_symlink():
        _write_cli_wrapper(mcp_bin, "moltskin.services.core.mcp_server")
    return {"refreshed": refreshed, "bin_refreshed": bin_refreshed}


def render_skill_guide() -> str:
    """Render the live version-matched Moltskin Browser guide for external AI agents."""
    from moltskin import __version__
    from moltskin._chromium import native as chromium_native

    src_dir = _resolve_skill_source_dir()
    src_skill = src_dir / "SKILL.md"
    raw = src_skill.read_text(encoding="utf-8") if src_skill.is_file() else "# Moltskin Browser (`moltskin-browser`)\n"
    if raw.startswith("---\n"):
        parts = raw.split("---\n", 2)
        body = parts[2].lstrip("\n") if len(parts) == 3 else raw
    else:
        body = raw

    installed_versions: list[str] = []
    default_ver = ""
    try:
        builds, def_ver, _ = chromium_native.build_catalog()
        installed_versions = sorted(builds.keys(), reverse=True)
        default_ver = str(def_ver or "")
    except Exception:  # noqa: BLE001
        pass

    kernels_line = ", ".join(installed_versions) if installed_versions else "(none detected — run `moltskin install`)"
    header = "\n".join(
        [
            f"[moltskin-browser:skill] Moltskin v{__version__}",
            f"Installed Chromium kernels: {kernels_line}" + (f" (default: {default_ver})" if default_ver else ""),
            f"CLI binary: {_skill_bin_path(Path.home())}",
            "",
        ]
    )
    return header + body.rstrip() + "\n\n[moltskin-browser:skill] end of guide\n"


def _cmd_skill(_args: argparse.Namespace) -> int:
    print(render_skill_guide(), end="")
    return 0


