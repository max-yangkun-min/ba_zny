from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from docker.utils import parse_bytes

import blade_agent.host.sandbox.docker as docker_sandbox
from blade_agent.host.sandbox.docker import (
    LABEL_PERSISTENT,
    LABEL_TYPE,
    LABEL_USER_ID,
    DockerSandboxProvider,
    SandboxConfig,
    reset_user_computer,
)


@pytest.fixture(autouse=True)
def clear_persistent_state() -> None:
    docker_sandbox._persistent_container_locks.clear()
    docker_sandbox._persistent_deps_installed.clear()


class NotFound(Exception):
    pass


class APIError(Exception):
    pass


class FakeContainer:
    def __init__(self, *, name: str = "blade-user-user-1-default", status: str = "running") -> None:
        self.name = name
        self.id = f"{name}-id"
        self.short_id = f"{name[:12]}-short"
        self.status = status
        self.labels: dict[str, str] = {}
        self.attrs: dict[str, object] = {
            # PortBindings 带 9223/tcp：避免触发 browserd 端口自愈重建
            # （_needs_browserd_port_rebuild，见 docker.py）——这批测试关注的是
            # 容器复用/冲突重试等逻辑，不是那条独立的自愈路径。
            "HostConfig": {"PidsLimit": 512, "PortBindings": {"9223/tcp": [{"HostPort": "40000"}]}},
            "Mounts": [],
        }
        self.image = SimpleNamespace(attrs={"RepoDigests": ["image@sha256:test"]}, id="image-id")
        self.client = SimpleNamespace(api=FakeEngineApi(self))
        self.remove = Mock()
        self.start = Mock(side_effect=self._start)
        self.stop = Mock(side_effect=self._stop)
        self.reload = Mock()
        self.update = Mock(side_effect=self._update)
        self.put_archive = Mock(return_value=True)
        self.exec_run = Mock(return_value=(0, b""))

    def _start(self) -> None:
        self.status = "running"

    def _stop(self, timeout: int = 10) -> None:
        self.status = "exited"

    def _update(
        self,
        *,
        labels: dict[str, str] | None = None,
    ) -> None:
        # No pids_limit here on purpose: docker-py's update_container has a
        # fixed keyword whitelist without it, so a fake that accepted it would
        # green-light a call that raises TypeError against the real client.
        if labels is not None:
            self.labels = dict(labels)


class FakeEngineApi:
    """Enough of docker-py's APIClient for the raw PidsLimit endpoint."""

    def __init__(self, container: FakeContainer) -> None:
        self._container = container
        self.pids_limit_calls: list[int] = []
        self.fail = False

    def _url(self, template: str, *args: object) -> str:
        return template.format(*args)

    def _post_json(self, url: str, data: dict[str, object]) -> dict[str, object]:
        del url
        if self.fail:
            raise RuntimeError("engine rejected the update")
        limit = data.get("PidsLimit")
        if isinstance(limit, int):
            self.pids_limit_calls.append(limit)
            host_config = self._container.attrs["HostConfig"]
            assert isinstance(host_config, dict)
            host_config["PidsLimit"] = limit
        return {"status": 200}

    def _raise_for_status(self, response: dict[str, object]) -> None:
        return None


