"""Bridge: Engine EventHandler -> Socket.IO room emitter."""

from __future__ import annotations

import asyncio

import socketio

from blade_agent.core.events import Event, EventHandler


class SocketBridge(EventHandler):
    """Implements EventHandler protocol, emits events to a Socket.IO room."""

    def __init__(self, sio: socketio.AsyncServer, session_id: str) -> None:
        self.sio = sio
        self.session_id = session_id

    def on_event(self, event: Event) -> None:
        # Fire-and-forget async emit to the session room
        asyncio.create_task(
            self.sio.emit(event.type, event.payload, room=self.session_id)
        )
