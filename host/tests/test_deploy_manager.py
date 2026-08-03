from __future__ import annotations

import asyncio
import itertools
from pathlib import Path
from typing import Any

import pytest

import blade_agent.host.sandbox.docker_runtime as docker_runtime_module
from blade_agent.host.sandbox.docker_runtime import CurrentContainerMount
from blade_agent.host.deploy.manager import (
    LABEL_APP_HOST_PORT,
    LABEL_APP_NAME,
    LABEL_DEPLOY,
    LABEL_SESSION,
    LABEL_USER_ID,
    DeployAppSpec,
    DeployManager,
)


class _FakeContainer:
    _ids = itertools.count(1)

    def __init__(
        self,
        *,
        labels: dict[str, str],
        name: str = "container",
        status: str = "running",
        reload_statuses: list[str] | None = None,
    ) -> None:
        self.id = f"cid-{next(self._ids)}"
        self.short_id = self.id
        self.name = name
        self.status = status
        self.labels = labels
        self.attrs = {"Config": {"Labels": labels}}
        self.removed = False
        self.remove_error: Exception | None = None
        self.stopped = False
        self.stop_error: Exception | None = None
        self.reload_count = 0
        self.reload_statuses = reload_statuses or []
        self.reload_error: Exception | None = None
        self.exec_results: list[int] = [0]
        self.exec_error: Exception | None = None
        self.log_text = b"Traceback: app crashed"
        self.update_calls: list[dict[str, Any]] = []

    def reload(self) -> None:
        self.reload_count += 1
        if self.reload_error is not None:
            raise self.reload_error
        if self.reload_statuses:
            self.status = self.reload_statuses.pop(0)

    def remove(self, force: bool = False) -> None:
        del force
        if self.remove_error is not None:
            raise self.remove_error
        self.removed = True

    def stop(self) -> None:
        if self.stop_error is not None:
            raise self.stop_error
        self.stopped = True
        self.status = "exited"

    def start(self) -> None:
        self.status = "running"

    def exec_run(self, command: list[str]):
        self.last_exec_command = command
        if self.exec_error is not None:
            raise self.exec_error
        exit_code = self.exec_results.pop(0) if self.exec_results else 1
        return exit_code, b""

    def logs(self, tail: int = 50) -> bytes:
        return self.log_text

    def update(self, **kwargs: Any) -> None:
        self.update_calls.append(kwargs)


class _FakeContainers:
    def __init__(self, existing: list[_FakeContainer] | None = None) -> None:
        self.items = existing or []
        self.run_calls: list[dict[str, Any]] = []
        self.fail_ports_once: set[int] = set()
        self.next_reload_statuses: list[str] | None = None
        self.next_reload_error: Exception | None = None
        self.next_exec_results: list[int] | None = None
        self.next_exec_error: Exception | None = None

    def list(self, *, all: bool = False, filters: dict[str, Any] | None = None) -> list[_FakeContainer]:
        del all
        labels = (filters or {}).get("label") or []
        if isinstance(labels, str):
            labels = [labels]
        result = [container for container in self.items if not container.removed]
        for label_filter in labels:
            if "=" in label_filter:
                key, value = label_filter.split("=", 1)
                result = [container for container in result if container.labels.get(key) == value]
            else:
                result = [container for container in result if label_filter in container.labels]
        return result

    def run(self, **kwargs: Any) -> _FakeContainer:
        host_port = next(iter(kwargs["ports"].values()))
        if host_port in self.fail_ports_once:
            self.fail_ports_once.remove(host_port)
            raise RuntimeError("port is already allocated")
        self.run_calls.append(kwargs)
        container = _FakeContainer(
            labels=kwargs["labels"],
            name=kwargs["name"],
            reload_statuses=self.next_reload_statuses,
        )
        container.reload_error = self.next_reload_error
        if self.next_exec_results is not None:
            container.exec_results = self.next_exec_results
        container.exec_error = self.next_exec_error
        self.next_reload_statuses = None
        self.next_reload_error = None
        self.next_exec_results = None
        self.next_exec_error = None
        self.items.append(container)
        return container