class FakeContainers:
    def __init__(self) -> None:
        self.by_name: dict[str, FakeContainer] = {}
        self.run = Mock(side_effect=self._run)
        self.get = Mock(side_effect=self._get)
        self.list = Mock(return_value=[])
        self.run_calls: list[dict[str, object]] = []

    def _run(self, **kwargs: object) -> FakeContainer:
        self.run_calls.append(kwargs)
        container = FakeContainer(name=str(kwargs["name"]))
        container.labels = dict(kwargs["labels"])  # type: ignore[arg-type]
        container.attrs["HostConfig"] = {
            "PidsLimit": kwargs["pids_limit"],
            "Memory": int(parse_bytes(str(kwargs["mem_limit"]))),
            "MemorySwap": int(parse_bytes(str(kwargs["memswap_limit"]))),
            "NanoCpus": kwargs.get("nano_cpus", 0),
            # 避免新建的容器被 _needs_browserd_port_rebuild 判定为「缺端口映射」
            # 又立刻触发一次自愈重建——真实创建时端口由 docker_container_create.py
            # 传入 ports kwargs，这里的假容器直接标记齐全即可。
            "PortBindings": {"9223/tcp": [{"HostPort": "40000"}]},
        }
        self.by_name[container.name] = container
        return container

    def _get(self, name: str) -> FakeContainer:
        try:
            return self.by_name[name]
        except KeyError as exc:
            raise NotFound(name) from exc


class FakeDockerClient:
    def __init__(self) -> None:
        self.containers = FakeContainers()
        self.volumes = SimpleNamespace(get=Mock(side_effect=NotFound))
        self.images = SimpleNamespace(list=Mock(return_value=[]))
        self.close = Mock()

    def info(self) -> dict[str, object]:
        return {
            "Driver": "overlay2",
            "DriverStatus": [("Backing Filesystem", "xfs")],
            "NCPU": 16,
        }


def patch_docker_errors(monkeypatch: pytest.MonkeyPatch) -> None:
    import docker.errors

    monkeypatch.setattr(docker.errors, "NotFound", NotFound)
    monkeypatch.setattr(docker.errors, "APIError", APIError)


def provider(tmp_path: Path, client: FakeDockerClient, **kwargs: object) -> DockerSandboxProvider:
    p = DockerSandboxProvider(
        tmp_path,
        history_paths_for_user=lambda _user: [],
        session_id="session-1",
        user_id="user-1",
        is_persistent=True,
        config=SandboxConfig(),
        **kwargs,
    )
    p._docker_client = client
    return p


