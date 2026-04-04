from __future__ import annotations

from types import SimpleNamespace

import pytest
import socketio

from blade_agent.server import socketio_handlers


class _FakeEngine:
    def __init__(self, *, mode: str = "planning") -> None:
        self._mode = mode
        self.chat_calls: list[dict[str, object]] = []
        self.enter_planning_calls: list[str] = []
        self.exit_planning_calls: list[str] = []
        self.call_order: list[str] = []
        self._session = SimpleNamespace(
            user_id="user-1",
            status=SimpleNamespace(value="waiting_for_input"),
            intent="intent",
        )

    def get_session(self, session_id: str) -> SimpleNamespace | None:
        if session_id != "session01":
            return None
        return self._session

    def get_mode(self, session_id: str) -> str:
        assert session_id == "session01"
        return self._mode

    def display_name_for_tool(self, runtime_name: str) -> str:
        return runtime_name

    def enter_planning_mode(self, session_id: str, event_handler=None) -> None:
        del event_handler
        self.enter_planning_calls.append(session_id)
        self.call_order.append("enter")

    async def exit_planning_mode(self, session_id: str, event_handler=None) -> None:
        del event_handler
        self.exit_planning_calls.append(session_id)
        self.call_order.append("exit")

    async def chat(
        self,
        session_id: str,
        message: object,
        *,
        askuser_answer: dict[str, object] | None = None,
        event_handler=None,
    ) -> None:
        del event_handler
        self.call_order.append("chat")
        self.chat_calls.append(
            {
                "session_id": session_id,
                "message": message,
                "askuser_answer": askuser_answer,
            }
        )

    def take_pending_session_title(self, session_id: str) -> None:
        del session_id
        return None

    def take_pending_memory_extraction(self, session_id: str) -> None:
        del session_id
        return None

    async def finalize_pending_session_title(self, session_id: str, pending) -> None:
        del session_id, pending

    async def finalize_pending_memory_extraction(self, session_id: str, pending) -> None:
        del session_id, pending


@pytest.mark.asyncio
async def test_chat_send_allows_executing_resume_with_askuser_answer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine(mode="planning")
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "继续执行",
            "mode": "executing",
            "askuser_answer": {"tool_call_id": "exit-1", "answer": "execute"},
        },
    )

    task = background_sessions["session01"]
    await task

    assert engine.chat_calls == [
        {
            "session_id": "session01",
            "message": "继续执行",
            "askuser_answer": {"tool_call_id": "exit-1", "answer": "execute"},
        }
    ]
    assert engine.exit_planning_calls == ["session01"]
    assert engine.call_order[:2] == ["exit", "chat"]
    assert not any(event == "system:error" for event, _ in emitted)


@pytest.mark.asyncio
async def test_chat_send_exits_planning_before_plain_executing_switch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)

    engine = _FakeEngine(mode="planning")
    background_sessions: dict[str, object] = {}
    emitted: list[tuple[str, dict[str, object]]] = []

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers,
        "get_background_sessions",
        lambda: background_sessions,
    )

    async def fake_get_session(sid: str) -> dict[str, str]:
        assert sid == "sid-1"
        return {"user_id": "user-1"}

    async def fake_emit(
        event: str,
        data: dict[str, object],
        to: str | None = None,
        room: str | None = None,
    ) -> None:
        del to, room
        emitted.append((event, data))

    sio.get_session = fake_get_session  # type: ignore[method-assign]
    sio.emit = fake_emit  # type: ignore[method-assign]

    await sio.handlers["/"]["chat:send"](
        "sid-1",
        {
            "session_id": "session01",
            "message": "直接开始执行",
            "mode": "executing",
        },
    )

    task = background_sessions["session01"]
    await task

    assert engine.chat_calls == [
        {
            "session_id": "session01",
            "message": "直接开始执行",
            "askuser_answer": None,
        }
    ]
    assert engine.exit_planning_calls == ["session01"]
    assert engine.call_order[:2] == ["exit", "chat"]
    assert not any(event == "system:error" for event, _ in emitted)
