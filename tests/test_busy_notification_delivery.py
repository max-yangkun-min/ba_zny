"""An idle precheck does not prevent a busy rejection at runner admission."""
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from blade_agent.host.runner_port import RunRejectedError, RunTicket, RunnerRequest
from blade_agent.server import chat_room_agents, deps
from blade_agent.server.runner_adapter import RunnerAdapter
from blade_agent.server.routes import _agent_board_notify as board_notify


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["busy", "adapter-busy", "other-rejection", "exception"])
async def test_room_admission_race(monkeypatch, failure):
    error = (RuntimeError("transport failed") if failure == "exception" else
             RunRejectedError(RunTicket("s", "r"), reason="busy" if failure == "busy" else "unavailable"))
    engine = SimpleNamespace(runner=SimpleNamespace(state=AsyncMock(return_value=SimpleNamespace(running=False))),
                             chat=AsyncMock(side_effect=error))
    if failure == "adapter-busy":
        adapter = RunnerAdapter(engine, object(), SimpleNamespace(request=AsyncMock(side_effect=[
            {"status": "completed"}, {"status": "completed", "busy": True},
        ])), object())
        engine.runner = adapter
        async def chat(session_id, message, **kwargs):
            await adapter.submit(RunnerRequest(session_id, "u", {"message": message}))
        engine.chat = AsyncMock(side_effect=chat)
    pending = AsyncMock()
    announce = AsyncMock()
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    monkeypatch.setattr(deps, "append_pending_user_message", pending)
    monkeypatch.setattr(chat_room_agents, "_announce_members", announce)
    monkeypatch.setattr(chat_room_agents, "_room_note", lambda *args: "room context")
    monkeypatch.setattr(chat_room_agents, "_room_message", lambda *args: "room message")
    store = SimpleNamespace(list_members=Mock(return_value=[]), set_builtin_ingested_seq=Mock())
    member = SimpleNamespace(id="member", session_id="s")
    if failure in {"busy", "adapter-busy"}:
        await chat_room_agents._engage(store, "room", member, [{"seq": 2}])
        pending.assert_awaited_once_with("s", "room message")
    else:
        with pytest.raises(type(error)) as raised:
            await chat_room_agents._engage(store, "room", member, [{"seq": 2}])
        assert raised.value is error
        pending.assert_not_awaited()
    if failure == "adapter-busy":
        assert adapter.client.request.await_count == 2
        assert adapter.client.request.await_args_list[-1].args == ("state", {"session_id": "s", "include_pending": True})
    else:
        engine.runner.state.assert_awaited_once_with("s")
    engine.chat.assert_awaited_once()
    store.set_builtin_ingested_seq.assert_called_once_with("member", 2)
    announce.assert_awaited_once_with("room")


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["busy", "adapter-busy", "other-rejection", "exception"])
async def test_board_admission_race(monkeypatch, failure):
    error = (RuntimeError("transport failed") if failure == "exception" else
             RunRejectedError(RunTicket("s", "r"), reason="busy" if failure == "busy" else "unavailable"))
    session = SimpleNamespace(user_id="u", is_headless=False)
    engine = SimpleNamespace(session_manager=SimpleNamespace(index=SimpleNamespace(get=lambda sid: session)),
                             runner=SimpleNamespace(state=AsyncMock(return_value=SimpleNamespace(running=False))),
                             chat=AsyncMock(side_effect=error))
    if failure == "adapter-busy":
        adapter = RunnerAdapter(engine, object(), SimpleNamespace(request=AsyncMock(side_effect=[
            {"status": "completed"}, {"status": "completed", "busy": True},
        ])), object())
        engine.runner = adapter
        async def chat(session_id, message, **kwargs):
            await adapter.submit(RunnerRequest(session_id, "u", {"message": message}))
        engine.chat = AsyncMock(side_effect=chat)
    pending = AsyncMock()
    log_exception = Mock()
    monkeypatch.setattr(board_notify, "get_engine", lambda: engine)
    monkeypatch.setattr(board_notify, "get_agent_board_store", lambda: SimpleNamespace(
        get=lambda pid: SimpleNamespace(id=pid), is_member=lambda *args: True))
    monkeypatch.setattr(board_notify, "append_pending_user_message", pending)
    monkeypatch.setattr(board_notify, "task_runtime_summary", lambda task: {})
    monkeypatch.setattr(board_notify, "_task_was_stopped", lambda task: False)
    monkeypatch.setattr(board_notify, "build_task_notification_message", lambda *args, **kwargs: "board message")
    monkeypatch.setattr(board_notify.logger, "exception", log_exception)
    task = SimpleNamespace(project_id="p", origin_session_id="s", session_id=None)
    await board_notify.notify_origin_session(task, None)
    if failure in {"busy", "adapter-busy"}:
        pending.assert_awaited_once_with("s", "board message")
        log_exception.assert_not_called()
    else:
        pending.assert_not_awaited()
        log_exception.assert_called_once_with("notify origin session %s failed", "s")
    if failure == "adapter-busy":
        assert adapter.client.request.await_count == 2
        assert adapter.client.request.await_args_list[-1].args == ("state", {"session_id": "s", "include_pending": True})
    else:
        engine.runner.state.assert_awaited_once_with("s")
    engine.chat.assert_awaited_once_with("s", "board message", start_reason="background")
