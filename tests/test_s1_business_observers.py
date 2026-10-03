"""Ordinary business entries observe Go runs without owning their lifetime."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException

from blade_agent.core.events import Event
from blade_agent.host.runner_port import RunResult, RunState
from blade_agent.server import chat_room_agents, deps, gis_analysis
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import _agent_board_bootstrap as board
from blade_agent.server.routes import _agent_board_notify as notify
from blade_agent.server.routes import _topic_task_bootstrap as topic
from blade_agent.server.routes import extension_chat, sessions


def result(status: str = "completed", *, error: str | None = None) -> RunResult:
    return RunResult(status=status, finish_reason="stop", error=error)


def make_engine() -> SimpleNamespace:
    session = SimpleNamespace(
        id="s", user_id="u", model=None, shared=False,
        session_env={"BLADE_SESSION_SOURCE": "browser_extension"},
        is_headless=False,
    )
    return SimpleNamespace(
        get_session=Mock(return_value=session),
        get_session_sandbox=Mock(return_value=Path("/unused")),
        session_manager=SimpleNamespace(index=SimpleNamespace(
            get=Mock(return_value=session), update_status=Mock(),
        )),
        runner=SimpleNamespace(
            state=AsyncMock(return_value=RunState("s")), stop=AsyncMock(),
        ),
        chat=AsyncMock(return_value=result()),
        stop=Mock(side_effect=AssertionError("observer must not stop a run")),
        take_pending_session_title=Mock(side_effect=AssertionError("R4 owns titles")),
        take_pending_memory_extraction=Mock(side_effect=AssertionError("R4 owns memory")),
        release_session_runtime_after_chat=AsyncMock(),
        delete_session_async=AsyncMock(),
    )


@pytest.fixture
def extension(monkeypatch):
    engine, background = make_engine(), {}
    sio = SimpleNamespace(emit=AsyncMock())
    queue = SimpleNamespace(resume=AsyncMock(), on_run_finished=AsyncMock(), pause_if_active=AsyncMock())
    monkeypatch.setattr(extension_chat, "authenticate_request", AsyncMock(return_value=SimpleNamespace(user_id="u", token="bearer")))
    monkeypatch.setattr(extension_chat, "get_engine", lambda: engine)
    monkeypatch.setattr(extension_chat, "get_background_sessions", lambda: background)
    monkeypatch.setattr(extension_chat, "get_socketio_server", lambda: sio)
    monkeypatch.setattr(extension_chat, "get_registry_pat_for_user_async", AsyncMock(return_value="pat"))
    monkeypatch.setattr(extension_chat, "get_session_message_queue", lambda: queue)
    return engine, background, sio, queue


async def extension_send(background, **body):
    response = await extension_chat.send_extension_chat(
        "s", extension_chat.ExtensionChatSendRequest(**body), SimpleNamespace(),
    )
    pending = background.get("s")
    if pending is not None:
        await pending
    return response


@pytest.mark.asyncio
async def test_extension_observes_result_and_preserves_context(extension):
    engine, background, sio, queue = extension
    response = await extension_send(background, message="hello", browser_safety_context="page")
    assert json.loads(response.body)["status"] == "queued"
    kwargs = engine.chat.await_args.kwargs
    assert kwargs["app_runtime_note"] == "page"
    assert kwargs["display_message"] == "hello"
    assert kwargs["registry_token"] == "pat"
    assert "event_handler" not in kwargs
    queue.on_run_finished.assert_awaited_once_with("s", run_id=kwargs["run_id"], status="completed")
    assert not sio.emit.await_args_list
    assert not background


@pytest.mark.asyncio
async def test_extension_browser_resume_and_answer_keep_distinct_context(extension):
    engine, background, _, queue = extension
    await extension_send(background, message=None, resume_browser=True, browser_safety_context="page")
    queue.resume.assert_awaited_once_with("s", dispatch=False)
    assert engine.chat.await_args.args == ("s", None)
    answer = {"tool_call_id": "call", "custom": {"0": "yes"}}
    await extension_send(background, message="", askuser_answer=answer, browser_safety_context="not fresh")
    assert engine.chat.await_args.kwargs["askuser_answer"] == answer
    assert engine.chat.await_args.kwargs["app_runtime_note"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("cancelled", [False, True])
async def test_extension_observer_failure_never_fakes_terminal(extension, cancelled):
    engine, background, sio, queue = extension
    engine.chat.side_effect = asyncio.CancelledError() if cancelled else OSError("reader lost")
    if cancelled:
        with pytest.raises(asyncio.CancelledError):
            await extension_send(background, message="hello")
    else:
        await extension_send(background, message="hello")
    engine.stop.assert_not_called()
    engine.runner.stop.assert_not_awaited()
    engine.release_session_runtime_after_chat.assert_not_awaited()
    queue.on_run_finished.assert_not_awaited()
    assert all(call.args[0] != "chat:end" for call in sio.emit.await_args_list)
    assert not background


@pytest.mark.asyncio
async def test_extension_busy_uses_runner_and_stop_targets_ticket(extension):
    engine, background, _, queue = extension
    engine.runner.state.return_value = RunState("s", "active-run", "running")
    with pytest.raises(HTTPException) as rejected:
        await extension_send(background, message="hello")
    assert rejected.value.status_code == 409
    observer = asyncio.create_task(asyncio.Event().wait())
    background["s"] = observer
    try:
        response = await extension_chat.stop_extension_chat("s", SimpleNamespace())
        assert json.loads(response.body)["stopped"]
        engine.runner.stop.assert_awaited_once_with(engine.runner.state.return_value.ticket)
        engine.stop.assert_not_called()
        assert not observer.cancelling()
        queue.pause_if_active.assert_awaited_once()
    finally:
        observer.cancel()
        with pytest.raises(asyncio.CancelledError):
            await observer


@pytest.fixture
def topic_setup(monkeypatch):
    engine, background = make_engine(), {}
    task = {"id": "task", "group_id": "group", "number": 1, "title": "Read report", "description": "Find facts"}
    store = SimpleNamespace(set_started_session=Mock())
    auth = AuthenticatedUser(user_id="u", username="u", avatar_url=None)
    create = AsyncMock(return_value={"session_id": "s"})
    monkeypatch.setattr(topic, "get_engine", lambda: engine)
    monkeypatch.setattr(topic, "get_background_sessions", lambda: background)
    monkeypatch.setattr(sessions, "create_session", create)
    monkeypatch.setattr(sessions, "_registry_token", AsyncMock(return_value=None))
    return engine, background, task, store, auth, create


@pytest.mark.asyncio
async def test_topic_waits_real_start_without_socket_forwarding(topic_setup):
    engine, background, task, store, auth, create = topic_setup
    called, allow_start, finish = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def chat(sid, message, **kwargs):
        assert message == "任务 #1：Read report\n\nFind facts"
        bridge = kwargs["event_handler"]
        bridge.on_event(Event(type="chat:start", session_id="other"))
        called.set()
        await allow_start.wait()
        bridge.on_event(Event(type="chat:start", session_id=sid, payload={"run_id": "real"}))
        await finish.wait()
        return result()

    engine.chat.side_effect = chat
    request = asyncio.create_task(topic.start_topic_task(task, auth, store))
    await called.wait()
    assert not request.done()
    assert create.await_args.args[0].runtime_type == "sandbox"
    allow_start.set()
    assert await asyncio.wait_for(request, 1) == "s"
    observer = background["s"]
    finish.set()
    await observer
    engine.delete_session_async.assert_not_awaited()
    engine.take_pending_session_title.assert_not_called()
    store.set_started_session.assert_called_once_with("group", "task", "u", "s")
    assert not background


@pytest.mark.asyncio
async def test_topic_http_cancel_does_not_cancel_or_delete_run(topic_setup):
    engine, background, task, store, auth, _ = topic_setup
    called, finish = asyncio.Event(), asyncio.Event()

    async def chat(sid, message, **kwargs):
        called.set()
        await finish.wait()
        kwargs["event_handler"].on_event(Event(type="chat:start", session_id=sid))
        return result()

    engine.chat.side_effect = chat
    request = asyncio.create_task(topic.start_topic_task(task, auth, store))
    await called.wait()
    observer = background["s"]
    request.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request
    assert not observer.cancelling()
    engine.delete_session_async.assert_not_awaited()
    finish.set()
    await observer
    engine.stop.assert_not_called()
    engine.delete_session_async.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["submit", "terminal"])
async def test_topic_failed_admission_cleans_session(topic_setup, failure):
    engine, background, task, store, auth, _ = topic_setup
    if failure == "submit":
        engine.chat.side_effect = ValueError("submit failed")
        error = ValueError
    else:
        engine.chat.return_value = result("failed", error="start failed")
        error = RuntimeError
    with pytest.raises(error, match="failed"):
        await topic.start_topic_task(task, auth, store)
    engine.delete_session_async.assert_awaited_once_with("s")
    engine.runner.stop.assert_not_awaited()
    assert not background


@pytest.mark.asyncio
async def test_topic_shutdown_cancel_keeps_unconfirmed_run(topic_setup):
    engine, background, task, store, auth, _ = topic_setup
    called = asyncio.Event()

    async def chat(*args, **kwargs):
        called.set()
        await asyncio.Event().wait()

    engine.chat.side_effect = chat
    request = asyncio.create_task(topic.start_topic_task(task, auth, store))
    await called.wait()
    observer = background["s"]
    observer.cancel()
    with pytest.raises(asyncio.CancelledError):
        await observer
    with pytest.raises(asyncio.CancelledError):
        await request
    engine.delete_session_async.assert_not_awaited()
    engine.session_manager.index.update_status.assert_not_called()
    engine.runner.stop.assert_not_awaited()
    assert not background


@pytest.mark.asyncio
@pytest.mark.parametrize("busy", [False, True])
async def test_room_preserves_text_delivery_and_context(monkeypatch, busy):
    engine = make_engine()
    engine.runner.state.return_value = RunState("s", "r", "running" if busy else "completed")
    pending = AsyncMock()
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    monkeypatch.setattr(deps, "append_pending_user_message", pending)
    monkeypatch.setattr(chat_room_agents, "_announce_members", AsyncMock())
    member = SimpleNamespace(id="m", session_id="s", display_name="helper")
    store = SimpleNamespace(list_members=Mock(return_value=[member]), set_builtin_ingested_seq=Mock())
    views = [{"seq": 7, "author": {"display_name": "Alice"}, "text": "check this"}]
    await chat_room_agents._engage(store, "room", member, views)
    store.set_builtin_ingested_seq.assert_called_once_with("m", 7)
    if busy:
        pending.assert_awaited_once_with("s", chat_room_agents._room_message(member, views))
        engine.chat.assert_not_awaited()
    else:
        assert engine.chat.await_args.args == ("s", chat_room_agents._room_message(member, views))
        assert engine.chat.await_args.kwargs["room_note"]
        assert type(engine.chat.await_args.kwargs["event_handler"]).__name__ == "RoomStartObserver"
        engine.take_pending_session_title.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("busy", [False, True])
async def test_notify_preserves_busy_append_without_bridge(monkeypatch, busy):
    engine = make_engine()
    engine.runner.state.return_value = RunState("s", "r", "running" if busy else "completed")
    project = SimpleNamespace(id=1)
    store = SimpleNamespace(get=Mock(return_value=project), is_member=Mock(return_value=True))
    pending = AsyncMock()
    monkeypatch.setattr(notify, "get_engine", lambda: engine)
    monkeypatch.setattr(notify, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(notify, "append_pending_user_message", pending)
    monkeypatch.setattr(notify, "task_runtime_summary", lambda task: {})
    monkeypatch.setattr(notify, "build_task_notification_message", lambda *args, **kwargs: "original notice")
    monkeypatch.setattr(notify, "_task_was_stopped", lambda task: False)
    task = SimpleNamespace(project_id=1, origin_session_id="s", session_id=None)
    await notify.notify_origin_session(task, None)
    if busy:
        pending.assert_awaited_once_with("s", "original notice")
        engine.chat.assert_not_awaited()
    else:
        engine.chat.assert_awaited_once_with("s", "original notice", start_reason="background")
        engine.take_pending_memory_extraction.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancelled", [False, True])
async def test_gis_observer_has_no_terminal_or_finalization_side_effects(monkeypatch, cancelled):
    engine, background = make_engine(), {}
    sio = SimpleNamespace(emit=AsyncMock(), get_session=AsyncMock(return_value={"registry_token": "pat"}))
    monkeypatch.setattr(gis_analysis, "get_engine", lambda: engine)
    monkeypatch.setattr(gis_analysis, "get_background_sessions", lambda: background)
    if cancelled:
        engine.chat.side_effect = asyncio.CancelledError()
    observer = asyncio.create_task(gis_analysis.run_gis_analysis_chat_background(
        sio, "socket", "s", "original GIS", AsyncMock(return_value=False),
    ))
    background["s"] = observer
    if cancelled:
        with pytest.raises(asyncio.CancelledError):
            await observer
        engine.release_session_runtime_after_chat.assert_not_awaited()
    else:
        await observer
    assert "event_handler" not in engine.chat.await_args.kwargs
    engine.take_pending_session_title.assert_not_called()
    engine.stop.assert_not_called()
    engine.session_manager.index.update_status.assert_not_called()
    assert not sio.emit.await_args_list
    assert not background


@pytest.mark.asyncio
async def test_board_bootstrap_cancel_does_not_invent_terminal(monkeypatch):
    engine, background = make_engine(), {}
    engine.create_session = Mock(return_value="s")
    engine.session_manager.clear_standalone_workspace_path = Mock()
    called = asyncio.Event()

    async def chat(*args, **kwargs):
        assert kwargs.get("event_handler") is None
        called.set()
        await asyncio.Event().wait()

    engine.chat.side_effect = chat
    sio = SimpleNamespace(emit=AsyncMock())
    monkeypatch.setattr(board, "get_engine", lambda: engine)
    monkeypatch.setattr(board, "get_background_sessions", lambda: background)
    monkeypatch.setattr(board, "get_agent_board_store", lambda: SimpleNamespace(add_session=Mock()))
    monkeypatch.setattr(board, "get_socketio_server", lambda: sio)
    monkeypatch.setattr(board, "broadcast_session_created", AsyncMock())
    monkeypatch.setattr(board, "build_project_initial_message", lambda *args, **kwargs: "start")
    await board.start_project_bootstrap(
        SimpleNamespace(id=1), "u", solution_id="solution", biz_role_id="role",
        pre_init_hook=lambda *args: None, resolve_dir_path=lambda path, root: root,
        get_user_home=lambda user: Path("/unused"),
    )
    await called.wait()
    observer = background["s"]
    observer.cancel()
    with pytest.raises(asyncio.CancelledError):
        await observer
    engine.session_manager.index.update_status.assert_not_called()
    engine.stop.assert_not_called()
    sio.emit.assert_not_awaited()
    assert not background


@pytest.mark.asyncio
async def test_member_indicators_read_runner_in_parallel_offload_owner_names(monkeypatch):
    import threading

    from blade_agent.server.routes import chat_rooms

    engine = make_engine()
    loop_thread = threading.get_ident()
    entered = set()
    both = asyncio.Event()

    async def state(sid):
        entered.add(sid)
        if len(entered) == 2:
            both.set()
        await asyncio.wait_for(both.wait(), 1)
        return RunState(sid, "r", "running" if sid == "s1" else "completed")

    def owners(ids):
        assert threading.get_ident() != loop_thread
        return {"u": "Alice"}

    engine.runner.state.side_effect = state
    monkeypatch.setattr(chat_rooms, "get_engine", lambda: engine)
    monkeypatch.setattr(chat_rooms, "_resolve_owner_names", owners)
    members = [SimpleNamespace(
        id=sid, user_id="u", session_id=sid, is_agent=True,
        source_name="helper", public_view=lambda: {"kind": "agent"},
    ) for sid in ("s1", "s2")]
    views = await chat_rooms._member_payloads(members)
    assert [view["working"] for view in views] == [True, False]
    assert all("session_id" not in view for view in views)
    assert all(view["owner_display_name"] == "Alice" for view in views)
