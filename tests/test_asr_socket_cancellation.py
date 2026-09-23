from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
import socketio

from blade_agent.server import socketio_handlers


@pytest.mark.asyncio
async def test_stop_during_asr_start_prevents_late_bridge_registration(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    started = asyncio.Event()
    release = asyncio.Event()
    stopped = asyncio.Event()

    class Bridge:
        async def start(self) -> None:
            started.set()
            await release.wait()

        async def stop(self) -> None:
            stopped.set()

    bridge = Bridge()
    monkeypatch.setattr(socketio_handlers, "_asr_bridges", {})
    monkeypatch.setattr(socketio_handlers, "_asr_pending", {})
    monkeypatch.setattr(socketio_handlers, "get_user_db", lambda: None)
    monkeypatch.setattr(
        socketio_handlers,
        "AsrSettingsStore",
        lambda _db: SimpleNamespace(load=lambda: object()),
    )
    monkeypatch.setattr(socketio_handlers, "resolve_asr_provider", lambda _settings: "test")
    monkeypatch.setattr(socketio_handlers, "build_asr_bridge", lambda *_args, **_kwargs: bridge)
    sio = socketio.AsyncServer(async_mode="asgi")
    socketio_handlers.register_handlers(sio)
    emitted: list[str] = []

    async def emit(event: str, *_args: object, **_kwargs: object) -> None:
        emitted.append(event)

    monkeypatch.setattr(sio, "emit", emit)
    task = asyncio.create_task(sio.handlers["/"]["asr:start"]("sid", {"request_id": "req-1"}))
    await asyncio.wait_for(started.wait(), timeout=1)
    await sio.handlers["/"]["asr:stop"]("sid", {"request_id": "req-1"})
    release.set()
    await asyncio.wait_for(task, timeout=1)

    assert stopped.is_set()
    assert "asr:ready" not in emitted
    assert socketio_handlers._asr_bridges == {}
    assert socketio_handlers._asr_pending == {}
