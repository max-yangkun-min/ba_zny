"""Exercise the public chat:send entrypoint without the retired Python loop."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import socketio
import sqlalchemy as sa

from blade_agent.host.runner_port import RunRejectedError, RunResult, RunTicket
from blade_agent.host.sessions import SessionStatus
from blade_agent.server import socketio_chat_handlers as handlers
from blade_agent.server import socketio_handlers


@pytest.fixture
def entry(monkeypatch, tmp_path):
    database = sa.create_engine(f"sqlite:///{tmp_path / 'business.db'}")
    with database.begin() as conn:
        conn.execute(sa.text("CREATE TABLE session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT DEFAULT 'waiting',PRIMARY KEY(session_id,run_id))"))
    session = SimpleNamespace(user_id="u", shared=False, status=SessionStatus.COMPLETED,
                              intent="", solution_id="default", template_id=None)
    engine = SimpleNamespace(
        get_session=lambda sid: session,
        session_manager=SimpleNamespace(write_channel_context=Mock(), index=SimpleNamespace(get=lambda sid: session, update_status=Mock())),
        get_mode=lambda sid: "executing", ensure_user_home_async=AsyncMock(),
        get_session_sandbox=lambda sid: None, runner=SimpleNamespace(
            db=database, stop=AsyncMock(), history_path=lambda sid: tmp_path / f"{sid}.jsonl",
        ),
        stop=AsyncMock(), take_pending_session_title=Mock(), take_pending_memory_extraction=Mock(),
    )
    queue = SimpleNamespace(
        is_run_active=AsyncMock(return_value=False),
        store=SimpleNamespace(is_paused=lambda sid: False),
        on_run_finished=AsyncMock(), finish_claim=AsyncMock(),
    )
    background = {}
    sio = socketio.AsyncServer(async_mode="asgi")
    sio.emit = AsyncMock()
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(socketio_handlers, "get_background_sessions", lambda: background)
    monkeypatch.setattr(handlers, "_is_session_owned_by_current_service", AsyncMock(return_value=(True, None)))
    monkeypatch.setattr(handlers, "get_session_message_queue", lambda: queue)
    monkeypatch.setattr(handlers, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda sid: None, get_including_closed=lambda sid: None))
    monkeypatch.setattr(handlers, "reconcile_app_background_refs", AsyncMock())
    monkeypatch.setattr(handlers, "get_app_cli_runtime", lambda *args, **kwargs: {})
    monkeypatch.setattr(handlers, "clear_app_context", lambda *args: None)
    monkeypatch.setattr(handlers, "referenced_app_context_snapshots", lambda *args: [])
    monkeypatch.setattr(handlers, "get_runtime_env_store", lambda: None)
    bridge = Mock(side_effect=AssertionError("runner must not construct SocketBridge"))
    monkeypatch.setattr(handlers, "SocketBridge", bridge)
    handle = handlers.register_chat_send_handler(sio)
    return SimpleNamespace(engine=engine, queue=queue, background=background, sio=sio,
                           handle=handle, bridge=bridge, db=database)


def _append_terminal(entry, ticket, kind="run_end"):
    with entry.engine.runner.history_path(ticket.session_id).open("a") as stream:
        stream.write(json.dumps({
            "kind": kind, "run_id": ticket.run_id,
            "status": "completed", "finish_reason": "stop",
        }) + "\n")


@pytest.mark.asyncio
@pytest.mark.parametrize("headless", [False, True])
async def test_entry_dispatches_explicit_owner_without_old_bridge(entry, headless):
    result = RunResult(status="completed", finish_reason="terminal_tool", output="done",
                       structured_result={"answer": 42}, duration_ms=312)

    async def chat(sid, message, **kwargs):
        assert message == "work"
        assert kwargs["event_handler"] is None
        assert kwargs["runtime_env"] == {"JOB": "one"}
        assert kwargs["topic_asset_refs"] == []
        assert (kwargs["run_owner"] is not None) is headless
        if headless:
            with entry.db.begin() as conn:
                conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,'waiting')"),
                             dict(sid=sid, rid=kwargs["run_id"], owner=kwargs["run_owner"]))
            _append_terminal(entry, RunTicket(sid, kwargs["run_id"]))
        return result

    entry.engine._chat = AsyncMock(side_effect=chat)
    reply = await entry.handle(None, dict(session_id="s", message="work", headless=headless,
                                          runtime_env={"JOB": "one"}, topic_asset_refs=[], client_request_id="channel-request"))
    assert reply["status"] == "accepted"
    assert isinstance(reply["chat_run_id"], str)
    task = entry.background["s"]
    await task
    entry.engine._chat.assert_awaited_once()
    assert entry.engine._chat.await_args.kwargs["run_id"] == reply["chat_run_id"]
    entry.engine.take_pending_session_title.assert_not_called()
    entry.engine.take_pending_memory_extraction.assert_not_called()
    entry.bridge.assert_not_called()
    assert not any(call.args[0] == "chat:end" for call in entry.sio.emit.call_args_list)
    entry.queue.on_run_finished.assert_awaited_once()
    entry.engine.session_manager.write_channel_context.assert_called_once_with("s", "channel-request", None)
    with entry.db.connect() as conn:
        states = conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalars().all()
    assert states == (["settled"] if headless else [])


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["cancel", "error"])
async def test_observer_cancel_or_failure_never_stops_or_forges_terminal(entry, failure):
    started = asyncio.Event()

    async def chat(*args, **kwargs):
        started.set()
        if failure == "error":
            raise RuntimeError("reader offline")
        await asyncio.Event().wait()

    entry.engine._chat = AsyncMock(side_effect=chat)
    await entry.handle(None, dict(session_id="s", message="work", client_request_id="channel-request"))
    task = entry.background["s"]
    await started.wait()
    if failure == "cancel":
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        await task
    entry.engine.stop.assert_not_called()
    entry.engine.session_manager.index.update_status.assert_not_called()
    entry.queue.on_run_finished.assert_not_called()
    entry.engine.session_manager.write_channel_context.assert_not_called()
    assert not any(call.args[0] == "chat:end" for call in entry.sio.emit.call_args_list)
    assert "s" not in entry.background


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["completed", "paused", "failed"])
async def test_native_path_preserves_history_and_terminal_without_runner(monkeypatch, status):
    import threading

    main_thread = threading.get_ident()
    writes, events = [], []

    def append(record):
        assert threading.get_ident() != main_thread
        writes.append(record)
        return f"entry-{len(writes)}"

    history = SimpleNamespace(append=append)
    index = SimpleNamespace(update_status=Mock())
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(history_store=lambda sid: history, index=index),
        get_session_sandbox=lambda sid: None,
    )
    done = asyncio.Event()
    done.set()
    registry = SimpleNamespace(send_request=AsyncMock(return_value={"ok": True}))
    monkeypatch.setattr(handlers, "get_daemon_registry", lambda: registry)
    monkeypatch.setattr(handlers, "native_pending_request", lambda sid: None)
    monkeypatch.setattr(handlers, "prepare_native_turn", lambda *args: done)
    monkeypatch.setattr(handlers, "native_turn_status", lambda sid: status)
    monkeypatch.setattr(handlers, "native_text", lambda sid: "native answer")
    monkeypatch.setattr(handlers, "native_content_items", lambda sid: [])
    monkeypatch.setattr(handlers, "native_thinking", lambda sid: "")
    await handlers._run_native_chat(
        sio=SimpleNamespace(), engine=engine, bridge=SimpleNamespace(on_event=events.append),
        session_id="s", message="hello", daemon_id="daemon", runtime_id="codex",
        thread_id=None, runtime_generation=1, native_approval_policy=None, chat_run_id="ack-run",
    )
    assert [record["message"]["role"] for record in writes] == ["user", "assistant"]
    assert writes[1]["message"]["content"] == "native answer"
    assert any(event.type == "chat:start" and event.payload["chat_run_id"] == "ack-run" for event in events)
    terminal = [event for event in events if event.type == "chat:end"]
    assert bool(terminal) is (status != "paused")
    if terminal:
        assert terminal[-1].payload["status"] == status
        assert terminal[-1].payload["chat_run_id"] == "ack-run"


@pytest.mark.parametrize("refs", [[], [{"topic_id": "t", "path": "report.txt"}]])
def test_declared_topic_refs_never_lose_presence_in_plaintext_queue(refs):
    assert handlers._queued_message_text(
        server_initiated=False, has_resume_payload=False, waiting_for_input=False,
        headless=False, message="hello", askuser_answer=None, whatif=None,
        replay_decision=None,
        runtime_env=None, app_context=None, output_schema=None,
        topic_asset_refs=refs, topic_asset_refs_declared=True,
    ) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["prepare", "observe", "delivery", None])
async def test_whatif_mutation_is_deferred_past_runner_admission(entry, monkeypatch, failure):
    from blade_agent.host.runner_port import RunDeliveryError, RunObservationError, RunTicket

    transaction = SimpleNamespace(prompt="rerun", applied=False, rollback=Mock(return_value=True))

    def apply():
        transaction.applied = True

    transaction.apply = Mock(side_effect=apply)
    monkeypatch.setattr(handlers, "WhatIfRerunService", lambda **kwargs: SimpleNamespace(plan=lambda **kwargs: transaction))

    async def chat(sid, message, **kwargs):
        assert not transaction.applied
        assert kwargs["whatif"] == {
            "from_step": 1, "quotes": [], "user_text": "work", "deprecate_entry_ids": [],
        }
        assert message == "rerun"
        if failure is None:
            return RunResult(status="completed", finish_reason="stop")
        cause = RuntimeError("disconnected")
        if failure == "prepare":
            raise ValueError("invalid preparation")
        ticket = RunTicket(sid, kwargs["run_id"])
        if failure == "delivery":
            raise RunDeliveryError(ticket, cause)
        raise RunObservationError(ticket, cause)

    entry.engine._chat = AsyncMock(side_effect=chat)
    await entry.handle(None, dict(session_id="s", message="work", whatif={"from_step": 1}))
    await entry.background["s"]
    transaction.apply.assert_not_called()
    transaction.rollback.assert_not_called()
    entry.engine.stop.assert_not_called()
    entry.engine.session_manager.index.update_status.assert_not_called()
    assert not any(call.args[0] == "chat:end" for call in entry.sio.emit.call_args_list)


@pytest.mark.asyncio
async def test_headless_owner_rejection_settles_without_fabricating_run_end(entry):
    async def rejected(sid, message, **kwargs):
        ticket = RunTicket(sid, kwargs["run_id"])
        with entry.db.begin() as conn:
            conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,'waiting')"),
                         dict(sid=sid, rid=ticket.run_id, owner=kwargs["run_owner"]))
        _append_terminal(entry, ticket, kind="run_rejected")
        raise RunRejectedError(ticket)

    entry.engine._chat = AsyncMock(side_effect=rejected)
    reply = await entry.handle(None, dict(session_id="s", message="work", headless=True))
    assert reply["status"] == "accepted"
    await entry.background["s"]
    with entry.db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == "settled"
    entry.engine.stop.assert_not_called()
    entry.engine.session_manager.index.update_status.assert_not_called()
    entry.queue.on_run_finished.assert_not_called()
    errors = [call.args[1] for call in entry.sio.emit.call_args_list if call.args[0] == "system:error"]
    assert len(errors) == 1 and errors[0]["chat_run_id"] == reply["chat_run_id"]
    assert not any(call.args[0] == "chat:end" for call in entry.sio.emit.call_args_list)
    assert "s" not in entry.background


@pytest.mark.asyncio
@pytest.mark.parametrize("queue_id", [None, "", 42, "owned-queue-id"])
async def test_payload_cannot_supply_internal_queue_command_id(entry, queue_id):
    entry.engine._chat = AsyncMock(return_value=RunResult(status="completed", finish_reason="stop"))
    reply = await entry.handle(None, {
        "session_id": "s", "message": "work", "queue_item_id": queue_id,
        "input_command_id": "ignored-payload-id", "command_id": "ignored-command-id",
        "chat_run_id": "client-run", "run_id": "client-run",
    })
    assert reply["status"] == "accepted"
    assert isinstance(reply["chat_run_id"], str)
    await entry.background["s"]
    kwargs = entry.engine._chat.await_args.kwargs
    assert kwargs["run_id"] == reply["chat_run_id"] != "client-run"
    assert "input_command_id" not in kwargs
    entry.queue.finish_claim.assert_not_called()



@pytest.mark.asyncio
async def test_internal_queue_dispatch_never_proxies_as_client_when_owner_changed(entry, monkeypatch):
    monkeypatch.setattr(handlers, "_is_session_owned_by_current_service",
                        AsyncMock(return_value=(False, "http://other-owner")))
    proxy = Mock(side_effect=AssertionError("server queue dispatch cannot become a client proxy"))
    monkeypatch.setattr(handlers, "get_socket_session_route_proxy", proxy)
    entry.engine._chat = AsyncMock()
    reply = await entry.handle(None, {
        "session_id": "s", "message": "work", "queue_item_id": "owned-queue-id",
    })
    assert reply == {"status": "error", "message": "Session owner service mismatch"}
    entry.engine._chat.assert_not_called()
    proxy.assert_not_called()
    assert entry.background == {}


@pytest.mark.asyncio
async def test_headless_cancellation_retains_owner_until_durable_terminal(entry):
    from blade_agent.server.runner_lifecycle import get_owned_run_settlements

    started = asyncio.Event()
    manager = get_owned_run_settlements(entry.engine.runner)
    manager.grace_seconds = 0.02
    manager.retry_seconds = 0.01
    tickets = []

    async def chat(sid, message, **kwargs):
        ticket = RunTicket(sid, kwargs["run_id"])
        tickets.append(ticket)
        with entry.db.begin() as conn:
            conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,'waiting')"), {
                "sid": sid, "rid": ticket.run_id, "owner": kwargs["run_owner"],
            })
        started.set()
        await asyncio.Event().wait()

    entry.engine._chat = chat
    await entry.handle(None, dict(session_id="s", message="work", headless=True))
    task = entry.background["s"]
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    with entry.db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == "waiting"
    assert entry.background["s"] is task
    assert entry.engine.runner.stop.await_count >= 1
    entry.queue.on_run_finished.assert_not_awaited()
    _append_terminal(entry, tickets[0])
    async with asyncio.timeout(3):
        while manager.tasks:
            await asyncio.sleep(0.01)
    with entry.db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == "settled"
    assert "s" not in entry.background
    assert not any(call.args[0] == "chat:end" for call in entry.sio.emit.call_args_list)
    entry.engine.session_manager.index.update_status.assert_not_called()
    entry.queue.on_run_finished.assert_not_awaited()
