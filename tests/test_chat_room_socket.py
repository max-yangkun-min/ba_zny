"""群聊房间的 Socket.IO 订阅门禁。

用假的 ``sio`` 直接驱动 handler：真起一个 socket 服务端只会让这几条断言变慢变脆，
而这里要验的是"谁能进这个房间的广播"，跟传输无关。
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from blade_agent.host.chat_rooms import ChatRoomStore
from blade_agent.server import chat_room_socket
from blade_agent.server.chat_room_socket import (
    chat_room_socket_room,
    register_chat_room_socket_handlers,
)
from blade_agent.server.socket_schemas import ChatRoomSubscribe


class FakeManager:
    """socketio manager 的最小替身。

    ``get_participants`` 真实实现 yield 的是 ``(sid, eio_sid)`` 二元组——
    这条形状错了不会报错，只会静默拿到元组去当 sid 用，所以替身照抄这个形状。
    """

    def __init__(self, rooms: dict[str, set[str]]) -> None:
        self._rooms = rooms

    def get_participants(self, _namespace: str, room: str):  # noqa: ANN201
        for sid in list(self._rooms.get(room, set())):
            yield sid, f"eio_{sid}"


class FakeSio:
    """够用的 AsyncServer 替身：记录注册的 handler、进出房间和 emit。"""

    def __init__(self, sessions: dict[str, Any]) -> None:
        self.handlers: dict[str, Any] = {}
        self.sessions = sessions
        self.rooms: dict[str, set[str]] = {}
        self.emitted: list[tuple[str, Any, dict[str, Any]]] = []
        self.manager = FakeManager(self.rooms)

    def on(self, event: str):  # noqa: ANN201 - 模仿 socketio 的装饰器形态
        def register(fn):  # noqa: ANN001, ANN202
            self.handlers[event] = fn
            return fn

        return register

    async def get_session(self, sid: str) -> Any:
        return self.sessions.get(sid)

    async def enter_room(self, sid: str, room: str) -> None:
        self.rooms.setdefault(room, set()).add(sid)

    async def leave_room(self, sid: str, room: str) -> None:
        self.rooms.get(room, set()).discard(sid)

    async def emit(self, event: str, data: Any = None, **kwargs: Any) -> None:
        self.emitted.append((event, data, kwargs))


async def _passthrough_validate(_sio, _sid, model, data):  # noqa: ANN001, ANN202
    try:
        return model(**data)
    except Exception:
        return None


@pytest.fixture
def store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ChatRoomStore:
    made = ChatRoomStore(tmp_path / "rooms.sqlite")
    monkeypatch.setattr(chat_room_socket, "get_chat_room_store", lambda: made)
    return made


@pytest.fixture
def sio(monkeypatch: pytest.MonkeyPatch) -> FakeSio:
    fake = FakeSio(
        {
            "sid_alice": {"user_id": "alice"},
            "sid_mallory": {"user_id": "mallory"},
            "sid_anon": {},
        }
    )
    monkeypatch.setattr(chat_room_socket, "get_socketio_server", lambda: fake)
    register_chat_room_socket_handlers(fake, _passthrough_validate)
    return fake


def test_member_joins_the_room_and_learns_the_latest_seq(
    store: ChatRoomStore, sio: FakeSio
) -> None:
    """订阅回执带 latest_seq，客户端据此补拉订阅之前漏掉的部分。"""
    room = store.create_room(name="群", created_by="alice")
    member = store.find_user_member(room.id, "alice")
    assert member is not None
    store.append_message(room_id=room.id, author_member_id=member.id, text="早于订阅")

    result = asyncio.run(
        sio.handlers["room:subscribe"]("sid_alice", {"room_id": room.id})
    )

    assert result == {"ok": True, "room_id": room.id, "latest_seq": 1}
    assert sio.rooms[chat_room_socket_room(room.id)] == {"sid_alice"}


def test_non_member_is_refused_and_never_enters_the_room(
    store: ChatRoomStore, sio: FakeSio
) -> None:
    room = store.create_room(name="群", created_by="alice")

    result = asyncio.run(
        sio.handlers["room:subscribe"]("sid_mallory", {"room_id": room.id})
    )

    assert result == {"ok": False, "room_id": room.id}
    assert chat_room_socket_room(room.id) not in sio.rooms
    assert [e[0] for e in sio.emitted] == ["system:error"]


def test_unauthenticated_socket_is_refused(store: ChatRoomStore, sio: FakeSio) -> None:
    room = store.create_room(name="群", created_by="alice")

    result = asyncio.run(
        sio.handlers["room:subscribe"]("sid_anon", {"room_id": room.id})
    )

    assert result == {"ok": False, "room_id": room.id}
    assert chat_room_socket_room(room.id) not in sio.rooms


def test_removed_member_can_no_longer_subscribe(
    store: ChatRoomStore, sio: FakeSio
) -> None:
    """移除成员必须立刻断掉广播资格，不能等下次重连才生效。"""
    room = store.create_room(name="群", created_by="alice")
    bob = store.add_member(
        room_id=room.id,
        kind="user",
        user_id="mallory",
        display_name="李四",
        added_by="alice",
    )
    assert asyncio.run(
        sio.handlers["room:subscribe"]("sid_mallory", {"room_id": room.id})
    )["ok"]

    store.remove_member(bob.id)
    again = asyncio.run(
        sio.handlers["room:subscribe"]("sid_mallory", {"room_id": room.id})
    )

    assert again == {"ok": False, "room_id": room.id}


def test_unsubscribe_leaves_the_room(store: ChatRoomStore, sio: FakeSio) -> None:
    room = store.create_room(name="群", created_by="alice")
    asyncio.run(sio.handlers["room:subscribe"]("sid_alice", {"room_id": room.id}))

    asyncio.run(sio.handlers["room:unsubscribe"]("sid_alice", {"room_id": room.id}))

    assert sio.rooms[chat_room_socket_room(room.id)] == set()


def test_invalid_payload_is_dropped(store: ChatRoomStore, sio: FakeSio) -> None:
    assert asyncio.run(sio.handlers["room:subscribe"]("sid_alice", {})) is None
    assert sio.rooms == {}


def test_broadcast_targets_only_that_room(store: ChatRoomStore, sio: FakeSio) -> None:
    """广播必须按房间隔离——发错房间就是把消息发给不该看见的人。"""
    room = store.create_room(name="群", created_by="alice")

    asyncio.run(chat_room_socket.broadcast_room_message(room.id, {"seq": 1}))

    event, data, kwargs = sio.emitted[-1]
    assert event == "room:message"
    assert data == {"seq": 1}
    assert kwargs["room"] == chat_room_socket_room(room.id)


def test_members_changed_carries_no_roster(store: ChatRoomStore, sio: FakeSio) -> None:
    """事件只说"变了"，名单让客户端自己拉——少一条广播名单与拉取名单不一致的路径。"""
    room = store.create_room(name="群", created_by="alice")

    asyncio.run(chat_room_socket.broadcast_room_members_changed(room.id))

    event, data, kwargs = sio.emitted[-1]
    assert event == "room:members_changed"
    assert data == {"room_id": room.id}
    assert kwargs["room"] == chat_room_socket_room(room.id)


def test_subscribe_schema_rejects_oversized_room_id() -> None:
    with pytest.raises(Exception):
        ChatRoomSubscribe(room_id="x" * 65)

# -- 移除成员必须同时断开实时通道 -----------------------------------------


def test_removing_a_member_evicts_their_sockets(
    store: ChatRoomStore, sio: FakeSio
) -> None:
    """被移除的人不能继续收房间广播。

    回归：移除只改数据库 + 广播"名单变了"，那个人的 sid 还留在
    ``chat-room:<id>`` 里，后续每条消息照旧推给他——REST 已经拒绝，实时通道还在泄。
    """
    room = store.create_room(name="群", created_by="alice")
    store.add_member(
        room_id=room.id, kind="user", user_id="bob", display_name="李四",
        added_by="alice",
    )
    room_name = chat_room_socket_room(room.id)
    # 两个人都在房间里，且 bob 开着两个标签页。
    sio.sessions["sid_bob_1"] = {"user_id": "bob"}
    sio.sessions["sid_bob_2"] = {"user_id": "bob"}
    sio.rooms[room_name] = {"sid_alice", "sid_bob_1", "sid_bob_2"}

    asyncio.run(chat_room_socket.evict_user_from_room(room.id, "bob"))

    assert sio.rooms[room_name] == {"sid_alice"}, "bob 的每个标签页都要被踢出去"
    evicted = [e for e in sio.emitted if e[0] == "room:evicted"]
    assert len(evicted) == 1
    assert sorted(evicted[0][2]["to"]) == ["sid_bob_1", "sid_bob_2"]


def test_eviction_leaves_other_members_alone(
    store: ChatRoomStore, sio: FakeSio
) -> None:
    """误伤别人比漏踢更糟：他只该踢掉目标用户自己的 sid。"""
    room = store.create_room(name="群", created_by="alice")
    room_name = chat_room_socket_room(room.id)
    sio.sessions["sid_carol"] = {"user_id": "carol"}
    sio.rooms[room_name] = {"sid_alice", "sid_carol"}

    asyncio.run(chat_room_socket.evict_user_from_room(room.id, "mallory"))

    assert sio.rooms[room_name] == {"sid_alice", "sid_carol"}
    assert [e for e in sio.emitted if e[0] == "room:evicted"] == []


def test_eviction_tolerates_a_broken_manager(
    store: ChatRoomStore, sio: FakeSio
) -> None:
    """列参与者失败不能把移除成员本身带崩——踢不掉人也不该让操作整个失败。"""
    room = store.create_room(name="群", created_by="alice")

    def boom(_namespace: str, _room: str):  # noqa: ANN202
        raise RuntimeError("manager unavailable")

    sio.manager.get_participants = boom  # type: ignore[method-assign]

    asyncio.run(chat_room_socket.evict_user_from_room(room.id, "bob"))
