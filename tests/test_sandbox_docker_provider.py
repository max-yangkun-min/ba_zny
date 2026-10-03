from __future__ import annotations

import asyncio
import io
import os
import tarfile
import threading
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import docker
import pytest

import blade_agent.host.sandbox.docker as docker_module
import blade_agent.host.sandbox._docker_file_daemon as docker_file_daemon_module
import blade_agent.host.sandbox._docker_helpers as docker_helpers_module
import blade_agent.host.sandbox._docker_mount_validation as mount_validation_module
import blade_agent.host.sandbox.docker_runtime as docker_runtime_module
import blade_agent.host.sandbox.docker_container_create as docker_create_module
from blade_agent.host.sandbox._docker_agent_home import GLOBAL_SKILLS_DIR
from blade_agent.host.sandbox._docker_mount_validation import (
    CONTAINER_HOME,
    expected_persistent_mount_sources,
    persistent_container_mount_mismatch,
)
from blade_agent.host.sandbox._docker_persistent import (
    _build_user_home_volume_name,
    read_persistent_home_mount_mode,
    restart_user_computer,
    resolve_newest_local_sandbox_image,
    upgrade_user_computer,
)
from blade_agent.host.sandbox._docker_persistent import (
    read_persistent_container_version,
)
from blade_agent.host.sandbox.docker import (
    DockerSandboxProvider,
    SandboxConfig,
    SandboxCreateError,
)
from blade_agent.host.sandbox.docker_bg import (
    BACKGROUND_MOUNT_PATH,
    SUPERVISOR_CONTAINER_PATH,
)
from blade_agent.host.sandbox.docker_runtime import CurrentContainerMount


@pytest.mark.asyncio
@pytest.mark.parametrize("sandbox_type", ["default", "skill"])
async def test_cached_provider_uses_current_port_block_when_recreating(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, sandbox_type: str,
) -> None:
    main_thread = threading.get_ident()
    resolver_threads: list[int] = []

    def current_bindings():
        resolver_threads.append(threading.get_ident())
        return [(22000, 22000)]

    provider = DockerSandboxProvider(
        root=tmp_path / "workspace" / "session-a" / "workspace",
        user_id="user-a",
        port_bindings=[(21000, 21000)],
        port_bindings_resolver=current_bindings,
    )
    monkeypatch.setattr(provider, "_get_client", lambda: SimpleNamespace())
    captured = []

    async def create(_sandbox_type: str, *, port_bindings):
        captured.extend(port_bindings)
        return SimpleNamespace()

    monkeypatch.setattr(provider, "_create_container", create)

    await provider._create_persistent_container_with_retry(sandbox_type, "ignored")

    assert captured == [(22000, 22000)]
    assert resolver_threads and resolver_threads[0] != main_thread


