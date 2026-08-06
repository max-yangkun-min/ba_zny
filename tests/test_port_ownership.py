from __future__ import annotations

from pathlib import Path

from blade_agent.host.agent_board import (
    AgentBoardStore,
    PortObservation,
    PortScope,
    observe_port_owners,
)
from blade_agent.host.sandbox.listener_probe import PortListener


def _listener(port: int, cwd: str, command: str = "node vite dev") -> PortListener:
    return PortListener(port=port, pid=100 + port, command=command, cwd=cwd)


def test_port_belongs_to_the_app_whose_workspace_contains_its_working_directory() -> None:
    scopes = [
        PortScope(kind="project", id="1", workspace="/root/shop"),
        PortScope(kind="project", id="2", workspace="/root/crm"),
    ]

    observations = observe_port_owners(
        [_listener(21000, "/root/shop/web"), _listener(21001, "/root/crm")],
        scopes,
    )

    assert [(item.port, item.scope.kind, item.scope.id) for item in observations] == [
        (21000, "project", "1"),
        (21001, "project", "2"),
    ]


def test_nested_workspace_matches_the_most_specific_app() -> None:
    scopes = [
        PortScope(kind="project", id="outer", workspace="/root/apps"),
        PortScope(kind="project", id="inner", workspace="/root/apps/shop"),
    ]

    observations = observe_port_owners([_listener(21000, "/root/apps/shop/web")], scopes)

    assert observations[0].scope is not None
    assert observations[0].scope.id == "inner"


def test_working_directory_outside_every_workspace_has_no_owner() -> None:
    scopes = [PortScope(kind="project", id="1", workspace="/root/shop")]

    observations = observe_port_owners([_listener(21000, "/tmp")], scopes)

    assert observations[0].scope is None
    assert observations[0].command == "node vite dev"


def test_sibling_directory_with_a_shared_prefix_is_not_a_match() -> None:
    scopes = [PortScope(kind="project", id="1", workspace="/root/shop")]

    observations = observe_port_owners([_listener(21000, "/root/shop-archive")], scopes)

    assert observations[0].scope is None


def test_trailing_slashes_and_blank_workspaces_are_tolerated() -> None:
    scopes = [
        PortScope(kind="project", id="1", workspace="/root/shop/"),
        PortScope(kind="session", id="s-1", workspace=""),
    ]

    observations = observe_port_owners([_listener(21000, "/root/shop")], scopes)

    assert observations[0].scope is not None
    assert observations[0].scope.id == "1"


def _seed_lease(store: AgentBoardStore, *, scope_id: str, port: int):
    lease = store.acquire_port_lease(
        host_id="host-1",
        scope_kind="project",
        scope_id=scope_id,
        runtime_user_id="u1",
        candidate_ports=[port],
        listening_ports=set(),
    )
    return lease


def test_sync_records_what_is_running_on_the_port(tmp_path: Path) -> None:
    store = AgentBoardStore(tmp_path / "sync.db")
    _seed_lease(store, scope_id="1", port=21000)

    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000, 21001, 21002},
        observations=[
            PortObservation(
                port=21000,
                command="node vite dev",
                scope=PortScope(kind="project", id="1", workspace="/root/shop"),
            )
        ],
    )

    lease = store.list_port_leases(host_id="host-1", runtime_user_id="u1")[0]
    assert lease.last_command == "node vite dev"
    assert lease.last_active_at is not None


def test_sync_moves_the_port_to_the_app_it_actually_runs_in(tmp_path: Path) -> None:
    """记录说端口属于项目 1，但进程跑在项目 2 的目录里——以观测为准。"""
    store = AgentBoardStore(tmp_path / "sync-move.db")
    _seed_lease(store, scope_id="1", port=21000)

    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000, 21001, 21002},
        observations=[
            PortObservation(
                port=21000,
                command="node vite dev",
                scope=PortScope(kind="project", id="2", workspace="/root/crm"),
            )
        ],
    )

    lease = store.list_port_leases(host_id="host-1", runtime_user_id="u1")[0]
    assert (lease.scope_kind, lease.scope_id) == ("project", "2")