def test_persistent_create_uses_stable_name_labels_volume_and_limits(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_docker_errors(monkeypatch)
    client = FakeDockerClient()
    p = provider(tmp_path, client)

    container = asyncio.run(p._ensure_container("default"))

    assert container.name == "blade-user-user-1-default"
    run_kwargs = client.containers.run_calls[0]
    assert run_kwargs["name"] == "blade-user-user-1-default"
    assert run_kwargs["mem_limit"] == "8g"
    # 与 mem_limit 相等 = 禁用 swap，不然沙盒吃满内存会转去吃宿主 swap 把整机拖垮。
    assert run_kwargs["memswap_limit"] == "8g"
    assert run_kwargs["cpu_shares"] == 1024
    # 宿主 16 核 × 0.5 = 8，按封顶 4 核取 4。
    assert run_kwargs["nano_cpus"] == 4_000_000_000
    assert run_kwargs["pids_limit"] == 2048
    assert run_kwargs["storage_opt"] == {"size": "8G"}
    assert run_kwargs["volumes"]["blade-home-user-1"] == {"bind": "/root", "mode": "rw"}  # type: ignore[index]
    labels = run_kwargs["labels"]
    assert labels[LABEL_PERSISTENT] == "true"  # type: ignore[index]
    assert labels[LABEL_USER_ID] == "user-1"  # type: ignore[index]
    assert labels[LABEL_TYPE] == "default"  # type: ignore[index]


def test_persistent_create_remaps_user_home_to_host_path(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_docker_errors(monkeypatch)
    app_root = tmp_path / "app"
    user_home = app_root / "workspace" / "users" / "user-1"
    session_root = user_home / "智能助手工作空间" / "session-1"
    app_root.mkdir()
    monkeypatch.chdir(app_root)
    monkeypatch.setenv("BLADE_AGENT_HOST_DIR", "/host/box-stack")

    client = FakeDockerClient()
    p = provider(session_root, client, user_home_host_path=user_home)

    asyncio.run(p._ensure_container("default"))

    run_kwargs = client.containers.run_calls[0]
    assert run_kwargs["volumes"]["/host/box-stack/workspace/users/user-1"] == {  # type: ignore[index]
        "bind": "/root",
        "mode": "rw",
    }
    assert "/app/workspace/users/user-1" not in run_kwargs["volumes"]  # type: ignore[operator]


def test_persistent_reuses_stopped_container(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    patch_docker_errors(monkeypatch)
    monkeypatch.setattr(
        "blade_agent.host.sandbox.docker.persistent_container_mount_mismatch",
        lambda *a, **kw: False,
    )
    # FakeContainer 默认没有 PortBindings，不打这个补丁会被 _needs_appmirrord_port_rebuild
    # 误判成"缺端口映射的存量容器"、触发跟本测试目的无关的重建路径。
    monkeypatch.setattr(
        DockerSandboxProvider, "_needs_appmirrord_port_rebuild", lambda *_a, **_k: False
    )
    client = FakeDockerClient()
    existing = FakeContainer(name="blade-user-user-1-default", status="exited")
    existing.labels = {LABEL_PERSISTENT: "true"}
    client.containers.by_name[existing.name] = existing

    container = asyncio.run(provider(tmp_path, client)._ensure_container("default"))

    assert container is existing
    existing.start.assert_called_once()
    assert existing.client.api.pids_limit_calls == [2048]
    client.containers.run.assert_not_called()


def test_persistent_port_rebuild_skips_running_container(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """缺 9223 端口映射的持久容器如果本来就在运行，不能被强杀重建。

    容器里可能有用户正在跑的 dev server/后台进程；_remove_stale_persistent_container
    是 force=True 强杀，为了补一个端口映射把这些活活杀掉不划算。这次复用先不带
    browser 镜像，等容器下次自然停止/重启再补。
    """
    patch_docker_errors(monkeypatch)
    monkeypatch.setattr(
        "blade_agent.host.sandbox.docker.persistent_container_mount_mismatch",
        lambda *a, **kw: False,
    )
    client = FakeDockerClient()
    existing = FakeContainer(name="blade-user-user-1-default", status="running")
    existing.labels = {LABEL_PERSISTENT: "true"}
    del existing.attrs["HostConfig"]["PortBindings"]  # 功能上线前建的存量容器
    client.containers.by_name[existing.name] = existing

    container = asyncio.run(provider(tmp_path, client)._ensure_container("default"))

    assert container is existing
    existing.remove.assert_not_called()
    client.containers.run.assert_not_called()


def test_persistent_port_rebuild_recreates_stopped_container(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """缺 9223 端口映射的持久容器如果本来就没在运行，可以安全重建补映射。"""
    patch_docker_errors(monkeypatch)
    monkeypatch.setattr(
        "blade_agent.host.sandbox.docker.persistent_container_mount_mismatch",
        lambda *a, **kw: False,
    )
    client = FakeDockerClient()
    existing = FakeContainer(name="blade-user-user-1-default", status="exited")
    existing.labels = {LABEL_PERSISTENT: "true"}
    del existing.attrs["HostConfig"]["PortBindings"]  # 功能上线前建的存量容器
    client.containers.by_name[existing.name] = existing

    container = asyncio.run(provider(tmp_path, client)._ensure_container("default"))

    assert container is not existing
    existing.remove.assert_called_once_with(force=True)
    client.containers.run.assert_called_once()


def test_persistent_cached_container_updates_pid_limit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_docker_errors(monkeypatch)
    client = FakeDockerClient()
    p = provider(tmp_path, client)
    existing = FakeContainer(name="blade-user-user-1-default")
    p._containers["default"] = existing
    p._ensure_browserd_alive = AsyncMock()  # type: ignore[method-assign]

    container = asyncio.run(p._ensure_container("default"))

    assert container is existing
    assert existing.client.api.pids_limit_calls == [2048]
    assert existing.attrs["HostConfig"]["PidsLimit"] == 2048
    p._ensure_browserd_alive.assert_awaited_once_with(existing, "default", force=False)


def test_persistent_rebuilds_stopped_container_with_deleted_workdir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    patch_docker_errors(monkeypatch)
    monkeypatch.setattr(
        "blade_agent.host.sandbox.docker.persistent_container_mount_mismatch",
        lambda *a, **kw: False,
    )
    client = FakeDockerClient()
    existing = FakeContainer(name="blade-user-user-1-default", status="exited")
    existing.start = Mock(
        side_effect=APIError(
            'OCI runtime exec failed: chdir to cwd '
            '("/root/智能助手工作空间/deleted-session") set in config.json failed: '
            "no such file or directory"
        )
    )
    client.containers.by_name[existing.name] = existing

    container = asyncio.run(provider(tmp_path, client)._ensure_container("default"))

    assert container is not existing
    existing.remove.assert_called_once_with(force=True)
    client.containers.run.assert_called_once()


def test_persistent_stop_releases_lease_without_removing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_docker_errors(monkeypatch)
    client = FakeDockerClient()
    p = provider(tmp_path, client)
    container = asyncio.run(p._ensure_container("default"))

    asyncio.run(p.stop())

    container.remove.assert_not_called()
    container.stop.assert_not_called()


def test_persistent_conflict_retries_get(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_docker_errors(monkeypatch)
    monkeypatch.setattr(
        DockerSandboxProvider, "_needs_appmirrord_port_rebuild", lambda *_a, **_k: False
    )
    client = FakeDockerClient()
    existing = FakeContainer(name="blade-user-user-1-default")

    def run_conflict(**kwargs: object) -> FakeContainer:
        client.containers.by_name[existing.name] = existing
        raise APIError("Conflict. name already in use")

    client.containers.run.side_effect = run_conflict

    container = asyncio.run(provider(tmp_path, client)._ensure_container("default"))

    assert container is existing
    assert client.containers.run.call_count == 1


@pytest.mark.skip(reason="temporary sandbox mode removed")
def test_temp_mode_keeps_session_name_and_limits(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    patch_docker_errors(monkeypatch)
    client = FakeDockerClient()
    p = DockerSandboxProvider(
        tmp_path,
        session_id="session-1",
        config=SandboxConfig(),
    )
    p._docker_client = client

    asyncio.run(p._ensure_container("default"))

    run_kwargs = client.containers.run_calls[0]
    assert str(run_kwargs["name"]).startswith("blade-session-1-default-")
    assert run_kwargs["mem_limit"] == "768m"
    assert run_kwargs["memswap_limit"] == "768m"
    assert run_kwargs["cpu_shares"] == 512
    assert run_kwargs["nano_cpus"] == 4_000_000_000
    assert run_kwargs["storage_opt"] == {"size": "5G"}
    assert "blade-home-" not in run_kwargs["volumes"]  # type: ignore[operator]


@pytest.mark.skip(reason="temporary reaper branch removed; startup cleanup owns legacy removal")
def test_reap_stops_idle_persistent_and_removes_temp(monkeypatch: pytest.MonkeyPatch) -> None:
    patch_docker_errors(monkeypatch)
    persistent = FakeContainer(name="blade-user-user-1-default")
    persistent.labels = {LABEL_PERSISTENT: "true", LABEL_USER_ID: "user-1", LABEL_TYPE: "default"}
    temp = FakeContainer(name="blade-session-1-default-abc")
    temp.labels = {LABEL_PERSISTENT: "false"}
    client = FakeDockerClient()
    client.containers.list.return_value = [persistent, temp]

    monkeypatch.setattr(
        "blade_agent.host.sandbox._docker_reaper.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr(
        "blade_agent.host.sandbox.docker.read_last_active",
        Mock(side_effect=[
            asyncio.sleep(0, result=1.0),  # persistent first check (outside lock)
            asyncio.sleep(0, result=1.0),  # persistent re-check (inside lock)
            asyncio.sleep(0, result=1.0),  # temp
        ]),
    )
    monkeypatch.setattr("blade_agent.host.sandbox.docker.time.time", lambda: 4000.0)

    asyncio.run(DockerSandboxProvider.reap_orphans(timeout_sec=1800, grace_period_sec=300, history_paths_for_user=lambda _user: []))

    persistent.stop.assert_called_once_with(timeout=10)
    persistent.remove.assert_not_called()
    temp.remove.assert_called_once_with(force=True)
    # 客户端是进程级共享的，扫描结束不得关闭——关掉会让其余 Docker 调用全部失效。
    client.close.assert_not_called()


def test_reap_keeps_shared_client_open_when_list_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """列举失败也只是记日志返回：客户端归进程所有，关掉它会拖垮其余调用。"""
    patch_docker_errors(monkeypatch)
    client = FakeDockerClient()
    client.containers.list = Mock(side_effect=RuntimeError("boom"))

    monkeypatch.setattr(
        "blade_agent.host.sandbox._docker_reaper.get_process_docker_client",
        lambda: client,
    )

    asyncio.run(DockerSandboxProvider.reap_orphans(timeout_sec=1800, grace_period_sec=300, history_paths_for_user=lambda _user: []))

    client.close.assert_not_called()


def test_reap_keeps_persistent_when_heartbeat_recent(monkeypatch: pytest.MonkeyPatch) -> None:
    """心跳新鲜的持久容器不被停（替代旧的 lease-based 测试）。"""
    patch_docker_errors(monkeypatch)
    active = FakeContainer(name="blade-user-user-1-default")
    active.labels = {LABEL_PERSISTENT: "true", LABEL_USER_ID: "user-1", LABEL_TYPE: "default"}
    client = FakeDockerClient()
    client.containers.list.return_value = [active]

    monkeypatch.setattr(
        "blade_agent.host.sandbox._docker_reaper.get_process_docker_client",
        lambda: client,
    )
    # last_active 接近 now → idle < timeout → 跳过
    monkeypatch.setattr(
        "blade_agent.host.sandbox.docker.read_last_active",
        Mock(return_value=asyncio.sleep(0, result=3999.0)),
    )
    monkeypatch.setattr("blade_agent.host.sandbox.docker.time.time", lambda: 4000.0)

    asyncio.run(DockerSandboxProvider.reap_orphans(timeout_sec=1800, grace_period_sec=300, history_paths_for_user=lambda _user: []))

    active.stop.assert_not_called()
    active.remove.assert_not_called()


def test_reap_skips_deploy_containers_even_when_idle(monkeypatch: pytest.MonkeyPatch) -> None:
    patch_docker_errors(monkeypatch)
    deploy = FakeContainer(name="blade-deploy-session-1-abc")
    deploy.labels = {
        "blade.session_id": "session-1",
        "blade.deploy": "true",
    }
    client = FakeDockerClient()
    client.containers.list.return_value = [deploy]

    read_last_active = AsyncMock(return_value=0.0)
    monkeypatch.setattr(
        "blade_agent.host.sandbox._docker_reaper.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr("blade_agent.host.sandbox.docker.read_last_active", read_last_active)
    monkeypatch.setattr("blade_agent.host.sandbox.docker.time.time", lambda: 4000.0)

    asyncio.run(DockerSandboxProvider.reap_orphans(timeout_sec=1800, grace_period_sec=300, history_paths_for_user=lambda _user: []))

    read_last_active.assert_not_called()
    deploy.remove.assert_not_called()
    deploy.stop.assert_not_called()


def test_reset_user_computer_removes_label_and_volume_containers_before_volume(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_docker_errors(monkeypatch)
    label_container = FakeContainer(name="by-label")
    volume_container = FakeContainer(name="by-volume")
    volume = SimpleNamespace(remove=Mock())
    client = FakeDockerClient()

    def list_containers(*, all: bool, filters: dict[str, object]) -> list[FakeContainer]:
        assert all is True
        if "volume" in filters:
            return [volume_container]
        return [label_container]

    client.containers.list.side_effect = list_containers
    client.volumes.get = Mock(return_value=volume)

    result = asyncio.run(reset_user_computer("user-1", client))

    assert result.success is True
    assert result.removed_containers == 2
    assert result.removed_volume is True
    label_container.remove.assert_called_once_with(force=True)
    volume_container.remove.assert_called_once_with(force=True)
    volume.remove.assert_called_once_with(force=True)


def test_persistent_deps_memo_is_shared_by_user_scope(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_docker_errors(monkeypatch)
    monkeypatch.setattr(
        "blade_agent.host.sandbox.docker.persistent_container_mount_mismatch",
        lambda *a, **kw: False,
    )
    monkeypatch.setattr(
        DockerSandboxProvider, "_needs_appmirrord_port_rebuild", lambda *_a, **_k: False
    )
    client = FakeDockerClient()
    first = provider(tmp_path / "first", client)
    second = provider(tmp_path / "second", client)
    first._pip_install = AsyncMock()  # type: ignore[method-assign]
    second._pip_install = AsyncMock()  # type: ignore[method-assign]

    asyncio.run(first.install_requirements(cache_key="deps-v1", inline_packages=["pytest"]))
    asyncio.run(second.install_requirements(cache_key="deps-v1", inline_packages=["pytest"]))

    first._pip_install.assert_awaited_once()
    second._pip_install.assert_not_awaited()


def test_reset_user_computer_clears_persistent_deps_memo(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_docker_errors(monkeypatch)
    user1_container = FakeContainer(name="blade-user-user-1-default")
    user1_container.id = "cid-user-1"
    client = FakeDockerClient()
    client.containers.list.return_value = [user1_container]
    docker_sandbox._persistent_deps_installed.update(
        {
            ("cid-user-1", "image", "default", "deps-v1"),
            ("cid-user-2", "image", "default", "deps-v1"),
        }
    )

    result = asyncio.run(reset_user_computer("user-1", client))

    assert result.success is True
    assert result.cleared_memo == 1
    assert ("cid-user-1", "image", "default", "deps-v1") not in docker_sandbox._persistent_deps_installed
    assert ("cid-user-2", "image", "default", "deps-v1") in docker_sandbox._persistent_deps_installed


def test_reset_user_computer_stops_before_volume_when_container_remove_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patch_docker_errors(monkeypatch)
    broken = FakeContainer(name="broken")
    broken.remove.side_effect = RuntimeError("boom")
    volume = SimpleNamespace(remove=Mock())
    client = FakeDockerClient()
    client.containers.list.return_value = [broken]
    client.volumes.get = Mock(return_value=volume)

    result = asyncio.run(reset_user_computer("user-1", client))

    assert result.success is False
    assert result.failed_container == "broken"
    volume.remove.assert_not_called()


def test_needs_appmirrord_port_rebuild(tmp_path: Path) -> None:
    p = provider(tmp_path, FakeDockerClient())

    with_port = FakeContainer()  # 自带 9223/tcp（browserd），不带 9224/tcp（appmirrord）
    assert p._needs_appmirrord_port_rebuild(with_port) is True

    with_port.attrs["HostConfig"]["PortBindings"]["9224/tcp"] = [{"HostPort": "40001"}]
    assert p._needs_appmirrord_port_rebuild(with_port) is False

    # 非 default 沙盒本就不该发布 appmirrord 端口，不应该被判定为需要重建。
    assert p._needs_appmirrord_port_rebuild(FakeContainer(), sandbox_type="skill") is False

    no_host_config = FakeContainer()
    no_host_config.attrs = {}
    assert p._needs_appmirrord_port_rebuild(no_host_config) is True