@pytest.mark.asyncio
async def test_restart_user_computer_stops_and_removes_container_without_volume_delete(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    container = SimpleNamespace(
        name="blade-user-user-1-default",
        id="container-1",
        short_id="container-1",
        status="running",
        stop=Mock(),
        remove=Mock(),
    )
    monkeypatch.setattr(
        "blade_agent.host.sandbox._docker_persistent._locate_persistent_containers",
        lambda _user_id, _client, **_kwargs: asyncio.sleep(0, result=([container], None)),
    )

    result = await restart_user_computer("user-1", SimpleNamespace())

    assert result.success is True
    assert result.removed_containers == 1
    container.stop.assert_called_once_with()
    container.remove.assert_called_once_with(force=True)


@pytest.mark.asyncio
async def test_manual_upgrade_removes_container_but_preserves_home_volume(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    container = SimpleNamespace(
        name="blade-user-user-1-default",
        id="container-1",
        short_id="container-1",
        status="running",
        stop=Mock(),
        remove=Mock(),
    )
    other_container = SimpleNamespace(
        name="blade-user-user-1-python-data",
        id="container-2",
        short_id="container-2",
        status="running",
        stop=Mock(),
        remove=Mock(),
    )
    volume = SimpleNamespace(remove=Mock())
    client = SimpleNamespace(volumes=SimpleNamespace(get=Mock(return_value=volume)))
    monkeypatch.setattr(
        "blade_agent.host.sandbox._docker_persistent.read_persistent_container_version",
        lambda _user_id, _client: "v1.0.0",
    )
    monkeypatch.setattr(
        "blade_agent.host.sandbox._docker_persistent._locate_persistent_containers",
        lambda _user_id, _client, **kwargs: asyncio.sleep(
            0,
            result=(
                [container]
                if kwargs.get("sandbox_type") == "default"
                else [container, other_container],
                None,
            ),
        ),
    )

    result = await upgrade_user_computer("user-1", client, "v2.0.0")

    assert result.success is True
    assert result.previous_version == "v1.0.0"
    assert result.removed_containers == 2
    assert result.removed_volume is False
    container.remove.assert_called_once_with(force=True)
    other_container.remove.assert_called_once_with(force=True)
    client.volumes.get.assert_not_called()
    volume.remove.assert_not_called()


@pytest.mark.docker
@pytest.mark.asyncio
@pytest.mark.parametrize("home_kind", ["bind", "volume"])
async def test_real_docker_manual_upgrade_keeps_home_files(tmp_path: Path, home_kind: str) -> None:
    client = docker.from_env()
    base = client.images.get("python:3.12-alpine")  # preloaded; never pull in a test
    run_id = uuid.uuid4().hex[:12]
    repo = f"blade-manual-upgrade-test-{run_id}"
    user_id = f"manual-upgrade-{run_id}"
    name = f"blade-user-{user_id}-default"
    volume = (
        client.volumes.create(name=_build_user_home_volume_name(user_id))
        if home_kind == "volume"
        else None
    )
    home = volume.name if volume is not None else str(tmp_path)
    labels = {"blade.user_id": user_id, "blade.persistent": "true", "blade.sandbox_type": "default"}
    base.tag(repo, "v1.0.0")
    base.tag(repo, "v2.0.0")
    try:
        old = client.containers.run(
            f"{repo}:v1.0.0", "sleep infinity", name=name, detach=True,
            labels=labels, volumes={home: {"bind": "/root", "mode": "rw"}},
        )
        assert old.exec_run(["sh", "-c", "echo kept > /root/kept"]).exit_code == 0
        client.containers.run(
            f"{repo}:v1.0.0", "sleep infinity", name=f"blade-user-{user_id}-python-data", detach=True,
            labels={**labels, "blade.sandbox_type": "python-data"},
            volumes={home: {"bind": "/root", "mode": "rw"}},
        )

        result = await upgrade_user_computer(user_id, client, "v2.0.0")

        assert result.success is True
        assert result.removed_containers == 2
        assert result.removed_volume is False
        if volume is not None:
            client.volumes.get(volume.name)
        new = client.containers.run(
            f"{repo}:v2.0.0", "sleep infinity", name=name, detach=True,
            labels=labels, volumes={home: {"bind": "/root", "mode": "rw"}},
        )
        assert new.exec_run(["cat", "/root/kept"]).output.strip() == b"kept"
    finally:
        for container in client.containers.list(
            all=True, filters={"label": f"blade.user_id={user_id}"}
        ):
            container.remove(force=True)
        if volume is not None:
            volume.remove()
        for tag in ("v1.0.0", "v2.0.0"):
            client.images.remove(f"{repo}:{tag}")
        client.close()


@pytest.mark.asyncio
async def test_restart_user_computer_restarts_existing_container_in_place(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    container = SimpleNamespace(
        name="blade-user-user-1-default",
        id="container-1",
        short_id="container-1",
        status="running",
        restart=Mock(),
        remove=Mock(),
    )
    monkeypatch.setattr(
        "blade_agent.host.sandbox._docker_persistent._locate_persistent_containers",
        lambda _user_id, _client, **_kwargs: asyncio.sleep(0, result=([container], None)),
    )

    result = await restart_user_computer("user-1", SimpleNamespace(), recreate=False)

    assert result.success is True
    assert result.removed_containers == 0
    container.restart.assert_called_once_with()
    container.remove.assert_not_called()


@pytest.mark.asyncio
async def test_restart_user_computer_serializes_same_user_lifecycle(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    container = SimpleNamespace(
        name="blade-user-user-1-default",
        id="container-1",
        short_id="container-1",
        status="running",
        restart=Mock(),
    )
    started = asyncio.Event()
    release = asyncio.Event()
    active = 0
    max_active = 0

    async def locate(_user_id: str, _client: Any, **_kwargs: Any) -> tuple[list[Any], None]:
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        started.set()
        await release.wait()
        active -= 1
        return [container], None

    monkeypatch.setattr(
        "blade_agent.host.sandbox._docker_persistent._locate_persistent_containers",
        locate,
    )
    first = asyncio.create_task(
        restart_user_computer("user-1", SimpleNamespace(), recreate=False)
    )
    await started.wait()
    second = asyncio.create_task(
        restart_user_computer("user-1", SimpleNamespace(), recreate=False)
    )
    await asyncio.sleep(0)
    assert max_active == 1
    release.set()
    await asyncio.gather(first, second)


def _container_workspace(session_id: str) -> str:
    return f"/root/智能助手工作空间/{session_id}"


def test_resolve_host_bind_path_prefers_actual_mount_over_host_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    container_root = tmp_path / "container-app"
    workspace = container_root / "workspace"
    workspace.mkdir(parents=True)
    mounted_workspace = tmp_path / "mounted-workspace"
    mounted_workspace.mkdir()
    monkeypatch.chdir(container_root)
    monkeypatch.setenv("BLADE_AGENT_HOST_DIR", "/host/source-checkout")
    monkeypatch.setattr(docker_runtime_module, "current_container_id", lambda: "cid")
    monkeypatch.setattr(
        docker_runtime_module,
        "load_current_container_mounts",
        lambda _client: (
            CurrentContainerMount(
                destination=workspace,
                source=mounted_workspace,
                type="bind",
            ),
        ),
    )

    resolved = docker_runtime_module.resolve_host_bind_path(
        workspace, object(), "workspace"
    )

    assert resolved == mounted_workspace


class _FakeImage:
    def __init__(self, tags: list[str] | None = None) -> None:
        self.attrs = {"RepoDigests": []}
        self.id = "img-1"
        self.tags = tags or []


class _FakeApi:
    """Stands in for docker-py's APIClient.

    ``update_container`` mirrors the real signature, which has a fixed keyword
    whitelist with neither ``pids_limit`` nor ``nano_cpus``. A fake that
    accepted them would report success for a call that raises TypeError against
    the real client.
    """

    def __init__(self) -> None:
        self.update_payloads: list[dict[str, object]] = []
        self.fail_update = False

    def update_container(
        self,
        container: str,
        blkio_weight: int | None = None,
        cpu_period: int | None = None,
        cpu_quota: int | None = None,
        cpu_shares: int | None = None,
        cpuset_cpus: str | None = None,
        cpuset_mems: str | None = None,
        mem_limit: int | None = None,
        mem_reservation: int | None = None,
        memswap_limit: int | None = None,
        kernel_memory: int | None = None,
        restart_policy: dict[str, object] | None = None,
    ) -> dict[str, object]:
        raise AssertionError("resource limits must not go through update_container")

    def _url(self, template: str, *args: object) -> str:
        return template.format(*args)

    def _post_json(self, url: str, data: dict[str, object]) -> dict[str, object]:
        if self.fail_update:
            raise RuntimeError("engine rejected the update")
        self.update_payloads.append({"url": url, **data})
        return {"status": 200}

    def _raise_for_status(self, response: dict[str, object]) -> None:
        return None


class _FakeContainerClient:
    def __init__(self) -> None:
        self.api = _FakeApi()


class _FakeContainer:
    id = "cid-1"
    short_id = "cid-1"
    status = "running"
    put_archive_calls: list[tuple[str, bytes]]

    def __init__(self) -> None:
        self.name = "fake-container"
        self.image_threads: list[str] = []
        self.labels: dict[str, str] = {}
        self.put_archive_calls = []
        self.fail_put_archive = False
        self.attrs = {
            "HostConfig": {
                "PidsLimit": 512,
                "Memory": 2 * 1024**3,
                "MemorySwap": 4 * 1024**3,
                "NanoCpus": 0,
            },
            "Mounts": [],
        }
        self.removed = False
        self.started = False
        self.reload_calls = 0
        self.client = _FakeContainerClient()

    @property
    def image(self):
        # Docker SDK properties can perform blocking API calls too.
        self.image_threads.append(threading.current_thread().name)
        return _FakeImage()

    @property
    def update_payloads(self) -> list[dict[str, object]]:
        return self.client.api.update_payloads

    def reload(self) -> None:
        self.reload_calls += 1
        for payload in self.client.api.update_payloads:
            applied = {k: v for k, v in payload.items() if k != "url"}
            if applied:
                self.attrs["HostConfig"] = {
                    **(self.attrs["HostConfig"] or {}),
                    **applied,
                }

    def start(self) -> None:
        self.started = True
        self.status = "running"

    def update(self, **kwargs: object) -> None:
        self.client.api.update_container("cid-1", **kwargs)  # type: ignore[arg-type]

    def remove(self, force: bool = False) -> None:
        del force
        self.removed = True

    def put_archive(self, path: str, data: bytes) -> bool:
        if self.fail_put_archive:
            self.fail_put_archive = False
            raise RuntimeError("temporary put_archive failure")
        self.put_archive_calls.append((path, data))
        return True


def test_daemon_run_root_is_shared_by_user_not_session(tmp_path: Path) -> None:
    first = DockerSandboxProvider(
        tmp_path / "session-1", session_id="session-1", user_id="user-1"
    )
    second = DockerSandboxProvider(
        tmp_path / "session-2", session_id="session-2", user_id="user-1"
    )
    other = DockerSandboxProvider(
        tmp_path / "session-3", session_id="session-3", user_id="user-2"
    )

    assert first._daemon_run_root == second._daemon_run_root
    assert first._daemon_run_root != other._daemon_run_root


def test_persistent_user_home_reuses_container_across_session_background_dirs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_home = tmp_path / "user-home"
    first = DockerSandboxProvider(
        user_home / "projects" / "first",
        session_id="session-1",
        user_id="user-1",
        user_home_host_path=user_home,
    )
    second = DockerSandboxProvider(
        user_home / "projects" / "second",
        session_id="session-2",
        user_id="user-1",
        user_home_host_path=user_home,
    )
    monkeypatch.setattr(mount_validation_module, "current_container_id", lambda: None)
    first._docker_client = _FakeClient()
    second._docker_client = _FakeClient()

    first_sources = expected_persistent_mount_sources(
        first, "default", docker_module.SandboxCreateError
    )
    first_mounts = [
        {
            "Destination": destination,
            "Source": source,
            "RW": destination != GLOBAL_SKILLS_DIR,
        }
        for destination, source in first_sources.items()
    ]
    first_mounts.append(
        {
            "Destination": BACKGROUND_MOUNT_PATH,
            "Source": str(user_home / ".blade" / "runtime" / ".warmup" / "bg_logs"),
        }
    )
    existing = SimpleNamespace(attrs={"Mounts": first_mounts})

    assert first._background_container_root() == (
        "/root/.blade/runtime/session-1/bg_logs"
    )
    assert second._background_container_root() == (
        "/root/.blade/runtime/session-2/bg_logs"
    )
    assert first._needs_background_bind_mount() is False
    assert second._needs_background_bind_mount() is False
    assert BACKGROUND_MOUNT_PATH not in first_sources
    assert not persistent_container_mount_mismatch(
        second, existing, "default", docker_module.SandboxCreateError
    )


class _FakeDaemonClient:
    instances: list["_FakeDaemonClient"] = []

    def __init__(self, socket_path: Path) -> None:
        self.socket_path = socket_path
        self.ping_calls = 0
        self.closed = False
        self.busy = False
        self.__class__.instances.append(self)

    @property
    def is_closed(self) -> bool:
        return self.closed

    @property
    def is_busy(self) -> bool:
        return self.busy

    async def ping(self) -> None:
        self.ping_calls += 1

    async def close(self) -> None:
        self.closed = True


class _FailingDaemonClient(_FakeDaemonClient):
    async def ping(self) -> None:
        self.ping_calls += 1
        raise RuntimeError("daemon not ready")


class _ArchiveContainer:
    def __init__(self, members: list[tuple[str, bytes | None]]) -> None:
        self._members = members

    def get_archive(self, path: str):
        del path
        payload = io.BytesIO()
        with tarfile.open(fileobj=payload, mode="w") as tar:
            for name, content in self._members:
                data = content or b""
                info = tarfile.TarInfo(name)
                if content is None:
                    info.type = tarfile.DIRTYPE
                else:
                    info.size = len(data)
                tar.addfile(info, None if content is None else io.BytesIO(data))
        payload.seek(0)
        return [payload.getvalue()], {}


class _PutArchiveContainer:
    def __init__(self) -> None:
        self.put_calls: list[tuple[str, object]] = []

    def put_archive(self, path: str, data: object) -> None:
        self.put_calls.append((path, data))


class _FakeContainers:
    def __init__(self) -> None:
        self.run_calls: list[dict] = []
        self.created: list[_FakeContainer] = []
        self.by_name: dict[str, _FakeContainer] = {}

    def run(self, **kwargs):
        self.run_calls.append(kwargs)
        container = _FakeContainer()
        self.created.append(container)
        return container

    def get(self, name: str) -> _FakeContainer:
        return self.by_name[name]

    def list(
        self, all: bool = False, filters: dict | None = None
    ) -> list[_FakeContainer]:
        del all
        containers = [*self.created, *self.by_name.values()]
        filters = filters or {}
        labels = filters.get("label") or []
        if isinstance(labels, str):
            labels = [labels]
        volume = filters.get("volume")

        result: list[_FakeContainer] = []
        for container in containers:
            matched_labels = True
            for label in labels:
                if "=" not in label:
                    continue
                key, value = label.split("=", 1)
                if container.labels.get(key) != value:
                    matched_labels = False
                    break
            if not matched_labels:
                continue
            if volume is not None:
                mounts = getattr(container, "attrs", {}).get("Mounts", [])
                if not any(
                    mount.get("Name") == volume or mount.get("Source") == volume
                    for mount in mounts
                ):
                    continue
            result.append(container)
        return result


class _FakeClient:
    def __init__(self) -> None:
        self.containers = _FakeContainers()
        self.image_list_threads: list[str] = []

        def list_images(name=None):
            self.image_list_threads.append(threading.current_thread().name)
            return []

        self.images = SimpleNamespace(list=list_images)
        self.api = SimpleNamespace()
        self.closed = False

    def close(self) -> None:
        self.closed = True


def _expected_extra_mounts(
    base: Path, daemon_run_root: Path
) -> dict[str, dict[str, str]]:
    return {
        str(base / ".blade" / "supervisor" / "supervisor.sh"): {
            "bind": SUPERVISOR_CONTAINER_PATH,
            "mode": "ro",
        },
        str(base / "workspace" / ".agent" / "bg_tasks"): {
            "bind": BACKGROUND_MOUNT_PATH,
            "mode": "rw",
        },
        str(daemon_run_root): {
            "bind": docker_module.DAEMON_MOUNT_PATH,
            "mode": "rw",
        },
    }


def _expected_temp_root_mount(workspace_source: Path) -> dict[str, dict[str, str]]:
    return {
        str(workspace_source / ".root"): {
            "bind": "/root",
            "mode": "rw",
        }
    }


def _persistent_mounts_for_provider(
    provider: DockerSandboxProvider,
) -> list[dict[str, object]]:
    # This fixture owns synthetic containers and an explicitly empty session set.
    provider._history_paths_for_user = lambda _user: []
    sources = expected_persistent_mount_sources(
        provider, "default", docker_module.SandboxCreateError
    )
    return [
        {
            "Source": source,
            "Destination": destination,
            "RW": destination != GLOBAL_SKILLS_DIR,
        }
        for destination, source in sources.items()
    ]


def _linux_elf_header_for_current_arch() -> bytes:
    machine = (
        183
        if docker_helpers_module.platform.machine().lower() in {"aarch64", "arm64"}
        else 62
    )
    return b"\x7fELF\x02\x01\x01" + (b"\x00" * 11) + machine.to_bytes(2, "little")


def test_resolve_newest_local_sandbox_image_scans_semver_for_latest_tag() -> None:
    image = _FakeImage(
        [
            "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.8",
            "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.9",
        ]
    )
    client = SimpleNamespace(images=SimpleNamespace(list=lambda name=None: [image]))

    result = resolve_newest_local_sandbox_image(
        client,
        "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest",
    )

    assert result == (
        "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.9",
        (0, 0, 9),
    )


@pytest.mark.asyncio
async def test_disconnect_keeps_shared_docker_client_without_stopping_containers(
    tmp_path: Path,
) -> None:
    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-disconnect",
    )
    fake_client = _FakeClient()
    fake_container = _FakeContainer()
    provider._docker_client = fake_client
    provider._containers["default"] = fake_container

    await provider.disconnect()

    assert fake_client.closed is False
    assert provider._docker_client is fake_client
    assert provider._containers["default"] is fake_container
    assert fake_container.removed is False


@pytest.mark.asyncio
async def test_daemon_ready_cache_skips_ping_on_hot_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _FakeDaemonClient.instances = []
    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-daemon-cache",
        config=SandboxConfig(image="blade-sandbox:default", daemon_enabled=True),
    )
    container = _FakeContainer()
    start_calls = 0

    async def _ensure_container(_sandbox_type: str = "default") -> _FakeContainer:
        return container

    async def _start_daemon_process(_container: _FakeContainer) -> None:
        nonlocal start_calls
        start_calls += 1

    monkeypatch.setattr(docker_file_daemon_module.sys, "platform", "linux")
    monkeypatch.setattr(docker_module, "SandboxDaemonClient", _FakeDaemonClient)
    monkeypatch.setattr(provider, "_ensure_container", _ensure_container)
    monkeypatch.setattr(provider, "_start_daemon_process", _start_daemon_process)

    first = await provider._maybe_get_daemon_client()
    second = await provider._maybe_get_daemon_client(container=container)

    assert first is second
    assert start_calls == 1
    assert len(_FakeDaemonClient.instances) == 1
    assert _FakeDaemonClient.instances[0].ping_calls == 1


@pytest.mark.asyncio
async def test_daemon_cached_ping_failure_restores_recovered_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _FakeDaemonClient.instances = []
    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-daemon-recover",
        config=SandboxConfig(image="blade-sandbox:default", daemon_enabled=True),
    )
    container = _FakeContainer()
    provider._daemon_run_root.mkdir(parents=True, exist_ok=True)
    for socket_path in provider._daemon_run_root.glob("blade-daemon*.sock"):
        socket_path.unlink()
    provider._host_daemon_socket_path(container.id).touch()
    stale_client = _FakeDaemonClient(provider._host_daemon_socket_path(container.id))
    provider._daemon_clients[container.id] = stale_client
    provider._daemon_ready_containers.add(container.id)
    provider._daemon_ready_until[container.id] = 0.0

    async def _fail_cached_ping() -> None:
        stale_client.ping_calls += 1
        raise RuntimeError("stale socket")

    stale_client.ping = _fail_cached_ping  # type: ignore[method-assign]

    async def _ensure_container(_sandbox_type: str = "default") -> _FakeContainer:
        return container

    monkeypatch.setattr(docker_module, "SandboxDaemonClient", _FakeDaemonClient)
    monkeypatch.setattr(provider, "_ensure_container", _ensure_container)

    recovered = await provider._ensure_daemon(container=container)

    assert stale_client.closed is True
    assert recovered is not stale_client
    assert provider._daemon_clients[container.id] is recovered
    assert recovered.ping_calls == 1


@pytest.mark.asyncio
async def test_daemon_socket_is_shared_in_user_sandbox(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _FakeDaemonClient.instances = []
    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-daemon-shared",
        config=SandboxConfig(image="blade-sandbox:default", daemon_enabled=True),
    )
    container_a = _FakeContainer()
    container_a.id = "cid-a"
    container_a.short_id = "cid-a"
    container_b = _FakeContainer()
    container_b.id = "cid-b"
    container_b.short_id = "cid-b"
    provider._daemon_run_root.mkdir(parents=True, exist_ok=True)
    for socket_path in provider._daemon_run_root.glob("blade-daemon*.sock"):
        socket_path.unlink()
    provider._host_daemon_socket_path(container_b.id).touch()
    start_calls: list[str] = []

    async def _start_daemon_process(container: _FakeContainer) -> None:
        start_calls.append(container.id)
        provider._host_daemon_socket_path(container.id).touch()

    monkeypatch.setattr(docker_module, "SandboxDaemonClient", _FakeDaemonClient)
    monkeypatch.setattr(provider, "_start_daemon_process", _start_daemon_process)

    recovered = await provider._ensure_daemon(container=container_a)

    assert start_calls == []
    assert recovered.socket_path == provider._host_daemon_socket_path(container_a.id)
    assert recovered.socket_path == provider._host_daemon_socket_path(container_b.id)
    assert provider._daemon_clients[container_a.id] is recovered


def test_daemon_socket_filename_is_stable_for_user_sandbox(tmp_path: Path) -> None:
    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-daemon-path-length",
        config=SandboxConfig(image="blade-sandbox:default", daemon_enabled=True),
    )
    container_id = "a" * 64

    path = provider._host_daemon_socket_path(container_id)

    assert path.name == "blade-daemon.sock"
    assert container_id not in path.name


