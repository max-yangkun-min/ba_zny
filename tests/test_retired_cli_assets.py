from __future__ import annotations

import hashlib
import subprocess
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.sandbox._retired_cli_assets import (
    _cleanup_command,
    retire_docker_cli_assets,
    retire_grpc_cli_assets,
)


def test_only_verified_platform_binary_is_removed(tmp_path: Path):
    # Exercise the actual shell boundary, including spaces and quote characters.
    target = tmp_path / "owned ' binary"
    target.write_bytes(b"retired platform asset")
    secret = tmp_path / "user-config"
    secret.write_bytes(b"keep user configuration")
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    command = _cleanup_command(str(target), (digest,))
    subprocess.run(["sh", "-c", command], check=True)
    assert not target.exists()
    assert secret.read_bytes() == b"keep user configuration"
    # A second provisioning pass succeeds without touching any other file.
    subprocess.run(["sh", "-c", command], check=True)


def test_unknown_binary_and_symlink_are_preserved(tmp_path: Path):
    original = tmp_path / "user-cli"
    original.write_bytes(b"user installation")
    known = hashlib.sha256(b"retired platform asset").hexdigest()
    subprocess.run(["sh", "-c", _cleanup_command(str(original), (known,))], check=True)
    assert original.read_bytes() == b"user installation"
    link = tmp_path / "lark-cli"
    link.symlink_to(original)
    actual = hashlib.sha256(original.read_bytes()).hexdigest()
    subprocess.run(["sh", "-c", _cleanup_command(str(link), (actual,))], check=True)
    assert link.is_symlink()
    assert original.exists()


@pytest.mark.asyncio
async def test_docker_and_grpc_cleanup_failures_do_not_block_sandbox():
    failing_thread = AsyncMock(side_effect=RuntimeError("sandbox unavailable"))
    await retire_docker_cli_assets(SimpleNamespace(exec_run=object()), failing_thread)
    provider = SimpleNamespace(_exec_on=AsyncMock(side_effect=RuntimeError("offline")))
    await retire_grpc_cli_assets(provider, "existing-sandbox")
    failing_thread.assert_awaited_once()
    provider._exec_on.assert_awaited_once()
