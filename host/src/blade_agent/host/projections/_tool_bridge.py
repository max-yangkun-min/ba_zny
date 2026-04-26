"""Helpers for attaching tool_bridge blocks."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any
from uuid import uuid4

from .._tool_bridge_meta import extract_tool_bridge_payload
from ._state import TurnState as _TurnState
from .types import ContentBlock, TurnProjection


def _extract_bridge_payload(entry: dict[str, Any]) -> tuple[str, dict[str, Any] | None]:
    tool_call_id = str(entry.get("tool_call_id") or "")
    bridge = entry.get("bridge")
    return tool_call_id, dict(bridge) if isinstance(bridge, dict) else None


def attach_tool_bridge_block(state: _TurnState, entry: dict[str, Any]) -> None:
    tool_call_id, bridge = _extract_bridge_payload(entry)
    if bridge is None:
        return
    state.blocks.append(
        ContentBlock(
            type="tool_bridge",
            content=bridge,
            tool_call_id=tool_call_id or None,
        )
    )


def attach_tool_bridge_to_projection(projection: TurnProjection, entry: dict[str, Any]) -> None:
    tool_call_id, bridge = _extract_bridge_payload(entry)
    if bridge is None:
        return
    projection.blocks.append(
        ContentBlock(
            type="tool_bridge",
            content=bridge,
            tool_call_id=tool_call_id or None,
        )
    )


def handle_tool_bridge_event(state: _TurnState, payload: dict[str, Any]) -> None:
    bridge = payload.get("bridge")
    if not isinstance(bridge, dict):
        return
    attach_tool_bridge_block(
        state,
        {
            "tool_call_id": str(payload.get("tool_call_id") or ""),
            "bridge": dict(bridge),
        },
    )


def find_history_projection_for_tool_call(
    projections: list[TurnProjection],
    loop_id: str,
    tool_call_id: str,
) -> TurnProjection | None:
    for projection in reversed(projections):
        if projection.role != "assistant" or projection.loop_id != loop_id:
            continue
        if any(tool_call.id == tool_call_id for tool_call in projection.tool_calls):
            return projection
    return None


def apply_history_tool_bridge_entry(
    projections: list[TurnProjection],
    entry: dict[str, Any],
    *,
    next_sequence: Callable[[], int],
) -> None:
    raw = entry.get("data")
    data = raw if isinstance(raw, dict) else {}
    loop_id = str(entry.get("loop_name") or "root")
    tool_call_id = str(data.get("tool_call_id") or "")
    bridge = data.get("bridge")
    if tool_call_id and isinstance(bridge, dict):
        projection = find_history_projection_for_tool_call(projections, loop_id, tool_call_id)
        if projection is not None:
            attach_tool_bridge_to_projection(projection, data)
            return
    turn_id = str(entry.get("id") or f"tool_bridge:{uuid4().hex[:8]}")
    projections.append(
        TurnProjection(
            id=turn_id,
            sequence=next_sequence(),
            turn_id=turn_id,
            loop_id=loop_id,
            role="assistant",
            status="completed",
            blocks=[
                ContentBlock(
                    type="tool_bridge",
                    content=dict(bridge) if isinstance(bridge, dict) else {},
                    tool_call_id=tool_call_id or None,
                )
            ],
            tool_calls=[],
            model=None,
            usage=None,
            duration_ms=0,
        )
    )


def sanitize_tool_result_content(content: str) -> str:
    sanitized, _ = extract_tool_bridge_payload(content)
    return sanitized