def test_baked_agents_md_cache_key_tracks_container_generation(tmp_path: Path) -> None:
    temp_provider = DockerSandboxProvider(
        root=tmp_path / "temp",
        image="blade-sandbox:v1",
        session_id="session-agents-cache-temp",
    )
    persistent_provider = DockerSandboxProvider(
        root=tmp_path / "persistent",
        image="blade-sandbox:latest",
        session_id="session-agents-cache-persistent",
        user_id="user-1",
        is_persistent=True,
    )

    assert temp_provider.baked_agents_md_cache_key() == "image=blade-sandbox:v1"
    assert (
        persistent_provider.baked_agents_md_cache_key() == "image=blade-sandbox:latest"
    )

    temp_provider._container_ids["default"] = "cid-1"
    temp_provider._image_digests["default"] = "digest-1"
    persistent_provider._container_ids["default"] = "cid-1"
    persistent_provider._image_digests["default"] = "digest-1"

    assert temp_provider.baked_agents_md_cache_key() == (
        "image=blade-sandbox:v1|digest=digest-1|container=cid-1"
    )
    assert persistent_provider.baked_agents_md_cache_key() == (
        "image=blade-sandbox:latest|digest=digest-1|container=cid-1"
    )


@pytest.mark.asyncio
async def test_daemon_busy_client_waits_on_same_connection_without_ping_or_close(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _FakeDaemonClient.instances = []
    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-daemon-busy",
        config=SandboxConfig(image="blade-sandbox:default", daemon_enabled=True),
    )
    container = _FakeContainer()
    client = _FakeDaemonClient(provider._host_daemon_socket_path(container.id))
    client.busy = True
    provider._daemon_clients[container.id] = client
    provider._daemon_ready_containers.add(container.id)
    provider._daemon_ready_until[container.id] = 0.0

    async def _ensure_container(_sandbox_type: str = "default") -> _FakeContainer:
        return container

    monkeypatch.setattr(docker_file_daemon_module.sys, "platform", "linux")
    monkeypatch.setattr(provider, "_ensure_container", _ensure_container)

    assert await provider._maybe_get_daemon_client() is client
    assert client.ping_calls == 0
    assert client.closed is False
    assert provider._daemon_clients[container.id] is client


def test_resolve_newest_local_sandbox_image_upgrades_semver_tag() -> None:
    image = _FakeImage(
        [
            "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.8",
            "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.9",
        ]
    )
    client = SimpleNamespace(images=SimpleNamespace(list=lambda name=None: [image]))

    result = resolve_newest_local_sandbox_image(
        client,
        "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.8",
    )

    assert result == (
        "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:v0.0.9",
        (0, 0, 9),
    )


def test_persistent_container_name_is_user_scoped(tmp_path: Path) -> None:
    first = DockerSandboxProvider(
        root=tmp_path / "session-a" / "workspace",
        image="blade-sandbox:default",
        session_id="session-a",
        config=SandboxConfig(image="blade-sandbox:default"),
        is_persistent=True,
        user_id="user-1",
    )
    second = DockerSandboxProvider(
        root=tmp_path / "session-b" / "workspace",
        image="blade-sandbox:default",
        session_id="session-b",
        config=SandboxConfig(image="blade-sandbox:default"),
        is_persistent=True,
        user_id="user-1",
    )

    assert first._build_container_name("default") == "blade-user-user-1-default"
    assert second._build_container_name("default") == "blade-user-user-1-default"


def test_read_persistent_container_version_finds_session_scoped_container() -> None:
    client = _FakeClient()
    container = _FakeContainer()
    container.name = "blade-user-user-1-default-session-a"
    container.labels = {
        "blade.user_id": "user-1",
        "blade.persistent": "true",
        "blade.sandbox_type": "default",
    }
    container.attrs = {
        "Config": {
            "Image": "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest",
        },
        "Mounts": [{"Name": "blade-home-user-1"}],
    }
    client.containers.created.append(container)

    version = read_persistent_container_version("user-1", client)

    assert version == "latest"


def test_read_persistent_container_version_returns_oldest_session_scoped_version() -> (
    None
):
    client = _FakeClient()
    for session_id, tag in [("session-a", "v0.0.8"), ("session-b", "v0.0.9")]:
        container = _FakeContainer()
        container.name = f"blade-user-user-1-default-{session_id}"
        container.labels = {
            "blade.user_id": "user-1",
            "blade.persistent": "true",
            "blade.sandbox_type": "default",
        }
        container.attrs = {
            "Config": {
                "Image": f"registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:{tag}",
            },
            "Mounts": [{"Name": "blade-home-user-1"}],
        }
        client.containers.created.append(container)

    version = read_persistent_container_version("user-1", client)

    assert version == "v0.0.8"


def test_read_persistent_container_version_includes_other_sandbox_types() -> None:
    client = _FakeClient()
    for sandbox_type, tag in [("default", "v2.0.0"), ("python-data", "v1.0.0")]:
        container = _FakeContainer()
        container.name = f"blade-user-user-1-{sandbox_type}"
        container.labels = {
            "blade.user_id": "user-1",
            "blade.persistent": "true",
            "blade.sandbox_type": sandbox_type,
        }
        container.attrs = {"Config": {"Image": f"sandbox:{tag}"}}
        client.containers.created.append(container)

    assert read_persistent_container_version("user-1", client, None) == "v1.0.0"
    client.containers.created = [
        container for container in client.containers.created
        if container.labels["blade.sandbox_type"] == "python-data"
    ]
    assert read_persistent_container_version("user-1", client, None) == "v1.0.0"


@pytest.mark.asyncio
@pytest.mark.parametrize("home_kind", ["bind", "volume"])
async def test_read_persistent_home_mount_mode(home_kind: str) -> None:
    mount = {
        "Destination": "/root",
        "Type": home_kind,
        "Name": "blade-home-user-1" if home_kind == "volume" else None,
        "Source": "/tmp/user-home",
    }
    container = SimpleNamespace(
        name="blade-user-user-1-default",
        attrs={"Mounts": [mount]},
    )
    client = SimpleNamespace(containers=SimpleNamespace(list=Mock(return_value=[container])))

    assert await read_persistent_home_mount_mode("user-1", client) == home_kind


@pytest.mark.asyncio
async def test_read_file_bytes_rejects_directory_archives(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-archive-dir",
    )

    with pytest.raises(IsADirectoryError):
        await provider.read_file_bytes(
            f"{_container_workspace('session-archive-dir')}/reports",
            container=_ArchiveContainer(
                [
                    ("reports", None),
                    ("reports/first.txt", b"wrong"),
                ]
            ),
        )


@pytest.mark.asyncio
async def test_write_file_rejects_sandbox_root_targets(
    tmp_path: Path, monkeypatch
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-write-root",
    )
    container = _PutArchiveContainer()

    async def _fake_ensure_container(_sandbox_type: str):
        return container

    monkeypatch.setattr(provider, "_ensure_container", _fake_ensure_container)

    with pytest.raises(IsADirectoryError):
        await provider.write_file(_container_workspace("session-write-root"), "wrong")

    assert container.put_calls == []


