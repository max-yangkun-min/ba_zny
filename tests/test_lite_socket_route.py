"""A lite session sends through the lite queue, not the sandbox path.

The chat surface is shared: the same socket event serves both runtimes. The
server decides which runtime from the session record, because a client-chosen
runtime would place the run on a queue whose consumer cannot serve it, and that
is only discovered after a runner has claimed the work.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from blade_agent.server import socketio_chat_handlers as handlers


def test_lite_detection_reads_the_session_record():
    engine = SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(runtime_kind="lite")
    )
    assert handlers._lite_session_runtime_kind(engine, "s1") is True


def test_sandbox_session_is_not_lite():
    engine = SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(runtime_kind="sandbox")
    )
    assert handlers._lite_session_runtime_kind(engine, "s1") is False


def test_unknown_runtime_kind_is_not_lite():
    # Every session created before the column existed is a sandbox session.
    # Treating an unknown value as lite would move live conversations onto a
    # runner that cannot start their container.
    engine = SimpleNamespace(get_session=lambda session_id: SimpleNamespace())
    assert handlers._lite_session_runtime_kind(engine, "s1") is False


def test_missing_session_is_not_lite():
    engine = SimpleNamespace(get_session=lambda session_id: None)
    assert handlers._lite_session_runtime_kind(engine, "absent") is False


@pytest.mark.asyncio
async def test_lite_send_records_the_message_before_queueing(monkeypatch):
    """Order matters: the runner reads the message from history.

    Recording after queueing leaves a window where a claimed run has nothing to
    send, and the failure surfaces as invalid_request with the client already
    acknowledged.
    """
    calls: list[str] = []
    session = SimpleNamespace(user_id="u1", runtime_kind="lite")
    engine = SimpleNamespace(get_session=lambda session_id: session)
    monkeypatch.setattr(handlers, "get_engine", lambda: engine)

    def record(*args, **kwargs):
        calls.append("record")

    ticket = SimpleNamespace(run_id="ex_1")
    adapter = SimpleNamespace(
        submit=lambda request: _record_then("submit", calls, ticket)
    )
    monkeypatch.setattr(handlers, "_record_lite_user_message", record)
    monkeypatch.setattr(handlers, "get_runner_adapter", lambda: adapter)

    result = await handlers._send_lite_message(None, None, "s1", "hi", None, "req-1")
    assert calls == ["record", "submit"]
    assert result == {"status": "accepted", "chat_run_id": "ex_1"}


async def _record_then(label, calls, value):
    calls.append(label)
    return value
