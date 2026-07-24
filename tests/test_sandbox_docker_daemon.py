from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

import blade_agent.host.sandbox._docker_file_daemon as docker_file_daemon_module
from blade_agent.host.sandbox.docker import DockerSandboxProvider, SandboxConfig


class _FakeContainer:
    id = "cid-1"
    short_id = "cid-1"


async def _run_sync(func, *args, **kwargs):  # noqa: ANN001, ANN002, ANN003
    return func(*args, **kwargs)


@pytest.mark.asyncio
async def test_start_daemon_uses_user_home_and_does_not_kill_its_own_shell(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-daemon-start",
        config=SandboxConfig(image="blade-sandbox:default", daemon_enabled=True),
    )
    container = _FakeContainer()
    captured: dict[str, object] = {}

    def exec_run(*, cmd: list[str], workdir: str) -> SimpleNamespace:
        captured["cmd"] = cmd
        captured["workdir"] = workdir
        return SimpleNamespace(exit_code=0, output=b"")

    container.exec_run = exec_run  # type: ignore[attr-defined]
    monkeypatch.setattr(docker_file_daemon_module, "_to_thread", _run_sync)

    await provider._start_daemon_process(container)

    assert captured["workdir"] == "/root"
    command = captured["cmd"][2]  # type: ignore[index]
    assert "--workspace /root" in command
    assert "blade-daemon.pid" in command
    assert "blade-daemon.lock" in command
    assert "pkill" not in command
