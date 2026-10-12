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
    assert "--sock" in command
    assert "--workspace /root" in command
    assert "blade-daemon.pid" in command
    assert "blade-daemon.lock" in command
    assert "pkill" not in command


@pytest.mark.asyncio
async def test_runner_daemon_start_omits_unix_socket(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-runner-daemon",
        user_id="alice",
        daemon_token_resolver=lambda cid: "token-for-" + cid,
        config=SandboxConfig(image="blade-sandbox:default", daemon_enabled=False),
    )
    container = _FakeContainer()
    container.labels = {"blade.sandbox_type": "default"}  # type: ignore[attr-defined]
    captured: dict[str, object] = {}

    def exec_run(*, cmd: list[str], workdir: str, environment: dict[str, str]) -> SimpleNamespace:
        captured["cmd"] = cmd
        captured["environment"] = environment
        return SimpleNamespace(exit_code=0, output=b"")

    container.exec_run = exec_run  # type: ignore[attr-defined]
    monkeypatch.setattr(docker_file_daemon_module, "_to_thread", _run_sync)

    await provider._start_daemon_process(container)

    command = captured["cmd"][2]  # type: ignore[index]
    assert "--tcp 0.0.0.0:9225" in command
    assert "--sock" not in command
    assert captured["environment"] == {"BLADE_SANDBOX_DAEMON_TOKEN": "token-for-cid-1"}
