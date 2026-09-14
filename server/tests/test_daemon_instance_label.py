"""电脑改名的守卫。

label 会被 CLI 当作 URL 路径的一段用（``/computers/{名字}``），而 ASGI 在路由前就把
``%2F`` 解回 ``/``，所以带斜杠的名字会让那台电脑在 list 里看得见、info/start/stop
却全报找不到。改名是唯一能写出这种名字的入口，在这里挡掉。
"""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.daemon_store import DaemonInstance
from blade_agent.server.routes import daemon


def _instance(label: str = "mac-studio") -> DaemonInstance:
    now = datetime.now(timezone.utc).isoformat()
    return DaemonInstance(
        id="dmi_1",
        user_id="u1",
        machine_id="machine-1",
        label=label,
        hostname="mac-studio",
        os="darwin",
        arch="arm64",
        blade_home="/Users/kim/.blade",
        workspace="/Users/kim/work",
        allowed_paths=["~/"],
        agent_runtimes=[],
        daemon_version="1.2.3",
        created_at=now,
        last_seen_at=now,
    )


class FakeDaemonStore:
    def __init__(self) -> None:
        self.instance = _instance()
        self.instances = [self.instance]
        self.labels: list[str] = []

    def get_instance(self, instance_id: str) -> DaemonInstance | None:
        return next((i for i in self.instances if i.id == instance_id), None)

    def update_label(self, instance_id: str, user_id: str, label: str) -> bool:
        self.labels.append(label)
        self.instance = replace(self.instance, label=label)
        self.instances = [
            replace(i, label=label) if i.id == instance_id else i for i in self.instances
        ]
        return True

    def update_allowed_paths(self, instance_id: str, user_id: str, paths: list[str]):
        return paths

    def delete_instance(self, instance_id: str, user_id: str) -> bool:
        return instance_id == self.instance.id and user_id == self.instance.user_id

    def list_instances(self, user_id: str) -> list[DaemonInstance]:
        return [i for i in self.instances if i.user_id == user_id]

    def get_key(self, user_id: str) -> str | None:
        return "key-1"


class FakeRegistry:
    def __init__(self, online: bool = False) -> None:
        self.online = online
        self.probed: list[str] = []
        self.batches = 0

    def get(self, daemon_id: str):  # noqa: ANN201
        return None

    def is_online(self, daemon_id: str) -> bool:
        # 多 worker 部署下本进程看不到 daemon worker 手里的连接。
        return False

    async def is_online_async(self, daemon_id: str) -> bool:
        self.probed.append(daemon_id)
        return self.online

    async def online_ids_async(self, daemon_ids) -> dict[str, bool]:  # noqa: ANN001
        # 列表走批量接口：一次问完，不逐台扇出。
        self.probed.extend(daemon_ids)
        self.batches += 1
        return {daemon_id: self.online for daemon_id in daemon_ids}


class FakeComputerStore:
    def __init__(self) -> None:
        self.deleted: list[str] = []

    def delete_by_daemon(self, daemon_id: str) -> int:
        self.deleted.append(daemon_id)
        return 0


