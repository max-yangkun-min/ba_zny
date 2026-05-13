from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from blade_agent.core.events import Event
from blade_agent.host.projections import TurnProjection


@dataclass
class FakeHistoryStore:
    _entries: list[dict[str, Any]]
    branch_tip_seen: str | None = None

    def append(self, entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        del branch_tip
        self._entries.append(entry)
        return str(entry.get("id", ""))

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        self.branch_tip_seen = branch_tip
        return list(self._entries)

    def all_entries(self) -> list[dict[str, Any]]:
        return list(self._entries)

    def list_checkpoints(
        self,
        *,
        granularity=None,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        raise NotImplementedError

    def checkout(self, checkpoint_id: str, position: str) -> dict[str, Any]:
        raise NotImplementedError

    def get_pending_tool_calls(
        self,
        *,
        branch_tip: str | None = None,
    ) -> list[tuple[str, dict[str, Any]]]:
        return []

    @property
    def branches(self) -> list[str]:
        return []

    @property
    def active_branch(self) -> str | None:
        return None


def event(
    event_type: str,
    *,
    seconds: int,
    payload: dict[str, Any] | None = None,
) -> Event:
    return Event(
        type=event_type,
        session_id="session-1",
        payload=payload or {},
        timestamp=datetime(2026, 4, 4, 12, 0, tzinfo=timezone.utc) + timedelta(seconds=seconds),
    )


def strip_turn(turn: TurnProjection) -> dict[str, Any]:
    return {
        "status": turn.status,
        "blocks": [
            {
                "type": block.type,
                "content": block.content,
                "tool_call_id": block.tool_call_id,
                "tool_name": block.tool_name,
                "display_name": block.display_name,
            }
            for block in turn.blocks
        ],
        "tool_calls": [
            {
                "id": tool_call.id,
                "tool_name": tool_call.tool_name,
                "display_name": tool_call.display_name,
                "arguments": tool_call.arguments,
                "status": tool_call.status,
                "result": tool_call.result,
                "pending_question_ref": (
                    tool_call.pending_question_ref.model_dump(mode="json")
                    if tool_call.pending_question_ref is not None
                    else None
                ),
            }
            for tool_call in turn.tool_calls
        ],
        "model": turn.model,
        "usage": turn.usage,
    }
