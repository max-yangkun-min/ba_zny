from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace

import pytest

import blade_agent.host.sandbox.docker as docker_module
import blade_agent.host.sandbox.docker_runtime as docker_runtime_module
from blade_agent.host.sandbox.docker import DockerSandboxProvider, SandboxConfig
from blade_agent.host.sandbox.docker_runtime import CurrentContainerMount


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


@pytest.mark.asyncio
async def test_create_container_translates_workspace_bind_source(tmp_path: Path, monkeypatch) -> None:
    container_workspace = tmp_path / "container-workspace"
    session_root = container_workspace / "session-a"
    host_workspace = tmp_path / "host-workspace"
    session_root.mkdir(parents=True)
    host_workspace.mkdir()

    provider = DockerSandboxProvider(
        root=session_root,
        image="blade-sandbox:default",
        session_id="session-a",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: "cid-current")
    monkeypatch.setattr(
        docker_module,
        "load_current_container_mounts",
        lambda _client: (
            CurrentContainerMount(
                destination=container_workspace,
                source=host_workspace,
                type="bind",
            ),
        ),
    )

    await provider._create_container("default")

    call = fake_client.containers.run_calls[0]
    assert call["volumes"] == {
        str(host_workspace / "session-a"): {"bind": "/workspace", "mode": "rw"},
    }


@pytest.mark.asyncio
async def test_create_container_translates_named_volume_mount_source(tmp_path: Path, monkeypatch) -> None:
    container_workspace = tmp_path / "container-workspace"
    session_root = container_workspace / "session-b"
    volume_mountpoint = tmp_path / "docker-volumes" / "agent-workspace"
    session_root.mkdir(parents=True)
    volume_mountpoint.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=session_root,
        image="blade-sandbox:default",
        session_id="session-b",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: "cid-current")
    monkeypatch.setattr(
        docker_module,
        "load_current_container_mounts",
        lambda _client: (
            CurrentContainerMount(
                destination=container_workspace,
                source=volume_mountpoint,
                type="volume",
                name="agent-workspace",
            ),
        ),
    )

    await provider._create_container("default")

    call = fake_client.containers.run_calls[0]
    assert call["volumes"] == {
        str(volume_mountpoint / "session-b"): {"bind": "/workspace", "mode": "rw"},
    }


@pytest.mark.asyncio
async def test_create_container_keeps_existing_path_when_not_running_in_container(
    tmp_path: Path, monkeypatch
) -> None:
    session_root = tmp_path / "workspace" / "session-c"
    session_root.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=session_root,
        image="blade-sandbox:default",
        session_id="session-c",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(docker_module, "load_current_container_mounts", lambda _client: ())

    await provider._create_container("default")

    call = fake_client.containers.run_calls[0]
    assert call["volumes"] == {
        str(session_root.resolve()): {"bind": "/workspace", "mode": "rw"},
    }


@pytest.mark.asyncio
async def test_create_container_fails_fast_when_mounts_do_not_cover_workspace(
    tmp_path: Path, monkeypatch
) -> None:
    session_root = tmp_path / "workspace" / "session-x"
    session_root.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=session_root,
        image="blade-sandbox:default",
        session_id="session-x",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    provider._docker_client = _FakeClient()
    monkeypatch.setattr(docker_module, "current_container_id", lambda: "cid-current")
    monkeypatch.setattr(docker_module, "load_current_container_mounts", lambda _client: ())

    with pytest.raises(
        docker_module.SandboxCreateError,
        match="workspace 路径未出现在当前容器挂载中",
    ):
        await provider._create_container("default")


@pytest.mark.asyncio
async def test_create_container_fails_fast_when_mount_inspection_errors(
    tmp_path: Path, monkeypatch
) -> None:
    session_root = tmp_path / "workspace" / "session-y"
    session_root.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=session_root,
        image="blade-sandbox:default",
        session_id="session-y",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    provider._docker_client = _FakeClient()
    monkeypatch.setattr(docker_module, "current_container_id", lambda: "cid-current")

    def _boom(_client):
        raise RuntimeError("inspect failed")

    monkeypatch.setattr(docker_module, "load_current_container_mounts", _boom)

    with pytest.raises(
        docker_module.SandboxCreateError,
        match="无法读取当前容器挂载信息",
    ):
        await provider._create_container("default")


@pytest.mark.asyncio
async def test_create_container_uses_process_uid_gid_by_default(tmp_path: Path, monkeypatch) -> None:
    session_root = tmp_path / "workspace" / "session-d"
    session_root.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=session_root,
        image="blade-sandbox:default",
        session_id="session-d",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(docker_module, "load_current_container_mounts", lambda _client: ())

    await provider._create_container("default")

    call = fake_client.containers.run_calls[0]
    assert call["user"] == f"{os.getuid()}:{os.getgid()}"

def test_resolve_container_user_matches_current_process() -> None:
    provider = DockerSandboxProvider(
        root=Path("."),
        image="blade-sandbox:default",
        session_id="session-f",
        config=SandboxConfig(image="blade-sandbox:default"),
    )

    assert provider._resolve_container_user() == f"{os.getuid()}:{os.getgid()}"


def test_current_container_id_extracts_hex_from_systemd_scope(monkeypatch: pytest.MonkeyPatch) -> None:
    container_id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    monkeypatch.setenv("HOSTNAME", "")

    class _FakePath:
        def __init__(self, _path: str) -> None:
            self._path = _path

        def exists(self) -> bool:
            return True

        def read_text(self, encoding: str = "utf-8", errors: str = "ignore") -> str:
            del encoding, errors
            return (
                "0::/system.slice/docker-"
                f"{container_id}.scope\n"
                "0::/system.slice/cri-containerd-deadbeef.scope\n"
            )

    monkeypatch.setattr(docker_runtime_module, "Path", _FakePath)

    assert docker_runtime_module.current_container_id() == container_id
