from __future__ import annotations

from pathlib import Path

from blade_agent.host.agent_board import AgentBoardStore


def test_store_reuses_single_connection_across_calls(tmp_path: Path) -> None:
    """多次 CRUD 复用同一个连接，而不是每次新建。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    try:
        with store._connection() as first:
            pass
        with store._connection() as second:
            pass
        assert first is second
    finally:
        store.close()


def test_store_operations_persist_with_reused_connection(tmp_path: Path) -> None:
    """连接复用后写入仍然正确提交、可读回。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    try:
        project = store.create(
            user_id="u1", name="Board A", description="", dir_path="", create_mode="blank"
        )
        fetched = store.get(project.id)
        assert fetched is not None
        assert fetched.name == "Board A"
        assert [p.id for p in store.list_for_user("u1")] == [project.id]
    finally:
        store.close()


def test_close_is_idempotent_and_reopens_on_next_use(tmp_path: Path) -> None:
    """close() 可重复调用；关闭后再次使用会惰性重建连接。"""
    store = AgentBoardStore(tmp_path / "sessions.db")
    project = store.create(
        user_id="u1", name="Board A", description="", dir_path="", create_mode="blank"
    )

    store.close()
    store.close()  # 幂等，不应抛错

    # 关闭后仍可继续使用，连接被惰性重建，数据保持一致。
    fetched = store.get(project.id)
    assert fetched is not None
    assert fetched.name == "Board A"
    store.close()
