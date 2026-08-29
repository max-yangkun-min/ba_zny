"""Helpers for attaching tool_bridge blocks."""

from __future__ import annotations

from typing import Any

from .._tool_bridge_meta import extract_tool_bridge_payload
from ._state import TurnState as _TurnState
from .types import ContentBlock, TurnProjection


def _extract_bridge_payload(
    entry: dict[str, Any],
) -> tuple[str, str | None, dict[str, Any] | None]:
    tool_call_id = str(entry.get("tool_call_id") or "")
    delivery_id = str(entry.get("delivery_id") or "") or None
    bridge = entry.get("bridge")
    return tool_call_id, delivery_id, dict(bridge) if isinstance(bridge, dict) else None


def attach_tool_bridge_block(state: _TurnState, entry: dict[str, Any]) -> None:
    tool_call_id, delivery_id, bridge = _extract_bridge_payload(entry)
    if bridge is None:
        return
    state.blocks.append(
        ContentBlock(
            type="tool_bridge",
            content=bridge,
            tool_call_id=tool_call_id or None,
            delivery_id=delivery_id,
        )
    )


def attach_tool_bridge_to_projection(
    projection: TurnProjection, entry: dict[str, Any]
) -> None:
    tool_call_id, delivery_id, bridge = _extract_bridge_payload(entry)
    if bridge is None:
        return
    projection.blocks.append(
        ContentBlock(
            type="tool_bridge",
            content=bridge,
            tool_call_id=tool_call_id or None,
            delivery_id=delivery_id,
        )
    )


def handle_tool_bridge_event(state: _TurnState, payload: dict[str, Any]) -> None:
    bridge = payload.get("bridge")
    tool_call_id = str(payload.get("tool_call_id") or "")
    if not isinstance(bridge, dict) or not tool_call_id:
        return
    if not any(tool_call.id == tool_call_id for tool_call in state.tool_calls):
        return
    attach_tool_bridge_block(
        state,
        {
            "tool_call_id": tool_call_id,
            "delivery_id": str(payload.get("delivery_id") or ""),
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
) -> None:
    raw = entry.get("data")
    data = raw if isinstance(raw, dict) else {}
    loop_id = str(entry.get("loop_name") or "root")
    tool_call_id = str(data.get("tool_call_id") or "")
    bridge = data.get("bridge")
    if not tool_call_id or not isinstance(bridge, dict):
        return
    projection = find_history_projection_for_tool_call(
        projections, loop_id, tool_call_id
    )
    if projection is not None:
        attach_tool_bridge_to_projection(
            projection,
            {**data, "delivery_id": str(entry.get("id") or "")},
        )


def sanitize_tool_result_content(content: str) -> str:
    sanitized, _ = extract_tool_bridge_payload(content)
    return sanitized
