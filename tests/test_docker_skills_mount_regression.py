from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

import blade_agent.host.sandbox.docker as docker_module
from blade_agent.host.sandbox.docker import (
    DockerSandboxProvider,
    SKILLS_MOUNT_PATH,
    SandboxConfig,
)
from blade_agent.host.sandbox.docker_bg import BACKGROUND_MOUNT_PATH, SUPERVISOR_CONTAINER_PATH


class _FakeImage:
    attrs = {"RepoDigests": []}
    id = "img-1"


class _FakeContainer:
    id = "cid-1"
    short_id = "cid-1"
    status = "running"
    image = _FakeImage()

    def reload(self) -> None:
        return None

    def put_archive(self, path: str, data: bytes) -> bool:
        return True


class _FakeContainers:
    def __init__(self) -> None:
        self.run_calls: list[dict] = []

    def run(self, **kwargs):
        self.run_calls.append(kwargs)
        return _FakeContainer()


class _FakeClient:
    def __init__(self) -> None:
        self.containers = _FakeContainers()
        self.api = SimpleNamespace()


@pytest.mark.skip(reason="temporary sandbox mount layout removed")
@pytest.mark.asyncio
async def test_create_container_mounts_workspace_rw_and_skills_root_ro(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace" / "session-skills" / "workspace"
    skills_root = tmp_path / "skills"
    workspace.mkdir(parents=True)
    skills_root.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=workspace,
        skills_root=skills_root,
        image="blade-sandbox:default",
        session_id="session-skills",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(docker_module, "load_current_container_mounts", lambda _client: ())

    await provider._create_container("default")

    session_root = workspace.resolve().parent
    call = fake_client.containers.run_calls[0]
    assert call["volumes"] == {
        str(workspace.resolve()): {"bind": provider.CONTAINER_SESSION_DIR, "mode": "rw"},
        str(skills_root.resolve()): {"bind": SKILLS_MOUNT_PATH, "mode": "ro"},
        str(session_root / ".blade" / "supervisor" / "supervisor.sh"): {
            "bind": SUPERVISOR_CONTAINER_PATH,
            "mode": "ro",
        },
        str(workspace.resolve() / ".agent" / "bg_tasks"): {
            "bind": BACKGROUND_MOUNT_PATH,
            "mode": "rw",
        },
        str(provider._daemon_run_root): {
            "bind": docker_module.DAEMON_MOUNT_PATH,
            "mode": "rw",
        },
        str(workspace.resolve() / ".root"): {"bind": "/root", "mode": "rw"},
    }
