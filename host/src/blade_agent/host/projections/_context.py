"""Context-entry events and their UI-facing turn projection."""

from __future__ import annotations

from typing import Any, Callable

from blade_agent.core.events import EventHandler, emit

from blade_agent.host.prompting.context_projector import strip_internal_context_fields

from .types import TurnProjection

CONTEXT_ENTRY_EVENT = "context:entry"
_CONTEXT_ACTIONS = frozenset({"published", "retained", "removed"})


def emit_context_entry(
    event_handler: EventHandler | None,
    *,
    session_id: str,
    entry_id: str,
    entry: dict[str, Any],
) -> None:
    """Emit the persisted Context entry used by live and history projections."""
    persisted_entry = strip_internal_context_fields(
        {
            "id": entry_id,
            "kind": entry.get("kind"),
            "loop_name": entry.get("loop_name"),
            "source": entry.get("source"),
            "message": entry.get("message"),
            "data": entry.get("data"),
        }
    )
    emit(
        event_handler,
        CONTEXT_ENTRY_EVENT,
        session_id,
        loop_name=str(entry.get("loop_name") or "root"),
        entry=persisted_entry,
    )


def build_context_turn(
    entry: dict[str, Any],
    *,
    sequence: int,
    fallback_turn_id: Callable[[], str],
) -> TurnProjection | None:
    """Build the same completed Context turn for live events and REST history."""
    if entry.get("kind") != "context":
        return None
    source = entry.get("source")
    data = entry.get("data")
    if not isinstance(source, dict) or not isinstance(data, dict):
        return None

    context_kind = source.get("kind")
    context_key = source.get("key")
    context_name = data.get("contribution_name")
    context_order = data.get("order")
    context_action = data.get("action")
    context_revision = data.get("revision")
    if not all(
        isinstance(value, str) and value
        for value in (
            context_kind,
            context_key,
            context_name,
            context_revision,
        )
    ):
        return None
    if (
        not isinstance(context_order, int)
        or isinstance(context_order, bool)
        or context_action not in _CONTEXT_ACTIONS
    ):
        return None

    display = data.get("display")
    if not isinstance(display, dict):
        display = {}
    raw_sources = display.get("sources")
    sources = list(raw_sources) if isinstance(raw_sources, list) else []
    entry_id = entry.get("id")
    message = entry.get("message")
    context_content = message.get("content") if isinstance(message, dict) else None
    turn_id = entry_id if isinstance(entry_id, str) and entry_id else fallback_turn_id()
    return TurnProjection(
        id=turn_id,
        sequence=sequence,
        turn_id=turn_id,
        loop_id=str(entry.get("loop_name") or "root"),
        kind="context",
        role="system",
        status="completed",
        blocks=[],
        tool_calls=[],
        model=None,
        usage=None,
        duration_ms=0,
        context_kind=context_kind,
        context_key=context_key,
        context_name=context_name,
        context_order=context_order,
        context_action=context_action,
        context_revision=context_revision,
        context_content=context_content,
        display_title=(
            str(display["title"]) if isinstance(display.get("title"), str) else None
        ),
        display_summary=(
            str(display["summary"])
            if isinstance(display.get("summary"), str)
            else None
        ),
        sources=sources,
    )
