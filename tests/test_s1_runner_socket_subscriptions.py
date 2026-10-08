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
async def test_runner_subscribe_authorization_cursor_and_state(monkeypatch, batch):
    sio = BusinessSocketStub(async_mode="asgi")

    class Registry:
        subscribe = AsyncMock()
        disconnect = AsyncMock()
        unsubscribe = AsyncMock()
        close = AsyncMock()

    registry = Registry()
    monkeypatch.setattr(
        handlers, "RunnerLogSubscriptions", lambda *args, **kwargs: registry
    )
    monkeypatch.setattr(handlers, "get_runner_internal_client", lambda: object())
    monkeypatch.setattr(handlers, "get_runner_redis", lambda: object())
    adapter = SimpleNamespace(
        state=AsyncMock(return_value=RunState("session01", "run1", "running", 42)),
        stop=AsyncMock(),
    )
    monkeypatch.setattr(handlers, "get_runner_adapter", lambda: adapter)
    monkeypatch.setattr(
        handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda sid: None),
    )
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
    name = "session:subscribe_batch" if batch else "session:subscribe"
    data = {"sessions": [item]} if batch else item
    await sio.handlers["/"][name]("socket1", data)
    adapter.state.assert_not_awaited()
    registry.subscribe.assert_not_awaited()
    authorize.return_value = "viewer"
    result = await sio.handlers["/"][name]("socket1", data)
    entry = result["results"][0] if batch else result
    assert entry["ok"] and entry["is_running"]
    registry.subscribe.assert_awaited_once_with(
        "socket1",
        "session01",
        after_log_seq=41,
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
            call.kwargs["mode"] for call in registry.subscribe.await_args_list[-2:]
        ] == ["status", "full"]
        assert [
            call.kwargs["after_log_seq"]
            for call in registry.subscribe.await_args_list[-2:]
        ] == [41, 42]
        assert registry.subscribe.await_args_list[-1].kwargs["stream_tokens"] is False
    await sio.handlers["/"]["session:unsubscribe"](
        "socket1", {"session_id": "session01"}
    )
    registry.unsubscribe.assert_awaited_once_with("socket1", "session01")
    entered, release = asyncio.Event(), asyncio.Event()

    async def delayed_state(session_id):
        entered.set()
        await release.wait()
        return RunState(session_id, "run1", "running", 42)

    adapter.state.side_effect = delayed_state
    count = registry.subscribe.await_count
    pending = asyncio.create_task(sio.handlers["/"][name]("socket1", data))
    await asyncio.wait_for(entered.wait(), 1)
    await sio.handlers["/"]["session:unsubscribe"](
        "socket1", {"session_id": "session01"}
    )
    release.set()
    late = await pending
    late_entry = late["results"][0] if batch else late
    assert not late_entry["ok"]
    assert registry.subscribe.await_count == count
    await sio.handlers["/"]["disconnect"]("socket1")
    registry.disconnect.assert_awaited_once_with("socket1")
    await handlers.close_runner_log_subscriptions()
    registry.close.assert_awaited_once()
    adapter.stop.assert_not_awaited()