def _client(
    store: FakeDaemonStore,
    computer_store: FakeComputerStore,
    registry: FakeRegistry | None = None,
) -> TestClient:
    app = FastAPI()
    app.include_router(daemon.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "u1"
    app.dependency_overrides[deps.get_daemon_store] = lambda: store
    app.dependency_overrides[deps.get_daemon_registry] = lambda: registry or FakeRegistry()
    app.dependency_overrides[deps.get_session_computer_store] = lambda: computer_store
    return TestClient(app)


def test_list_instances_reports_online_from_the_daemon_worker() -> None:
    """实例列表的 online 必须来自跨 worker 判定，不能只看本进程的连接表。

    多 worker 部署下 /api/ 只落到 HTTP worker，daemon 连接在 daemon worker
    手里；用进程内的 is_online 会把在线的电脑一律显示成离线，而
    /api/sessions/{id}/computers 查库又显示在线，两个接口自相矛盾。
    """
    registry = FakeRegistry(online=True)
    response = _client(FakeDaemonStore(), FakeComputerStore(), registry).get(
        "/api/daemon/instances"
    )
    assert response.status_code == 200
    instance = response.json()["instances"][0]
    assert instance["online"] is True


def test_list_instances_probes_online_in_one_batch() -> None:
    """多台电脑只发一次跨 worker 查询，不逐台扇出。

    该接口被前端每 5 秒轮询一次，逐台转发会让内部连接数随设备数无界增长
    （每次 forward_online 都新建 client 和连接）。
    """
    store = FakeDaemonStore()
    store.instances = [_instance(), replace(_instance(), id="dmi_2"), replace(_instance(), id="dmi_3")]
    registry = FakeRegistry(online=True)

    response = _client(store, FakeComputerStore(), registry).get("/api/daemon/instances")

    assert response.status_code == 200
    assert [i["online"] for i in response.json()["instances"]] == [True, True, True]
    assert registry.batches == 1
    assert sorted(registry.probed) == ["dmi_1", "dmi_2", "dmi_3"]


def test_list_instances_keeps_blocking_reads_off_the_event_loop(monkeypatch) -> None:
    """改成 async def 后，同步 DB 读必须仍然跑在线程里。

    处理器以前是同步的，FastAPI 会把它放线程池；改成 async def 而直接把
    store.get_key / list_instances 写在协程里，就会把阻塞 IO 压到 event
    loop 上，拖慢同一 worker 的其他协程。这里断言两次读都经 to_thread。
    """
    import asyncio

    real_to_thread = asyncio.to_thread
    dispatched: list[object] = []

    async def spy(func, *args, **kwargs):  # noqa: ANN001, ANN202
        dispatched.append(func)
        return await real_to_thread(func, *args, **kwargs)

    monkeypatch.setattr(asyncio, "to_thread", spy)

    store = FakeDaemonStore()
    response = _client(store, FakeComputerStore(), FakeRegistry(online=True)).get(
        "/api/daemon/instances"
    )

    assert response.status_code == 200
    assert dispatched == [store.get_key, store.list_instances]


@pytest.mark.parametrize(
    "label",
    ["office/mac", "office\\mac", "a/b/c", "/leading"],
    ids=["slash", "backslash", "multiple", "leading"],
)
def test_rename_rejects_separators(label: str) -> None:
    store = FakeDaemonStore()
    response = _client(store, FakeComputerStore()).patch(
        "/api/daemon/instances/dmi_1", json={"label": label}
    )
    assert response.status_code == 400
    assert "斜杠" in response.json()["detail"]
    assert store.labels == []


@pytest.mark.parametrize(
    "label",
    ["mac\x1b[31m-studio", "mac\nlab", "mac\tlab", "mac\x00lab"],
    ids=["ansi-escape", "newline", "tab", "nul"],
)
def test_rename_rejects_control_characters(label: str) -> None:
    """label 会被打进终端；ESC 能改写整行输出。"""
    store = FakeDaemonStore()
    response = _client(store, FakeComputerStore()).patch(
        "/api/daemon/instances/dmi_1", json={"label": label}
    )
    assert response.status_code == 400
    assert "控制字符" in response.json()["detail"]
    assert store.labels == []


@pytest.mark.parametrize(
    "label",
    ["office-mac", "老王的 Mac", "dmi_lab", "mac.local"],
    ids=["ascii", "chinese", "id-looking", "dotted"],
)
def test_rename_accepts_ordinary_names(label: str) -> None:
    store = FakeDaemonStore()
    response = _client(store, FakeComputerStore()).patch(
        "/api/daemon/instances/dmi_1", json={"label": label}
    )
    assert response.status_code == 200
    assert store.labels == [label]
    assert response.json()["label"] == label


def test_delete_instance_clears_session_links() -> None:
    store = FakeDaemonStore()
    computer_store = FakeComputerStore()
    response = _client(store, computer_store).delete("/api/daemon/instances/dmi_1")
    assert response.status_code == 204
    assert computer_store.deleted == ["dmi_1"]
