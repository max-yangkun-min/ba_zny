from __future__ import annotations

import pytest

from blade_agent.host.sandbox._docker_agent_home import install_agent_home


class _FakeExecResult:
    exit_code = 0
    output = b""


class _FakeContainer:
    def __init__(self) -> None:
        self.exec_calls: list[list[str]] = []

    def exec_run(self, command):  # noqa: ANN001
        self.exec_calls.append(command)
        return _FakeExecResult()


@pytest.mark.asyncio
async def test_install_agent_home_only_copies_agents_md() -> None:
    container = _FakeContainer()

    await install_agent_home(container)

    assert len(container.exec_calls) == 1
    command = container.exec_calls[0][-1]
    assert "/opt/blade/sandbox-meta/AGENTS.md" in command
    assert "/root/.agents/AGENTS.md" in command
