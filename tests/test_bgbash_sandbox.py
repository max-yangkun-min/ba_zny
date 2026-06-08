from __future__ import annotations

import asyncio
import subprocess
import uuid
from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.sandbox import DockerSandboxProvider, Sandbox

pytestmark = pytest.mark.requires_docker


def _docker_client():
    docker = pytest.importorskip("docker")
    try:
        client = docker.from_env()
        client.ping()
        return client
    except Exception as exc:  # pragma: no cover - environment dependent
        pytest.skip(f"Docker daemon unavailable: {exc}")


def _require_image(client, image: str) -> None:
    try:
        client.images.get(image)
    except Exception as exc:  # pragma: no cover - environment dependent
        pytest.skip(f"Missing Docker image {image}: {exc}")


def _make_provider(tmp_path: Path, session_id: str) -> tuple[DockerSandboxProvider, Sandbox]:
    session_root = tmp_path / session_id
    workspace = session_root / "workspace"
    bg_logs_dir = workspace / ".agent" / "bg_tasks"
    workspace.mkdir(parents=True)
    bg_logs_dir.mkdir(parents=True, exist_ok=True)
    provider = DockerSandboxProvider(
        root=workspace,
        bg_logs_dir=bg_logs_dir,
        image="blade-sandbox:default",
        session_id=session_id,
    )
    return provider, Sandbox(provider)


async def _wait_for_status(
    sandbox: Sandbox,
    bg_id: str,
    predicate,
    *,
    timeout: float = 10.0,
) -> dict[str, Any]:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        status = await sandbox.read_background_status(bg_id)
        if status is not None and predicate(status):
            return status
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for background status: {bg_id}")


async def _wait_for_exec(
    provider: DockerSandboxProvider,
    shell_command: str,
    predicate,
    *,
    timeout: float = 10.0,
) -> str:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        container = provider._containers["default"]
        exit_code, output = await asyncio.to_thread(
            container.exec_run,
            cmd=["sh", "-lc", shell_command],
        )
        text = output.decode("utf-8", errors="replace").strip()
        if predicate(exit_code, text):
            return text
        await asyncio.sleep(0.1)
    raise AssertionError(f"timed out waiting for exec result: {shell_command}")


@pytest.mark.asyncio
async def test_background_start_and_natural_exit(tmp_path: Path) -> None:
    client = _docker_client()
    _require_image(client, "blade-sandbox:default")

    provider, sandbox = _make_provider(tmp_path, f"bg-natural-{uuid.uuid4().hex[:8]}")
    try:
        await sandbox.start_background("bg-natural", 'sh -c "echo hi; sleep 0.5"', cwd=".")

        status = await sandbox.read_background_status("bg-natural")
        assert status is not None
        assert status["run_nonce"] == provider._background_run_nonces["bg-natural"]
        assert status["pgid"] is not None

        completed = await _wait_for_status(
            sandbox,
            "bg-natural",
            lambda item: item["status"] == "succeeded",
        )
        assert completed["exit_code"] == 0
        assert "hi" in await sandbox.read_background_log("bg-natural")
    finally:
        await provider.stop()


@pytest.mark.asyncio
async def test_background_stop_kills_entire_process_group(tmp_path: Path) -> None:
    client = _docker_client()
    _require_image(client, "blade-sandbox:default")

    provider, sandbox = _make_provider(tmp_path, f"bg-kill-{uuid.uuid4().hex[:8]}")
    try:
        await sandbox.start_background(
            "bg-kill",
            'sh -c "sleep 300 & sleep 400 & wait"',
            cwd=".",
        )
        await _wait_for_exec(
            provider,
            "ps -eo command= | grep -E '^sleep (300|400)$' || true",
            lambda _code, text: "sleep 300" in text and "sleep 400" in text,
        )

        await sandbox.stop_background("bg-kill")

        completed = await _wait_for_status(
            sandbox,
            "bg-kill",
            lambda item: item["status"] in {"failed", "cancelled"}
            and item["exit_code"] is not None,
        )
        assert completed["exit_code"] in {137, 143}
        empty = await _wait_for_exec(
            provider,
            "ps -eo command= | grep -E '^sleep (300|400)$' || true",
            lambda _code, text: text == "",
        )
        assert empty == ""
    finally:
        await provider.stop()


@pytest.mark.asyncio
async def test_background_stop_releases_port(tmp_path: Path) -> None:
    client = _docker_client()
    _require_image(client, "blade-sandbox:default")

    provider, sandbox = _make_provider(tmp_path, f"bg-port-{uuid.uuid4().hex[:8]}")
    try:
        await sandbox.start_background("bg-port", "python3 -m http.server 8765", cwd=".")
        await _wait_for_exec(
            provider,
            "python3 -c \"import socket; s=socket.socket(); print(s.connect_ex(('127.0.0.1', 8765)))\"",
            lambda _code, text: text == "0",
        )

        await sandbox.stop_background("bg-port")
        released = await _wait_for_exec(
            provider,
            "python3 -c \"import socket; s=socket.socket(); print(s.connect_ex(('127.0.0.1', 8765)))\"",
            lambda _code, text: text != "0",
        )
        assert released != "0"
    finally:
        await provider.stop()


@pytest.mark.asyncio
async def test_background_process_isolated_from_host(tmp_path: Path) -> None:
    client = _docker_client()
    _require_image(client, "blade-sandbox:default")

    provider, sandbox = _make_provider(tmp_path, f"bg-isolation-{uuid.uuid4().hex[:8]}")
    try:
        await sandbox.start_background("bg-isolation", "sleep 317", cwd=".")
        await _wait_for_exec(
            provider,
            "ps -eo command= | grep -Fx 'sleep 317' || true",
            lambda _code, text: text == "sleep 317",
        )

        host_ps = subprocess.run(
            ["ps", "-axo", "command="],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        assert "sleep 317" not in host_ps
    finally:
        await provider.stop()


@pytest.mark.asyncio
async def test_background_failed_command_persists_exit_code(tmp_path: Path) -> None:
    client = _docker_client()
    _require_image(client, "blade-sandbox:default")

    provider, sandbox = _make_provider(tmp_path, f"bg-fail-{uuid.uuid4().hex[:8]}")
    try:
        await sandbox.start_background("bg-fail", "false", cwd=".")
        status = await _wait_for_status(
            sandbox,
            "bg-fail",
            lambda item: item["status"] == "failed",
        )
        assert status["exit_code"] == 1
        assert status["run_nonce"] == provider._background_run_nonces["bg-fail"]
    finally:
        await provider.stop()
