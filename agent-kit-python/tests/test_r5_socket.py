"""Exercise public SDK results through the shared Socket.IO R5 transport."""
from __future__ import annotations

import asyncio
from typing import Any
from unittest.mock import AsyncMock

import pytest

from blade_agent_kit._log_cursor import LogCursor
from blade_agent_kit._socket import SocketClient
from blade_agent_kit.client import BladeAgentClient
from blade_agent_kit.errors import BladeChatAcceptanceUnconfirmed, BladeChatError
from blade_agent_kit.events import ChatEnd, SystemError
from blade_agent_kit.headless import HeadlessError
from blade_agent_kit.models import Session
from blade_agent_kit.types import RunOptions


class ControlledSocket:
    connected = True

    def __init__(self):
        self.handlers = {}
        self.emits = []
        self.acks = []
        self.sent = asyncio.Queue()
        self.before_ack = None
        self.auto_ack = True
        self.stop_acks = []
        self.stop_sent = asyncio.Queue()
        self.auto_stop_ack = True
        self.stop_reply = None
        self.subscribe_acks = {}

    def on(self, name, callback):
        self.handlers[name] = callback

    async def emit(self, name, payload, callback=None):
        self.emits.append((name, payload))
        if name == "chat:send":
            run_id = f"run-{len(self.acks) + 1}"
            self.acks.append(callback)
            if self.before_ack:
                self.before_ack(payload["session_id"], run_id)
            if self.auto_ack:
                callback({"status": "accepted", "chat_run_id": run_id})
            self.sent.put_nowait(run_id)
        elif name == "chat:stop":
            self.stop_acks.append(callback)
            self.stop_sent.put_nowait(payload)
            if self.auto_stop_ack and callback is not None:
                callback(self.stop_reply or {"status": "stopping", "chat_run_id": payload["chat_run_id"]})
        elif name == "session:subscribe":
            session_id = payload["session_id"]
            callback(self.subscribe_acks.get(session_id, {"ok": True, "session_id": session_id}))
        elif callback:
            callback({"ok": True})

    async def disconnect(self):
        self.emits.append(("disconnect", {}))
        self.connected = False

    def raw(self, sid, *events, replayed=False):
        self.handlers["turn:events"]({"session_id": sid, "events": list(events), "replayed": replayed})

    def end(self, sid, seq, run_id, **fields):
        self.raw(sid, record(seq, "run_end", {
            "type": "chat:end", "payload": {
                "chat_run_id": run_id, "status": "completed", **fields,
            },
        }), replayed=True)

    def stops(self):
        return [payload for name, payload in self.emits if name == "chat:stop"]


def record(seq, kind, *events):
    return {"type": "log:record", "log_seq": seq, "payload": {"kind": kind, "events": list(events)}}


def clients():
    fake = ControlledSocket()
    client = BladeAgentClient("http://test", token="test-token")
    client._socket = SocketClient("http://test", token="test-token")
    client._socket._sio = fake
    return client, fake


@pytest.mark.asyncio
@pytest.mark.parametrize("headless_helper", [False, True], ids=["run", "headless"])
async def test_public_result_uses_matching_durable_end_received_before_ack(headless_helper):
    client, fake = clients()
    client.create_session = AsyncMock(return_value=Session(
        id="s1", intent="task",  created_at="", raw={},
    ))
    result = {"answer": 42, "err_msg": ""}

    def before_ack(sid, run_id):
        fake.end(sid, 1, "old-run", result={"answer": "stale"})
        fake.end(sid, 2, run_id, result=result, finish_reason="submit_result", duration_ms=123, output="done")

    fake.before_ack = before_ack
    if headless_helper:
        actual = await client.headless.run("task", schema={"type": "object"}, timeout_secs=1)
        assert actual == {"answer": 42}
    else:
        actual = await client.run("s1", "task", RunOptions(headless=True, timeout_secs=1))
        assert actual.chat_run_id == "run-1" and actual.result == result
        assert len(actual.events) == 1
        assert actual.events[0]["finish_reason"] == "submit_result"
        assert actual.events[0]["duration_ms"] == 123
        assert actual.events[0]["output"] == "done"
    assert not fake.stops()


