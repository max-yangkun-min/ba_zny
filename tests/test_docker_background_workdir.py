from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.sandbox.docker import DockerSandboxProvider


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