class _FakeClient:
    def __init__(self, existing: list[_FakeContainer] | None = None) -> None:
        self.containers = _FakeContainers(existing)


def _deploy_container(
    session_id: str,
    user_id: str,
    host_port: int,
    *,
    status: str = "running",
    created_at: float = 1000,
) -> _FakeContainer:
    return _FakeContainer(
        status=status,
        labels={
            LABEL_DEPLOY: "true",
            LABEL_SESSION: session_id,
            LABEL_USER_ID: user_id,
            LABEL_APP_NAME: "Old app",
            "blade.app.port": "3000",
            LABEL_APP_HOST_PORT: str(host_port),
            "blade.app.icon": "A",
            "blade.app.open_in": "newTab",
            "blade.app.created_at": str(created_at),
            "blade.app.os_app_id": "blade-app-old",
        },
    )


@pytest.mark.asyncio
async def test_deploy_reuses_existing_session_port_and_removes_old_after_success(tmp_path: Path) -> None:
    old = _deploy_container("s1", "u1", 25010)
    client = _FakeClient([old])
    manager = DeployManager(
        client=client,
        port_available=lambda port: port != 25010,
        startup_probe_delay_sec=0,
    )

    record = await manager.deploy(
        session_id="s1",
        user_id="u1",
        manifest=DeployAppSpec(name="Old app", start="pnpm start", port=3000, icon="N"),
        release_dir=tmp_path,
        os_app_id="blade-app-s1",
    )

    assert record.host_port == 25010
    assert record.name == "Old app"
    assert record.is_redeploy is True
    assert old.stopped is True
    assert old.removed is True
    call = client.containers.run_calls[0]
    assert call["ports"] == {"3000/tcp": 25010}
    assert call["labels"][LABEL_DEPLOY] == "true"
    assert call["pids_limit"] == 512
    assert call["labels"][LABEL_SESSION] == "s1"
    assert call["labels"][LABEL_USER_ID] == "u1"
    # 重启策略延迟到健康检查通过后设置，避免启动失败的容器无限重启
    assert "restart_policy" not in call
    new_container = [container for container in client.containers.items if container is not old][0]
    assert new_container.update_calls == [{"restart_policy": {"Name": "unless-stopped"}}]
    assert call["working_dir"] == "/root/智能助手工作空间/s1"
    assert call["environment"]["HOME"] == "/root"
    assert call["extra_hosts"] == {"host.docker.internal": "host-gateway"}


@pytest.mark.asyncio
async def test_deploy_returns_new_container_when_old_remove_fails(tmp_path: Path) -> None:
    old = _deploy_container("s1", "u1", 25010)
    old.remove_error = RuntimeError("old container already gone")
    client = _FakeClient([old])
    manager = DeployManager(
        client=client,
        port_available=lambda port: port != 25010,
        startup_probe_delay_sec=0,
    )

    record = await manager.deploy(
        session_id="s1",
        user_id="u1",
        manifest=DeployAppSpec(name="Old app", start="pnpm start", port=3000, icon="N"),
        release_dir=tmp_path,
        os_app_id="blade-app-s1",
    )

    assert record.name == "Old app"
    assert record.is_redeploy is True
    assert record.container_id != old.id
    assert old.removed is False
    assert old.stopped is True
    new_container = [container for container in client.containers.items if container is not old][0]
    assert new_container.removed is False


@pytest.mark.asyncio
async def test_deploy_checks_declared_port_on_container_bridge_address_before_removing_old(
    tmp_path: Path,
) -> None:
    old = _deploy_container("s1", "u1", 25010)
    client = _FakeClient([old])
    client.containers.next_exec_results = [1, 0]
    manager = DeployManager(
        client=client,
        port_available=lambda port: port != 25010,
        startup_probe_delay_sec=0,
        port_ready_timeout_sec=1,
        port_ready_interval_sec=0,
    )

    record = await manager.deploy(
        session_id="s1",
        user_id="u1",
        manifest=DeployAppSpec(name="Old app", start="pnpm start", port=3000, icon="N"),
        release_dir=tmp_path,
        os_app_id="blade-app-s1",
    )

    assert record.name == "Old app"
    assert old.stopped is True
    assert old.removed is True
    new_container = [container for container in client.containers.items if container is not old][0]
    command_text = " ".join(new_container.last_exec_command)
    assert "hostname" in command_text
    assert "ipaddress.ip_address" in command_text
    assert "not parsed.is_loopback" in command_text


