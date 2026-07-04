from __future__ import annotations

import asyncio

import pytest

from blade_agent.core.events import Event
from blade_agent.host.projections import TurnProjection
from blade_agent.server.bridge import SocketBridge


class _FakeSocketServer:
    def __init__(self) -> None:
        self.emitted: list[tuple[str, dict[str, object], str | None]] = []

    async def emit(
        self,
        event: str,
        payload: dict[str, object],
        room: str | None = None,
    ) -> None:
        self.emitted.append((event, payload, room))


class _FakeProjectionBuilder:
    def on_event(self, event: Event) -> TurnProjection:
        return TurnProjection(
            id="turn-1",
            sequence=1,
            turn_id="turn-1",
            loop_id="root",
            role="assistant",
            status="streaming",
            blocks=[],
            tool_calls=[],
        )

    def has_pending_deltas(self) -> bool:
        return False

    def flush_pending_deltas(self) -> list[object]:
        return []


@pytest.mark.asyncio
async def test_socket_turn_payload_includes_solution_and_template_ids() -> None:
    sio = _FakeSocketServer()
    bridge = SocketBridge(
        sio,
        "session-1",
        projection_builder=_FakeProjectionBuilder(),
        solution_id="default",
        template_id=None,
    )

    bridge.on_event(Event(type="loop:turn", session_id="session-1", payload={}))
    await asyncio.sleep(0)

    assert sio.emitted == [
        (
            "turn:start",
            {
                "id": "turn-1",
                "sequence": 1,
                "turn_id": "turn-1",
                "loop_id": "root",
                "kind": "message",
                "role": "assistant",
                "status": "streaming",
                "blocks": [],
                "tool_calls": [],
                "model": None,
                "usage": None,
                "duration_ms": 0,
                "started_at": None,
                "context_window": 0,
                "memory_refs": None,
                "parent_fork_tool_call_id": None,
                "compaction_id": None,
                "summary_preview": None,
                "summary_full": None,
                "archived_count": None,
                "tokens_before": None,
                "tokens_after": None,
                "saved_ratio": None,
                "trigger": None,
                "failure_reason": None,
                "fallback_applied": None,
                "session_id": "session-1",
                "solution_id": "default",
                "template_id": None,
            },
            "session-1",
        )
    ]
