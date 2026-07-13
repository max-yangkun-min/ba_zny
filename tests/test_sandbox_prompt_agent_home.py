from pathlib import Path

import pytest

from blade_agent.host.sandbox.docker import DockerSandboxProvider


@pytest.mark.asyncio
async def test_prompt_agent_home_uses_host_bind_without_starting_container(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user-home"
    provider = DockerSandboxProvider(
        tmp_path / "workspace",
        session_id="session-1",
        user_id="user-1",
        user_home_host_path=user_home,
    )

    assert await provider.prepare_prompt_agent_home() == (
        user_home / ".agents" / "skills"
    )
    assert provider._docker_client is None


@pytest.mark.asyncio
async def test_prompt_agent_home_falls_back_for_named_volume(
    tmp_path: Path,
) -> None:
    provider = DockerSandboxProvider(
        tmp_path / "workspace",
        session_id="session-1",
        user_id="user-1",
    )

    assert await provider.prepare_prompt_agent_home() is None
