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
async def test_bss_business_adapters_never_install_blade_cli(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    blade = tmp_path / "blade"
    blade.write_bytes(b"\x7fELF\x02\x01" + bytes(12) + (62).to_bytes(2, "little"))
    langchain = tmp_path / "langchain2cli.py"
    langchain.write_text("print('ok')")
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
    assert "bin/blade" not in captured

@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["missing", "upload"])
async def test_one_business_tool_failure_does_not_disable_other_tools(monkeypatch, failure):
    monkeypatch.setattr(cli_assets, "_resolve_langchain2cli", lambda: None if failure == "missing" else Path(__file__))
    captured = []

    async def capture(_provider, _container_id, *, assets, **kwargs):
        name = assets[0].name
        captured.append(name)
        if name == "bin/langchain2cli":
            raise OSError("tool publication unavailable")

    async def execute(*args, **kwargs):
        return SimpleNamespace(exit_code=0)

    monkeypatch.setattr(cli_assets, "put_assets_if_changed", capture)
    await cli_assets.ensure_sandbox_cli_assets(SimpleNamespace(_exec_on=execute), "container")
    assert "lib/blade/legacy_skill_mcp.py" in captured