@pytest.mark.asyncio
async def test_deploy_removes_new_and_keeps_old_when_bridge_address_port_never_ready(
    tmp_path: Path,
) -> None:
    old = _deploy_container("s1", "u1", 25010)
    client = _FakeClient([old])
    client.containers.next_exec_results = [1]
    manager = DeployManager(
        client=client,
        port_available=lambda port: port != 25010,
        startup_probe_delay_sec=0,
        port_ready_timeout_sec=0,
        port_ready_interval_sec=0,
        log_collect_delay_sec=0,
    )

    with pytest.raises(Exception, match="应用未在声明端口 3000 就绪"):
        await manager.deploy(
            session_id="s1",
            user_id="u1",
            manifest=DeployAppSpec(name="Old app", start="pnpm start", port=3000, icon="N"),
            release_dir=tmp_path,
            os_app_id="blade-app-s1",
        )

    assert old.stopped is True
    assert old.removed is False
    assert old.status == "running"
    new_container = [container for container in client.containers.items if container is not old][0]
    assert new_container.removed is True


@pytest.mark.asyncio
async def test_deploy_avoids_other_session_ports_and_unavailable_os_ports(tmp_path: Path) -> None:
    other = _deploy_container("other", "u2", 25001)
    client = _FakeClient([other])
    manager = DeployManager(
        client=client,
        port_available=lambda port: port != 25002,
        port_range=(25001, 25004),
        startup_probe_delay_sec=0,
    )

    record = await manager.deploy(
        session_id="s1",
        user_id="u1",
        manifest=DeployAppSpec(name="App", start="python app.py", port=8080),
        release_dir=tmp_path,
    )

    assert record.host_port == 25003
    assert other.removed is False


@pytest.mark.asyncio
async def test_deploy_retries_when_docker_reports_port_binding_failure(tmp_path: Path) -> None:
    client = _FakeClient()
    client.containers.fail_ports_once.add(25001)
    manager = DeployManager(
        client=client,
        port_available=lambda port: True,
        port_range=(25001, 25003),
        startup_probe_delay_sec=0,
    )

    record = await manager.deploy(
        session_id="s1",
        user_id="u1",
        manifest=DeployAppSpec(name="App", start="python app.py", port=8080),
        release_dir=tmp_path,
    )

    assert record.host_port == 25002