@pytest.mark.asyncio
async def test_reconnect_uses_durable_cursor_and_flattens_all_events_once():
    client, fake = clients()
    stream = client.subscribe("s1")
    await stream.__aenter__()
    fake.raw("s1", record(9, "message", {"type": "first", "payload": {}}, {"type": "second", "payload": {}}))
    fake.raw("s1", record(10, "context"))
    delta = {"type": "log:delta", "step_log_seq": 11, "delta_seq": 1, "payload": {
        "events": [{"type": "llm:content:delta", "payload": {"content": "text"}}],
    }}
    fake.raw("s1", delta, delta)
    await client._socket._restore_subscriptions()
    assert fake.emits[-1] == ("session:subscribe", {
        "session_id": "s1", "event_format": "log", "after_sequence": 0, "after_log_seq": 10, "resume": True,
    })
    fake.raw("s1", record(9, "message", {"type": "duplicate", "payload": {}}), delta, replayed=True)
    fake.end("s1", 12, "run-1", result={"result": "done"})
    assert [event.kind async for event in stream] == ["first", "second", "llm:content:delta", "chat:end"]
    assert not fake.stops()


@pytest.mark.asyncio
async def test_same_session_terminal_and_error_events_are_scoped_to_each_ack():
    client, fake = clients()
    first = client.chat("s1", "first")
    second = client.chat("s1", "second")
    await first.__aenter__()
    await second.__aenter__()
    fake.handlers["system:error"]({"session_id": "s1", "chat_run_id": "unrelated", "message": "ignore"})
    fake.end("s1", 1, "run-1", result={"result": "first"})
    assert (await anext(first)).result == {"result": "first"}
    await first.close()
    assert not any(name == "session:unsubscribe" for name, _ in fake.emits)
    fake.handlers["chat:error"]({"session_id": "s1", "chat_run_id": "run-2", "message": "preparation failed"})
    assert (await anext(second)).message == "preparation failed"
    with pytest.raises(BladeChatError, match="preparation failed"):
        await anext(second)
    assert fake.stops() == [{"session_id": "s1", "chat_run_id": "run-2"}]


@pytest.mark.asyncio
@pytest.mark.parametrize("after_ack", [False, True], ids=["late-ack", "accepted"])
async def test_cancel_stops_only_its_owned_run_even_when_ack_is_late(after_ack):
    client, fake = clients()
    fake.auto_ack = after_ack
    task = asyncio.create_task(client.run("s1", "task", RunOptions(timeout_secs=5)))
    assert await fake.sent.get() == "run-1"
    task.cancel()
    await asyncio.sleep(0)
    if not after_ack:
        assert not fake.stops()
        fake.acks[0]({"status": "accepted", "chat_run_id": "run-1"})
        fake.acks[0]({"status": "accepted", "chat_run_id": "run-1"})
    with pytest.raises(asyncio.CancelledError):
        await task
    assert fake.stops() == [{"session_id": "s1", "chat_run_id": "run-1"}]
    assert not client._socket._subs


@pytest.mark.asyncio
async def test_timeout_before_ack_never_sends_session_wide_stop(monkeypatch):
    from blade_agent_kit import _socket
    monkeypatch.setattr(_socket, "_ACK_TIMEOUT_SECONDS", 0.03)
    client, fake = clients()
    fake.auto_ack = False
    with pytest.raises(TimeoutError, match="run timed out"):
        await client.run("s1", "task", RunOptions(timeout_secs=0.01))
    assert not fake.stops()
    fake.acks[0]({"status": "accepted", "chat_run_id": "run-1"})
    await asyncio.sleep(0)
    await asyncio.gather(*client._socket._pending_stops)
    assert fake.stops() == [{"session_id": "s1", "chat_run_id": "run-1"}]


@pytest.mark.asyncio
@pytest.mark.parametrize(("ack", "reason"), [
    (None, "missing or invalid subscription acknowledgment"),
    ([], "missing or invalid subscription acknowledgment"),
    ({"ok": 1}, "missing or invalid subscription acknowledgment"),
    ({"ok": False, "code": "access_denied", "message": "denied"}, r"denied \(access_denied\)"),
    ({"ok": True, "session_id": "other"}, "missing or invalid subscription acknowledgment"),
])
async def test_subscription_requires_positive_ack_for_the_session(ack, reason):
    client, fake = clients()
    fake.subscribe_acks["s1"] = ack
    with pytest.raises(BladeChatError, match=f"session:subscribe failed: {reason}"):
        await client.chat("s1", "task").__aenter__()
    assert [name for name, _ in fake.emits] == ["session:subscribe", "session:unsubscribe"]
    assert not client._socket._subs and not client._socket._pending_chat_acks