@pytest.mark.skip(reason="temporary sandbox mount path removed")
@pytest.mark.asyncio
async def test_create_container_translates_workspace_bind_source(
    tmp_path: Path, monkeypatch
) -> None:
    container_workspace = tmp_path / "container-workspace"
    user_workspace = container_workspace / "session-a" / "workspace"
    host_workspace = tmp_path / "host-workspace"
    user_workspace.mkdir(parents=True)
    host_workspace.mkdir()

    provider = DockerSandboxProvider(
        root=user_workspace,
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
    assert fake_client.containers.created[0].reload_calls == 0
    assert call["volumes"] == {
        str(host_workspace / "session-a" / "workspace"): {
            "bind": _container_workspace("session-a"),
            "mode": "rw",
        },
        **_expected_extra_mounts(
            host_workspace / "session-a", provider._daemon_run_root
        ),
        **_expected_temp_root_mount(host_workspace / "session-a" / "workspace"),
    }
    assert call["working_dir"] == _container_workspace("session-a")


@pytest.mark.skip(reason="temporary sandbox initializer path removed")
@pytest.mark.asyncio
async def test_create_temp_container_runs_prepared_initializers_concurrently(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "session-init" / "workspace"
    workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-init",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    started: set[str] = set()
    release = asyncio.Event()

    async def wait_for_peers(name: str) -> None:
        started.add(name)
        await release.wait()

    async def install_cli(_container) -> None:  # noqa: ANN001
        await wait_for_peers("cli")

    async def install_home(_container) -> None:  # noqa: ANN001
        await wait_for_peers("home")

    async def start_daemon(_container) -> None:  # noqa: ANN001
        await wait_for_peers("daemon")

    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(docker_create_module, "install_agent_home", install_home)
    monkeypatch.setattr(provider, "_install_sandbox_cli_assets", install_cli)
    monkeypatch.setattr(provider, "_ensure_daemon_started", start_daemon)

    task = asyncio.create_task(provider._create_container("default"))
    for _ in range(100):
        if started == {"cli", "home", "daemon"}:
            break
        await asyncio.sleep(0.01)
    assert started == {"cli", "home", "daemon"}
    release.set()
    await task


@pytest.mark.skip(reason="temporary sandbox mount path removed")
@pytest.mark.asyncio
async def test_create_container_translates_named_volume_mount_source(
    tmp_path: Path, monkeypatch
) -> None:
    container_workspace = tmp_path / "container-workspace"
    user_workspace = container_workspace / "session-b" / "workspace"
    volume_mountpoint = tmp_path / "docker-volumes" / "agent-workspace"
    user_workspace.mkdir(parents=True)
    volume_mountpoint.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=user_workspace,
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
        str(volume_mountpoint / "session-b" / "workspace"): {
            "bind": _container_workspace("session-b"),
            "mode": "rw",
        },
        **_expected_extra_mounts(
            volume_mountpoint / "session-b", provider._daemon_run_root
        ),
        **_expected_temp_root_mount(volume_mountpoint / "session-b" / "workspace"),
    }
    assert call["working_dir"] == _container_workspace("session-b")


@pytest.mark.skip(reason="temporary sandbox mount path removed")
@pytest.mark.asyncio
async def test_create_container_keeps_existing_path_when_not_running_in_container(
    tmp_path: Path, monkeypatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-c" / "workspace"
    user_workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-c",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    await provider._create_container("default")

    call = fake_client.containers.run_calls[0]
    assert call["volumes"] == {
        str(user_workspace.resolve()): {
            "bind": _container_workspace("session-c"),
            "mode": "rw",
        },
        **_expected_extra_mounts(
            user_workspace.resolve().parent, provider._daemon_run_root
        ),
        **_expected_temp_root_mount(user_workspace.resolve()),
    }


@pytest.mark.asyncio
async def test_create_container_fails_fast_when_mounts_do_not_cover_workspace(
    tmp_path: Path, monkeypatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-x" / "workspace"
    user_workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-x",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    provider._docker_client = _FakeClient()
    monkeypatch.setattr(docker_module, "current_container_id", lambda: "cid-current")
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    with pytest.raises(
        docker_module.SandboxCreateError,
        match="workspace 路径未出现在当前容器挂载中",
    ):
        await provider._create_container("default")


@pytest.mark.asyncio
async def test_create_container_fails_fast_when_mount_inspection_errors(
    tmp_path: Path, monkeypatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-y" / "workspace"
    user_workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=user_workspace,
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
async def test_create_container_uses_root_by_default(
    tmp_path: Path, monkeypatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-d" / "workspace"
    user_workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-d",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    async def noop(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(docker_create_module, "install_agent_home", noop)
    monkeypatch.setattr(provider, "_install_sandbox_cli_assets", noop)
    monkeypatch.setattr(provider, "_ensure_daemon_started", noop)
    monkeypatch.setattr(provider, "_ensure_browserd", noop)

    await provider._create_container("default")

    call = fake_client.containers.run_calls[0]
    assert call["user"] == "0:0"
    assert call["working_dir"] == "/root/智能助手工作空间"


@pytest.mark.asyncio
async def test_create_container_skips_browserd_seccomp_and_port_for_non_default(
    tmp_path: Path, monkeypatch
) -> None:
    """browserd/headless Chrome 和 appmirrord 都只在 default 沙盒里跑（见
    _ensure_browserd/_ensure_appmirrord），seccomp 放宽和端口发布只该对 default
    生效——非 default（skill 专用容器）拿不到 browserd/appmirrord，放宽 seccomp
    只是白白扩大 syscall 过滤面，发布端口只是白占一个宿主端口（appmirrord 那条
    是真实复现过的坑：早期实现漏了这层判断，无条件发布了 9224 端口）。"""
    user_workspace = tmp_path / "workspace" / "session-f" / "workspace"
    user_workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-f",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    async def noop(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(docker_create_module, "install_agent_home", noop)
    monkeypatch.setattr(provider, "_install_sandbox_cli_assets", noop)
    monkeypatch.setattr(provider, "_ensure_daemon_started", noop)
    monkeypatch.setattr(provider, "_ensure_browserd", noop)

    await provider._create_container("some-skill")
    await provider._create_container("default")

    non_default_call, default_call = fake_client.containers.run_calls
    assert "security_opt" not in non_default_call
    assert "9223/tcp" not in non_default_call.get("ports", {})
    assert "9224/tcp" not in non_default_call.get("ports", {})
    assert default_call["security_opt"] == ["seccomp=unconfined"]
    assert "9223/tcp" in default_call["ports"]
    assert "9224/tcp" in default_call["ports"]


def test_background_paths_reject_path_traversal(tmp_path: Path) -> None:
    user_workspace = tmp_path / "workspace" / "session-e" / "workspace"
    user_workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-e",
        config=SandboxConfig(image="blade-sandbox:default"),
    )

    with pytest.raises(ValueError, match="invalid background task id"):
        provider._background_dir("../escape")


@pytest.mark.asyncio
async def test_maybe_get_daemon_client_skips_non_linux(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-non-linux",
        config=SandboxConfig(image="blade-sandbox:default", daemon_enabled=True),
    )
    called = {"ensure": 0}

    async def _ensure_container(_sandbox_type: str = "default") -> _FakeContainer:
        called["ensure"] += 1
        return _FakeContainer()

    monkeypatch.setattr(provider, "_ensure_container", _ensure_container)
    monkeypatch.setattr(docker_file_daemon_module.sys, "platform", "darwin")

    assert await provider._maybe_get_daemon_client() is None
    assert called["ensure"] == 0


@pytest.mark.asyncio
async def test_ping_daemon_until_ready_defaults_to_three_attempts(
    tmp_path: Path,
) -> None:
    provider = DockerSandboxProvider(
        root=tmp_path,
        image="blade-sandbox:default",
        session_id="session-daemon-retry",
        config=SandboxConfig(image="blade-sandbox:default", daemon_enabled=True),
    )
    client = _FailingDaemonClient(provider._host_daemon_socket_path("cid-retry"))

    with pytest.raises(RuntimeError, match="daemon not ready"):
        await provider._ping_daemon_until_ready(
            "cid-retry",
            client,
            success_operation="daemon.ping.test",
            delay_seconds=0,
        )

    assert client.ping_calls == 3


@pytest.mark.asyncio
async def test_read_baked_agents_md_returns_none_when_read_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-g" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-g",
        config=SandboxConfig(image="blade-sandbox:default"),
    )

    async def _boom(*args, **kwargs):
        del args, kwargs
        raise RuntimeError("read failed")

    monkeypatch.setattr(provider, "execute_command", _boom)

    assert await provider.read_baked_agents_md() is None
    assert provider.cached_agents_md() is None
    # transient failures should not poison subsequent retries
    assert provider._agents_md_missing is False


@pytest.mark.asyncio
async def test_read_baked_agents_md_retries_after_cat_timeout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-i" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-i",
        config=SandboxConfig(image="blade-sandbox:default"),
    )

    call_count = {"n": 0}

    async def _cat(*args, **kwargs):
        del args, kwargs
        call_count["n"] += 1

        class _Result:
            output = ""
            exit_code = 124 if call_count["n"] == 1 else 0

        if call_count["n"] != 1:
            _Result.output = "baked content"
        return _Result()

    monkeypatch.setattr(provider, "execute_command", _cat)

    assert await provider.read_baked_agents_md() is None
    assert provider._agents_md_missing is False
    assert await provider.read_baked_agents_md() == "baked content"


@pytest.mark.asyncio
async def test_read_baked_agents_md_marks_missing_on_exit_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-j" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-j",
        config=SandboxConfig(image="blade-sandbox:default"),
    )

    async def _cat(*args, **kwargs):
        del args, kwargs

        class _Result:
            output = "cat: /root/.blade/AGENTS.md: No such file"
            exit_code = 1

        return _Result()

    monkeypatch.setattr(provider, "execute_command", _cat)

    assert await provider.read_baked_agents_md() is None
    assert provider._agents_md_missing is True


@pytest.mark.asyncio
async def test_read_baked_agents_md_retries_after_transient_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-h" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-h",
        config=SandboxConfig(image="blade-sandbox:default"),
    )

    call_count = {"n": 0}

    async def _flaky(*args, **kwargs):
        del args, kwargs
        call_count["n"] += 1
        if call_count["n"] == 1:
            raise RuntimeError("transient docker hiccup")

        class _Result:
            exit_code = 0
            output = "baked content"

        return _Result()

    monkeypatch.setattr(provider, "execute_command", _flaky)

    assert await provider.read_baked_agents_md() is None
    assert provider.cached_agents_md() is None
    assert await provider.read_baked_agents_md() == "baked content"
    assert provider.cached_agents_md() == "baked content"


