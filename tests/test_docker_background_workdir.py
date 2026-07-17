from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.sandbox.docker import DockerSandboxProvider
from blade_agent.host.sandbox.docker_bg import BgStreamState, read_last_active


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
    )
    exec_create_calls: list[dict] = []

    class FakeApi:
        def exec_create(self, container_id: str, **kwargs):
            exec_create_calls.append({"container_id": container_id, **kwargs})
            return {"Id": "exec-bg-workdir"}

        def exec_start(self, exec_id: str, **kwargs):
            del exec_id, kwargs
            return iter(())

        def exec_inspect(self, exec_id: str):
            del exec_id
            return {"Running": False, "ExitCode": 0}

    container = SimpleNamespace(
        id="container-bg-workdir",
        client=SimpleNamespace(api=FakeApi()),
    )

    async def fake_ensure_container(_sandbox_type: str):
        return container

    monkeypatch.setattr(provider, "_ensure_container", fake_ensure_container)

    await provider.start_background("bg-workdir", "echo ok", cwd=".")
    provider._bg_streams["bg-workdir"]._reader_thread.join(timeout=1)

    assert exec_create_calls[0]["workdir"] == provider.CONTAINER_SESSION_DIR


@pytest.mark.asyncio
async def test_background_control_execs_use_current_session_workdir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-bg-stop-workdir",
    )
    exec_calls: list[dict] = []

    def exec_run(**kwargs):
        exec_calls.append(kwargs)
        return 0, b""

    container = SimpleNamespace(exec_run=exec_run)

    async def fake_require_container(_sandbox_type: str):
        return container

    async def no_sleep(_delay: float) -> None:
        return None

    monkeypatch.setattr(provider, "_require_container", fake_require_container)
    monkeypatch.setattr("blade_agent.host.sandbox.docker_bg.asyncio.sleep", no_sleep)
    pgid_path = provider._background_pgid_path("bg-stop-workdir")
    pgid_path.parent.mkdir(parents=True, exist_ok=True)
    pgid_path.write_text("123")
    provider._bg_streams["bg-stop-workdir"] = BgStreamState(
        bg_id="bg-stop-workdir",
        command="sleep 300",
    )

    await provider.stop_background("bg-stop-workdir")

    assert [call["cmd"][1] for call in exec_calls] == ["-TERM", "-0", "-9"]
    assert all(
        call["workdir"] == provider.CONTAINER_SESSION_DIR for call in exec_calls
    )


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