@pytest.mark.asyncio
async def test_runner_stop_targets_control_without_cancelling_observer(monkeypatch):
    state = RunState("session01", "run-current", "running", 9)
    adapter = SimpleNamespace(state=AsyncMock(return_value=state), stop=AsyncMock())
    monkeypatch.setattr(handlers, "get_runner_adapter", lambda: adapter)
    monkeypatch.setattr(
        handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda sid: None),
    )
    monkeypatch.setattr(
        handlers,
        "get_session_message_queue",
        lambda: SimpleNamespace(pause_if_active=AsyncMock()),
    )
    monkeypatch.setattr(handlers, "request_task_session_stop", lambda sid: None)
    pending = asyncio.create_task(asyncio.Event().wait())
    monkeypatch.setattr(
        handlers, "get_background_sessions", lambda: {"session01": pending}
    )
    try:
        result = await handlers.stop_session(
            "session01", sio=SimpleNamespace(emit=AsyncMock())
        )
        assert result["status"] == "stopping"
        adapter.stop.assert_awaited_once_with(state.ticket)
        assert not pending.cancelling()
    finally:
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("runtime_type", "running"),
    [("runner", False), ("runner", True), ("native", False)],
    ids=["runner-idle", "runner-running", "native"],
)
async def test_queued_send_stop_clears_context_without_runner_terminal(
    monkeypatch, runtime_type, running
):
    state = RunState(
        "session01", "run-current" if running else "", "running" if running else "idle", 9
    )
    adapter = SimpleNamespace(state=AsyncMock(return_value=state), stop=AsyncMock())
    monkeypatch.setattr(handlers, "get_runner_adapter", lambda: adapter)
    monkeypatch.setattr(
        handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(
            get=lambda sid: SimpleNamespace(runtime_type=runtime_type)
        ),
    )
    monkeypatch.setattr(
        handlers,
        "get_session_message_queue",
        lambda: SimpleNamespace(pause_if_active=AsyncMock()),
    )
    monkeypatch.setattr(handlers, "get_background_sessions", lambda: {})
    monkeypatch.setattr(handlers, "request_task_session_stop", Mock())
    write_context, update_status, remember_terminal = Mock(), Mock(), Mock()
    rebuild = AsyncMock()
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(
            write_channel_context=write_context,
            index=SimpleNamespace(update_status=update_status),
        ),
        get_session=lambda sid: SimpleNamespace(shared=False),
    )
    monkeypatch.setattr(handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(handlers, "remember_raw_terminal_event", remember_terminal)
    monkeypatch.setattr(handlers, "schedule_search_index_rebuild_async", rebuild)
    queued = asyncio.create_task(asyncio.Event().wait())
    monkeypatch.setattr(handlers, "_queued_chat_send_tasks", {"session01": {queued}})
    monkeypatch.setattr(handlers, "_verified_queued_chat_send_tasks", {queued})
    monkeypatch.setattr(
        handlers,
        "_pending_chat_send_ownership",
        {queued: ("socket", None, "request-cancelled")},
    )
    sio = SimpleNamespace(emit=AsyncMock())
    try:
        result = await handlers.stop_session("session01", sio=sio)
        assert queued.cancelling()
        write_context.assert_called_once_with("session01", "request-cancelled", None)
        if runtime_type == "native":
            assert result["status"] == "interrupted"
            update_status.assert_called_once()
            remember_terminal.assert_called_once()
            rebuild.assert_awaited_once_with("session01")
            assert all(call.args[0] == "chat:end" for call in sio.emit.await_args_list)
            assert sio.emit.await_count == 2
            adapter.state.assert_not_awaited()
        else:
            update_status.assert_not_called()
            remember_terminal.assert_not_called()
            rebuild.assert_not_awaited()
            sio.emit.assert_not_awaited()
            if running:
                assert result["status"] == "stopping"
                adapter.stop.assert_awaited_once_with(state.ticket)
            else:
                assert result["status"] == "idle"
                assert result["queued_cancelled"] is True
                adapter.stop.assert_not_awaited()
    finally:
        queued.cancel()
        await asyncio.gather(queued, return_exceptions=True)


@pytest.mark.asyncio
async def test_native_subscription_keeps_bridge_without_runner(monkeypatch):
    sio = BusinessSocketStub(async_mode="asgi")
    monkeypatch.setattr(
        handlers,
        "_is_session_owned_by_current_service",
        AsyncMock(return_value=(True, None)),
    )
    monkeypatch.setattr(
        handlers, "_resolve_session_access_level", AsyncMock(return_value="owner")
    )
    monkeypatch.setattr(handlers, "_refresh_session_access_host", AsyncMock())
    monkeypatch.setattr(
        handlers,
        "get_engine",
        lambda: SimpleNamespace(
            get_session=lambda sid: None, get_session_sandbox=lambda sid: None
        ),
    )
    monkeypatch.setattr(
        handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda sid: SimpleNamespace(runtime_type="native")),
    )
    task = asyncio.create_task(asyncio.Event().wait())
    monkeypatch.setattr(
        handlers, "get_background_sessions", lambda: {"session01": task}
    )
    bridge = SimpleNamespace(replay_and_subscribe=AsyncMock(return_value=True))
    monkeypatch.setitem(handlers._active_socket_bridges, "session01", bridge)
    adapter = SimpleNamespace(state=AsyncMock())
    monkeypatch.setattr(handlers, "get_runner_adapter", lambda: adapter)
    sio.enter_room = AsyncMock()
    sio.leave_room = AsyncMock()
    handlers.register_handlers(sio)
    try:
        result = await sio.handlers["/"]["session:subscribe"](
            "socket", {"session_id": "session01"}
        )
        assert result["is_running"]
        bridge.replay_and_subscribe.assert_awaited_once_with(
            "socket", "session01", stream_tokens=True
        )
        adapter.state.assert_not_awaited()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_native_stop_keeps_daemon_control_without_removed_engine_stop(
    monkeypatch,
):
    native = SimpleNamespace(
        runtime_type="native", daemon_id="daemon1", runtime_generation=7
    )
    monkeypatch.setattr(
        handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda sid: native),
    )
    monkeypatch.setattr(
        handlers,
        "get_session_message_queue",
        lambda: SimpleNamespace(pause_if_active=AsyncMock()),
    )
    monkeypatch.setattr(handlers, "request_task_session_stop", lambda sid: None)
    monkeypatch.setattr(handlers, "get_engine", lambda: SimpleNamespace())
    daemon = SimpleNamespace(send_request=AsyncMock())
    monkeypatch.setattr(handlers, "get_daemon_registry", lambda: daemon)
    monkeypatch.delitem(handlers._active_socket_bridges, "session01", raising=False)
    pending = asyncio.create_task(asyncio.Event().wait())
    monkeypatch.setattr(
        handlers, "get_background_sessions", lambda: {"session01": pending}
    )
    try:
        result = await handlers.stop_session(
            "session01", sio=SimpleNamespace(emit=AsyncMock())
        )
        assert result["status"] == "stopping"
        daemon.send_request.assert_awaited_once_with(
            "daemon1",
            "native_cancel",
            {
                "session_id": "session01",
                "runtime_session_id": "session01",
                "runtime_generation": 7,
            },
            timeout=2,
        )
        assert pending.cancelling()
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
    monkeypatch.setattr(handlers, "_is_native_session", AsyncMock(return_value=False))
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
async def test_sdk_targeted_stop_requires_owner_and_preserves_proxy_send(monkeypatch):
    sio = BusinessSocketStub(async_mode="asgi")
    sio.emit = AsyncMock()
    adapter = SimpleNamespace(stop=AsyncMock())
    monkeypatch.setattr(handlers, "get_runner_adapter", lambda: adapter)
    route = AsyncMock(return_value=(True, None))
    monkeypatch.setattr(handlers, "_is_session_owned_by_current_service", route)
    monkeypatch.setattr(handlers, "_require_session_owner", AsyncMock(return_value=False))
    cancel_sends = AsyncMock()
    monkeypatch.setattr(handlers, "_cancel_pending_proxied_chat_sends", cancel_sends)
    proxy = SimpleNamespace(chat_stop=AsyncMock(return_value={"status": "stopping"}))
    monkeypatch.setattr(handlers, "_socket_session_route_proxy", proxy)
    handlers.register_handlers(sio)
    request = {"session_id": "session01", "chat_run_id": "old"}
    reply = await sio.handlers["/"]["chat:stop"]("socket1", request)
    assert reply["status"] == "error"
    adapter.stop.assert_not_awaited()
    route.return_value = (False, "http://owner")
    await sio.handlers["/"]["chat:stop"]("socket1", request)
    assert proxy.chat_stop.await_args.kwargs["payload"] == request
    cancel_sends.assert_not_awaited()


