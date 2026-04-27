"""Helpers for attaching tool_ui blocks (see docs/specs/260417-meta-ui-revival)."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any
from uuid import uuid4

from ._state import TurnState as _TurnState
from .types import ContentBlock, TurnProjection


def attach_tool_ui_block(
    state: _TurnState,
    tool_call_id: str,
    ui: dict[str, Any],
) -> None:
    state.blocks.append(
        ContentBlock(
            type="tool_ui",
            content=ui,
            tool_call_id=tool_call_id,
        )
    )


def attach_tool_ui_to_projection(
    projection: TurnProjection,
    tool_call_id: str,
    ui: dict[str, Any],
) -> None:
    projection.blocks.append(
        ContentBlock(
            type="tool_ui",
            content=ui,
            tool_call_id=tool_call_id,
        )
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


def apply_history_tool_ui_entry(
    projections: list[TurnProjection],
    entry: dict[str, Any],
    *,
    next_sequence: Callable[[], int],
) -> None:
    raw = entry.get("data")
    data = raw if isinstance(raw, dict) else {}
    loop_id = str(entry.get("loop_name") or "root")
    tool_call_id = str(data.get("tool_call_id") or "")
    ui = data.get("ui")
    if tool_call_id and isinstance(ui, dict):
        projection = find_history_projection_for_tool_call(projections, loop_id, tool_call_id)
        if projection is not None:
            attach_tool_ui_to_projection(projection, tool_call_id, dict(ui))
            return
    turn_id = str(entry.get("id") or f"tool_ui:{uuid4().hex[:8]}")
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
                    type="tool_ui",
                    content=dict(ui) if isinstance(ui, dict) else {},
                    tool_call_id=tool_call_id or None,
                )
            ],
            tool_calls=[],
            model=None,
            usage=None,
            duration_ms=0,
        )
    )
