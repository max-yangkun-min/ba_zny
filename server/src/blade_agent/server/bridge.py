"""Bridge: Engine EventHandler -> Socket.IO room emitter."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

import socketio

from blade_agent.core.events import Event, EventHandler
from blade_agent.host.projections import PatchEnvelope, ProjectionBuilder, TurnProjection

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
        # ship-attack v2：首次触发 skill 自动绑定后通知前端同步 intent / bound_skill_id，
        # 避免成果表改名需要刷新才能看到（见 engine._maybe_bind_first_skill）
        "session:updated",
        "task:updated",
        "task:synced",
    }
)
_VIEWER_CONTROL_EVENTS = frozenset({"chat:start", "chat:end", "session:rewind"})
_COMPACTION_EVENTS = frozenset(
    {
        "compaction:start",
        "compaction:progress",
        "compaction:end",
        "compaction:abort",
        "compaction:error",
    }
)
_VIEWER_PROJECTION_EVENTS = frozenset(
    {
        "memory:inject:done",
        "memory:inject:none",
        "loop:turn",
        "mode:change",
        "plan:status:update",
        "llm:thinking:delta",
        "llm:content:delta",
        "llm:tool_call:created",
        "llm:response:done",
        "tool:result:done",
        "tool:approval:required",
        "loop:child_pause",
        "loop:ask_user_answer",
        "chat:end",
        *_COMPACTION_EVENTS,
    }
)


def shared_viewer_room(session_id: str) -> str:
    return f"{session_id}:shared"


def create_socket_bridge(
    sio: socketio.AsyncServer,
    engine: Any,
    session_id: str,
) -> "SocketBridge":
    """Create the standard Socket.IO projection bridge for a session run."""
    def sequence_provider() -> int:
        return engine.session_manager.next_sequence(session_id)

    projection_builder = ProjectionBuilder(
        engine.display_name_for_tool,
        sequence_provider=sequence_provider,
    )
    viewer_projection_builder = ProjectionBuilder(
        engine.display_name_for_tool,
        sequence_provider=sequence_provider,
    )
    session_manager = getattr(engine, "session_manager", None)
    history_store_factory = getattr(session_manager, "history_store", None)
    if callable(history_store_factory):
        history_store = history_store_factory(session_id)
        projection_builder.bootstrap(history_store)  # type: ignore[arg-type]
        viewer_projection_builder.bootstrap(history_store)  # type: ignore[arg-type]
    session = engine.get_session(session_id)
    return SocketBridge(
        sio,
        session_id,
        projection_builder=projection_builder,
        viewer_projection_builder=viewer_projection_builder,
        is_session_shared=lambda sid: bool(
            (shared_session := engine.get_session(sid)) and shared_session.shared
        ),
        solution_id=getattr(session, "solution_id", None),
        template_id=getattr(session, "template_id", None),
    )


class SocketBridge(EventHandler):
    """Implements EventHandler protocol, emits events to a Socket.IO room."""

    def __init__(
        self,
        sio: socketio.AsyncServer,
        session_id: str,
        *,
        projection_builder: ProjectionBuilder | None = None,
        viewer_projection_builder: ProjectionBuilder | None = None,
        is_session_shared: Callable[[str], bool] | None = None,
        solution_id: str | None = None,
        template_id: str | None = None,
    ) -> None:
        self.sio = sio
        self.session_id = session_id
        self._projection_builder = projection_builder or ProjectionBuilder()
        self._viewer_projection_builder = viewer_projection_builder or ProjectionBuilder()
        self._is_session_shared = is_session_shared or (lambda _session_id: False)
        self._solution_id = solution_id
        self._template_id = template_id
        self.chat_started = False
        self.chat_ended = False

    def on_event(self, event: Event) -> None:
        if event.type == "chat:start":
            self.chat_started = True
        elif event.type == "chat:end":
            self.chat_ended = True

        if event.type in _FORWARDED_CONTROL_EVENTS:
            payload = (
                {**event.payload, "session_id": event.session_id}
                if event.session_id
                else dict(event.payload)
            )
            asyncio.create_task(self.sio.emit(event.type, payload, room=self.session_id))
            if event.type in _VIEWER_CONTROL_EVENTS and self._is_session_shared(self.session_id):
                asyncio.create_task(
                    self.sio.emit(
                        event.type,
                        payload,
                        room=shared_viewer_room(self.session_id),
                    )
                )

        projection = self._projection_builder.on_event(event)
        if projection is None:
            viewer_projection = None
        else:
            self._emit_projection_result(
                projection,
                event,
                room=self.session_id,
                as_patch=event.type in _COMPACTION_EVENTS,
            )
            viewer_projection = None

        if event.type in _VIEWER_PROJECTION_EVENTS:
            viewer_projection = self._viewer_projection_builder.on_event(event)

        if viewer_projection is not None and self._is_session_shared(self.session_id):
            self._emit_projection_result(
                viewer_projection,
                event,
                room=shared_viewer_room(self.session_id),
                as_patch=event.type in _COMPACTION_EVENTS,
            )

    def _emit_projection_result(
        self,
        projection: PatchEnvelope | TurnProjection | list[PatchEnvelope | TurnProjection],
        event: Event,
        *,
        room: str,
        as_patch: bool = False,
    ) -> None:
        projections = projection if isinstance(projection, list) else [projection]
        for item in projections:
            self._emit_projection(item, event, room=room, as_patch=as_patch)

    def _emit_projection(
        self,
        projection: PatchEnvelope | TurnProjection,
        event: Event,
        *,
        room: str,
        as_patch: bool = False,
    ) -> None:
        if isinstance(projection, PatchEnvelope):
            payload = projection.model_dump(mode="json")
            payload["session_id"] = event.session_id or self.session_id
            asyncio.create_task(self.sio.emit("turn:patch", payload, room=room))
            return

        payload = projection.model_dump(mode="json")
        payload["session_id"] = event.session_id or self.session_id
        payload["solution_id"] = self._solution_id
        payload["template_id"] = self._template_id
        if as_patch:
            asyncio.create_task(
                self.sio.emit(
                    "turn:patch",
                    {
                        "sequence": projection.sequence,
                        "turn_id": projection.turn_id,
                        "loop_id": projection.loop_id,
                        "patch_type": "sync",
                        "data": {"turn": payload},
                        "session_id": payload["session_id"],
                    },
                    room=room,
                )
            )
            return
        channel = "turn:start" if projection.status == "streaming" else "turn:end"
        asyncio.create_task(self.sio.emit(channel, payload, room=room))