@pytest.mark.asyncio
async def test_subscription_timeout_does_not_wait_for_or_stop_a_send(monkeypatch):
    from blade_agent_kit import _socket

    monkeypatch.setattr(_socket, "_ACK_TIMEOUT_SECONDS", 0.01)
    client, fake = clients()
    emit = fake.emit

    async def lose_subscribe_ack(name, payload, callback=None):
        await emit(name, payload, (lambda _: None) if name == "session:subscribe" else callback)

    fake.emit = lose_subscribe_ack
    with pytest.raises(TimeoutError):
        await anext(client.chat("s1", "task"))
    assert [name for name, _ in fake.emits] == ["session:subscribe", "session:unsubscribe"]
    assert not client._socket._subs and not client._socket._pending_chat_acks


@pytest.mark.asyncio
async def test_restore_timeout_does_not_delay_a_healthy_session(monkeypatch):
    from blade_agent_kit import _socket

    monkeypatch.setattr(_socket, "_ACK_TIMEOUT_SECONDS", 0.05)
    client, fake = clients()
    first = client.chat("s1", "task")
    second = client.chat("s2", "task")
    await first.__aenter__()
    await second.__aenter__()
    emit = fake.emit
    restored = asyncio.Event()

    async def lose_first_resume(name, payload, callback=None):
        if name == "session:subscribe" and payload.get("resume"):
            if payload["session_id"] == "s1":
                return
            restored.set()
        await emit(name, payload, callback)

    fake.emit = lose_first_resume
    reconnect = asyncio.create_task(client._socket._restore_subscriptions())
    await asyncio.wait_for(restored.wait(), timeout=1)
    assert not reconnect.done()
    fake.end("s2", 1, "run-2")
    assert isinstance(await anext(second), ChatEnd)
    await reconnect
    assert set(client._socket._subs) == {"s2"}
    event = await anext(first)
    assert isinstance(event, SystemError) and "session:subscribe timed out" in event.message
    with pytest.raises(BladeChatError, match="session:subscribe timed out"):
        await anext(first)
    await second.close()
    assert not fake.stops()


@pytest.mark.asyncio
async def test_subscription_failure_does_not_unsubscribe_an_active_same_session_chat():
    client, fake = clients()
    active = client.chat("s1", "first")
    await active.__aenter__()
    fake.subscribe_acks["s1"] = {}
    with pytest.raises(BladeChatError, match="session:subscribe failed"):
        await client.chat("s1", "second").__aenter__()
    assert client._socket._subs["s1"] == {active}
    assert not any(name == "session:unsubscribe" for name, _ in fake.emits)
    fake.end("s1", 1, "run-1")
    assert isinstance(await anext(active), ChatEnd)
    await active.close()
    assert len(fake.acks) == 1 and not fake.stops()


@pytest.mark.asyncio
async def test_headless_reports_unconfirmed_acceptance_separately():
    client, fake = clients()
    fake.auto_ack = False
    client.create_session = AsyncMock(return_value=Session(id="s1", intent="", created_at="", raw={}))
    task = asyncio.create_task(client.headless.run("task", timeout_secs=1))
    await fake.sent.get()
    fake.end("s1", 1, "unrelated-run")
    fake.acks[0]({"status": "accepted"})
    with pytest.raises(HeadlessError, match="may already have accepted") as failure:
        await task
    assert failure.value.detail["code"] == "acceptance_unconfirmed"
    assert isinstance(failure.value.__cause__, BladeChatAcceptanceUnconfirmed)
    assert len(fake.acks) == 1 and not fake.stops()


@pytest.mark.asyncio
async def test_rejected_or_malformed_ack_never_stops_an_unrelated_run():
    for reply in ({"status": "error", "message": "busy"}, {"status": "accepted"}):
        client, fake = clients()
        fake.auto_ack = False
        task = asyncio.create_task(client.run("s1", "task", RunOptions(timeout_secs=1)))
        await fake.sent.get()
        fake.acks[0](reply)
        with pytest.raises(BladeChatError):
            await task
        assert not fake.stops()


