"""项目会话列表接口：不占事件循环，owner 名字一次查完。

这个接口的每一步都是同步查库——成员校验、会话列表、每条会话的运行态、
owner 名字。留在事件循环上时该 worker 的并发度就是 1：生产实测串行 47ms
的请求，6 个并发各自涨到 300ms+（侧栏按项目数扇出就是这个形态），期间该
worker 的其他请求、WebSocket 推送和 agent 调度一起停摆（#2934）。
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from datetime import datetime, timezone

import pytest

from blade_agent.server.auth import User
from blade_agent.server.routes import agent_board


@dataclass
class _Project:
    id: int
    workspace_path: str


@dataclass
class _BoardSession:
    id: int
    project_id: int
    session_id: str
    label: str


@dataclass
class _Linked:
    user_id: str
    intent: str = ""
    is_headless: bool = False


class _Store:
    def __init__(self, project: _Project, sessions: list[_BoardSession]) -> None:
        self._project = project
        self._sessions = sessions
        self.threads: list[int] = []

    def get_for_member(self, project_id: int, user_id: str) -> _Project | None:
        del project_id, user_id
        self.threads.append(threading.get_ident())
        return self._project

    def list_sessions(self, project_id: int) -> list[_BoardSession]:
        del project_id
        self.threads.append(threading.get_ident())
        return list(self._sessions)


class _SessionManager:
    def __init__(self, linked: dict[str, _Linked]) -> None:
        self.index = self
        self._linked = linked

    def get(self, session_id: str) -> _Linked | None:
        return self._linked.get(session_id)

    def workspace_display_path(self, session_id: str) -> str:
        return f"/root/projects/{session_id}"


class _Engine:
    def __init__(self, linked: dict[str, _Linked]) -> None:
        self.session_manager = _SessionManager(linked)


class _UserDB:
    def __init__(self, users: dict[str, User]) -> None:
        self._users = users
        self.batch_calls: list[list[str]] = []

    def get_by_id(self, user_id: str) -> User | None:  # pragma: no cover - 不该被调用
        raise AssertionError(
            f"owner 名字必须一次查完，不能每个 owner 查一次（get_by_id({user_id!r})）"
        )

    def get_by_ids(self, user_ids: set[str] | list[str]) -> dict[str, User]:
        ids = sorted(user_ids)
        self.batch_calls.append(ids)
        return {uid: self._users[uid] for uid in ids if uid in self._users}


def _user(uid: str, name: str) -> User:
    return User(
        id=uid,
        username=name,
        avatar_url="",
        created_at=datetime.now(timezone.utc),
        display_name=f"{name} 显示名",
        org_id="",
    )


@pytest.fixture
def board(monkeypatch: pytest.MonkeyPatch) -> tuple[_Store, _UserDB]:
    project = _Project(id=320, workspace_path="/root/projects/p320")
    sessions = [
        _BoardSession(id=1, project_id=320, session_id="s-a", label="甲"),
        _BoardSession(id=2, project_id=320, session_id="s-b", label="乙"),
        _BoardSession(id=3, project_id=320, session_id="s-c", label="丙"),
    ]
    linked = {
        "s-a": _Linked(user_id="u1"),
        "s-b": _Linked(user_id="u2"),
        # 同一个 owner 出现两次：去重后仍然只查一次。
        "s-c": _Linked(user_id="u1"),
    }
    store = _Store(project, sessions)
    user_db = _UserDB({"u1": _user("u1", "alice"), "u2": _user("u2", "bob")})

    monkeypatch.setattr(agent_board, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(agent_board, "get_engine", lambda: _Engine(linked))
    monkeypatch.setattr(agent_board, "get_user_db", lambda: user_db)
    return store, user_db


@pytest.mark.asyncio
async def test_query_work_runs_off_the_event_loop(board) -> None:
    store, _ = board
    loop_thread = threading.get_ident()

    await agent_board.list_project_sessions(320, user_id="u1")

    assert store.threads, "成员校验和会话列表都没被调用，这个用例就没在测东西"
    assert all(tid != loop_thread for tid in store.threads), (
        "同步查库跑在了事件循环线程上"
    )


@pytest.mark.asyncio
async def test_owner_names_use_a_single_batch_query(board) -> None:
    _, user_db = board

    result = await agent_board.list_project_sessions(320, user_id="u1")

    # get_by_id 被调用会直接 AssertionError，这里只需确认批量查询的形状。
    assert user_db.batch_calls == [["u1", "u2"]]
    assert [row["owner_username"] for row in result] == ["alice", "bob", "alice"]
    assert [row["owner_display_name"] for row in result] == [
        "alice 显示名",
        "bob 显示名",
        "alice 显示名",
    ]
    assert [row["owner_user_id"] for row in result] == ["u1", "u2", "u1"]


@pytest.mark.asyncio
async def test_sessions_without_a_linked_runtime_keep_empty_owner(
    board, monkeypatch: pytest.MonkeyPatch
) -> None:
    """没有运行态绑定的会话不参与 owner 查询，也不该把整条记录漏掉。"""
    monkeypatch.setattr(agent_board, "get_engine", lambda: _Engine({}))

    result = await agent_board.list_project_sessions(320, user_id="u1")

    assert len(result) == 3
    assert all(row["owner_user_id"] is None for row in result)
    assert all(row["owner_username"] is None for row in result)
    assert all(row["workspace_path"] is None for row in result)
