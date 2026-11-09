"""Shared sandbox CLI discovery/build helpers."""

from __future__ import annotations

from pathlib import Path

import pytest

import blade_agent.host.sandbox.component_assets as docker_helpers_module


def test_resolve_go_binary_uses_explicit_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    go_binary = tmp_path / "go"
    go_binary.write_text("#!/bin/sh\n", encoding="utf-8")
    monkeypatch.setenv("BLADE_GO_BINARY", str(go_binary))
    monkeypatch.setattr(docker_helpers_module.shutil, "which", lambda _name: None)

    assert docker_helpers_module.resolve_go_binary() == go_binary