@pytest.mark.asyncio
@pytest.mark.parametrize("reply", [None, {}], ids=["empty-ack", "empty-object"])
async def test_pre_run_validation_error_is_yielded_before_empty_ack_failure(reply):
    client, fake = clients()
    fake.auto_ack = False
    stream = client.chat("s1", "task")
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    fake.end("s1", 1, "old-run")
    fake.handlers["system:error"]({"session_id": "s1", "chat_run_id": "old-run", "message": "old error"})
    error = {"session_id": "s1", "message": "Invalid runtime_env: expected a flat string-to-string object"}
    fake.handlers["system:error"](error)
    fake.acks[0](reply)
    event = await pending
    assert isinstance(event, SystemError) and event.raw == error
    assert stream._rejected and not stream._pending_lifecycle
    with pytest.raises(BladeChatError, match="Invalid runtime_env"):
        await anext(stream)
    assert not fake.stops() and not client._socket._subs


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [
    {"session_id": "s1", "chat_run_id": "other-run", "message": "foreign run"},
    {"session_id": "other-session", "message": "foreign session"},
    {"message": "unscoped error"},
], ids=["foreign-run", "foreign-session", "unscoped"])
async def test_empty_ack_does_not_adopt_unrelated_buffered_error(error):
    client, fake = clients()
    fake.auto_ack = False
    stream = client.chat("s1", "task")
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    fake.handlers["system:error"](error)
    fake.acks[0](None)
    with pytest.raises(BladeChatAcceptanceUnconfirmed, match="acknowledgment missing chat_run_id"):
        await pending
    assert not stream._rejected and not stream._pending_lifecycle
    assert not fake.stops()


@pytest.mark.asyncio
@pytest.mark.parametrize("reply, message", [
    ({"status": "accepted"}, "acknowledgment missing chat_run_id"),
    ({"status": "error", "message": "ACK rejection"}, "ACK rejection"),
], ids=["malformed-accepted", "explicit-rejection"])
async def test_nonempty_ack_is_not_replaced_by_buffered_validation_error(reply, message):
    client, fake = clients()
    fake.auto_ack = False
    stream = client.chat("s1", "task")
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    fake.handlers["system:error"]({"session_id": "s1", "message": "buffered validation error"})
    fake.acks[0](reply)
    rejected = reply["status"] == "error"
    with pytest.raises(BladeChatError if rejected else BladeChatAcceptanceUnconfirmed, match=message):
        await pending
    assert stream._rejected == rejected
    assert not stream._pending_lifecycle
    assert not fake.stops()


@pytest.mark.asyncio
@pytest.mark.parametrize("headless", [False, True], ids=["run", "headless"])
async def test_public_run_preserves_pre_run_validation_error(headless):
    client, fake = clients()
    fake.auto_ack = False
    client.create_session = AsyncMock(return_value=Session(id="s1", intent="",  created_at="", raw={}))
    task = asyncio.create_task(client.headless.run("task", timeout_secs=1) if headless
                               else client.run("s1", "task", RunOptions(timeout_secs=1)))
    await fake.sent.get()
    fake.handlers["system:error"]({"session_id": "s1", "message": "Invalid runtime_env"})
    fake.acks[0](None)
    with pytest.raises(HeadlessError if headless else BladeChatError, match="Invalid runtime_env"):
        await task
    assert not fake.stops() and not client._socket._subs


@pytest.mark.asyncio
async def test_pre_run_rejection_does_not_fail_an_accepted_same_session_chat():
    client, fake = clients()
    accepted = client.chat("s1", "first")
    await accepted.__aenter__()
    fake.auto_ack = False
    rejected = client.chat("s1", "invalid second request")
    pending = asyncio.create_task(anext(rejected))
    await fake.sent.get()
    await fake.sent.get()
    fake.handlers["system:error"]({"session_id": "s1", "message": "Invalid runtime_env"})
    fake.acks[1](None)
    assert isinstance(await pending, SystemError)
    with pytest.raises(BladeChatError, match="Invalid runtime_env"):
        await anext(rejected)
    assert not any(name == "session:unsubscribe" for name, _ in fake.emits)
    fake.end("s1", 1, "run-1", result={"answer": "first"})
    assert isinstance(await anext(accepted), ChatEnd)
    await accepted.close()
    assert not fake.stops()


