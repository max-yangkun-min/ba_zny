from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.execution.bg_state import Probe
from blade_agent.host.sandbox.docker import DockerSandboxProvider, SandboxConfig
from blade_agent.host.sandbox.docker_bg import (
    BG_WRAPPER_CONTAINER_PATH,
    read_last_active,
)

NONCE = "c" * 32


@pytest.mark.asyncio
async def test_background_exec_uses_current_session_workdir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-bg-workdir",
        config=SandboxConfig(
            pip_index_url="https://pypi.example.com/simple",
            npm_config_registry="https://npm.example.com/",
        ),
    )
    exec_create_calls: list[dict] = []
    exec_start_calls: list[dict] = []

    class FakeApi:
        def exec_create(self, container_id: str, **kwargs):
            exec_create_calls.append({"container_id": container_id, **kwargs})
            return {"Id": "exec-bg-workdir"}

        def exec_start(self, exec_id: str, **kwargs):
            exec_start_calls.append({"exec_id": exec_id, **kwargs})
            return None

    container = SimpleNamespace(
        id="container-bg-workdir",
        client=SimpleNamespace(api=FakeApi()),
    )

    async def fake_ensure_container(_sandbox_type: str):
        return container

    monkeypatch.setattr(provider, "_ensure_container", fake_ensure_container)

    await provider.start_background(
        "bg-workdir", "echo ok", cwd=".", run_nonce=NONCE
    )

    assert exec_create_calls[0]["workdir"] == provider.CONTAINER_SESSION_DIR
    # setsid makes the wrapper the process-group leader, and both the id and the
    # nonce must be on the command line so identity checks can find them later.
    assert exec_create_calls[0]["cmd"] == [
        "setsid",
        BG_WRAPPER_CONTAINER_PATH,
        "bg-workdir",
        NONCE,
        ".",
    ]
    assert exec_create_calls[0]["environment"]["PIP_INDEX_URL"] == (
        "https://pypi.example.com/simple"
    )
    assert exec_create_calls[0]["environment"]["NPM_CONFIG_REGISTRY"] == (
        "https://npm.example.com/"
    )
    # Detached: the host keeps no stream and no reader thread.
    assert exec_start_calls[0]["detach"] is True


@pytest.mark.asyncio
async def test_identity_probe_uses_current_session_workdir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-bg-probe",
    )
    exec_calls: list[dict] = []

    def exec_run(**kwargs):
        exec_calls.append(kwargs)
        return 0, f"123\tsh /var/blade/_bg_wrapper.sh bg-1 {NONCE} .\n".encode()

    provider._containers["default"] = SimpleNamespace(exec_run=exec_run)

    result = await provider.probe_background_identities({123: f"bg-1 {NONCE}"})

    assert result == {123: Probe.MATCH}
    assert exec_calls[0]["workdir"] == provider.CONTAINER_SESSION_DIR


@pytest.mark.asyncio
async def test_identity_probe_reports_mismatch_for_recycled_pid(
    tmp_path: Path,
) -> None:
    """PID reuse must not look like our task."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-bg-recycle",
    )

    def exec_run(**kwargs):
        del kwargs
        return 0, b"123\t/usr/bin/some-unrelated-process\n"

    provider._containers["default"] = SimpleNamespace(exec_run=exec_run)

    assert await provider.probe_background_identities({123: f"bg-1 {NONCE}"}) == {
        123: Probe.MISMATCH
    }


@pytest.mark.asyncio
async def test_identity_probe_reports_unknown_when_exec_fails(
    tmp_path: Path,
) -> None:
    """A Docker outage is not evidence that the process is gone."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-bg-unknown",
    )

    def exec_run(**kwargs):
        del kwargs
        raise RuntimeError("docker unreachable")

    provider._containers["default"] = SimpleNamespace(exec_run=exec_run)

    assert await provider.probe_background_identities({123: f"bg-1 {NONCE}"}) == {
        123: Probe.UNKNOWN
    }


@pytest.mark.asyncio
async def test_identity_probe_finishes_when_cached_container_stopped(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-bg-stopped",
    )
    container = SimpleNamespace(status="running")

    def exec_run(**kwargs):
        del kwargs
        raise RuntimeError("container is not running")

    def reload():
        container.status = "exited"

    container.exec_run = exec_run
    container.reload = reload
    provider._containers["default"] = container

    assert await provider.probe_background_identities({123: f"bg-1 {NONCE}"}) == {
        123: Probe.MISMATCH
    }
    assert "default" not in provider._containers


@pytest.mark.asyncio
async def test_signal_group_uses_current_session_workdir(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-bg-signal",
    )
    exec_calls: list[dict] = []

    def exec_run(**kwargs):
        exec_calls.append(kwargs)
        return 0, b""

    provider._containers["default"] = SimpleNamespace(exec_run=exec_run)

    assert await provider.signal_background_group(123, sig="TERM") is True

    assert exec_calls[0]["cmd"] == ["kill", "-TERM", "--", "-123"]
    assert exec_calls[0]["workdir"] == provider.CONTAINER_SESSION_DIR


@pytest.mark.asyncio
async def test_heartbeat_read_uses_stable_workspace_workdir() -> None:
    calls: list[dict] = []

    def exec_run(**kwargs):
        calls.append(kwargs)
        return 0, b"123.5"

    container = SimpleNamespace(
        status="running",
        exec_run=exec_run,
        labels={},
    )

    assert await read_last_active(container) == 123.5
    assert calls[0]["workdir"] == "/root/智能助手工作空间"
