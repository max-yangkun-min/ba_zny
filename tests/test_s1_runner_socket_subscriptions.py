"""The actual single/batch Socket.IO boundaries authorize before Go queries."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from tests._helpers.socket import BusinessSocketStub

from blade_agent.host.runner_port import RunState
from blade_agent.server import socketio_handlers as handlers


@pytest.mark.asyncio
@pytest.mark.parametrize("batch", [False, True])
@pytest.mark.parametrize("event_format", [None, "log"])
async def test_runner_subscribe_authorization_cursor_and_state(monkeypatch, batch, event_format):
    sio = BusinessSocketStub(async_mode="asgi")

    control = AsyncMock(return_value=True)
    sio.control = control
    adapter = SimpleNamespace(
        state=AsyncMock(return_value=RunState("session01", "run1", "running", 42)),
        stop=AsyncMock(),
    )
    monkeypatch.setattr(handlers, "get_runner_adapter", lambda: adapter)
    monkeypatch.setattr(
        handlers,
        "_is_session_owned_by_current_service",
        AsyncMock(return_value=(True, None)),
    )
    authorize = AsyncMock(return_value=None)
    monkeypatch.setattr(handlers, "_resolve_session_access_level", authorize)
    monkeypatch.setattr(handlers, "_refresh_session_access_host", AsyncMock())
    monkeypatch.setattr(
        handlers,
        "get_engine",
        lambda: SimpleNamespace(
            get_session=lambda sid: None, get_session_sandbox=lambda sid: None
        ),
    )
    sio.emit = AsyncMock()
    sio.enter_room = AsyncMock()
    sio.leave_room = AsyncMock()
    sio.get_session = AsyncMock(return_value={})
    handlers.register_handlers(sio)
    item = {"session_id": "session01", "after_log_seq": 41}
    if event_format:
        item.update(event_format=event_format, resume=True)
    name = "session:subscribe_batch" if batch else "session:subscribe"
    data = {"sessions": [item]} if batch else item
    await sio.handlers["/"][name]("socket1", data)
    adapter.state.assert_not_awaited()
    control.assert_not_awaited()
    authorize.return_value = "viewer"
    result = await sio.handlers["/"][name]("socket1", data)
    entry = result["results"][0] if batch else result
    assert entry["ok"] and entry["is_running"]
    control.assert_awaited_once_with(
        "runner_subscribe",
        "socket1",
        session_id="session01",
        after_log_seq=41,
        event_format=event_format or "raw",
        resume=bool(event_format),
        include_context=False,
        mode="full",
        stream_tokens=True,
    )
    if batch:
        authorize.return_value = "owner"
        result = await sio.handlers["/"][name](
            "socket1",
            {
                "sessions": [
                    {"session_id": "session01", "after_log_seq": 41, "mode": "status"},
                    {
                        "session_id": "session01",
                        "after_log_seq": 42,
                        "mode": "full",
                        "internal_stream_tokens": False,
                    },
                ]
            },
        )
        assert [
            call.kwargs["mode"] for call in control.await_args_list[-2:]
        ] == ["status", "full"]
        assert [
            call.kwargs["after_log_seq"]
            for call in control.await_args_list[-2:]
        ] == [41, 42]
        assert control.await_args_list[-1].kwargs["stream_tokens"] is False
    await sio.handlers["/"]["session:unsubscribe"](
        "socket1", {"session_id": "session01"}
    )
    assert control.await_args.args == ("runner_unsubscribe", "socket1")
    entered, release = asyncio.Event(), asyncio.Event()

    async def delayed_state(session_id):
        entered.set()
        await release.wait()
        return RunState(session_id, "run1", "running", 42)

    adapter.state.side_effect = delayed_state
    count = len([c for c in control.await_args_list if c.args[0] == "runner_subscribe"])
    pending = asyncio.create_task(sio.handlers["/"][name]("socket1", data))
    await asyncio.wait_for(entered.wait(), 1)
    await sio.handlers["/"]["session:unsubscribe"](
        "socket1", {"session_id": "session01"}
    )
    release.set()
    late = await pending
    late_entry = late["results"][0] if batch else late
    assert not late_entry["ok"]
    assert len([c for c in control.await_args_list if c.args[0] == "runner_subscribe"]) == count
    await sio.handlers["/"]["disconnect"]("socket1")
    adapter.stop.assert_not_awaited()


@pytest.mark.asyncio
async def test_runner_stop_targets_control_without_cancelling_observer(monkeypatch):
    state = RunState("session01", "run-current", "running", 9)
    adapter = SimpleNamespace(state=AsyncMock(return_value=state), stop=AsyncMock(),client=SimpleNamespace(request=AsyncMock(return_value={"status":"stopping"})))
    monkeypatch.setattr(handlers, "get_runner_adapter", lambda: adapter)
    monkeypatch.setattr(
        handlers,
        "get_session_message_queue",
        lambda: SimpleNamespace(pause_if_active=AsyncMock()),
    )
    monkeypatch.setattr(handlers, "request_task_session_stop", lambda sid: None)
    monkeypatch.setattr(handlers, "get_engine", lambda: SimpleNamespace(get_session=lambda _: SimpleNamespace(replay_state={})))
    pending = asyncio.create_task(asyncio.Event().wait())
    monkeypatch.setattr(
        handlers, "get_background_sessions", lambda: {"session01": pending}
    )
    try:
        result = await handlers.stop_session(
            "session01", sio=SimpleNamespace(emit=AsyncMock())
        )
        assert result["status"] == "stopping"
        adapter.client.request.assert_awaited_once_with("stop", {"session_id":"session01"})
        adapter.stop.assert_not_awaited()
        assert not pending.cancelling()
    finally:
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.asyncio
async def test_existing_resolver_observes_share_membership_and_owner_changes(
    monkeypatch,
):
    session = SimpleNamespace(user_id="owner", shared=True)
    member = False
    sio = SimpleNamespace(get_session=AsyncMock(return_value={"user_id": "viewer"}))
    monkeypatch.setattr(
        handlers, "get_engine", lambda: SimpleNamespace(get_session=lambda sid: session)
    )
    monkeypatch.setattr(
        handlers, "_is_session_project_member", lambda sid, user: member
    )
    assert (
        await handlers._resolve_session_access_level(sio, "socket", "session01")
        == "viewer"
    )
    session.shared = False
    assert (
        await handlers._resolve_session_access_level(sio, "socket", "session01") is None
    )
    member = True
    assert (
        await handlers._resolve_session_access_level(sio, "socket", "session01")
        == "viewer"
    )
    member = False
    assert (
        await handlers._resolve_session_access_level(sio, "socket", "session01") is None
    )
    session.user_id = "viewer"
    assert (
        await handlers._resolve_session_access_level(sio, "socket", "session01")
        == "owner"
    )
    session.user_id, session.shared = "owner", True
    assert (
        await handlers._resolve_session_access_level(sio, "socket", "session01")
        == "viewer"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("current_run", ["", "old", "next"])
async def test_sdk_stop_uses_requested_run_without_touching_queue_or_observer(monkeypatch, current_run):
    from blade_agent.host.runner_port import RunTicket

    sio = BusinessSocketStub(async_mode="asgi")
    sio.emit = AsyncMock()
    adapter = SimpleNamespace(
        state=AsyncMock(return_value=RunState("session01", current_run, "running" if current_run else "idle")),
        stop=AsyncMock(),
    )
    pause = AsyncMock()
    board_stop = Mock()
    monkeypatch.setattr(handlers, "get_runner_adapter", lambda: adapter)
    monkeypatch.setattr(handlers, "_is_session_owned_by_current_service", AsyncMock(return_value=(True, None)))
    monkeypatch.setattr(handlers, "_require_session_owner", AsyncMock(return_value=True))
    monkeypatch.setattr(handlers, "get_session_message_queue", lambda: SimpleNamespace(pause_if_active=pause, set_run_starter=Mock()))
    monkeypatch.setattr(handlers, "request_task_session_stop", board_stop)
    observer = asyncio.create_task(asyncio.Event().wait())
    monkeypatch.setattr(handlers, "get_background_sessions", lambda: {"session01": observer})
    handlers.register_handlers(sio)
    try:
        result = await sio.handlers["/"]["chat:stop"]("socket1", {"session_id": "session01", "chat_run_id": "old"})
        assert result == {"status": "stopping", "chat_run_id": "old"}
        adapter.stop.assert_awaited_once_with(RunTicket("session01", "old"))
        adapter.state.assert_not_awaited()
        pause.assert_not_awaited()
        board_stop.assert_not_called()
        assert not observer.cancelling()
        sio.emit.assert_not_awaited()
    finally:
        observer.cancel()
        await asyncio.gather(observer, return_exceptions=True)


@pytest.mark.asyncio
async def test_sdk_targeted_stop_requires_owner(monkeypatch):
    sio = BusinessSocketStub(async_mode="asgi")
    sio.emit = AsyncMock()
    adapter = SimpleNamespace(stop=AsyncMock())
    monkeypatch.setattr(handlers, "get_runner_adapter", lambda: adapter)
    route = AsyncMock(return_value=(True, None))
    monkeypatch.setattr(handlers, "_is_session_owned_by_current_service", route)
    monkeypatch.setattr(handlers, "_require_session_owner", AsyncMock(return_value=False))
    handlers.register_handlers(sio)
    request = {"session_id": "session01", "chat_run_id": "old"}
    reply = await sio.handlers["/"]["chat:stop"]("socket1", request)
    assert reply["status"] == "error"
    adapter.stop.assert_not_awaited()