@pytest.mark.asyncio
async def test_accepted_ack_drops_runless_error_and_keeps_matching_error():
    client, fake = clients()
    def before_ack(sid, rid):
        fake.handlers["system:error"]({"session_id": sid, "message": "another request rejected"})
        fake.handlers["system:error"]({"session_id": sid, "chat_run_id": "other-run", "message": "foreign run"})
        fake.handlers["system:error"]({"session_id": sid, "chat_run_id": rid, "message": "preparation failed"})
    fake.before_ack = before_ack
    stream = client.chat("s1", "task")
    event = await anext(stream)
    assert isinstance(event, SystemError) and event.message == "preparation failed"
    assert not stream._rejected and not stream._pending_lifecycle
    with pytest.raises(BladeChatError, match="preparation failed"):
        await anext(stream)
    assert fake.stops() == [{"session_id": "s1", "chat_run_id": "run-1"}]


@pytest.mark.asyncio
async def test_cancelled_send_clears_late_validation_rejection_without_stop():
    client, fake = clients()
    fake.auto_ack = False
    stream = client.chat("s1", "task")
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    fake.handlers["system:error"]({"session_id": "s1", "message": "Invalid runtime_env"})
    pending.cancel()
    await asyncio.sleep(0)
    size = stream._queue.qsize()
    fake.acks[0](None)
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert stream._rejected and not stream._pending_lifecycle
    assert stream._queue.qsize() == size
    assert not fake.stops() and not client._socket._pending_chat_acks


@pytest.mark.asyncio
async def test_native_bare_terminal_uses_ack_run_and_preserves_result():
    client, fake = clients()
    stream = client.chat("s1", "task")
    await stream.__aenter__()
    fake.handlers["chat:end"]({"session_id": "s1", "chat_run_id": "old", "status": "completed"})
    fake.handlers["chat:end"]({"session_id": "s1", "chat_run_id": "run-1", "status": "completed", "result": {"result": "native"}, "finish_reason": "done"})
    event = await anext(stream)
    assert isinstance(event, ChatEnd) and event.result == {"result": "native"} and event.finish_reason == "done"
    await stream.close()
    assert not fake.stops()


@pytest.mark.asyncio
async def test_headless_durable_failure_keeps_server_business_error():
    client, fake = clients()
    client.create_session = AsyncMock(return_value=Session(id="s1", intent="",  created_at="", raw={}))
    fake.before_ack = lambda sid, rid: fake.end(sid, 1, rid, status="failed", result={"err_msg": "invalid report"}, finish_reason="submit_result_invalid")
    with pytest.raises(HeadlessError, match="invalid report") as error:
        await client.headless.run("task", timeout_secs=1)
    assert error.value.detail["finish_reason"] == "submit_result_invalid"
    assert not fake.stops()


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["failed", "interrupted", "stopped", "paused"])
async def test_headless_never_treats_noncompleted_result_as_success(status):
    client, fake = clients()
    client.create_session = AsyncMock(return_value=Session(id="s1", intent="",  created_at="", raw={}))
    fake.before_ack = lambda sid, rid: fake.end(sid, 1, rid, status=status, result={"result": "partial"}, finish_reason="stopped")
    with pytest.raises(HeadlessError, match=status):
        await client.headless.run("task", timeout_secs=1)
    assert not fake.stops()


@pytest.mark.asyncio
async def test_headless_wraps_matching_async_preparation_error_before_ack():
    client, fake = clients()
    client.create_session = AsyncMock(return_value=Session(id="s1", intent="",  created_at="", raw={}))
    fake.before_ack = lambda sid, rid: fake.handlers["system:error"]({
        "session_id": sid, "chat_run_id": rid, "message": "prepare failed",
    })
    with pytest.raises(HeadlessError, match="prepare failed") as error:
        await client.headless.run("task", timeout_secs=1)
    assert error.value.detail["chat_run_id"] == "run-1"
    assert fake.stops() == [{"session_id": "s1", "chat_run_id": "run-1"}]


@pytest.mark.asyncio
async def test_external_close_during_send_ack_keeps_late_stop_callback():
    client, fake = clients()
    fake.auto_ack = False
    stream = client.chat("s1", "task")
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    closing = asyncio.create_task(stream.close())
    await asyncio.sleep(0)
    assert not closing.done()
    assert not any(name == "session:unsubscribe" for name, _ in fake.emits)
    fake.acks[0]({"status": "accepted", "chat_run_id": "run-1"})
    await closing
    with pytest.raises(StopAsyncIteration):
        await pending
    assert fake.stops() == [{"session_id": "s1", "chat_run_id": "run-1"}]


