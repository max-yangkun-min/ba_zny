"""Bridge: Engine EventHandler -> Socket.IO room emitter."""

from __future__ import annotations

import asyncio

import socketio

from blade_agent.core.events import Event, EventHandler
from blade_agent.host.projections import PatchEnvelope, ProjectionBuilder

_FORWARDED_CONTROL_EVENTS = frozenset(
    {
        "artifact:created",
        "artifact:updated",
        "bg:started",
        "bg:tasks_completed",
        "chat:start",
        "chat:end",
        "skills:changed",
        "system:error",
        "session:rewind",
        "task:updated",
        "task:synced",
    }
)


class SocketBridge(EventHandler):
    """Implements EventHandler protocol, emits events to a Socket.IO room."""

    def __init__(
        self,
        sio: socketio.AsyncServer,
        session_id: str,
        *,
        projection_builder: ProjectionBuilder | None = None,
    ) -> None:
        self.sio = sio
        self.session_id = session_id
        self._projection_builder = projection_builder or ProjectionBuilder()

    def on_event(self, event: Event) -> None:
        if event.type in _FORWARDED_CONTROL_EVENTS:
            payload = (
                {**event.payload, "session_id": event.session_id}
                if event.session_id
                else dict(event.payload)
            )
            asyncio.create_task(self.sio.emit(event.type, payload, room=self.session_id))

        projection = self._projection_builder.on_event(event)
        if projection is None:
            return
        if isinstance(projection, PatchEnvelope):
            payload = projection.model_dump(mode="json")
            payload["session_id"] = event.session_id or self.session_id
            asyncio.create_task(self.sio.emit("turn:patch", payload, room=self.session_id))
            return
        payload = projection.model_dump(mode="json")
        payload["session_id"] = event.session_id or self.session_id
        channel = "turn:start" if projection.status == "streaming" else "turn:end"
        asyncio.create_task(self.sio.emit(channel, payload, room=self.session_id))
