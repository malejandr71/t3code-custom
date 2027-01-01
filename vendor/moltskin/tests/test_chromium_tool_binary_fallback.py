"""Offline regression tests for managed-kernel fallback in Chromium tool scripts."""

from __future__ import annotations

from pathlib import Path
import sys
import pytest

from chromium import (
    benchmark_ai_control,
    benchmark_behavioral,
    benchmark_browserbench,
    benchmark_fingerprint,
    benchmark_responsiveness,
    benchmark_speedometer3,
    launch_preview,
    native,
    run_native_acceptance,
)


def _make_fake_binary(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("#!/bin/sh\n", encoding="utf-8")
    path.chmod(0o755)
    return path


def test_resolve_executable_explicit_file_and_missing(tmp_path: Path):
    exe = _make_fake_binary(tmp_path / "chrome")
    assert native.resolve_executable(exe) == exe.resolve()
    assert native.resolve_executable(str(exe)) == exe.resolve()

    with pytest.raises(FileNotFoundError, match="not found"):
        native.resolve_executable(tmp_path / "nonexistent-chrome")


def test_resolve_executable_resolves_macos_app_bundle(tmp_path: Path, monkeypatch):
    app_bundle = tmp_path / "Moltskin Browser.app"
    inner = _make_fake_binary(app_bundle / "Contents" / "MacOS" / "Chromium")
    monkeypatch.setattr(
        native.host_platform,
        "resolve_chromium_binary",
        lambda p: (p / "Contents" / "MacOS" / "Chromium") if p.suffix == ".app" else p,
    )
    assert native.resolve_executable(app_bundle) == inner.resolve()


def test_resolve_executable_falls_back_to_managed_kernel(tmp_path: Path, monkeypatch):
    managed = _make_fake_binary(tmp_path / "data" / "kernels" / "159.0.8154.113" / "chrome")
    monkeypatch.setattr(
        native,
        "resolve_build",
        lambda version="": native.InstalledBuild(managed, "159.0.8154.113", frozenset({native.CAPABILITY})),
    )
    assert native.resolve_executable() == managed.resolve()


def test_resolve_executable_error_mentions_moltskin_install(monkeypatch):
    def missing(_version: str = ""):
        raise FileNotFoundError("no default or managed kernel")

    monkeypatch.setattr(native, "resolve_build", missing)
    with pytest.raises(FileNotFoundError, match="moltskin install"):
        native.resolve_executable()


@pytest.mark.parametrize(
    "module",
    [
        benchmark_speedometer3,
        benchmark_responsiveness,
        benchmark_browserbench,
        benchmark_behavioral,
        benchmark_ai_control,
    ],
)
def test_benchmark_scripts_resolve_managed_kernel(module, tmp_path: Path, monkeypatch):
    managed = _make_fake_binary(tmp_path / "data" / "kernels" / "159.0.8154.113" / "chrome")
    monkeypatch.setattr(native, "default_binary", lambda: tmp_path / "missing" / "chrome")
    monkeypatch.setattr(
        native,
        "resolve_build",
        lambda version="": native.InstalledBuild(managed, "159.0.8154.113", frozenset({native.CAPABILITY})),
    )
    assert module._resolve_binary(None) == managed.resolve()


def test_benchmark_fingerprint_host_info_uses_managed_kernel(tmp_path: Path, monkeypatch):
    managed = _make_fake_binary(tmp_path / "data" / "kernels" / "159.0.8154.113" / "chrome")
    probed: list[Path] = []
    monkeypatch.setattr(native, "default_binary", lambda: tmp_path / "missing" / "chrome")
    monkeypatch.setattr(
        native,
        "resolve_build",
        lambda version="": native.InstalledBuild(managed, "159.0.8154.113", frozenset({native.CAPABILITY})),
    )

    def fake_probe(path: Path):
        probed.append(Path(path))
        return Path(path), "159.0.8154.113", frozenset({native.CAPABILITY})

    monkeypatch.setattr(native, "probe_capabilities", fake_probe)
    info = benchmark_fingerprint._host_info()
    assert probed == [managed.resolve()]
    assert info["chromium_version"] == "159.0.8154.113"


def test_launch_preview_uses_managed_kernel_when_binary_omitted(tmp_path: Path, monkeypatch):
    managed = _make_fake_binary(tmp_path / "data" / "kernels" / "159.0.8154.113" / "chrome")
    launched: list[Path] = []
    monkeypatch.setattr(native, "default_binary", lambda: tmp_path / "missing" / "chrome")
    monkeypatch.setattr(
        native,
        "resolve_build",
        lambda version="": native.InstalledBuild(managed, "159.0.8154.113", frozenset({native.CAPABILITY})),
    )
    monkeypatch.setattr(
        native,
        "probe_capabilities",
        lambda p: (Path(p), "159.0.8154.113", frozenset({native.CAPABILITY})),
    )
    monkeypatch.setattr(
        launch_preview,
        "run_browser",
        lambda binary, user_data, switches, disposable=False: (launched.append(Path(binary)), 0)[1],
    )
    monkeypatch.setattr(sys, "argv", ["launch_preview.py"])
    assert launch_preview.main() == 0
    assert launched == [managed.resolve()]


def test_run_native_acceptance_uses_managed_kernel_when_binary_omitted(tmp_path: Path, monkeypatch):
    managed = _make_fake_binary(tmp_path / "data" / "kernels" / "159.0.8154.113" / "chrome")
    captured: list[Path] = []
    monkeypatch.setattr(native, "default_binary", lambda: tmp_path / "missing" / "chrome")
    monkeypatch.setattr(
        native,
        "resolve_build",
        lambda version="": native.InstalledBuild(managed, "159.0.8154.113", frozenset({native.CAPABILITY})),
    )

    def fake_run_acceptance(*, binary: Path, **kwargs):
        captured.append(Path(binary))
        return {"ok": True, "summary": {"capabilities": 40, "tests_passed": 1, "tests_total": 1}}

    monkeypatch.setattr(run_native_acceptance, "run_acceptance", fake_run_acceptance)
    monkeypatch.setattr(run_native_acceptance, "render_markdown_report", lambda report: "ok")
    assert run_native_acceptance.main([]) == 0
    assert captured == [managed.resolve()]