@pytest.mark.asyncio
async def test_client_close_keeps_connection_until_all_same_session_acks_are_stopped():
    client, fake = clients()
    fake.auto_ack = False
    streams = [client.chat("s1", message) for message in ("first", "second")]
    pending = [asyncio.create_task(anext(stream)) for stream in streams]
    assert [await fake.sent.get(), await fake.sent.get()] == ["run-1", "run-2"]
    pending[0].cancel()
    await asyncio.sleep(0)
    closing = asyncio.create_task(client._socket.close())
    await asyncio.sleep(0)
    assert fake.connected and not closing.done()
    with pytest.raises(BladeChatError, match="closing"):
        await anext(client.chat("s1", "cannot start during shutdown"))
    fake.acks[1]({"status": "accepted", "chat_run_id": "run-2"})
    await asyncio.sleep(0)
    assert fake.connected and not closing.done()
    fake.acks[0]({"status": "accepted", "chat_run_id": "run-1"})
    await closing
    with pytest.raises(asyncio.CancelledError):
        await pending[0]
    with pytest.raises(StopAsyncIteration):
        await pending[1]
    assert sorted(fake.stops(), key=lambda value: value["chat_run_id"]) == [
        {"session_id": "s1", "chat_run_id": "run-1"},
        {"session_id": "s1", "chat_run_id": "run-2"},
    ]
    assert fake.emits[-1] == ("disconnect", {})


@pytest.mark.asyncio
async def test_client_close_with_known_id_sends_stop_before_disconnect():
    client, fake = clients()
    stream = client.chat("s1", "task")
    await stream.__aenter__()
    await client._socket.close()
    assert fake.stops() == [{"session_id": "s1", "chat_run_id": "run-1"}]
    assert fake.emits[-1] == ("disconnect", {})


@pytest.mark.asyncio
async def test_lost_ack_close_uses_original_deadline_and_warns_without_guessing(monkeypatch, caplog):
    from blade_agent_kit import _socket
    monkeypatch.setattr(_socket, "_ACK_TIMEOUT_SECONDS", 0.05)
    client, fake = clients()
    fake.auto_ack = False
    stream = client.chat("s1", "task")
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    await stream.close()
    with pytest.raises(StopAsyncIteration):
        await pending
    stream._send_ack_deadline = asyncio.get_running_loop().time() - 1
    await asyncio.wait_for(client._socket.close(), timeout=0.2)
    assert not fake.connected and not fake.stops()
    assert "run acceptance and targeted stop are unconfirmed" in caplog.text


@pytest.mark.asyncio
async def test_client_close_handles_late_rejection_without_stop():
    client, fake = clients()
    fake.auto_ack = False
    stream = client.chat("s1", "task")
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    closing = asyncio.create_task(client._socket.close())
    await asyncio.sleep(0)
    fake.acks[0]({"status": "error", "message": "busy"})
    await closing
    await asyncio.gather(pending, return_exceptions=True)
    assert not fake.connected and not fake.stops()


@pytest.mark.asyncio
async def test_cancelled_client_close_finishes_bounded_cleanup_before_disconnect():
    client, fake = clients()
    fake.auto_ack = False
    stream = client.chat("s1", "task")
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    closing = asyncio.create_task(client._socket.close())
    await asyncio.sleep(0)
    closing.cancel()
    with pytest.raises(asyncio.CancelledError):
        await closing
    assert fake.connected
    fake.acks[0]({"status": "accepted", "chat_run_id": "run-1"})
    await client._socket.close()
    await asyncio.gather(pending, return_exceptions=True)
    assert fake.stops() == [{"session_id": "s1", "chat_run_id": "run-1"}]
    assert fake.emits[-1] == ("disconnect", {})


@pytest.mark.asyncio
async def test_disconnect_grace_also_wakes_pending_send_ack():
    client, fake = clients()
    fake.auto_ack = False
    client._socket._reconnect_grace_seconds = 0
    pending = asyncio.create_task(client.run("s1", "task", RunOptions(timeout_secs=5)))
    await fake.sent.get()
    fake.connected = False
    fake.handlers["disconnect"]()
    with pytest.raises(BladeChatError, match="socket disconnected"):
        await asyncio.wait_for(pending, timeout=1)
    assert not fake.stops()