@pytest.mark.asyncio
async def test_native_targeted_stop_cannot_cancel_replacement(monkeypatch):
    sio = BusinessSocketStub(async_mode="asgi")
    sio.emit = AsyncMock()
    monkeypatch.setattr(handlers, "_is_session_owned_by_current_service", AsyncMock(return_value=(True, None)))
    monkeypatch.setattr(handlers, "_require_session_owner", AsyncMock(return_value=True))
    monkeypatch.setattr(handlers, "_is_native_session", AsyncMock(return_value=True))
    monkeypatch.setattr(handlers, "active_chat_run_id", lambda sid: "next")
    stop = AsyncMock()
    monkeypatch.setattr(handlers, "stop_session", stop)
    handlers.register_handlers(sio)
    reply = await sio.handlers["/"]["chat:stop"]("socket1", {"session_id": "session01", "chat_run_id": "old"})
    assert reply == {"status": "idle"}
    stop.assert_not_awaited()


@pytest.mark.asyncio
async def test_native_targeted_stop_serializes_with_replacement_admission(monkeypatch):
    from blade_agent.server.socketio_chat_handlers import _chat_send_lock

    sio = BusinessSocketStub(async_mode="asgi")
    sio.emit = AsyncMock()
    monkeypatch.setattr(handlers, "_is_session_owned_by_current_service", AsyncMock(return_value=(True, None)))
    monkeypatch.setattr(handlers, "_require_session_owner", AsyncMock(return_value=True))
    monkeypatch.setattr(handlers, "_is_native_session", AsyncMock(return_value=True))
    current = "old"
    monkeypatch.setattr(handlers, "active_chat_run_id", lambda sid: current)
    native = SimpleNamespace(runtime_type="native", daemon_id="daemon", runtime_generation=1)
    monkeypatch.setattr(handlers, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda sid: native))
    queue = SimpleNamespace(pause_if_active=AsyncMock(), set_run_starter=Mock())
    monkeypatch.setattr(handlers, "get_session_message_queue", lambda: queue)
    monkeypatch.setattr(handlers, "request_task_session_stop", Mock())
    monkeypatch.setattr(handlers, "get_engine", lambda: SimpleNamespace())
    monkeypatch.delitem(handlers._active_socket_bridges, "session01", raising=False)
    entered, release, cleanup, admitted = (asyncio.Event() for _ in range(4))
    async def daemon_stop(*args, **kwargs):
        entered.set()
        await release.wait()
        return {}
    monkeypatch.setattr(handlers, "get_daemon_registry", lambda: SimpleNamespace(send_request=daemon_stop))
    async def native_run():
        try:
            await asyncio.Event().wait()
        finally:
            # Queue dispatch during cleanup uses the same admission lock.
            async with _chat_send_lock("session01"):
                cleanup.set()
    task = asyncio.create_task(native_run())
    await asyncio.sleep(0)
    monkeypatch.setattr(handlers, "get_background_sessions", lambda: {"session01": task})
    handlers.register_handlers(sio)
    stop = asyncio.create_task(sio.handlers["/"]["chat:stop"]("socket1", {"session_id": "session01", "chat_run_id": "old"}))
    await entered.wait()
    async def replacement():
        nonlocal current
        async with _chat_send_lock("session01"):
            current = "next"
            admitted.set()
    next_chat = asyncio.create_task(replacement())
    await asyncio.sleep(0)
    assert not admitted.is_set()
    release.set()
    assert (await asyncio.wait_for(stop, 1))["status"] == "stopping"
    await asyncio.wait_for(asyncio.gather(next_chat, cleanup.wait()), 1)
    await asyncio.gather(task, return_exceptions=True)
    # Repeating an old timeout after replacement cannot invoke native_cancel.
    reply = await sio.handlers["/"]["chat:stop"]("socket1", {"session_id": "session01", "chat_run_id": "old"})
    assert reply == {"status": "idle"}
    assert queue.pause_if_active.await_count == 1
