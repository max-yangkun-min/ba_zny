"""Event system for core engine observability."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Protocol

from pydantic import BaseModel, Field


class Event(BaseModel):
    """Event emitted by the core engine.

    Type uses colon-separated hierarchy: ``domain:action:phase``.
    Domains: session, plan, exec, skill, llm, system.
    """

    type: str
    payload: dict[str, Any] = Field(default_factory=dict)
    timestamp: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    session_id: str = ""


class EventHandler(Protocol):
    """Protocol for receiving engine events."""

    def on_event(self, event: Event) -> None: ...


class NullEventHandler:
    """No-op event handler used when none is provided."""

    def on_event(self, event: Event) -> None:
        pass


def emit(
    handler: EventHandler | None, event_type: str, session_id: str = "", **payload: Any
) -> None:
    """Helper to emit an event, tolerating None handler."""
    if handler is None:
        return
    handler.on_event(Event(type=event_type, session_id=session_id, payload=payload))
