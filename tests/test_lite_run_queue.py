"""A run is queued for the runtime the session actually runs in.

The two runners have different dependencies: one needs a container and a sandbox
cluster, the other needs a file service. Delivering to the wrong stream does not
fail at delivery time; it fails after a runner has claimed the work, which is
much harder to trace and leaves the session stuck. So the queue choice is
asserted directly.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from blade_agent.server import runner_dispatch, service_auth
from blade_agent.server.runner_dispatch import (
    LITE_PENDING_RUNS_STREAM,
    PENDING_RUNS_STREAM,
    deliver_run,
    pending_runs_stream,
)


def test_runtime_kind_selects_the_queue():
    assert pending_runs_stream("lite") == LITE_PENDING_RUNS_STREAM
    assert pending_runs_stream("sandbox") == PENDING_RUNS_STREAM


def test_unknown_runtime_kind_stays_on_the_sandbox_queue():
    # Every existing session predates the column, so an absent or unexpected
    # value must mean sandbox. Defaulting the other way would move live
    # conversations onto a runner that cannot start their container.
    assert pending_runs_stream(None) == PENDING_RUNS_STREAM
    assert pending_runs_stream("") == PENDING_RUNS_STREAM
    assert pending_runs_stream("something-new") == PENDING_RUNS_STREAM


def test_the_two_streams_are_distinct():
    assert LITE_PENDING_RUNS_STREAM != PENDING_RUNS_STREAM


class recordingTransport:
    """Records the stream each delivery lands on."""

    def __init__(self):
        self.streams: list[str] = []

    async def eval(self, script, key_count, key, payload):
        self.streams.append(key)
        return "1-0"


@pytest.mark.asyncio
async def test_deliver_run_targets_the_given_stream():
    transport = recordingTransport()
    ticket = runner_dispatch.RunTicket("s1", "r1")
    await deliver_run(transport, ticket, "{}", stream=LITE_PENDING_RUNS_STREAM)
    assert transport.streams == [LITE_PENDING_RUNS_STREAM]


@pytest.mark.asyncio
async def test_prepare_run_delivery_reports_the_session_queue(monkeypatch):
    """The queue is decided where the session is already loaded."""
    monkeypatch.setattr(service_auth, "_cached_key", b"01234567890123456789012345678901")
    engine = SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(
            user_id="u1", status="created", runtime_kind="lite",
        ),
        session_manager=SimpleNamespace(index=SimpleNamespace(touch=lambda session_id: None)),
    )
    ticket, payload, stream = await runner_dispatch.prepare_run_delivery(
        engine, recordingTransport(), session_id="s1", user_id="u1",
        input=runner_dispatch.ChatInput(message={"type": "text", "text": "hi"}),
    )
    assert ticket.session_id == "s1"
    assert stream == LITE_PENDING_RUNS_STREAM
    assert '"kind": "start"' in payload


def test_create_session_chain_forwards_runtime_kind():
    """The value survives every layer between the request and the index row.

    There are two ``create_session`` implementations, one delegating to the
    other. A parameter added to only one of them fails at the outer layer with a
    TypeError, and only for requests that pass it; a lite session is exactly
    such a request, so a sandbox-only test suite would never notice.
    """
    import inspect

    from blade_agent.host._engine_session_create import EngineSessionCreateMixin
    from blade_agent.host.sessions.manager import SessionManager

    for owner in (EngineSessionCreateMixin, SessionManager):
        parameters = inspect.signature(owner.create_session).parameters
        assert "runtime_kind" in parameters, f"{owner.__name__}.create_session drops runtime_kind"
        assert parameters["runtime_kind"].default == "sandbox", (
            f"{owner.__name__}.create_session must default to sandbox"
        )
