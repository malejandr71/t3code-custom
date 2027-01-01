"""Regression tests for issue #235: offline ``install-mcp`` must not fall back to the master token.

``_best_effort_mint_cli_mcp_tokens`` used to swallow every failure and return ``{}``.
The resulting MCP config has no ``MOLTSKIN_TOKEN`` env entry, so the MCP server
silently falls back to the local master ``api.token`` (full privileges) even though
the toolset is ``safe``. The CLI must abort instead, unless the user explicitly
passes ``--no-scoped-token``.
"""

from __future__ import annotations

import types

import httpx
import pytest

from moltskin import browser_cli


class _OfflineClient:
    """Any attempt to reach the daemon fails like a stopped daemon."""

    def __init__(self, *args, **kwargs):
        pass

    def __enter__(self):
        raise httpx.ConnectError("daemon offline")

    def __exit__(self, *exc_info):
        return False


class _StubClient:
    """Returns a canned token from POST /auth/tokens."""

    token_value = "msk_scoped_demo"

    def __init__(self, *args, **kwargs):
        self.calls: list[tuple[str, str, dict]] = []

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False

    def _request(self, method, path, json=None):  # noqa: A002 - mirrors MoltskinClient
        self.calls.append((method, path, json or {}))
        return {"token": self.token_value}


def _install_mcp_args(**overrides):
    base = dict(
        targets="claude",
        toolset="safe",
        base_url=None,
        token=None,
        no_scoped_token=False,
        no_auto_start=False,
    )
    base.update(overrides)
    return types.SimpleNamespace(**base)


def _install_skills_args(**overrides):
    base = dict(
        targets="claude",
        no_bin=True,
        with_mcp=True,
        toolset="safe",
        base_url=None,
        token=None,
        no_scoped_token=False,
    )
    base.update(overrides)
    return types.SimpleNamespace(**base)


def test_install_mcp_offline_aborts_without_writing_config(monkeypatch):
    monkeypatch.setattr(browser_cli, "MoltskinClient", _OfflineClient)
    calls: list[dict] = []
    monkeypatch.setattr(browser_cli, "install_mcp_configs", lambda **kw: calls.append(kw) or {})

    with pytest.raises(browser_cli.BrowserCLIError) as excinfo:
        browser_cli._cmd_install_mcp(_install_mcp_args())

    assert "master token" in str(excinfo.value)
    assert calls == []


def test_install_mcp_offline_cli_exits_nonzero(monkeypatch, capsys):
    monkeypatch.setattr(browser_cli, "MoltskinClient", _OfflineClient)
    calls: list[dict] = []
    # The CLI resolves targets against Path.home(); keep it deterministic.
    monkeypatch.setattr(browser_cli, "resolve_mcp_target_agents", lambda **kw: ["claude"])
    monkeypatch.setattr(browser_cli, "install_mcp_configs", lambda **kw: calls.append(kw) or {})

    rc = browser_cli.main(["install-mcp", "--targets", "claude"])

    assert rc == 1
    err = capsys.readouterr().err
    assert "ERROR:" in err
    assert "master token" in err
    assert calls == []


def test_install_skills_with_mcp_offline_aborts_before_installing(monkeypatch):
    monkeypatch.setattr(browser_cli, "MoltskinClient", _OfflineClient)
    monkeypatch.setattr(browser_cli, "resolve_mcp_target_agents", lambda **kw: ["claude"])
    installed: list[dict] = []
    mcp_calls: list[dict] = []
    monkeypatch.setattr(browser_cli, "install_skills", lambda **kw: installed.append(kw) or {})
    monkeypatch.setattr(browser_cli, "install_mcp_configs", lambda **kw: mcp_calls.append(kw) or {})

    with pytest.raises(browser_cli.BrowserCLIError):
        browser_cli._cmd_install_skills(_install_skills_args())

    # Nothing was written: neither the skill dirs nor the MCP configs.
    assert installed == []
    assert mcp_calls == []


def test_install_mcp_explicit_no_scoped_token_still_writes_unscoped_config(monkeypatch):
    def _boom(*args, **kwargs):
        raise AssertionError("daemon must not be contacted with --no-scoped-token")

    monkeypatch.setattr(browser_cli, "MoltskinClient", _boom)
    monkeypatch.setattr(browser_cli, "resolve_mcp_target_agents", lambda **kw: ["claude"])
    calls: list[dict] = []
    monkeypatch.setattr(browser_cli, "install_mcp_configs", lambda **kw: calls.append(kw) or {})

    rc = browser_cli._cmd_install_mcp(_install_mcp_args(no_scoped_token=True))

    assert rc == 0
    assert len(calls) == 1
    assert calls[0]["tokens_by_agent"] == {}


def test_install_mcp_rejects_non_scoped_token(monkeypatch):
    monkeypatch.setattr(browser_cli, "MoltskinClient", _StubClient)
    monkeypatch.setattr(browser_cli, "resolve_mcp_target_agents", lambda **kw: ["claude"])
    monkeypatch.setattr(_StubClient, "token_value", "not-a-scoped-token")
    calls: list[dict] = []
    monkeypatch.setattr(browser_cli, "install_mcp_configs", lambda **kw: calls.append(kw) or {})

    with pytest.raises(browser_cli.BrowserCLIError) as excinfo:
        browser_cli._cmd_install_mcp(_install_mcp_args())

    assert "msk_" in str(excinfo.value)
    assert calls == []


def test_install_mcp_online_mints_scoped_tokens(monkeypatch):
    monkeypatch.setattr(browser_cli, "MoltskinClient", _StubClient)
    monkeypatch.setattr(_StubClient, "token_value", "msk_scoped_demo")
    monkeypatch.setattr(browser_cli, "resolve_mcp_target_agents", lambda **kw: ["claude", "codex"])
    calls: list[dict] = []
    monkeypatch.setattr(browser_cli, "install_mcp_configs", lambda **kw: calls.append(kw) or {})

    rc = browser_cli._cmd_install_mcp(_install_mcp_args(targets="claude,codex"))

    assert rc == 0
    assert len(calls) == 1
    assert calls[0]["tokens_by_agent"] == {"claude": "msk_scoped_demo", "codex": "msk_scoped_demo"}

