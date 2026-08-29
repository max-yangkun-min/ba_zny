from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from blade_agent.core.events import Event
from blade_agent.host.projections import PatchEnvelope, ProjectionBuilder


@dataclass
class _FakeHistoryStore:
    _entries: list[dict[str, Any]]
    branch_tip_seen: str | None = None

    def append(self, entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        del branch_tip
        self._entries.append(entry)
        return str(entry.get("id", ""))

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        self.branch_tip_seen = branch_tip
        return list(self._entries)

    def list_checkpoints(
        self, *, granularity=None, branch_tip: str | None = None
    ) -> list[dict[str, Any]]:
        raise NotImplementedError

    def checkout(self, checkpoint_id: str, position: str) -> dict[str, Any]:
        raise NotImplementedError

    def get_pending_tool_calls(
        self, *, branch_tip: str | None = None
    ) -> list[tuple[str, dict[str, Any]]]:
        return []

    @property
    def branches(self) -> list[str]:
        return []

    @property
    def active_branch(self) -> str | None:
        return None


def _event(
    event_type: str,
    *,
    seconds: int,
    payload: dict[str, Any] | None = None,
) -> Event:
    return Event(
        type=event_type,
        session_id="session-1",
        payload=payload or {},
        timestamp=datetime(2026, 4, 4, 12, 0, tzinfo=timezone.utc)
        + timedelta(seconds=seconds),
    )


def test_projection_builder_on_event_attaches_tool_bridge_block() -> None:
    builder = ProjectionBuilder()

    builder.on_event(
        _event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})
    )
    builder.on_event(
        _event(
            "llm:response:done",
            seconds=1,
            payload={
                "loop_name": "root",
                "tool_calls": [
                    {
                        "id": "call_1",
                        "function": {"name": "MapAction", "arguments": "{}"},
                    }
                ],
            },
        )
    )
    patch = builder.on_event(
        _event(
            "loop:tool_bridge",
            seconds=2,
            payload={
                "loop_name": "root",
                "delivery_id": "bridge-entry-1",
                "tool_call_id": "call_1",
                "bridge": {
                    "action": "map.highlight",
                    "payload": {"ids": ["hz", "sz"]},
                },
            },
        )
    )

    assert isinstance(patch, PatchEnvelope)
    turn = patch.data["turn"]
    assert turn is not None
    tool_bridge_blocks = [
        block for block in turn["blocks"] if block["type"] == "tool_bridge"
    ]
    assert len(tool_bridge_blocks) == 1
    assert tool_bridge_blocks[0]["tool_call_id"] == "call_1"
    assert tool_bridge_blocks[0]["delivery_id"] == "bridge-entry-1"
    assert tool_bridge_blocks[0]["content"] == {
        "action": "map.highlight",
        "payload": {"ids": ["hz", "sz"]},
    }


def test_projection_builder_on_event_ignores_tool_bridge_without_owner() -> None:
    builder = ProjectionBuilder()

    builder.on_event(
        _event("loop:turn", seconds=0, payload={"loop_name": "root", "turn": 1})
    )
    for seconds, tool_call_id in enumerate(("", "missing-call"), start=1):
        patch = builder.on_event(
            _event(
                "loop:tool_bridge",
                seconds=seconds,
                payload={
                    "loop_name": "root",
                    "delivery_id": f"standalone-command-{seconds}",
                    "tool_call_id": tool_call_id,
                    "bridge": {
                        "action": "installSkill",
                        "payload": {"name": "demo"},
                    },
                },
            )
        )

        assert isinstance(patch, PatchEnvelope)
        turn = patch.data["turn"]
        assert turn is not None
        assert all(block["type"] != "tool_bridge" for block in turn["blocks"])


def test_projection_builder_from_history_attaches_tool_bridge_to_assistant_turn() -> (
    None
):
    history = _FakeHistoryStore(
        [
            {
                "id": "a1",
                "kind": "message",
                "loop_name": "root",
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "function": {"name": "MapAction", "arguments": "{}"},
                        }
                    ],
                },
            },
            {
                "id": "b1",
                "kind": "tool_bridge",
                "loop_name": "root",
                "parent_id": "a1",
                "data": {
                    "tool_call_id": "call_1",
                    "bridge": {
                        "action": "map.highlight",
                        "payload": {"ids": ["hz", "sz"]},
                    },
                },
            },
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert len(turns) == 1
    tool_bridge_blocks = [
        block for block in turns[0].blocks if block.type == "tool_bridge"
    ]
    assert len(tool_bridge_blocks) == 1
    assert tool_bridge_blocks[0].tool_call_id == "call_1"
    assert tool_bridge_blocks[0].delivery_id == "b1"
    assert tool_bridge_blocks[0].content == {
        "action": "map.highlight",
        "payload": {"ids": ["hz", "sz"]},
    }


def test_projection_builder_from_history_ignores_tool_bridge_without_owner() -> None:
    history = _FakeHistoryStore(
        [
            {
                "id": "a1",
                "kind": "message",
                "loop_name": "root",
                "message": {"role": "assistant", "content": "done"},
            },
            {
                "id": "b1",
                "kind": "tool_bridge",
                "loop_name": "root",
                "parent_id": "a1",
                "data": {
                    "tool_call_id": "",
                    "bridge": {
                        "action": "installSkill",
                        "payload": {"name": "demo"},
                    },
                },
            },
            {
                "id": "b2",
                "kind": "tool_bridge",
                "loop_name": "root",
                "parent_id": "b1",
                "data": {
                    "tool_call_id": "missing-call",
                    "bridge": {
                        "action": "map.highlight",
                        "payload": {"ids": ["hz"]},
                    },
                },
            },
        ]
    )

    turns = ProjectionBuilder().from_history(history)

    assert len(turns) == 1
    assert turns[0].blocks[0].type == "text"
    assert all(block.type != "tool_bridge" for block in turns[0].blocks)