@pytest.mark.asyncio
async def test_shared_session_reconnect_uses_oldest_observer_cursor():
    client, fake = clients()
    first = client.subscribe("s1")
    await first.__aenter__()
    fake.raw("s1", record(10, "context"))
    second = client.subscribe("s1")
    await second.__aenter__()
    second._enqueue_wire([record(5, "context")])
    before = len(fake.emits)
    await client._socket._restore_subscriptions()
    assert fake.emits[before:] == [("session:subscribe", {
        "session_id": "s1", "event_format": "log", "after_sequence": 0, "after_log_seq": 5, "resume": True,
    })]
    await first.close()
    assert not any(name == "session:unsubscribe" for name, _ in fake.emits)
    await second.close()
    assert [name for name, _ in fake.emits].count("session:unsubscribe") == 1


def test_cursor_ignores_malformed_envelopes_and_resets_delta_epoch():
    cursor = LogCursor()
    delta: dict[str, Any] = {"type": "log:delta", "step_log_seq": 2, "delta_seq": 1, "payload": {"events": [{"type": "delta", "payload": {}}]}}
    assert len(cursor.consume([delta, delta])) == 1
    assert cursor.consume([record(True, "message"), {"type": "log:record", "log_seq": 8, "payload": {"events": "wrong"}}]) == []
    assert cursor.sequence == 0
    reset = {"type": "log:retract", "payload": {}}
    assert cursor.consume([reset, delta]) == [reset, *delta["payload"]["events"]]
    truncation = record(3, "truncate")
    truncation["payload"]["epoch"] = 3
    assert cursor.consume([truncation]) == [] and cursor.sequence == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["stopping", "stopped", "idle", "done", "interrupted"])
async def test_stop_ack_accepts_documented_native_status_without_echoed_id(status, caplog):
    client, fake = clients()
    fake.stop_reply = {"status": status}
    stream = client.chat("s1", "task")
    await stream.__aenter__()
    await asyncio.gather(stream.close(), stream.close(), client._socket.close())
    assert len(fake.stops()) == 1 and "unconfirmed" not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("reply", [
    None, {}, {"status": "error", "message": "owner unavailable"},
    {"status": "accepted"}, {"status": "stopping", "ok": False},
    {"status": "stopping", "chat_run_id": "another-run"},
], ids=["missing", "empty", "rejected", "unknown-status", "not-ok", "wrong-run"])
async def test_stop_ack_failure_warns_and_is_never_retried(reply, caplog):
    client, fake = clients()
    fake.auto_stop_ack = False
    stream = client.chat("s1", "task")
    await stream.__aenter__()
    closing = asyncio.create_task(stream.close())
    await fake.stop_sent.get()
    assert not closing.done()
    assert not any(name == "session:unsubscribe" for name, _ in fake.emits)
    fake.stop_acks[0](reply)
    await closing
    await stream.close()
    await client._socket.close()
    assert len(fake.stops()) == 1
    assert "targeted stop unconfirmed" in caplog.text


@pytest.mark.asyncio
async def test_same_session_closes_share_ack_attempts_and_retain_route_until_last_ack():
    client, fake = clients()
    fake.auto_stop_ack = False
    first, second = client.chat("s1", "first"), client.chat("s1", "second")
    await first.__aenter__()
    await second.__aenter__()
    closes = [asyncio.create_task(first.close()), asyncio.create_task(first.close()),
              asyncio.create_task(second.close()), asyncio.create_task(client._socket.close())]
    assert {tuple(sorted((await fake.stop_sent.get()).items())) for _ in range(2)} == {
        tuple(sorted({"session_id": "s1", "chat_run_id": run}.items())) for run in ["run-1", "run-2"]}
    assert not any(name == "session:unsubscribe" for name, _ in fake.emits)
    fake.stop_acks[0]({"status": "stopping"})
    await closes[0]
    assert not closes[-1].done() and fake.connected
    assert not any(name == "session:unsubscribe" for name, _ in fake.emits)
    fake.stop_acks[1]({"status": "stopping"})
    await asyncio.gather(*closes)
    assert len(fake.stops()) == 2
    assert [name for name, _ in fake.emits].count("session:unsubscribe") == 1
    assert fake.emits[-1] == ("disconnect", {})


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True], ids=["timeout", "cancel"])
async def test_stop_rejection_preserves_original_timeout_or_cancellation(cancel, caplog):
    client, fake = clients()
    fake.auto_stop_ack = False
    task = asyncio.create_task(client.run("s1", "task", RunOptions(timeout_secs=0.01 if not cancel else 1)))
    await fake.sent.get()
    if cancel:
        task.cancel("original caller cancellation")
    await fake.stop_sent.get()
    fake.stop_acks[0]({"status": "error", "message": "owner unavailable"})
    with pytest.raises(asyncio.CancelledError if cancel else TimeoutError) as error:
        await task
    if cancel:
        assert error.value.args == ("original caller cancellation",)
    else:
        assert str(error.value) == "run timed out after 0.01s"
    assert "owner unavailable" in caplog.text and "unconfirmed" in caplog.text
    assert any(record.levelname == "WARNING" and "unconfirmed" in record.message for record in caplog.records)
    assert len(fake.stops()) == 1