@pytest.mark.asyncio
async def test_deploy_remaps_release_dir_when_server_runs_in_container(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    container_root = tmp_path / "container"
    host_root = tmp_path / "host"
    release_dir = container_root / "workspace" / ".v2_app_release" / "s1"
    release_dir.mkdir(parents=True)
    host_release_dir = host_root / "workspace" / ".v2_app_release" / "s1"
    client = _FakeClient()
    manager = DeployManager(client=client, port_available=lambda port: True, startup_probe_delay_sec=0)
    monkeypatch.setattr(docker_runtime_module, "current_container_id", lambda: "cid-current")
    monkeypatch.setattr(
        docker_runtime_module,
        "load_current_container_mounts",
        lambda _client: (
            CurrentContainerMount(
                destination=container_root,
                source=host_root,
                type="bind",
            ),
        ),
    )

    await manager.deploy(
        session_id="s1",
        user_id="u1",
        manifest=DeployAppSpec(name="App", start="python app.py", port=8080),
        release_dir=release_dir,
    )

    assert client.containers.run_calls[0]["volumes"] == {
        str(host_release_dir): {"bind": "/root/智能助手工作空间/s1", "mode": "rw"}
    }


@pytest.mark.asyncio
async def test_deploy_failure_keeps_old_container(tmp_path: Path) -> None:
    old = _deploy_container("s1", "u1", 25001)
    client = _FakeClient([old])
    client.containers.fail_ports_once.add(25001)
    manager = DeployManager(
        client=client,
        port_available=lambda port: True,
        port_range=(25001, 25002),
        startup_probe_delay_sec=0,
    )

    with pytest.raises(Exception, match="port is already allocated"):
        await manager.deploy(
            session_id="s1",
            user_id="u1",
            manifest=DeployAppSpec(name="Old app", start="python app.py", port=8080),
            release_dir=tmp_path,
        )

    assert old.removed is False
    assert old.stopped is True
    assert old.status == "running"


@pytest.mark.asyncio
async def test_deploy_removes_new_and_keeps_old_when_start_command_exits(tmp_path: Path) -> None:
    old = _deploy_container("s1", "u1", 25001)
    client = _FakeClient([old])
    client.containers.next_reload_statuses = ["running", "exited"]
    manager = DeployManager(
        client=client,
        port_available=lambda port: port != 25001,
        port_range=(25001, 25001),
        startup_probe_delay_sec=0,
        log_collect_delay_sec=0,
    )

    with pytest.raises(Exception, match="启动命令已退出") as exc_info:
        await manager.deploy(
            session_id="s1",
            user_id="u1",
            manifest=DeployAppSpec(name="Old app", start="bad-command", port=8080),
            release_dir=tmp_path,
        )

    assert "Traceback: app crashed" in str(exc_info.value)
    assert old.stopped is True
    assert old.removed is False
    assert old.status == "running"
    new_container = [container for container in client.containers.items if container is not old][0]
    assert new_container.removed is True
    assert new_container.update_calls == []


@pytest.mark.asyncio
async def test_deploy_survives_exec_conflict_and_returns_logs(tmp_path: Path) -> None:
    """容器在端口探测期间退出时，exec 的 409 冲突不应穿透，而应返回容器日志。"""
    client = _FakeClient()
    client.containers.next_reload_statuses = ["running", "running", "running", "exited"]
    client.containers.next_exec_error = RuntimeError(
        "409 Client Error: container is restarting"
    )
    manager = DeployManager(
        client=client,
        port_available=lambda port: True,
        port_range=(25001, 25001),
        startup_probe_delay_sec=0,
        port_ready_timeout_sec=5,
        port_ready_interval_sec=0,
        log_collect_delay_sec=0,
    )

    with pytest.raises(Exception, match="启动命令已退出") as exc_info:
        await manager.deploy(
            session_id="s1",
            user_id="u1",
            manifest=DeployAppSpec(name="App", start="python app.py", port=8080),
            release_dir=tmp_path,
        )

    message = str(exc_info.value)
    assert "409" not in message
    assert "Traceback: app crashed" in message
    assert client.containers.items[0].removed is True


@pytest.mark.asyncio
async def test_deploy_fails_when_app_dies_right_after_port_ready(tmp_path: Path) -> None:
    """端口就绪后、重启策略生效前崩溃的应用不能被当成发布成功。"""
    old = _deploy_container("s1", "u1", 25010)
    client = _FakeClient([old])
    client.containers.next_reload_statuses = ["running", "running", "running", "exited"]
    manager = DeployManager(
        client=client,
        port_available=lambda port: port != 25010,
        startup_probe_delay_sec=0,
        port_ready_timeout_sec=1,
        port_ready_interval_sec=0,
        log_collect_delay_sec=0,
    )

    with pytest.raises(Exception, match="启动命令已退出") as exc_info:
        await manager.deploy(
            session_id="s1",
            user_id="u1",
            manifest=DeployAppSpec(name="Old app", start="python app.py", port=3000),
            release_dir=tmp_path,
        )

    assert "Traceback: app crashed" in str(exc_info.value)
    assert old.removed is False
    assert old.status == "running"
    new_container = [container for container in client.containers.items if container is not old][0]
    assert new_container.removed is True


@pytest.mark.asyncio
async def test_deploy_removes_new_and_keeps_old_when_probe_raises(tmp_path: Path) -> None:
    old = _deploy_container("s1", "u1", 25001)
    client = _FakeClient([old])
    client.containers.next_reload_error = RuntimeError("docker reload timeout")
    manager = DeployManager(
        client=client,
        port_available=lambda port: port != 25001,
        port_range=(25001, 25001),
        startup_probe_delay_sec=0,
    )

    with pytest.raises(RuntimeError, match="docker reload timeout"):
        await manager.deploy(
            session_id="s1",
            user_id="u1",
            manifest=DeployAppSpec(name="Old app", start="python app.py", port=8080),
            release_dir=tmp_path,
        )

    assert old.stopped is True
    assert old.removed is False
    assert old.status == "running"
    new_container = [container for container in client.containers.items if container is not old][0]
    assert new_container.removed is True


@pytest.mark.asyncio
async def test_list_get_and_os_app_ids_parse_labels_and_status() -> None:
    running = _deploy_container("s1", "u1", 25001, status="running")
    restarting = _deploy_container("s2", "u1", 25002, status="restarting")
    exited = _deploy_container("s3", "u2", 25003, status="dead")
    manager = DeployManager(client=_FakeClient([running, restarting, exited]))

    user_records = await manager.list_deploys(user_id="u1")
    assert [record.status for record in user_records] == ["running", "restarting"]
    assert (await manager.get_deploy("s3")).status == "exited"  # type: ignore[union-attr]
    assert await manager.read_os_app_id("s1") == "blade-app-old"
    assert await manager.list_all_os_app_ids() == {"blade-app-old"}


@pytest.mark.asyncio
async def test_list_and_get_deploys_return_latest_container_per_session() -> None:
    old = _deploy_container("s1", "u1", 25001, created_at=1000)
    latest = _deploy_container("s1", "u1", 25002, created_at=2000)
    other = _deploy_container("s2", "u1", 25003, created_at=1500)
    manager = DeployManager(client=_FakeClient([old, latest, other]))

    user_records = await manager.list_deploys(user_id="u1")
    assert [(record.session_id, record.host_port) for record in user_records] == [
        ("s1", 25002),
        ("s2", 25003),
    ]
    record = await manager.get_deploy("s1")
    assert record is not None
    assert record.host_port == 25002


@pytest.mark.asyncio
async def test_deploy_different_app_name_creates_independent_deploy(tmp_path: Path) -> None:
    old = _deploy_container("s1", "u1", 25001)
    client = _FakeClient([old])
    manager = DeployManager(
        client=client,
        port_available=lambda port: True,
        port_range=(25001, 25005),
        startup_probe_delay_sec=0,
    )

    record = await manager.deploy(
        session_id="s1",
        user_id="u1",
        manifest=DeployAppSpec(name="New app", start="python app.py", port=8080),
        release_dir=tmp_path,
    )

    assert record.name == "New app"
    assert record.is_redeploy is False
    assert record.host_port != 25001
    assert old.removed is False
    assert old.stopped is False


@pytest.mark.asyncio
async def test_deploy_first_time_is_not_redeploy(tmp_path: Path) -> None:
    client = _FakeClient()
    manager = DeployManager(
        client=client,
        port_available=lambda port: True,
        port_range=(25001, 25005),
        startup_probe_delay_sec=0,
    )

    record = await manager.deploy(
        session_id="s1",
        user_id="u1",
        manifest=DeployAppSpec(name="App", start="python app.py", port=8080),
        release_dir=tmp_path,
    )

    assert record.is_redeploy is False
    assert record.host_port == 25001


@pytest.mark.asyncio
async def test_concurrent_deploys_do_not_choose_same_port(tmp_path: Path) -> None:
    client = _FakeClient()
    manager = DeployManager(
        client=client,
        port_available=lambda port: True,
        port_range=(25001, 25003),
        startup_probe_delay_sec=0,
    )

    records = await asyncio.gather(
        manager.deploy(
            session_id="s1",
            user_id="u1",
            manifest=DeployAppSpec(name="App 1", start="python app.py", port=8080),
            release_dir=tmp_path,
        ),
        manager.deploy(
            session_id="s2",
            user_id="u1",
            manifest=DeployAppSpec(name="App 2", start="python app.py", port=8080),
            release_dir=tmp_path,
        ),
    )

    assert {record.host_port for record in records} == {25001, 25002}
