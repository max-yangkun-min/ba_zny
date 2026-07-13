"""projection 订阅协商与断线重放的 socket 处理器测试。

从 test_server_socketio_handlers.py 拆出，专测 2026-07 流式协议兼容改动
（event_format=raw|projection 订阅协商、after_sequence 增量重放）。拆分同时
让 test_server_socketio_handlers.py 回到 1500 行 pre-commit 上限以内。

复用原测试模块的 _FakeEngine（tests 目录已在 conftest 的 sys.path 中）。
"""

from __future__ import annotations

import pytest
import socketio

from blade_agent.server import socketio_handlers
from blade_agent.server.bridge import projection_room

from test_server_socketio_handlers import _FakeEngine

@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("event_format", "expected_projection_join"),
    [(None, True), ("projection", True), ("raw", False)],
)
async def test_owner_subscribe_negotiates_event_room(
    monkeypatch: pytest.MonkeyPatch,
    event_format: str | None,
    expected_projection_join: bool,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine()
    entered_rooms: list[tuple[str, str]] = []
    left_rooms: list[tuple[str, str]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: {})

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_enter_room(sid: str, room: str) -> None:
        entered_rooms.append((sid, room))

    async def fake_leave_room(sid: str, room: str) -> None:
        left_rooms.append((sid, room))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.enter_room = fake_enter_room  # type: ignore[method-assign]
    sio.leave_room = fake_leave_room  # type: ignore[method-assign]

    payload = {"session_id": "session01"}
    if event_format is not None:
        payload["event_format"] = event_format
    result = await sio.handlers["/"]["session:subscribe"]("sid-owner", payload)

    assert result is not None and result["ok"] is True
    assert ("sid-owner", "session01") in entered_rooms
    projection_membership = ("sid-owner", projection_room("session01"))
    assert (projection_membership in entered_rooms) is expected_projection_join
    assert (projection_membership in left_rooms) is not expected_projection_join


@pytest.mark.asyncio
async def test_projection_subscribe_replays_events_after_sequence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine()
    emitted: list[tuple[str, dict[str, object], str | None]] = []

    class ReplayBridge:
        def enable_projection_stream(self) -> None:
            return None

        def get_projection_event_buffer(
            self, after_sequence: int
        ) -> list[tuple[str, dict[str, object]]]:
            assert after_sequence == 1
            return [
                (
                    "turn:patch",
                    {
                        "session_id": "session01",
                        "turn_id": "turn-1",
                        "sequence": 1,
                        "stream_sequence": 2,
                        "patch_type": "append_blocks",
                        "data": {},
                    },
                )
            ]

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: {})
    monkeypatch.setitem(socketio_handlers._active_socket_bridges, "session01", ReplayBridge())

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_room(_sid: str, _room: str) -> None:
        return None

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del room
        emitted.append((event, data, to))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.enter_room = fake_room  # type: ignore[method-assign]
    sio.leave_room = fake_room  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["session:subscribe"](
        "sid-owner",
        {
            "session_id": "session01",
            "event_format": "projection",
            "after_sequence": 1,
        },
    )

    assert emitted == [
        (
            "turn:patch",
            {
                "session_id": "session01",
                "turn_id": "turn-1",
                "sequence": 1,
                "stream_sequence": 2,
                "patch_type": "append_blocks",
                "data": {},
            },
            "sid-owner",
        )
    ]
