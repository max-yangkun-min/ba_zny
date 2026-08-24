"""Socket subscriptions expose raw events only."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
import socketio

from blade_agent.server import socketio_handlers
from blade_agent.server.bridge import token_room
from test_server_socketio_handlers import _FakeEngine


@pytest.mark.asyncio
async def test_owner_subscribe_defaults_to_raw_room(monkeypatch: pytest.MonkeyPatch) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine()
    entered_rooms: list[tuple[str, str]] = []
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: {})
    monkeypatch.setattr(
        socketio_handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda _session_id: None),
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_enter_room(sid: str, room: str) -> None:
        entered_rooms.append((sid, room))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.enter_room = fake_enter_room  # type: ignore[method-assign]
    result = await sio.handlers["/"]["session:subscribe"](
        "sid-owner", {"session_id": "session01"}
    )

    assert result is not None and result["ok"] is True
    assert entered_rooms == [
        ("sid-owner", "session01"),
        ("sid-owner", token_room("session01")),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("option", "expected_entered", "expected_left"),
    [
        (
            {"internal_stream_tokens": False},
            [("sid-owner", "session01")],
            [("sid-owner", token_room("session01"))],
        ),
        (
            {"stream_tokens": False},
            [
                ("sid-owner", "session01"),
                ("sid-owner", token_room("session01")),
            ],
            [],
        ),
    ],
    ids=["internal-lite", "legacy-public-falls-back-to-normal"],
)
async def test_only_internal_web_can_disable_token_overlay(
    monkeypatch: pytest.MonkeyPatch,
    option: dict[str, bool],
    expected_entered: list[tuple[str, str]],
    expected_left: list[tuple[str, str]],
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine()
    entered_rooms: list[tuple[str, str]] = []
    left_rooms: list[tuple[str, str]] = []
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: {})
    monkeypatch.setattr(
        socketio_handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda _session_id: None),
    )

    async def fake_get_session(_sid: str) -> dict[str, str]:
        return {"user_id": "user-1"}

    async def fake_enter_room(sid: str, room: str) -> None:
        entered_rooms.append((sid, room))

    async def fake_leave_room(sid: str, room: str) -> None:
        left_rooms.append((sid, room))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.enter_room = fake_enter_room  # type: ignore[method-assign]
    sio.leave_room = fake_leave_room  # type: ignore[method-assign]

    result = await sio.handlers["/"]["session:subscribe"](
        "sid-owner",
        {"session_id": "session01", **option},
    )

    assert result is not None and result["ok"] is True
    assert entered_rooms == expected_entered
    assert left_rooms == expected_left


@pytest.mark.asyncio
async def test_projection_subscription_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    monkeypatch.setattr(socketio_handlers, "get_engine", _FakeEngine)
    result = await sio.handlers["/"]["session:subscribe"](
        "sid-owner", {"session_id": "session01", "event_format": "projection"}
    )
    assert result is None


@pytest.mark.asyncio
async def test_raw_reconnect_replays_terminal_chat_end(monkeypatch: pytest.MonkeyPatch) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    engine = _FakeEngine()
    emitted: list[tuple[str, dict[str, object], str | None]] = []
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: {})
    monkeypatch.setattr(
        socketio_handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda _session_id: None),
    )
    monkeypatch.setitem(
        socketio_handlers._recent_raw_terminal_events,
        "session01",
        {"session_id": "session01", "status": "completed"},
    )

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
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["session:subscribe"](
        "sid-owner",
        {
            "session_id": "session01",
            "event_format": "raw",
            "after_sequence": 0,
            "resume": True,
        },
    )

    assert emitted == [
        ("chat:end", {"session_id": "session01", "status": "completed"}, "sid-owner")
    ]
