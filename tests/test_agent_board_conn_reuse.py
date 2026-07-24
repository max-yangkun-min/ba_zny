from __future__ import annotations

from pathlib import Path

from blade_agent.host.agent_board import AgentBoardStore


def test_store_operations_persist_across_calls(tmp_path: Path) -> None:
    """连接由共享 engine/sessionmaker 管理（迁 PG 后不再有单一长连接）；
    跨方法调用写入仍正确提交、可读回。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = store.create(
        user_id="u1", name="Board A", description="", workspace_path="", create_mode="blank"
    )
    fetched = store.get(project.id)
    assert fetched is not None
    assert fetched.name == "Board A"
    assert [p.id for p in store.list_for_user("u1")] == [project.id]


def test_close_is_idempotent_and_store_still_usable(tmp_path: Path) -> None:
    """close() 是兼容旧调用点的 no-op：可重复调用，调用后 store 仍可正常读写。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = store.create(
        user_id="u1", name="Board A", description="", workspace_path="", create_mode="blank"
    )

    store.close()
    store.close()  # 幂等，不应抛错

    fetched = store.get(project.id)
    assert fetched is not None
    assert fetched.name == "Board A"
    store.close()