def test_sync_keeps_ownership_when_the_process_runs_outside_every_workspace(
    tmp_path: Path,
) -> None:
    store = AgentBoardStore(tmp_path / "sync-keep.db")
    _seed_lease(store, scope_id="1", port=21000)

    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000, 21001, 21002},
        observations=[
            PortObservation(port=21000, command="python3 -m http.server", scope=None)
        ],
    )

    lease = store.list_port_leases(host_id="host-1", runtime_user_id="u1")[0]
    assert (lease.scope_kind, lease.scope_id) == ("project", "1")
    # 端口确实有人在监听，不该被回收；但既然认不出这个进程属于谁，就不能把它的
    # 命令行记到这个应用头上——共享沙盒里别的进程也可能占着这个端口。
    assert lease.last_active_at is not None
    assert lease.last_command is None


def test_sync_updates_several_ports_in_one_pass(tmp_path: Path) -> None:
    """同一个项目可以有多个服务，各自的端口互不影响。"""
    store = AgentBoardStore(tmp_path / "sync-many.db")
    _seed_lease(store, scope_id="1", port=21000)
    _seed_lease(store, scope_id="2", port=21001)

    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000, 21001, 21002},
        observations=[
            PortObservation(
                port=21000,
                command="node vite dev",
                scope=PortScope(kind="project", id="2", workspace="/root/crm"),
            ),
            PortObservation(port=21001, command="uvicorn main:app", scope=None),
        ],
    )

    leases = {
        lease.host_port: lease
        for lease in store.list_port_leases(host_id="host-1", runtime_user_id="u1")
    }
    assert leases[21000].scope_id == "2"
    assert leases[21000].last_command == "node vite dev"
    assert leases[21001].scope_id == "2"
    assert leases[21001].last_command is None


def test_sync_claims_a_port_the_agent_never_asked_for(tmp_path: Path) -> None:
    """智能体自己起的服务也要认领，不需要它先来申请。"""
    store = AgentBoardStore(tmp_path / "sync-claim.db")
    project = store.create(
        user_id="u1",
        name="Shop",
        description="",
        workspace_path="/root/shop",
        create_mode="blank",
    )

    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000, 21001},
        observations=[
            PortObservation(
                port=21000,
                command="node server.js",
                scope=PortScope(
                    kind="project", id=str(project.id), workspace="/root/shop"
                ),
            )
        ],
    )

    leases = store.list_port_leases(host_id="host-1", runtime_user_id="u1")
    assert [(item.host_port, item.scope_id) for item in leases] == [
        (21000, str(project.id))
    ]
    assert leases[0].last_command == "node server.js"
    assert leases[0].last_active_at is not None


def test_sync_does_not_claim_a_port_for_a_project_that_is_already_gone(
    tmp_path: Path,
) -> None:
    """候选应用是请求开始时读出来的，中途可能已被删除。

    给一个不存在的项目建归属，这个端口就再也收不回来了：进程还在监听所以回收
    跳过它，后续观测又因为它不在候选列表而判为「保留原归属」。
    """
    store = AgentBoardStore(tmp_path / "sync-gone.db")

    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000},
        observations=[
            PortObservation(
                port=21000,
                command="node server.js",
                scope=PortScope(kind="project", id="404", workspace="/root/gone"),
            )
        ],
    )

    assert store.list_port_leases(host_id="host-1", runtime_user_id="u1") == []


def test_sync_leaves_an_unowned_port_alone(tmp_path: Path) -> None:
    """工作目录落不到任何应用，就不该凭空造出一个归属。"""
    store = AgentBoardStore(tmp_path / "sync-unknown.db")

    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000, 21001},
        observations=[
            PortObservation(port=21000, command="node server.js", scope=None)
        ],
    )

    assert store.list_port_leases(host_id="host-1", runtime_user_id="u1") == []


def test_sync_ignores_ports_outside_the_user_block(tmp_path: Path) -> None:
    """沙盒里还有平台自己的服务在监听（例如 browserd），不能给它们建归属。"""
    store = AgentBoardStore(tmp_path / "sync-unmanaged.db")

    store.sync_port_observations(
        host_id="host-1",
        runtime_user_id="u1",
        managed_ports={21000, 21001},
        observations=[
            PortObservation(
                port=9223,
                command="browserd",
                scope=PortScope(kind="project", id="1", workspace="/root/shop"),
            )
        ],
    )

    assert store.list_port_leases(host_id="host-1", runtime_user_id="u1") == []
