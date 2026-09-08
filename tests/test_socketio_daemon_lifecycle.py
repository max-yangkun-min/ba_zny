from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest


@pytest.mark.parametrize("has_pending", [False, True])
def test_invalidating_native_pending_request_interrupts_every_old_turn(
    monkeypatch, has_pending: bool
) -> None:
    from blade_agent.server import socketio_daemon

    done = asyncio.Event()
    monkeypatch.setattr(
        socketio_daemon,
        "_native_pending_requests",
        {"s1": {"request_id": 7}} if has_pending else {},
    )
    monkeypatch.setattr(socketio_daemon, "_native_turn_status", {})
    monkeypatch.setattr(socketio_daemon, "_native_turn_events", {"s1": done})
    monkeypatch.setattr(socketio_daemon, "_native_turn_generations", {"s1": 2})

    socketio_daemon.invalidate_native_pending_request("s1")

    assert socketio_daemon.native_pending_request("s1") is None
    assert socketio_daemon._native_turn_status["s1"] == "interrupted"
    assert done.is_set()


def test_invalidating_old_generation_preserves_newer_native_turn(monkeypatch) -> None:
    from blade_agent.server import socketio_daemon

    new_done = asyncio.Event()
    monkeypatch.setattr(
        socketio_daemon,
        "_native_pending_requests",
        {"s1": {"request_id": 7, "runtime_generation": 2}},
    )
    monkeypatch.setattr(socketio_daemon, "_native_turn_status", {"s1": "running"})
    monkeypatch.setattr(socketio_daemon, "_native_turn_events", {"s1": new_done})
    monkeypatch.setattr(socketio_daemon, "_native_turn_generations", {"s1": 3})

    socketio_daemon.invalidate_native_pending_request("s1", 2)

    assert socketio_daemon.native_pending_request("s1") is None
    assert socketio_daemon._native_turn_status["s1"] == "running"
    assert not new_done.is_set()


@pytest.mark.asyncio
async def test_closing_native_event_interrupts_without_disconnect(monkeypatch) -> None:
    from blade_agent.server import socketio_daemon

    done = asyncio.Event()
    binding = SimpleNamespace(
        daemon_id="daemon-1",
        runtime_type="native",
        runtime_state="closing",
        runtime_generation=2,
    )
    index = SimpleNamespace(
        get=lambda _session_id: (_ for _ in ()).throw(AssertionError("active lookup")),
        get_including_closed=lambda _session_id: binding,
    )
    monkeypatch.setattr(socketio_daemon, "get_session_runtime_index", lambda: index)
    monkeypatch.setattr(socketio_daemon, "_native_pending_requests", {"s1": {"request_id": 7}})
    monkeypatch.setattr(socketio_daemon, "_native_turn_status", {})
    monkeypatch.setattr(socketio_daemon, "_native_turn_events", {"s1": done})
    monkeypatch.setattr(socketio_daemon, "_native_turn_generations", {"s1": 2})

    await socketio_daemon._forward_native_event(
        {"session_id": "s1", "event_type": "llm:response:done", "payload": {}},
        daemon_id="daemon-1",
    )

    assert socketio_daemon.native_pending_request("s1") is None
    assert socketio_daemon._native_turn_status["s1"] == "interrupted"
    assert done.is_set()
