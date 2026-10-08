"""Public subscription protocol through the runner port and Go wire transport."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from tests._helpers.socket import BusinessSocketStub

from blade_agent.host.runner_port import RunState
from blade_agent.server import socketio_handlers
from blade_agent.server.log_subscription import LogSubscription


@pytest_asyncio.fixture
async def runner_socket(monkeypatch: pytest.MonkeyPatch):
    """Mock service boundaries, not the retired Python runtime/projector.

    Go reader parity is covered in runner_log_subscription_test.go. These tests
    exercise the real authorized Socket.IO handlers and LogSubscription using
    their actual Go response envelopes.
    """
    sio = BusinessSocketStub(async_mode="asgi")
    entered, left, emitted, calls = [], [], [], []
    polled = asyncio.Event()
    completed = asyncio.Event()
    original_poll = LogSubscription.poll

    async def observed_poll(subscription):
        try:
            return await original_poll(subscription)
        finally:
            completed.set()

    monkeypatch.setattr(LogSubscription, "poll", observed_poll)
    data = SimpleNamespace(records=[], rows=[])
    adapter = SimpleNamespace(state=AsyncMock(return_value=RunState("session01")))

    class Client:
        async def request(self, operation, payload, **kwargs):
            calls.append((operation, payload))
            if operation == "state":
                return {"source": "runner", "status": "created"}
            if operation == "log-read":
                return {
                    "records": [
                        record
                        for record in data.records
                        if record["log_seq"] > payload["after_log_seq"]
                    ]
                }
            if operation == "log-project":
                # The Go adapter returns the existing raw event wire, with its
                # step-start identity. Python must only wrap/deliver it.
                return {
                    "events": [
                        {
                            "type": "loop:turn",
                            "payload": {"turn_id": "turn1", "loop_name": "root"},
                        },
                        {
                            "type": "llm:content:delta",
                            "payload": {"content": "hello", "loop_name": "root"},
                        },
                    ]
                }
            return {"ok": True}

    class Redis:
        async def xrevrange(self, *args, **kwargs):
            return []

        async def xread(self, *args, **kwargs):
            import json

            rows, data.rows = data.rows, []
            polled.set()
            return [
                (
                    "sess:{session01}:evt",
                    [
                        (str(index + 1) + "-0", {"payload": json.dumps(row)})
                        for index, row in enumerate(rows)
                    ],
                )
            ]

    session = SimpleNamespace(user_id="user-1", shared=False)
    engine = SimpleNamespace(
        get_session=lambda sid: session, get_session_sandbox=lambda sid: None
    )
    monkeypatch.setattr(socketio_handlers, "get_engine", lambda: engine)
    monkeypatch.setattr(
        socketio_handlers, "ensure_session_user_home", lambda *args: None
    )
    monkeypatch.setattr(
        socketio_handlers,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda sid: None),
    )
    monkeypatch.setattr(socketio_handlers, "get_runner_adapter", lambda: adapter)
    monkeypatch.setattr(socketio_handlers, "get_runner_internal_client", Client)
    monkeypatch.setattr(socketio_handlers, "get_runner_redis", Redis)
    monkeypatch.setattr(
        socketio_handlers,
        "get_session_message_queue",
        lambda: SimpleNamespace(set_run_starter=lambda handler: None),
    )
    monkeypatch.setattr(
        socketio_handlers,
        "_is_session_owned_by_current_service",
        AsyncMock(return_value=(True, None)),
    )

    async def enter(sid, room):
        entered.append((sid, room))

    async def leave(sid, room):
        left.append((sid, room))

    async def emit(event, payload, to=None, **kwargs):
        emitted.append((event, payload, to))

    sio.get_session = AsyncMock(return_value={"user_id": "user-1"})
    sio.enter_room, sio.leave_room, sio.emit = enter, leave, emit
    socketio_handlers.register_handlers(sio)
    yield SimpleNamespace(
        sio=sio,
        entered=entered,
        left=left,
        emitted=emitted,
        calls=calls,
        data=data,
        polled=polled,
        completed=completed,
        adapter=adapter,
    )
    await socketio_handlers.close_runner_log_subscriptions()


@pytest.mark.asyncio
async def test_owner_subscribe_defaults_to_raw_room(runner_socket) -> None:
    fixture = runner_socket
    result = await fixture.sio.handlers["/"]["session:subscribe"](
        "sid-owner", {"session_id": "session01"}
    )
    await asyncio.wait_for(fixture.polled.wait(), 1)
    assert result is not None and result["ok"] is True
    # Ordinary room membership retains non-run business notices. Runner events
    # go directly to this authorized socket, not the legacy token room/bridge.
    assert fixture.entered == [("sid-owner", "session01")]
    assert all(
        name == "turn:events" and target == "sid-owner"
        for name, _, target in fixture.emitted
    )
    reads = [payload for operation, payload in fixture.calls if operation == "log-read"]
    assert reads[0]["include_context"] is True
    assert reads[0]["after_log_seq"] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "option, overlay_expected",
    [
        ({"internal_stream_tokens": False}, False),
        ({"stream_tokens": False}, True),
    ],
    ids=["internal-lite", "legacy-public-falls-back-to-normal"],
)
async def test_only_internal_web_can_disable_token_overlay(
    runner_socket, option, overlay_expected
) -> None:
    fixture = runner_socket
    fixture.data.rows = [
        {
            "session_id": "session01",
            "kind": "llm_delta",
            "step_log_seq": 1,
            "delta_seq": 1,
            "payload": {"content": "hello"},
        }
    ]
    result = await fixture.sio.handlers["/"]["session:subscribe"](
        "sid-owner", {"session_id": "session01", **option}
    )
    # Await the actual poll, including off-thread Redis decoding and delivery.
    await asyncio.wait_for(fixture.completed.wait(), 1)
    assert result is not None and result["ok"] is True
    overlays = [
        wire
        for _, payload, _ in fixture.emitted
        for wire in payload.get("events", [])
        if wire["type"] == "log:delta"
    ]
    assert bool(overlays) is overlay_expected
    assert fixture.entered == [("sid-owner", "session01")]
    if overlays:
        assert [wire["type"] for wire in overlays[0]["payload"]["events"]] == [
            "loop:turn",
            "llm:content:delta",
        ]


@pytest.mark.asyncio
async def test_projection_subscription_is_rejected(runner_socket) -> None:
    fixture = runner_socket
    result = await fixture.sio.handlers["/"]["session:subscribe"](
        "sid-owner", {"session_id": "session01", "event_format": "projection"}
    )
    assert result is None
    assert not fixture.calls


@pytest.mark.asyncio
async def test_raw_reconnect_replays_terminal_chat_end(
    runner_socket, monkeypatch
) -> None:
    fixture = runner_socket
    fixture.data.records = [
        {
            "log_seq": 11,
            "kind": "run_end",
            "events": [
                {
                    "type": "chat:end",
                    "payload": {"status": "completed", "chat_run_id": "run1"},
                },
            ],
        }
    ]
    # A process-local terminal cache must never override authoritative history.
    monkeypatch.setitem(
        socketio_handlers._recent_raw_terminal_events,
        "session01",
        {
            "session_id": "session01",
            "status": "failed",
        },
    )
    await fixture.sio.handlers["/"]["session:subscribe"](
        "sid-owner",
        {
            "session_id": "session01",
            "event_format": "raw",
            "after_sequence": 900,
            "after_log_seq": 10,
            "resume": True,
        },
    )
    await asyncio.wait_for(fixture.polled.wait(), 1)
    records = [
        wire
        for _, payload, _ in fixture.emitted
        for wire in payload.get("events", [])
        if wire["type"] == "log:record"
    ]
    assert records == [
        {
            "type": "log:record",
            "log_seq": 11,
            "payload": {
                "kind": "run_end",
                "events": [
                    {
                        "type": "chat:end",
                        "payload": {"status": "completed", "chat_run_id": "run1"},
                    }
                ],
            },
        }
    ]
    assert not any(name == "chat:end" for name, _, _ in fixture.emitted)
    assert (
        next(
            payload for operation, payload in fixture.calls if operation == "log-read"
        )["after_log_seq"]
        == 10
    )
