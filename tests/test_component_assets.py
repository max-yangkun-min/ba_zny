"""Shared sandbox CLI discovery/build helpers used by the phone asset publisher."""

from __future__ import annotations


import os


from pathlib import Path


import pytest


import blade_agent.host.sandbox.component_assets as docker_helpers_module


def _linux_elf_header_for_current_arch() -> bytes:
    machine = (
        183
        if docker_helpers_module.platform.machine().lower() in {"aarch64", "arm64"}
        else 62
    )
    return b"\x7fELF\x02\x01\x01" + (b"\x00" * 11) + machine.to_bytes(2, "little")


def test_default_mobiled_binary_path_uses_local_linux_blade(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_root = tmp_path / "repo"
    module_path = (
        project_root
        / "host"
        / "src"
        / "blade_agent"
        / "host"
        / "sandbox"
        / "component_assets.py"
    )
    blade_binary = project_root / "mobiled" / "dist" / "blade-mobiled"
    module_path.parent.mkdir(parents=True)
    blade_binary.parent.mkdir(parents=True)
    module_path.write_text("", encoding="utf-8")
    blade_binary.write_bytes(_linux_elf_header_for_current_arch() + b"blade\n")
    monkeypatch.setattr(docker_helpers_module, "__file__", str(module_path))

    assert docker_helpers_module.default_mobiled_binary_path() == blade_binary


def test_default_mobiled_binary_path_builds_missing_linux_blade(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_root = tmp_path / "repo"
    module_path = (
        project_root
        / "host"
        / "src"
        / "blade_agent"
        / "host"
        / "sandbox"
        / "component_assets.py"
    )
    cli_dir = project_root / "mobiled"
    blade_binary = cli_dir / "dist" / "blade-mobiled"
    module_path.parent.mkdir(parents=True)
    cli_dir.mkdir(parents=True)
    module_path.write_text("", encoding="utf-8")
    (cli_dir / "go.mod").write_text("module example\n", encoding="utf-8")
    monkeypatch.setattr(docker_helpers_module, "__file__", str(module_path))

    def _fake_run(*args: object, **kwargs: object) -> None:
        del args, kwargs
        blade_binary.write_bytes(_linux_elf_header_for_current_arch() + b"built\n")

    monkeypatch.setattr(docker_helpers_module.subprocess, "run", _fake_run)

    assert (
        docker_helpers_module.default_mobiled_binary_path(build_if_missing=True)
        == blade_binary
    )


def test_resolve_go_binary_uses_explicit_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    go_binary = tmp_path / "go"
    go_binary.write_text("#!/bin/sh\n", encoding="utf-8")
    monkeypatch.setenv("BLADE_GO_BINARY", str(go_binary))
    monkeypatch.setattr(docker_helpers_module.shutil, "which", lambda _name: None)

    assert docker_helpers_module.resolve_go_binary() == go_binary


def test_default_mobiled_binary_path_builds_with_explicit_go_binary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_root = tmp_path / "repo"
    module_path = (
        project_root
        / "host"
        / "src"
        / "blade_agent"
        / "host"
        / "sandbox"
        / "component_assets.py"
    )
    cli_dir = project_root / "mobiled"
    blade_binary = cli_dir / "dist" / "blade-mobiled"
    go_binary = tmp_path / "go"
    module_path.parent.mkdir(parents=True)
    cli_dir.mkdir(parents=True)
    go_binary.write_text("#!/bin/sh\n", encoding="utf-8")
    module_path.write_text("", encoding="utf-8")
    (cli_dir / "go.mod").write_text("module example\n", encoding="utf-8")
    monkeypatch.setattr(docker_helpers_module, "__file__", str(module_path))
    monkeypatch.setenv("BLADE_GO_BINARY", str(go_binary))
    monkeypatch.setattr(docker_helpers_module.shutil, "which", lambda _name: None)

    def _fake_run(cmd: list[str], *args: object, **kwargs: object) -> None:
        del args, kwargs
        assert cmd[0] == str(go_binary)
        blade_binary.write_bytes(_linux_elf_header_for_current_arch() + b"built\n")

    monkeypatch.setattr(docker_helpers_module.subprocess, "run", _fake_run)

    assert (
        docker_helpers_module.default_mobiled_binary_path(build_if_missing=True)
        == blade_binary
    )


def test_default_mobiled_binary_path_ignores_host_platform_blade(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_root = tmp_path / "repo"
    module_path = (
        project_root
        / "host"
        / "src"
        / "blade_agent"
        / "host"
        / "sandbox"
        / "component_assets.py"
    )
    blade_binary = project_root / "mobiled" / "dist" / "blade-mobiled"
    module_path.parent.mkdir(parents=True)
    blade_binary.parent.mkdir(parents=True)
    module_path.write_text("", encoding="utf-8")
    blade_binary.write_bytes(b"\xcf\xfa\xed\xfe")
    monkeypatch.setattr(docker_helpers_module, "__file__", str(module_path))

    assert docker_helpers_module.default_mobiled_binary_path() is None


def test_default_mobiled_binary_path_keeps_binary_when_build_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """编不出来时要保留已有二进制。

    正式镜像里没有 Go：源码一旦被判成"比二进制新"，构建必然失败。这时返回 None 会让
    沙盒直接没有 blade——比用一个可能偏旧的糟得多，而且不报错，只是安静地没有。
    """
    project_root = tmp_path / "repo"
    module_path = (
        project_root
        / "host"
        / "src"
        / "blade_agent"
        / "host"
        / "sandbox"
        / "component_assets.py"
    )
    cli_dir = project_root / "mobiled"
    blade_binary = cli_dir / "dist" / "blade-mobiled"
    module_path.parent.mkdir(parents=True)
    blade_binary.parent.mkdir(parents=True)
    module_path.write_text("", encoding="utf-8")
    blade_binary.write_bytes(_linux_elf_header_for_current_arch())
    source = cli_dir / "main.go"
    source.write_text("package main\n", encoding="utf-8")
    future = blade_binary.stat().st_mtime + 60
    os.utime(source, (future, future))

    monkeypatch.setattr(docker_helpers_module, "__file__", str(module_path))
    monkeypatch.setattr(docker_helpers_module, "resolve_go_binary", lambda: None)

    assert (
        docker_helpers_module.default_mobiled_binary_path(build_if_missing=True)
        == blade_binary
    )