@pytest.mark.asyncio
async def test_late_ticket_acquires_lease_before_peer_close(monkeypatch):
    from blade_agent_kit import _socket
    monkeypatch.setattr(_socket, "_ACK_TIMEOUT_SECONDS", 0.02)
    client, fake = clients()
    observer = client.subscribe("s1")
    await observer.__aenter__()
    fake.auto_ack = False
    fake.auto_stop_ack = False
    stream = client.chat("s1", "task")
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    await stream.close()
    with pytest.raises(StopAsyncIteration):
        await pending
    fake.acks[0]({"status": "accepted", "chat_run_id": "late-run"})
    await observer.close()
    assert await fake.stop_sent.get() == {"session_id": "s1", "chat_run_id": "late-run"}
    assert not any(name == "session:unsubscribe" for name, _ in fake.emits)
    fake.stop_acks[0]({"status": "stopping", "chat_run_id": "late-run"})
    await stream._stop_task
    assert [name for name, _ in fake.emits].count("session:unsubscribe") == 1
    assert not client._socket._subs


@pytest.mark.asyncio
async def test_late_send_ack_leaves_only_remaining_cleanup_budget(monkeypatch, caplog):
    from blade_agent_kit import _socket
    monkeypatch.setattr(_socket, "_ACK_TIMEOUT_SECONDS", 0.12)
    client, fake = clients()
    fake.auto_ack = fake.auto_stop_ack = False
    stream = client.chat("s1", "task")
    budgets = []
    original = stream._send_targeted_stop

    async def capture_budget(timeout):
        budgets.append(timeout)
        await original(timeout)

    monkeypatch.setattr(stream, "_send_targeted_stop", capture_budget)
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    closing = asyncio.create_task(stream.close())
    asyncio.get_running_loop().call_later(0.08, fake.acks[0], {"status": "accepted", "chat_run_id": "mine"})
    await asyncio.wait_for(closing, timeout=0.3)
    with pytest.raises(StopAsyncIteration):
        await pending
    assert len(budgets) == 1 and 0 < budgets[0] < 0.08
    assert len(fake.stops()) == 1 and "unconfirmed" in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("expiry", ["send", "cleanup"])
async def test_ack_at_deadline_transfers_lease_before_cleanup_releases_it(monkeypatch, expiry):
    from blade_agent_kit import _socket
    monkeypatch.setattr(_socket, "_ACK_TIMEOUT_SECONDS", 0.03)
    client, fake = clients()
    fake.auto_ack = fake.auto_stop_ack = False
    stream = client.chat("s1", "task")
    pending = asyncio.create_task(anext(stream))
    await fake.sent.get()
    loop = asyncio.get_running_loop()
    stream._send_ack_deadline = loop.time() - 1 if expiry == "send" else loop.time() + 10
    closing = asyncio.create_task(stream.close())
    await asyncio.sleep(0)
    if expiry == "send":
        loop.call_soon(fake.acks[0], {"status": "accepted", "chat_run_id": "mine"})
    else:
        loop.call_at(stream._close_deadline, fake.acks[0], {"status": "accepted", "chat_run_id": "mine"})
    await asyncio.wait_for(fake.stop_sent.get(), 0.2)
    assert not any(name == "session:unsubscribe" for name, _ in fake.emits)
    fake.stop_acks[0]({"status": "stopping", "chat_run_id": "mine"})
    await closing
    await stream._stop_task
    with pytest.raises(StopAsyncIteration):
        await pending
    assert [name for name, _ in fake.emits].count("session:unsubscribe") == 1