@pytest.mark.skip(reason="temporary sandbox mount path removed")
@pytest.mark.asyncio
async def test_create_container_keeps_single_workspace_volume_when_skills_dir_exists(
    tmp_path: Path, monkeypatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-e" / "workspace"
    user_workspace.mkdir(parents=True)
    (tmp_path / "skills").mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-e",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    await provider._create_container("default")

    call = fake_client.containers.run_calls[0]
    assert call["volumes"] == {
        str(user_workspace.resolve()): {
            "bind": _container_workspace("session-e"),
            "mode": "rw",
        },
        **_expected_extra_mounts(
            user_workspace.resolve().parent, provider._daemon_run_root
        ),
        **_expected_temp_root_mount(user_workspace.resolve()),
    }
    assert len(call["volumes"]) == 5


@pytest.mark.asyncio
async def test_create_container_installs_sandbox_cli_assets(
    tmp_path: Path, monkeypatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-cli" / "workspace"
    user_workspace.mkdir(parents=True)
    blade_binary = tmp_path / "blade"
    blade_binary.write_bytes(b"#!/bin/sh\necho blade\n")

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-cli",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    monkeypatch.setattr(provider, "_resolve_blade_cli_binary", lambda: blade_binary)
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    async def _noop_appmirrord(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(provider, "_ensure_appmirrord", _noop_appmirrord)

    await provider._create_container("default")

    container = fake_client.containers.created[0]
    volumes = fake_client.containers.run_calls[0]["volumes"]
    assert volumes[str(provider._builtin_skills_source_root)] == {
        "bind": GLOBAL_SKILLS_DIR,
        "mode": "ro",
    }
    # 容器创建现在无条件尝试注入 browserd/chrome-cli（不再受配置开关限制），
    # 同一次创建里 put_archive 不止这一次调用——只断言 CLI 资产这一次，
    # 不假设它是唯一一次。
    cli_calls = [
        (path, archive)
        for path, archive in container.put_archive_calls
        if path == "/usr/local"
    ]
    assert len(cli_calls) == 1
    path, archive = cli_calls[0]
    assert b"echo blade" in archive
    assert b"legacy_skill_mcp.py" in archive
    assert b"bin/langchain2cli" in archive


@pytest.mark.asyncio
async def test_create_container_passes_through_gpu_render_node_when_detected(
    tmp_path: Path, monkeypatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-gpu" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-gpu",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )
    monkeypatch.setattr(
        docker_create_module, "detect_dri_render_node", lambda: "/dev/dri/renderD128"
    )

    async def _noop_appmirrord(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(provider, "_ensure_appmirrord", _noop_appmirrord)

    await provider._create_container("default")

    run_kwargs = fake_client.containers.run_calls[0]
    assert run_kwargs["devices"] == ["/dev/dri/renderD128:/dev/dri/renderD128:rwm"]


@pytest.mark.asyncio
async def test_create_container_skips_gpu_device_when_host_has_none(
    tmp_path: Path, monkeypatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-nogpu" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-nogpu",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )
    monkeypatch.setattr(
        docker_create_module, "detect_dri_render_node", lambda: None
    )

    async def _noop_appmirrord(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(provider, "_ensure_appmirrord", _noop_appmirrord)

    await provider._create_container("default")

    run_kwargs = fake_client.containers.run_calls[0]
    assert "devices" not in run_kwargs


@pytest.mark.asyncio
async def test_create_container_skips_gpu_device_for_non_default_sandbox_type(
    tmp_path: Path, monkeypatch
) -> None:
    """GPU 只有配合 appmirrord 做 GUI 渲染才用得上，跟 browserd/appmirrord 现有的
    default-only 限定一致——非 default 沙盒不该无谓拿到宿主机设备访问权限。"""
    user_workspace = tmp_path / "workspace" / "session-skill" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-skill",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )
    monkeypatch.setattr(
        docker_create_module, "detect_dri_render_node", lambda: "/dev/dri/renderD128"
    )

    async def _noop_appmirrord(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(provider, "_ensure_appmirrord", _noop_appmirrord)

    await provider._create_container("skill-example")

    run_kwargs = fake_client.containers.run_calls[0]
    assert "devices" not in run_kwargs


@pytest.mark.asyncio
async def test_create_container_retries_without_gpu_device_when_docker_rejects_it(
    tmp_path: Path, monkeypatch
) -> None:
    """detect_dri_render_node 只探测 blade-agent 进程自己能看到的 /dev/dri，不代表
    Docker daemon 一定能把同一个设备路径直通进容器（rootless/远程 daemon 等场景）。
    GPU 直通是纯粹的性能增强，不该因为 daemon 拒绝这个映射就让整个 default 沙盒
    创建失败——验证 containers.run 第一次因为 devices 报错时，会去掉 devices 重试
    一次并最终成功（Codex review 指出的缺口）。"""
    import docker

    user_workspace = tmp_path / "workspace" / "session-gpu-reject" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-gpu-reject",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )
    monkeypatch.setattr(
        docker_create_module, "detect_dri_render_node", lambda: "/dev/dri/renderD128"
    )

    async def _noop_appmirrord(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(provider, "_ensure_appmirrord", _noop_appmirrord)

    original_run = fake_client.containers.run
    call_count = 0

    def _run_rejecting_devices_once(**kwargs):
        nonlocal call_count
        call_count += 1
        fake_client.containers.run_calls.append(kwargs)
        if call_count == 1:
            assert "devices" in kwargs
            raise docker.errors.APIError(
                'error gathering device information while adding custom '
                'device "/dev/dri/renderD128": no such file or directory'
            )
        container = _FakeContainer()
        fake_client.containers.created.append(container)
        return container

    monkeypatch.setattr(fake_client.containers, "run", _run_rejecting_devices_once)
    del original_run  # 不再委托给原始 run（会重复 append 到 run_calls）

    container = await provider._create_container("default")

    assert container is not None
    assert call_count == 2
    first_call, second_call = fake_client.containers.run_calls
    assert "devices" in first_call
    assert "devices" not in second_call


@pytest.mark.asyncio
async def test_create_container_retries_through_both_rejected_optional_settings(
    tmp_path: Path, monkeypatch
) -> None:
    """真实存在的复合失败场景（Codex review 指出）：storage_opt（配额，取决于
    宿主文件系统是不是 overlay2-over-xfs）和 devices（GPU 直通，取决于设备
    命名空间可见性）由完全独立的宿主机特征决定，同一次部署里两个都被拒绝并不
    矛盾。如果只做一次性重试（剥掉第一个报错命中的可选项就重试，重试再失败
    直接报错），第二次失败暴露出的是另一个本来也会被拒绝的可选项，即使把
    两者都去掉本可以成功，也会被当成"重试失败"直接报错。验证 containers.run
    连续两次失败（先因为 storage_opt，再因为 devices）时，会依次剥离两者，
    最终第三次调用成功。"""
    import docker

    user_workspace = tmp_path / "workspace" / "session-double-reject" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-double-reject",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )
    monkeypatch.setattr(
        docker_create_module, "detect_dri_render_node", lambda: "/dev/dri/renderD128"
    )
    # 绕开真实的 Docker info 探测，强制两个可选增强都会被带上。
    monkeypatch.setattr(provider, "_storage_quota_supported", lambda info: True)

    async def _noop_appmirrord(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(provider, "_ensure_appmirrord", _noop_appmirrord)

    call_count = 0

    def _run_rejecting_storage_opt_then_devices(**kwargs):
        nonlocal call_count
        call_count += 1
        fake_client.containers.run_calls.append(kwargs)
        if call_count == 1:
            assert "storage_opt" in kwargs
            raise docker.errors.APIError(
                "invalid storage-opt: size options are supported only on overlay2/xfs"
            )
        if call_count == 2:
            assert "storage_opt" not in kwargs
            assert "devices" in kwargs
            raise docker.errors.APIError(
                'error gathering device information while adding custom '
                'device "/dev/dri/renderD128": no such file or directory'
            )
        container = _FakeContainer()
        fake_client.containers.created.append(container)
        return container

    monkeypatch.setattr(
        fake_client.containers, "run", _run_rejecting_storage_opt_then_devices
    )

    container = await provider._create_container("default")

    assert container is not None
    assert call_count == 3
    first_call, second_call, third_call = fake_client.containers.run_calls
    assert "storage_opt" in first_call
    assert "storage_opt" not in second_call and "devices" in second_call
    assert "storage_opt" not in third_call and "devices" not in third_call


@pytest.mark.asyncio
async def test_create_container_rejects_port_bindings_colliding_with_appmirrord_port(
    tmp_path: Path, monkeypatch
) -> None:
    """真实存在的坑（Codex review 指出）：appmirrord 固定占用容器内 9224 端口，
    调用方声明的 port_bindings 如果也把某个宿主端口映射到容器内 9224（不管是不是
    故意的），`run_kwargs.setdefault("ports", {})[...]` 在这个键已经存在时不会
    生效，appmirrord 那行赋值会直接覆盖调用方声明的映射——沙盒建出来后调用方
    以为自己的端口发布了，实际上被 appmirrord 顶替；容器内调用方自己的进程和
    appmirrord 还会争抢同一个监听端口。应该在建容器阶段就显式拒绝，不能悄悄
    覆盖调用方声明的映射。"""
    user_workspace = tmp_path / "workspace" / "session-port-collide-appmirrord" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-port-collide-appmirrord",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    provider._docker_client = _FakeClient()
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    with pytest.raises(
        docker_module.SandboxCreateError,
        match="跟 appmirrord 固定占用",
    ):
        await provider._create_container(
            "default", port_bindings=[(15000, docker_create_module.APPMIRRORD_PORT)]
        )


@pytest.mark.asyncio
async def test_create_container_rejects_port_bindings_colliding_with_browserd_port(
    tmp_path: Path, monkeypatch
) -> None:
    """跟上面 appmirrord 那条同款回归：browserd 固定占用容器内 9223 端口，同样要
    拒绝调用方 port_bindings 里声明的冲突映射，不能悄悄覆盖。"""
    user_workspace = tmp_path / "workspace" / "session-port-collide-browserd" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-port-collide-browserd",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    provider._docker_client = _FakeClient()
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: ()
    )

    with pytest.raises(
        docker_module.SandboxCreateError,
        match="跟 browserd 固定占用",
    ):
        await provider._create_container(
            "default", port_bindings=[(15001, docker_create_module.BROWSERD_PORT)]
        )


def test_detect_dri_render_node_returns_none_without_dri_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    missing_dir = tmp_path / "no-dri-here"
    monkeypatch.setattr(docker_helpers_module, "Path", lambda p: missing_dir if p == "/dev/dri" else Path(p))

    assert docker_helpers_module.detect_dri_render_node() is None


def test_detect_dri_render_node_finds_render_node(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    dri_dir = tmp_path / "dri"
    dri_dir.mkdir()
    # 普通文件模拟 render node 存在性检查之外的干扰项（card 节点不该被选中）。
    (dri_dir / "card0").write_text("")
    (dri_dir / "renderD128").write_text("")
    monkeypatch.setattr(docker_helpers_module, "Path", lambda p: dri_dir if p == "/dev/dri" else Path(p))
    monkeypatch.setattr(Path, "is_char_device", lambda self: self.name.startswith("renderD"))

    assert docker_helpers_module.detect_dri_render_node() == str(dri_dir / "renderD128")


def test_detect_dri_render_node_ignores_non_render_entries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dri_dir = tmp_path / "dri"
    dri_dir.mkdir()
    (dri_dir / "card0").write_text("")
    monkeypatch.setattr(docker_helpers_module, "Path", lambda p: dri_dir if p == "/dev/dri" else Path(p))
    monkeypatch.setattr(Path, "is_char_device", lambda self: self.name.startswith("renderD"))

    assert docker_helpers_module.detect_dri_render_node() is None


def _install_fake_gpu_env(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    vendors: dict[str, str],
    nvidia_module_loaded: bool = False,
) -> Path:
    """伪造 /dev/dri（每个 vendors 的 key 是一个 renderD 节点名）+ 对应的
    /sys/class/drm/<node>/device/vendor + /proc/modules，供多卡选卡逻辑测试用。"""
    dri_dir = tmp_path / "dri"
    dri_dir.mkdir()
    sys_drm_dir = tmp_path / "sys-drm"
    for name, vendor in vendors.items():
        (dri_dir / name).write_text("")
        node_dir = sys_drm_dir / name / "device"
        node_dir.mkdir(parents=True)
        (node_dir / "vendor").write_text(vendor)

    modules_file = tmp_path / "proc-modules"
    modules_file.write_text(
        "nvidia 105349120 120 nvidia_uvm,nvidia_drm\n" if nvidia_module_loaded else "i915 1000 0 -\n"
    )

    def fake_path(p: str) -> Path:
        s = str(p)
        if s == "/dev/dri":
            return dri_dir
        if s == "/proc/modules":
            return modules_file
        if s.startswith("/sys/class/drm/") and s.endswith("/device/vendor"):
            node_name = s.split("/")[4]
            return sys_drm_dir / node_name / "device" / "vendor"
        return Path(p)

    monkeypatch.setattr(docker_helpers_module, "Path", fake_path)
    monkeypatch.setattr(Path, "is_char_device", lambda self: self.name.startswith("renderD"))
    return dri_dir


def test_detect_dri_render_node_prefers_discrete_gpu_over_intel_igpu(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dri_dir = _install_fake_gpu_env(
        monkeypatch,
        tmp_path,
        vendors={"renderD128": "0x8086", "renderD129": "0x1002"},  # Intel 核显 + AMD 独显
    )

    assert docker_helpers_module.detect_dri_render_node() == str(dri_dir / "renderD129")


def test_detect_dri_render_node_skips_nvidia_when_proprietary_driver_loaded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dri_dir = _install_fake_gpu_env(
        monkeypatch,
        tmp_path,
        vendors={"renderD128": "0x8086", "renderD129": "0x10de"},  # Intel 核显 + NVIDIA 独显
        nvidia_module_loaded=True,
    )

    # NVIDIA 卡本该因为“非 Intel”被优先选中，但宿主机跑专有驱动时容器里的开源
    # nouveau 驱动必然初始化失败，要被排除，退回选中唯一可用的核显。
    assert docker_helpers_module.detect_dri_render_node() == str(dri_dir / "renderD128")


def test_detect_dri_render_node_falls_back_when_only_unusable_gpu_present(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dri_dir = _install_fake_gpu_env(
        monkeypatch,
        tmp_path,
        vendors={"renderD129": "0x10de"},  # 只有一块 NVIDIA 独显，且专有驱动已加载
        nvidia_module_loaded=True,
    )

    # 排除后一个能用的都没有——退回原始候选，好歹给个 GPU 而不是彻底不透传。
    assert docker_helpers_module.detect_dri_render_node() == str(dri_dir / "renderD129")


def test_detect_dri_render_node_nvidia_usable_without_proprietary_driver(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dri_dir = _install_fake_gpu_env(
        monkeypatch,
        tmp_path,
        vendors={"renderD128": "0x8086", "renderD129": "0x10de"},
        nvidia_module_loaded=False,  # 宿主机走开源 nouveau，容器里能正常驱动
    )

    assert docker_helpers_module.detect_dri_render_node() == str(dri_dir / "renderD129")


@pytest.mark.asyncio
async def test_builtin_cli_missing_fails_sandbox_creation(tmp_path: Path) -> None:
    user_workspace = tmp_path / "workspace" / "session-cli" / "workspace"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-cli",
        config=SandboxConfig(image="blade-sandbox:default"),
    )
    provider._resolve_blade_cli_binary = lambda: None  # type: ignore[method-assign]
    container = _FakeContainer()

    with pytest.raises(SandboxCreateError, match="blade CLI 二进制不存在"):
        await provider._install_sandbox_cli_assets(container)

    assert container.put_archive_calls == []


@pytest.mark.asyncio
async def test_create_container_mounts_workspace_staged_builtin_skills(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    container_workspace = tmp_path / "container-workspace"
    user_workspace = container_workspace / "session-image" / "workspace"
    builtin_skills = container_workspace / ".builtin-skills"
    host_workspace = tmp_path / "host-workspace"
    user_workspace.mkdir(parents=True)
    builtin_skills.mkdir()
    host_workspace.mkdir()
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-image",
        config=SandboxConfig(image="blade-sandbox:default"),
        builtin_skills_source_root=builtin_skills,
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    monkeypatch.setenv("BLADE_AGENT_HOST_DIR", str(tmp_path / "source-checkout"))
    mounts = (
        CurrentContainerMount(
            destination=container_workspace,
            source=host_workspace,
            type="bind",
        ),
    )
    monkeypatch.setattr(docker_module, "current_container_id", lambda: "cid-current")
    monkeypatch.setattr(
        docker_module, "load_current_container_mounts", lambda _client: mounts
    )
    monkeypatch.setattr(
        docker_runtime_module, "current_container_id", lambda: "cid-current"
    )
    monkeypatch.setattr(
        docker_runtime_module, "load_current_container_mounts", lambda _client: mounts
    )

    async def noop(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(docker_create_module, "install_agent_home", noop)
    monkeypatch.setattr(provider, "_install_sandbox_cli_assets", noop)
    monkeypatch.setattr(provider, "_ensure_daemon_started", noop)
    monkeypatch.setattr(provider, "_ensure_browserd", noop)

    await provider._create_container("default")

    volumes = fake_client.containers.run_calls[0]["volumes"]
    assert volumes[str(host_workspace / ".builtin-skills")] == {
        "bind": GLOBAL_SKILLS_DIR,
        "mode": "ro",
    }


def test_default_blade_cli_binary_path_uses_local_linux_blade(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_root = tmp_path / "repo"
    module_path = (
        project_root / "host" / "src" / "blade_agent" / "host" / "sandbox" / "docker.py"
    )
    blade_binary = project_root / "builtin" / "clis" / "blade-cli" / "dist" / "blade"
    module_path.parent.mkdir(parents=True)
    blade_binary.parent.mkdir(parents=True)
    module_path.write_text("", encoding="utf-8")
    blade_binary.write_bytes(_linux_elf_header_for_current_arch() + b"blade\n")
    monkeypatch.setattr(docker_helpers_module, "__file__", str(module_path))

    assert docker_helpers_module.default_blade_cli_binary_path() == blade_binary


def test_default_blade_cli_binary_path_builds_missing_linux_blade(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_root = tmp_path / "repo"
    module_path = (
        project_root / "host" / "src" / "blade_agent" / "host" / "sandbox" / "docker.py"
    )
    cli_dir = project_root / "builtin" / "clis" / "blade-cli"
    blade_binary = cli_dir / "dist" / "blade"
    module_path.parent.mkdir(parents=True)
    cli_dir.mkdir(parents=True)
    module_path.write_text("", encoding="utf-8")
    (cli_dir / "go.mod").write_text("module example\n", encoding="utf-8")
    monkeypatch.setattr(docker_helpers_module, "__file__", str(module_path))

    def _fake_run(*args: object, **kwargs: object) -> None:
        del args, kwargs
        blade_binary.write_bytes(_linux_elf_header_for_current_arch() + b"built\n")

    monkeypatch.setattr(docker_helpers_module.subprocess, "run", _fake_run)

    assert (
        docker_helpers_module.default_blade_cli_binary_path(build_if_missing=True)
        == blade_binary
    )


def test_resolve_go_binary_uses_explicit_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    go_binary = tmp_path / "go"
    go_binary.write_text("#!/bin/sh\n", encoding="utf-8")
    monkeypatch.setenv("BLADE_GO_BINARY", str(go_binary))
    monkeypatch.setattr(docker_helpers_module.shutil, "which", lambda _name: None)

    assert docker_helpers_module.resolve_go_binary() == go_binary


def test_default_blade_cli_binary_path_builds_with_explicit_go_binary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_root = tmp_path / "repo"
    module_path = (
        project_root / "host" / "src" / "blade_agent" / "host" / "sandbox" / "docker.py"
    )
    cli_dir = project_root / "builtin" / "clis" / "blade-cli"
    blade_binary = cli_dir / "dist" / "blade"
    go_binary = tmp_path / "go"
    module_path.parent.mkdir(parents=True)
    cli_dir.mkdir(parents=True)
    go_binary.write_text("#!/bin/sh\n", encoding="utf-8")
    module_path.write_text("", encoding="utf-8")
    (cli_dir / "go.mod").write_text("module example\n", encoding="utf-8")
    monkeypatch.setattr(docker_helpers_module, "__file__", str(module_path))
    monkeypatch.setenv("BLADE_GO_BINARY", str(go_binary))
    monkeypatch.setattr(docker_helpers_module.shutil, "which", lambda _name: None)

    def _fake_run(cmd: list[str], *args: object, **kwargs: object) -> None:
        del args, kwargs
        assert cmd[0] == str(go_binary)
        blade_binary.write_bytes(_linux_elf_header_for_current_arch() + b"built\n")

    monkeypatch.setattr(docker_helpers_module.subprocess, "run", _fake_run)

    assert (
        docker_helpers_module.default_blade_cli_binary_path(build_if_missing=True)
        == blade_binary
    )


def test_default_blade_cli_binary_path_ignores_host_platform_blade(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_root = tmp_path / "repo"
    module_path = (
        project_root / "host" / "src" / "blade_agent" / "host" / "sandbox" / "docker.py"
    )
    blade_binary = project_root / "builtin" / "clis" / "blade-cli" / "dist" / "blade"
    module_path.parent.mkdir(parents=True)
    blade_binary.parent.mkdir(parents=True)
    module_path.write_text("", encoding="utf-8")
    blade_binary.write_bytes(b"\xcf\xfa\xed\xfe")
    monkeypatch.setattr(docker_helpers_module, "__file__", str(module_path))

    assert docker_helpers_module.default_blade_cli_binary_path() is None


@pytest.mark.asyncio
async def test_ensure_persistent_container_installs_builtin_cli_on_reused_container(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-persist" / "workspace"
    user_workspace.mkdir(parents=True)
    blade_binary = tmp_path / "blade"
    blade_binary.write_bytes(b"#!/bin/sh\necho reused\n")

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-persist",
        config=SandboxConfig(image="blade-sandbox:default"),
        is_persistent=True,
        user_id="user-1",
    )
    monkeypatch.setattr(provider, "_resolve_blade_cli_binary", lambda: blade_binary)
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    container = _FakeContainer()
    container.attrs["Mounts"] = _persistent_mounts_for_provider(provider)
    # browserd 端口映射齐全，不触发自愈重建（自愈重建是另一条独立路径的测试点）。
    container.attrs["HostConfig"]["PortBindings"] = {"9223/tcp": [{"HostPort": "40000"}]}
    fake_client.containers.by_name[provider._build_container_name("default")] = (
        container
    )

    async def _noop_heartbeat(_container: _FakeContainer) -> None:
        return None

    monkeypatch.setattr(provider, "_persist_heartbeat", _noop_heartbeat)

    async def _noop_appmirrord(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(provider, "_ensure_appmirrord", _noop_appmirrord)
    # _FakeContainer 默认没有 PortBindings，不打这个补丁会被 _needs_appmirrord_port_rebuild
    # 误判成"缺端口映射的存量容器"、触发跟本测试目的无关的重建路径。
    monkeypatch.setattr(
        provider, "_needs_appmirrord_port_rebuild", lambda *_a, **_k: False
    )

    reused = await provider._ensure_persistent_container("default")

    assert reused is container
    assert container.image_threads
    assert all(name.startswith("blade-docker-api") for name in container.image_threads)
    # 容器创建/复用现在无条件尝试注入 browserd/chrome-cli，put_archive 不止这一次
    # 调用——只断言 CLI 资产这一次目标路径 "/usr/local"（browserd/chrome-cli 装
    # 到 "/usr/local/bin"，路径不同，过滤后不会互相干扰）。
    cli_calls = [(p, a) for p, a in container.put_archive_calls if p == "/usr/local"]
    assert len(cli_calls) == 1
    path, archive = cli_calls[0]
    assert b"echo reused" in archive
    assert b"legacy_skill_mcp.py" in archive
    assert b"bin/langchain2cli" in archive


@pytest.mark.asyncio
async def test_ensure_persistent_container_retries_cli_install_after_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-retry" / "workspace"
    user_workspace.mkdir(parents=True)
    blade_binary = tmp_path / "blade"
    blade_binary.write_bytes(b"#!/bin/sh\necho retry\n")

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-retry",
        config=SandboxConfig(image="blade-sandbox:default"),
        is_persistent=True,
        user_id="user-1",
    )
    monkeypatch.setattr(provider, "_resolve_blade_cli_binary", lambda: blade_binary)
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    container = _FakeContainer()
    container.attrs["Mounts"] = _persistent_mounts_for_provider(provider)
    # browserd 端口映射齐全，不触发自愈重建（自愈重建是另一条独立路径的测试点）。
    container.attrs["HostConfig"]["PortBindings"] = {"9223/tcp": [{"HostPort": "40000"}]}
    container.fail_put_archive = True
    fake_client.containers.by_name[provider._build_container_name("default")] = (
        container
    )

    async def _noop_heartbeat(_container: _FakeContainer) -> None:
        return None

    monkeypatch.setattr(provider, "_persist_heartbeat", _noop_heartbeat)

    async def _noop_appmirrord(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(provider, "_ensure_appmirrord", _noop_appmirrord)
    monkeypatch.setattr(
        provider, "_needs_appmirrord_port_rebuild", lambda *_a, **_k: False
    )

    with pytest.raises(Exception, match="安装沙盒内置 CLI 失败"):
        await provider._ensure_persistent_container("default")

    assert "default" not in provider._containers

    reused = await provider._ensure_persistent_container("default")

    assert reused is container
    cli_calls = [(p, a) for p, a in container.put_archive_calls if p == "/usr/local"]
    assert len(cli_calls) == 1
    assert b"echo retry" in cli_calls[0][1]


@pytest.mark.asyncio
async def test_ensure_persistent_container_recreates_stale_worktree_mounts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-new" / "workspace"
    user_workspace.mkdir(parents=True)
    blade_binary = tmp_path / "blade"
    blade_binary.write_bytes(b"#!/bin/sh\necho fresh\n")

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-new",
        config=SandboxConfig(image="blade-sandbox:default"),
        is_persistent=True,
        user_id="user-1",
    )
    monkeypatch.setattr(provider, "_resolve_blade_cli_binary", lambda: blade_binary)
    provider._history_paths_for_user = lambda _user: []
    fake_client = _FakeClient()
    stale_container = _FakeContainer()
    stale_container.status = "exited"
    stale_container.attrs["Mounts"] = [
        {
            "Source": str(
                tmp_path / "old-worktree" / ".blade" / "supervisor" / "supervisor.sh"
            ),
            "Destination": SUPERVISOR_CONTAINER_PATH,
        },
        {
            "Source": str(tmp_path / "old-worktree" / "workspace"),
            "Destination": provider.CONTAINER_SESSION_DIR,
        },
    ]
    fake_client.containers.by_name[provider._build_container_name("default")] = (
        stale_container
    )
    provider._docker_client = fake_client

    async def _noop_heartbeat(_container: _FakeContainer) -> None:
        return None

    monkeypatch.setattr(provider, "_persist_heartbeat", _noop_heartbeat)

    async def _noop_appmirrord(*_args, **_kwargs):  # noqa: ANN002, ANN003
        return None

    monkeypatch.setattr(provider, "_ensure_appmirrord", _noop_appmirrord)

    recreated = await provider._ensure_persistent_container("default")

    assert stale_container.removed is True
    assert recreated is fake_client.containers.created[0]
    assert fake_client.image_list_threads and recreated.image_threads
    assert all(
        name.startswith("blade-docker-api")
        for name in fake_client.image_list_threads + recreated.image_threads
    )
    assert len(fake_client.containers.created) == 1
    assert recreated.put_archive_calls
    # 容器创建现在无条件尝试注入 browserd/chrome-cli，CLI 资产不一定是最后一次
    # put_archive 调用——只断言它确实发生过一次，不假设调用顺序。
    assert (
        sum(b"echo fresh" in archive for _, archive in recreated.put_archive_calls) == 1
    )


@pytest.mark.asyncio
async def test_ensure_persistent_container_defers_running_legacy_skills_migration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-new" / "workspace"
    user_workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-new",
        config=SandboxConfig(image="blade-sandbox:default"),
        is_persistent=True,
        user_id="user-1",
    )
    blade_binary = tmp_path / "blade"
    blade_binary.write_bytes(b"#!/bin/sh\necho blade\n")
    monkeypatch.setattr(
        provider, "_resolve_blade_cli_binary", lambda: blade_binary
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    running_container = _FakeContainer()
    running_container.status = "running"
    running_container.attrs["Mounts"] = [
        mount
        for mount in _persistent_mounts_for_provider(provider)
        if mount["Destination"] != GLOBAL_SKILLS_DIR
    ]
    fake_client.containers.by_name[provider._build_container_name("default")] = (
        running_container
    )
    provider._docker_client = fake_client

    async def _noop_heartbeat(_container: _FakeContainer) -> None:
        return None

    monkeypatch.setattr(provider, "_persist_heartbeat", _noop_heartbeat)

    reused = await provider._ensure_persistent_container("default")

    assert running_container.removed is False
    assert reused is running_container
    assert fake_client.containers.created == []


@pytest.mark.asyncio
async def test_ensure_persistent_container_does_not_remove_running_unsafe_mount_drift(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_workspace = tmp_path / "workspace" / "session-new" / "workspace"
    user_workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-new",
        config=SandboxConfig(image="blade-sandbox:default"),
        is_persistent=True,
        user_id="user-1",
    )
    blade_binary = tmp_path / "blade"
    blade_binary.write_bytes(b"#!/bin/sh\necho blade\n")
    monkeypatch.setattr(provider, "_resolve_blade_cli_binary", lambda: blade_binary)
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    running_container = _FakeContainer()
    running_container.status = "running"
    running_container.attrs["Mounts"] = [
        mount
        for mount in _persistent_mounts_for_provider(provider)
        if mount["Destination"] != GLOBAL_SKILLS_DIR
    ]
    next(
        mount
        for mount in running_container.attrs["Mounts"]
        if mount["Destination"] == SUPERVISOR_CONTAINER_PATH
    )["Source"] = str(tmp_path / "old-source")
    fake_client.containers.by_name[provider._build_container_name("default")] = (
        running_container
    )
    provider._docker_client = fake_client

    with pytest.raises(SandboxCreateError, match="等待安全窗口"):
        await provider._ensure_persistent_container("default")

    assert running_container.removed is False
    assert fake_client.containers.created == []


@pytest.mark.asyncio
async def test_ensure_persistent_container_preserves_stopped_user_home_drift(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_home = tmp_path / "users" / "7"
    user_workspace = user_home / "智能助手工作空间" / "session-new"
    user_workspace.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_workspace,
        image="blade-sandbox:default",
        session_id="session-new",
        config=SandboxConfig(image="blade-sandbox:default"),
        is_persistent=True,
        user_id="oauth-sub-uuid",
        user_home_host_path=user_home,
    )
    fake_client = _FakeClient()
    provider._docker_client = fake_client
    stale_container = _FakeContainer()
    stale_container.status = "exited"
    stale_container.labels = {
        docker_module.LABEL_PERSISTENT: "true",
        docker_module.LABEL_USER_ID: "oauth-sub-uuid",
        docker_module.LABEL_TYPE: "default",
    }
    stale_container.attrs["Mounts"] = _persistent_mounts_for_provider(provider)
    next(
        mount
        for mount in stale_container.attrs["Mounts"]
        if mount["Destination"] == CONTAINER_HOME
    )["Source"] = str(tmp_path / "users" / "oauth-sub-uuid")
    # A replaceable control mount mismatch must not hide the HOME drift.
    next(
        mount
        for mount in stale_container.attrs["Mounts"]
        if mount["Destination"] == SUPERVISOR_CONTAINER_PATH
    )["Source"] = str(tmp_path / "old-supervisor")
    fake_client.containers.by_name[provider._build_container_name("default")] = (
        stale_container
    )
    provider._docker_client = fake_client

    with pytest.raises(SandboxCreateError, match="旧容器和目录均已保留"):
        await provider.validate_persistent_home_mount()

    with pytest.raises(SandboxCreateError, match="旧容器和目录均已保留"):
        await provider._ensure_persistent_container("default")

    assert stale_container.removed is False
    assert fake_client.containers.created == []


@pytest.mark.asyncio
async def test_persistent_home_preflight_checks_non_default_container(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "users" / "7"
    user_home.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=user_home,
        image="blade-sandbox:default",
        session_id="session-new",
        config=SandboxConfig(image="blade-sandbox:default"),
        is_persistent=True,
        user_id="oauth-sub-uuid",
        user_home_host_path=user_home,
    )
    container = _FakeContainer()
    container.labels = {
        docker_module.LABEL_PERSISTENT: "true",
        docker_module.LABEL_USER_ID: "oauth-sub-uuid",
        docker_module.LABEL_TYPE: "skill",
    }
    container.attrs["Mounts"] = [
        {
            "Source": str(tmp_path / "users" / "oauth-sub-uuid"),
            "Destination": CONTAINER_HOME,
            "RW": True,
        }
    ]
    fake_client = _FakeClient()
    fake_client.containers.by_name["legacy-skill-container"] = container
    provider._docker_client = fake_client

    with pytest.raises(SandboxCreateError, match="旧容器和目录均已保留"):
        await provider.validate_persistent_home_mount()

    assert container.removed is False


def test_resolve_container_user_is_root() -> None:
    provider = DockerSandboxProvider(
        root=Path("."),
        image="blade-sandbox:default",
        session_id="session-f",
        config=SandboxConfig(image="blade-sandbox:default"),
    )

    assert provider._resolve_container_user() == "0:0"


def test_persistent_provider_uses_workspace_path_under_user_home(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "home"
    workspace = user_home / "文档" / "paseo"
    workspace.mkdir(parents=True)

    provider = DockerSandboxProvider(
        root=workspace,
        image="blade-sandbox:default",
        session_id="session-project",
        config=SandboxConfig(image="blade-sandbox:default"),
        user_id="user-1",
        user_home_host_path=user_home,
    )

    assert provider.CONTAINER_SESSION_DIR == "/root/文档/paseo"
    assert provider._daemon_run_root == user_home / ".blade" / "runtime" / "daemon"
    assert provider._container_daemon_run_root == "/root/.blade/runtime/daemon"


def test_persistent_provider_rebinds_workspace_without_losing_background_state(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "home"
    original = user_home / "智能助手工作空间" / "session-a"
    changed = user_home / "projects" / "portal"
    original.mkdir(parents=True)
    changed.mkdir(parents=True)
    provider = DockerSandboxProvider(
        root=original,
        image="blade-sandbox:default",
        session_id="session-project",
        config=SandboxConfig(image="blade-sandbox:default"),
        user_id="user-1",
        user_home_host_path=user_home,
    )
    streams = provider._bg_streams
    streams["bg-1"] = object()

    provider.rebind_workspace(changed, "/root/projects/portal")

    assert provider.root == changed
    assert provider.CONTAINER_SESSION_DIR == "/root/projects/portal"
    assert provider._bg_streams is streams
    assert provider._bg_streams["bg-1"] is not None


def test_persistent_provider_rejects_builtin_skills_as_workspace(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "home"
    user_home.mkdir()
    provider = DockerSandboxProvider(
        root=user_home / "projects" / "portal",
        image="blade-sandbox:default",
        session_id="session-project",
        config=SandboxConfig(image="blade-sandbox:default"),
        user_id="user-1",
        user_home_host_path=user_home,
    )

    with pytest.raises(ValueError, match="全局内置技能目录"):
        provider.rebind_workspace(
            user_home / ".agents" / "skills" / "broken",
            "/root/.agents/skills/broken",
        )

    with pytest.raises(ValueError, match="全局内置技能目录"):
        DockerSandboxProvider(
            root=user_home / ".agents" / "skills" / "broken",
            image="blade-sandbox:default",
            session_id="session-bad-project",
            config=SandboxConfig(image="blade-sandbox:default"),
            user_id="user-1",
            user_home_host_path=user_home,
        )


def test_current_container_id_extracts_hex_from_systemd_scope(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    container_id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    monkeypatch.setenv("HOSTNAME", "")

    class _FakePath:
        def __init__(self, path: str) -> None:
            self._path = path

        def exists(self) -> bool:
            return self._path in {"/.dockerenv", "/proc/1/cgroup", "/proc/self/cgroup"}

        def read_bytes(self) -> bytes:
            return b""

        def read_text(self, encoding: str = "utf-8", errors: str = "ignore") -> str:
            del encoding, errors
            if self._path == "/proc/1/cgroup":
                return "0::/system.slice/docker.service\n"
            return (
                "0::/system.slice/docker-"
                f"{container_id}.scope\n"
                "0::/system.slice/cri-containerd-deadbeef.scope\n"
            )

    monkeypatch.setattr(docker_runtime_module, "Path", _FakePath)

    assert docker_runtime_module.current_container_id() == container_id


def test_current_container_id_returns_none_on_host_even_if_hostname_looks_like_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("HOSTNAME", "0123456789abcdef0123456789abcdef")

    class _FakePath:
        def __init__(self, path: str) -> None:
            self._path = path

        def exists(self) -> bool:
            return self._path in {"/proc/1/cgroup", "/proc/1/environ"}

        def read_bytes(self) -> bytes:
            return b"LANG=C"

        def read_text(self, encoding: str = "utf-8", errors: str = "ignore") -> str:
            del encoding, errors
            return "0::/init.scope\n"

    monkeypatch.setattr(docker_runtime_module, "Path", _FakePath)

    assert docker_runtime_module.current_container_id() is None


def _limits_provider(
    tmp_path: Path,
    *,
    pids_limit: int = 2048,
    mem_limit: str = "8g",
    host_cores: int = 24,
) -> DockerSandboxProvider:
    provider = DockerSandboxProvider(tmp_path, session_id="s-pids", user_id="u-pids")
    provider._config = SandboxConfig(  # type: ignore[assignment]
        pids_limit=pids_limit,
        persistent_mem_limit=mem_limit,
    )
    provider._docker_client = SimpleNamespace(  # type: ignore[assignment]
        info=lambda: {"NCPU": host_cores}
    )
    return provider


def test_persistent_limits_go_through_engine_api(tmp_path: Path) -> None:
    """docker-py rejects PidsLimit/NanoCpus as keywords, so use the raw endpoint."""
    provider = _limits_provider(tmp_path)
    container = _FakeContainer()

    asyncio.run(provider._ensure_persistent_resource_limits(container))

    assert container.update_payloads == [
        {
            "url": "/containers/cid-1/update",
            "Memory": 8 * 1024**3,
            "MemorySwap": 8 * 1024**3,
            "PidsLimit": 2048,
            "NanoCpus": 4_000_000_000,
        }
    ]


def test_persistent_reuse_disables_swap_on_containers_that_predate_the_limit(
    tmp_path: Path,
) -> None:
    """The fix has to reach existing containers, not just newly created ones.

    A persistent container outlives config changes: created with the Docker
    default memswap = 2x mem, it keeps burning host swap on every later session
    until someone deletes it by hand.
    """
    provider = _limits_provider(tmp_path)
    container = _FakeContainer()
    assert container.attrs["HostConfig"]["MemorySwap"] == 4 * 1024**3
    assert container.attrs["HostConfig"]["Memory"] == 2 * 1024**3

    asyncio.run(provider._ensure_persistent_resource_limits(container))

    host_config = container.attrs["HostConfig"]
    assert host_config["Memory"] == host_config["MemorySwap"] == 8 * 1024**3
    assert host_config["NanoCpus"] == 4_000_000_000


def test_persistent_limits_skip_when_already_matching(tmp_path: Path) -> None:
    provider = _limits_provider(tmp_path, pids_limit=512)
    container = _FakeContainer()
    container.attrs["HostConfig"] = {
        "PidsLimit": 512,
            "Memory": 8 * 1024**3,
            "MemorySwap": 8 * 1024**3,
        "NanoCpus": 4_000_000_000,
    }

    asyncio.run(provider._ensure_persistent_resource_limits(container))

    assert container.update_payloads == []


def test_persistent_limits_failure_keeps_sandbox_usable(tmp_path: Path) -> None:
    """A limit we cannot apply must not take every sandbox command down with it.

    Containers created before the configured limit changed would otherwise fail
    every command after an upgrade, which is a total outage for a guard that is
    only defence in depth.
    """
    provider = _limits_provider(tmp_path)
    container = _FakeContainer()
    container.client.api.fail_update = True

    asyncio.run(provider._ensure_persistent_resource_limits(container))

    assert container.attrs["HostConfig"]["PidsLimit"] == 512


def test_persistent_limits_tolerate_engine_ignoring_the_fields(
    tmp_path: Path,
) -> None:
    """Some engines accept the request but leave the limits alone."""
    provider = _limits_provider(tmp_path)
    container = _FakeContainer()
    container.reload = lambda: None  # type: ignore[method-assign]

    asyncio.run(provider._ensure_persistent_resource_limits(container))

    assert container.attrs["HostConfig"]["PidsLimit"] == 512


def test_cpu_limit_caps_at_configured_ceiling_on_a_big_host(tmp_path: Path) -> None:
    provider = _limits_provider(tmp_path)

    assert provider._cpu_nano_limit({"NCPU": 96}) == 4_000_000_000


def test_cpu_limit_keeps_a_full_core_on_a_single_core_host(tmp_path: Path) -> None:
    """Half of one core would make builds inside the sandbox unusably slow."""
    provider = _limits_provider(tmp_path)

    assert provider._cpu_nano_limit({"NCPU": 1}) == 1_000_000_000


def test_cpu_limit_is_skipped_when_host_cores_are_unknown(tmp_path: Path) -> None:
    """Failing to read the host core count weakens a guard; it must not fail creation."""
    provider = _limits_provider(tmp_path)

    def _boom() -> dict[str, int]:
        raise RuntimeError("docker info unavailable")

    info = asyncio.run(provider._read_docker_info(SimpleNamespace(info=_boom)))

    assert info is None
    assert provider._cpu_nano_limit(info) is None
    assert provider._storage_quota_supported(info) is False


def test_default_blade_cli_binary_path_keeps_binary_when_build_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """编不出来时要保留已有二进制。

    正式镜像里没有 Go：源码一旦被判成"比二进制新"，构建必然失败。这时返回 None 会让
    沙盒直接没有 blade——比用一个可能偏旧的糟得多，而且不报错，只是安静地没有。
    """
    project_root = tmp_path / "repo"
    module_path = (
        project_root / "host" / "src" / "blade_agent" / "host" / "sandbox" / "docker.py"
    )
    cli_dir = project_root / "builtin" / "clis" / "blade-cli"
    blade_binary = cli_dir / "dist" / "blade"
    module_path.parent.mkdir(parents=True)
    blade_binary.parent.mkdir(parents=True)
    module_path.write_text("", encoding="utf-8")
    blade_binary.write_bytes(_linux_elf_header_for_current_arch())
    # 源码比二进制新 → 判定为陈旧，会去尝试构建
    source = cli_dir / "main.go"
    source.write_text("package main\n", encoding="utf-8")
    future = blade_binary.stat().st_mtime + 60
    os.utime(source, (future, future))

    monkeypatch.setattr(docker_helpers_module, "__file__", str(module_path))
    # 没有可用的 Go
    monkeypatch.setattr(docker_helpers_module, "resolve_go_binary", lambda: None)

    assert (
        docker_helpers_module.default_blade_cli_binary_path(build_if_missing=True)
        == blade_binary
    )
