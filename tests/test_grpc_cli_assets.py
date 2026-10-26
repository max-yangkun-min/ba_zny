from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.sandbox import _grpc_cli_assets as cli_assets


@pytest.mark.asyncio
async def test_bss_mounted_blade_cli_is_not_overwritten(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    local_blade = tmp_path / "blade"
    local_blade.write_bytes(b"new agent version")
    langchain = tmp_path / "langchain2cli.py"
    langchain.write_text("print('ok')")
    monkeypatch.setattr(cli_assets, "resolve_blade_cli_binary", lambda: local_blade)
    monkeypatch.setattr(cli_assets, "_resolve_langchain2cli", lambda: langchain)

    captured: list[str] = []

    async def capture(_provider: object, _container_id: str, *, assets: object, **_kwargs: object) -> None:
        captured.extend(asset.name for asset in assets)

    monkeypatch.setattr(cli_assets, "put_assets_if_changed", capture)

    class Provider:
        _runtime_architecture = "amd64"

        async def _exec_on(self, *_args: object, **_kwargs: object) -> SimpleNamespace:
            return SimpleNamespace(exit_code=0)

    await cli_assets.ensure_sandbox_cli_assets(Provider(), "container")
    assert "bin/blade" not in captured
    assert "bin/langchain2cli" in captured
    assert "lib/blade/legacy_skill_mcp.py" in captured


@pytest.mark.asyncio
async def test_unmounted_blade_cli_is_installed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    blade = tmp_path / "blade"
    blade.write_bytes(b"\x7fELF\x02\x01" + bytes(12) + (62).to_bytes(2, "little"))
    langchain = tmp_path / "langchain2cli.py"
    langchain.write_text("print('ok')")
    monkeypatch.setattr(cli_assets, "resolve_blade_cli_binary", lambda: blade)
    monkeypatch.setattr(cli_assets, "_resolve_langchain2cli", lambda: langchain)

    captured: list[str] = []

    async def capture(_provider: object, _container_id: str, *, assets: object, **_kwargs: object) -> None:
        captured.extend(asset.name for asset in assets)

    monkeypatch.setattr(cli_assets, "put_assets_if_changed", capture)

    class Provider:
        _runtime_architecture = "amd64"

        async def _exec_on(self, *_args: object, **_kwargs: object) -> SimpleNamespace:
            return SimpleNamespace(exit_code=1)

    await cli_assets.ensure_sandbox_cli_assets(Provider(), "container")
    assert "bin/blade" in captured
