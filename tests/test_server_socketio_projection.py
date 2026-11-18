"""Python registers auxiliary rooms and awaits the Go subscription control."""
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from tests._helpers.socket import BusinessSocketStub

from blade_agent.host.runner_port import RunState
from blade_agent.server import socketio_handlers


@pytest_asyncio.fixture
async def runner_socket(monkeypatch):
    sio = BusinessSocketStub(async_mode="asgi")
    entered = []
    session = SimpleNamespace(user_id="user-1", shared=False)
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: SimpleNamespace(
        get_session=lambda sid: session, get_session_sandbox=lambda sid: None))
    monkeypatch.setattr(socketio_handlers, "ensure_session_user_home", lambda *args: None)
    monkeypatch.setattr(socketio_handlers, "get_runner_adapter", lambda: SimpleNamespace(state=AsyncMock(return_value=RunState("session01"))))
    monkeypatch.setattr(socketio_handlers, "get_session_message_queue", lambda: SimpleNamespace(set_run_starter=lambda handler: None))
    monkeypatch.setattr(socketio_handlers, "_is_session_owned_by_current_service", AsyncMock(return_value=(True, None)))
    sio.get_session = AsyncMock(return_value={"user_id": "user-1"})
    sio.enter_room = AsyncMock(side_effect=lambda sid, room: entered.append((sid, room)))
    sio.leave_room, sio.emit, sio.control = AsyncMock(), AsyncMock(), AsyncMock(return_value=True)
    socketio_handlers.register_handlers(sio)
    yield SimpleNamespace(sio=sio, entered=entered)


@pytest.mark.asyncio
@pytest.mark.parametrize("options,tokens", [({}, True), ({"internal_stream_tokens": False}, False), ({"stream_tokens": False}, True)])
async def test_authorized_subscribe_passes_private_cursor_to_go(runner_socket, options, tokens):
    f = runner_socket
    result = await f.sio.handlers["/"]["session:subscribe"]("owner", {"session_id": "session01", "after_log_seq": 10, **options})
    assert result["ok"]
    assert f.entered == [("owner", "session01")]
    f.sio.control.assert_awaited_once_with("runner_subscribe", "owner", session_id="session01", after_log_seq=10, event_format="raw", resume=False, include_context=True, mode="full", stream_tokens=tokens)


@pytest.mark.asyncio
async def test_projection_subscription_is_rejected(runner_socket):
    f = runner_socket
    result = await f.sio.handlers["/"]["session:subscribe"]("owner", {"session_id": "session01", "event_format": "projection"})
    assert result is None
    f.sio.control.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("batch", [False, True])
async def test_subscription_registers_stream_before_slow_workspace(
    runner_socket, monkeypatch, tmp_path, batch,
):
    import asyncio
    import threading
    from blade_agent.server import workspace_watchers

    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()

    def workspace(_session_id):
        loop.call_soon_threadsafe(started.set)
        assert release.wait(5), "workspace initialization blocked stream subscription"
        return tmp_path

    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: SimpleNamespace(
        get_session=lambda sid: SimpleNamespace(user_id="user-1", shared=False),
        get_session_sandbox=workspace,
    ))
    sio = runner_socket.sio
    event = "session:subscribe_batch" if batch else "session:subscribe"
    item = {"session_id": "session01"}
    payload = {"sessions": [item]} if batch else item
    task = asyncio.create_task(sio.handlers["/"][event]("owner", payload))
    registry = workspace_watchers._active_registry
    try:
        await asyncio.wait_for(started.wait(), 5)
        result = await asyncio.wait_for(asyncio.shield(task), 3)
        entry = result["results"][0] if batch else result
        assert entry["ok"]
        sio.control.assert_awaited_once()
        assert not release.is_set()
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await registry.disconnect("owner")
