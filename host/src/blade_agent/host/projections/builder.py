"""Convert runtime events and persisted history into UI-facing turn projections."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable
from uuid import uuid4

from blade_agent.core.events import Event
from blade_agent.core.protocols.history import HistoryStore

from .types import ContentBlock, MemoryRef, PatchEnvelope, ToolCallProjection, TurnProjection

logger = logging.getLogger(__name__)

_PAUSE_TOOL_NAMES = frozenset({"AskUserQuestion", "ExitPlanMode"})
_VISIBLE_HISTORY_KINDS = frozenset(
    {
        "message",
        "mode_change",
        "planning_enter",
        "planning_exit",
        "plan_status",
        "planning_summary",
        "compaction",
        "ask_user_answer",
        "memory_inject",
    }
)


def _tool_status_from_result(result_str: str) -> str:
    if '"Cancelled by user"' in result_str:
        return "cancelled"
    try:
        parsed = json.loads(result_str)
    except json.JSONDecodeError:
        return "done"
    if isinstance(parsed, dict):
        if parsed.get("error"):
            return "error"
        nested = parsed.get("result")
        if isinstance(nested, dict) and nested.get("error"):
            return "error"
    return "done"


def _extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text", "")))
        return "".join(parts)
    return str(content)


@dataclass(slots=True)
class _TurnState:
    turn_id: str
    loop_id: str
    role: str
    model: str | None
    started_at: datetime
    blocks: list[ContentBlock] = field(default_factory=list)
    tool_calls: list[ToolCallProjection] = field(default_factory=list)
    usage: dict[str, Any] | None = None
    memory_refs: list[MemoryRef] | None = None

    def snapshot(self, *, sequence: int, status: str, finished_at: datetime | None = None) -> TurnProjection:
        duration_ms = 0
        if finished_at is not None:
            duration_ms = max(
                0,
                int((finished_at - self.started_at).total_seconds() * 1000),
            )
        return TurnProjection(
            id=self.turn_id,
            sequence=sequence,
            turn_id=self.turn_id,
            loop_id=self.loop_id,
            role=self.role,  # type: ignore[arg-type]
            status=status,  # type: ignore[arg-type]
            blocks=[block.model_copy(deep=True) for block in self.blocks],
            tool_calls=[tool_call.model_copy(deep=True) for tool_call in self.tool_calls],
            model=self.model,
            usage=None if self.usage is None else dict(self.usage),
            duration_ms=duration_ms,
            memory_refs=self.memory_refs,
        )


class ProjectionBuilder:
    """Build turn-level UI projections from runtime events or persisted history."""

    def __init__(
        self,
        display_name_resolver: Callable[[str], str] | None = None,
    ) -> None:
        self._sequence = 0
        self._active_turns: dict[str, _TurnState] = {}
        self._last_turn_ids: dict[str, str] = {}
        self._display_name_resolver = display_name_resolver or (lambda name: name)
        self._synthetic_counter = 0
        # Keyed by loop_id: (turn_id, refs) bind to the next assistant turn
        # in the same loop. turn_id comes from the memory:inject:done event
        # and overrides the synthetic turn_id so the turn is precisely
        # addressable from the orchestrator's perspective.
        self._pending_memory_inject: dict[str, tuple[str, list[MemoryRef]]] = {}

    def on_event(self, event: Event) -> PatchEnvelope | TurnProjection | None:
        event_type = event.type
        payload = event.payload
        loop_id = str(payload.get("loop_name") or "root")

        if event_type == "memory:inject:done":
            refs = payload.get("memory_refs")
            turn_id = str(payload.get("turn_id") or "")
            if isinstance(refs, list) and refs:
                self._pending_memory_inject[loop_id] = (
                    turn_id,
                    [
                        MemoryRef(
                            id=int(r["id"]),
                            content_preview=str(r.get("content_preview", "")),
                            skill_name=r.get("skill_name"),
                        )
                        for r in refs
                    ],
                )
            return None

        if event_type == "memory:inject:none":
            return None

        if event_type == "loop:turn":
            turn_id = str(payload.get("turn_id") or self._next_turn_id(f"turn:{loop_id}"))
            # Bind memory refs to the first assistant turn in this loop;
            # use the pre-generated turn_id from memory:inject:done so the
            # turn is precisely addressable.
            pending = self._pending_memory_inject.pop(loop_id, None)
            if pending is not None:
                inject_turn_id, refs = pending
                if inject_turn_id:
                    turn_id = inject_turn_id
                memory_refs = refs
            else:
                memory_refs = None
            state = _TurnState(
                turn_id=turn_id,
                loop_id=loop_id,
                role="assistant",
                model=self._as_optional_str(payload.get("model")),
                started_at=event.timestamp,
                memory_refs=memory_refs,
            )
            self._active_turns[loop_id] = state
            self._last_turn_ids[loop_id] = turn_id
            return state.snapshot(sequence=self._next_sequence(), status="streaming")

        if event_type == "mode:change":
            return self._emit_marker(
                "mode_change",
                loop_id,
                event.timestamp,
                content=self._mode_change_content(
                    payload.get("from_mode"),
                    payload.get("to_mode"),
                ),
            )
        if event_type == "plan:status:update":
            statuses = payload.get("statuses")
            if not isinstance(statuses, dict):
                statuses = payload.get("_statuses", {})
            return self._emit_marker(
                "plan_status",
                loop_id,
                event.timestamp,
                content={
                    "plan_yaml": payload.get("plan_yaml", ""),
                    "statuses": statuses,
                },
            )
        if event_type == "workspace:changed":
            return self._workspace_changed_patch(loop_id, payload)
        if event_type == "agent:start":
            return self._emit_system_notification(
                loop_id,
                "agent:start",
                event.timestamp,
                status="running",
                title=f"Agent: {payload.get('description') or payload.get('skill_id') or 'agent'}",
                detail=self._as_optional_str(payload.get("prompt")),
                metadata={
                    "skill_id": self._as_optional_str(payload.get("skill_id")),
                    "description": self._as_optional_str(payload.get("description")),
                },
            )
        if event_type == "bg:started":
            task_id = self._as_optional_str(payload.get("task_id")) or ""
            command = self._as_optional_str(payload.get("command"))
            description = self._as_optional_str(payload.get("description"))
            return self._emit_system_notification(
                loop_id,
                "bg:started",
                event.timestamp,
                status="running",
                title=description or f"Background: {task_id or 'task'}",
                detail=command,
                metadata={
                    "task_id": task_id,
                    "command": command,
                    "description": description,
                },
            )
        if event_type == "bg:tasks_completed":
            task_ids = payload.get("task_ids")
            if not isinstance(task_ids, list):
                task_ids = []
            count = payload.get("count")
            if not isinstance(count, int):
                count = len(task_ids)
            detail = ", ".join(str(task_id) for task_id in task_ids)
            return self._emit_system_notification(
                loop_id,
                "bg:tasks_completed",
                event.timestamp,
                status="done",
                title=f"Background tasks completed ({count})",
                detail=detail or None,
                metadata={"task_ids": task_ids, "count": count},
            )
        if event_type == "system:compaction:start":
            estimated_tokens = int(payload.get("estimated_tokens") or 0)
            return self._emit_system_notification(
                loop_id,
                "system:compaction:start",
                event.timestamp,
                status="running",
                title="Context compaction",
                detail=f"~{estimated_tokens} tokens",
                metadata={"estimated_tokens": estimated_tokens},
            )
        if event_type == "system:compaction:end":
            before_tokens = int(payload.get("before_tokens") or 0)
            after_tokens = int(payload.get("after_tokens") or 0)
            return self._emit_system_notification(
                loop_id,
                "system:compaction:end",
                event.timestamp,
                status="done",
                title="Context compacted",
                detail=f"{before_tokens} -> {after_tokens}",
                metadata={
                    "before_tokens": before_tokens,
                    "after_tokens": after_tokens,
                },
            )

        state = self._active_turns.get(loop_id)
        if state is None:
            if event_type == "chat:end":
                self._pending_memory_inject.pop(loop_id, None)
                return None
            if event_type == "agent:end":
                return self._emit_system_notification(
                    loop_id,
                    "agent:end",
                    event.timestamp,
                    status="done" if bool(payload.get("ok", True)) else "error",
                    title=f"Agent: {payload.get('description') or payload.get('skill_id') or 'agent'}",
                    detail=self._as_optional_str(payload.get("error")),
                    metadata={
                        "skill_id": self._as_optional_str(payload.get("skill_id")),
                        "description": self._as_optional_str(payload.get("description")),
                        "ok": bool(payload.get("ok", True)),
                    },
                )
            return None

        if event_type == "llm:thinking:delta":
            self._append_text_block(state, "thinking", payload.get("content", ""))
            return self._sync_patch(state)

        if event_type == "llm:content:delta":
            self._append_text_block(state, "text", payload.get("content", ""))
            return self._sync_patch(state)

        if event_type == "llm:tool_call:created":
            self._upsert_tool_call(
                state,
                tool_call_id=str(payload.get("id") or ""),
                tool_name=self._tool_name_from_payload(payload),
                arguments=self._tool_arguments_from_payload(payload),
            )
            return self._sync_patch(state)

        if event_type == "llm:response:done":
            if model := self._as_optional_str(payload.get("model")):
                state.model = model
            usage = payload.get("usage")
            if isinstance(usage, dict):
                state.usage = dict(usage)
            self._apply_response_payload(state, payload)
            if not state.tool_calls:
                return self._finalize(loop_id, "completed", event.timestamp)
            return self._sync_patch(state)

        if event_type == "tool:result:done":
            tool_call_id = str(payload.get("tool_call_id") or "")
            content = str(payload.get("content", ""))
            status = _tool_status_from_result(content)
            self._apply_tool_result(state, tool_call_id, content, status)
            if self._should_finalize_after_tool_results(state):
                return self._finalize(loop_id, "completed", event.timestamp)
            return self._sync_patch(state)

        if event_type == "tool:approval:required":
            tool_call_id = str(payload.get("tool_call_id") or "")
            tool_name = str(payload.get("tool_name") or "")
            self._upsert_tool_call(
                state,
                tool_call_id=tool_call_id,
                tool_name=tool_name,
                arguments="",
            )
            return self._sync_patch(state)

        if event_type == "chat:end":
            status = str(payload.get("status") or "completed")
            final_status = {
                "completed": "completed",
                "paused": "paused",
                "failed": "failed",
                "interrupted": "interrupted",
            }.get(status)
            if final_status is None:
                return None
            if loop_id not in self._active_turns:
                self._pending_memory_inject.pop(loop_id, None)
            return self._finalize(loop_id, final_status, event.timestamp)

        if event_type == "agent:end":
            self._append_system_notification(
                state,
                notification_type="agent:end",
                status="done" if bool(payload.get("ok", True)) else "error",
                title=f"Agent: {payload.get('description') or payload.get('skill_id') or 'agent'}",
                detail=self._as_optional_str(payload.get("error")),
                metadata={
                    "skill_id": self._as_optional_str(payload.get("skill_id")),
                    "description": self._as_optional_str(payload.get("description")),
                    "ok": bool(payload.get("ok", True)),
                },
            )
            ok = bool(payload.get("ok", True))
            return self._finalize(loop_id, "completed" if ok else "failed", event.timestamp)

        return None

    def from_history(
        self,
        store: HistoryStore,
        branch_tip: str | None = None,
    ) -> list[TurnProjection]:
        projections: list[TurnProjection] = []
        last_assistant_by_loop: dict[str, TurnProjection] = {}
        pending_memory_inject: dict[str, tuple[str, list[MemoryRef]]] = {}
        for entry in store.entries(branch_tip=branch_tip):
            kind = str(entry.get("kind") or "message")
            if kind not in _VISIBLE_HISTORY_KINDS:
                continue

            if kind == "planning_enter":
                projections.append(
                    self._history_marker(
                        turn_id=str(entry.get("id") or self._next_turn_id("planning_enter")),
                        loop_id=str(entry.get("loop_name") or "root"),
                        block_type="mode_change",
                        content={"from": "executing", "to": "planning"},
                    )
                )
                continue

            if kind == "planning_exit":
                projections.append(
                    self._history_marker(
                        turn_id=str(entry.get("id") or self._next_turn_id("planning_exit")),
                        loop_id=str(entry.get("loop_name") or "root"),
                        block_type="mode_change",
                        content={"from": "planning", "to": "executing"},
                    )
                )
                continue

            if kind == "mode_change":
                data = entry.get("data")
                projections.append(
                    self._history_marker(
                        turn_id=str(entry.get("id") or self._next_turn_id("mode_change")),
                        loop_id=str(entry.get("loop_name") or "root"),
                        block_type="mode_change",
                        content=(
                            self._mode_change_content(data.get("from"), data.get("to"))
                            if isinstance(data, dict)
                            else {}
                        ),
                    )
                )
                continue

            if kind == "plan_status":
                projections.append(
                    self._history_marker(
                        turn_id=str(entry.get("id") or self._next_turn_id("plan_status")),
                        loop_id=str(entry.get("loop_name") or "root"),
                        block_type="plan_status",
                        content=entry.get("data") if isinstance(entry.get("data"), dict) else "",
                    )
                )
                continue

            if kind == "memory_inject":
                data = entry.get("data")
                if isinstance(data, dict):
                    refs_raw = data.get("memory_refs")
                    if isinstance(refs_raw, list) and refs_raw:
                        loop_id = str(entry.get("loop_name") or "root")
                        inject_turn_id = str(data.get("turn_id") or "")
                        pending_memory_inject[loop_id] = (
                            inject_turn_id,
                            [
                                MemoryRef(
                                    id=int(r["id"]),
                                    content_preview=str(r.get("content_preview", "")),
                                    skill_name=r.get("skill_name"),
                                )
                                for r in refs_raw
                                if isinstance(r, dict) and "id" in r
                            ],
                        )
                continue

            if kind == "ask_user_answer":
                data = entry.get("data")
                if not isinstance(data, dict):
                    data = {}
                projections.append(
                    self._history_marker(
                        turn_id=str(entry.get("id") or self._next_turn_id("ask_user_answer")),
                        loop_id=str(entry.get("loop_name") or "root"),
                        block_type="ask_user_answer",
                        content=dict(data),
                        tool_call_id=(
                            str(data.get("tool_call_id"))
                            if isinstance(data.get("tool_call_id"), str)
                            else None
                        ),
                    )
                )
                continue

            message = entry.get("message")
            if not isinstance(message, dict):
                continue
            role = str(message.get("role") or "assistant")
            loop_id = str(entry.get("loop_name") or "root")
            entry_id = str(entry.get("id") or self._next_turn_id(role))

            if role == "tool":
                projection = last_assistant_by_loop.get(loop_id)
                if projection is None:
                    continue
                tool_call_id = str(message.get("tool_call_id") or "")
                result = str(message.get("content", ""))
                self._attach_tool_result_to_projection(projection, tool_call_id, result)
                continue

            if role == "user":
                last_assistant_by_loop.pop(loop_id, None)
                # Drop stale memory refs from a previous failed run.
                # memory_inject is persisted after the user message but
                # before the assistant turn.  If the assistant turn never
                # arrived (e.g. LLM error) and a new user message appears,
                # the pending refs belong to the failed run and must not
                # leak onto the next assistant turn.
                pending_memory_inject.pop(loop_id, None)
                projections.append(
                    TurnProjection(
                        id=entry_id,
                        sequence=len(projections) + 1,
                        turn_id=entry_id,
                        loop_id=loop_id,
                        role="user",
                        status="completed",
                        blocks=[
                            ContentBlock(type="text", content=message.get("content", ""))
                        ],
                        tool_calls=[],
                        model=None,
                        usage=None,
                        duration_ms=0,
                    )
                )
                continue

            pending = pending_memory_inject.pop(loop_id, None)
            if pending is not None:
                inject_turn_id, refs = pending
                if inject_turn_id:
                    entry_id = inject_turn_id
            else:
                refs = None
            projection = self._projection_from_assistant_message(
                entry_id=entry_id,
                loop_id=loop_id,
                message=message,
                sequence=len(projections) + 1,
            )
            if refs:
                projection.memory_refs = refs
            projections.append(projection)
            last_assistant_by_loop[loop_id] = projection

        for index, projection in enumerate(projections, start=1):
            projection.sequence = index
        if pending_memory_inject:
            logger.debug(
                "Dropping stale memory refs during history rebuild for loops: %s",
                ", ".join(sorted(pending_memory_inject)),
            )
        return projections

    def _projection_from_assistant_message(
        self,
        *,
        entry_id: str,
        loop_id: str,
        message: dict[str, Any],
        sequence: int,
    ) -> TurnProjection:
        tool_calls = [
            ToolCallProjection(
                id=str(tool_call.get("id") or ""),
                tool_name=str((tool_call.get("function") or {}).get("name") or ""),
                display_name=self._display_name(
                    str((tool_call.get("function") or {}).get("name") or "")
                ),
                arguments=str((tool_call.get("function") or {}).get("arguments") or ""),
                status="pending",
                result=None,
            )
            for tool_call in message.get("tool_calls", []) or []
            if isinstance(tool_call, dict)
        ]

        blocks = self._blocks_from_history_message(message)
        return TurnProjection(
            id=entry_id,
            sequence=sequence,
            turn_id=entry_id,
            loop_id=loop_id,
            role="assistant",
            status="completed",
            blocks=blocks,
            tool_calls=tool_calls,
            model=self._as_optional_str(message.get("_model")),
            usage=message.get("_usage") if isinstance(message.get("_usage"), dict) else None,
            duration_ms=0,
        )

    def _blocks_from_history_message(self, message: dict[str, Any]) -> list[ContentBlock]:
        raw_blocks = message.get("_blocks")
        if isinstance(raw_blocks, list):
            blocks: list[ContentBlock] = []
            for raw in raw_blocks:
                if not isinstance(raw, dict):
                    continue
                block_type = raw.get("type")
                if block_type == "thinking":
                    blocks.append(
                        ContentBlock(type="thinking", content=raw.get("thinking", ""))
                    )
                elif block_type == "text":
                    blocks.append(ContentBlock(type="text", content=raw.get("text", "")))
                elif block_type == "tool_call":
                    tool_name = str(raw.get("name") or "")
                    blocks.append(
                        ContentBlock(
                            type="tool_use",
                            content=raw.get("arguments", ""),
                            tool_call_id=str(raw.get("id") or ""),
                            tool_name=tool_name,
                            display_name=self._display_name(tool_name),
                        )
                    )
            return blocks

        blocks: list[ContentBlock] = []
        if reasoning := message.get("_reasoning"):
            blocks.append(ContentBlock(type="thinking", content=reasoning))
        content = message.get("content")
        if content not in (None, "", []):
            blocks.append(ContentBlock(type="text", content=content))
        for tool_call in message.get("tool_calls", []) or []:
            if not isinstance(tool_call, dict):
                continue
            function = tool_call.get("function") or {}
            tool_name = str(function.get("name") or "")
            blocks.append(
                ContentBlock(
                    type="tool_use",
                    content=str(function.get("arguments") or ""),
                    tool_call_id=str(tool_call.get("id") or ""),
                    tool_name=tool_name,
                    display_name=self._display_name(tool_name),
                )
            )
        return blocks

    def _attach_tool_result_to_projection(
        self,
        projection: TurnProjection,
        tool_call_id: str,
        result: str,
    ) -> None:
        status = _tool_status_from_result(result)
        for index, tool_call in enumerate(projection.tool_calls):
            if tool_call.id != tool_call_id:
                continue
            projection.tool_calls[index] = tool_call.model_copy(
                update={"status": status, "result": result}
            )
            break
        tool_name = ""
        display_name = ""
        for tool_call in projection.tool_calls:
            if tool_call.id == tool_call_id:
                tool_name = tool_call.tool_name
                display_name = tool_call.display_name
                break
        projection.blocks.append(
            ContentBlock(
                type="tool_result",
                content=result,
                tool_call_id=tool_call_id,
                tool_name=tool_name or None,
                display_name=display_name or None,
            )
        )

    def _apply_response_payload(self, state: _TurnState, payload: dict[str, Any]) -> None:
        tool_calls = payload.get("tool_calls")
        if not isinstance(tool_calls, list):
            return
        for raw_tool_call in tool_calls:
            if not isinstance(raw_tool_call, dict):
                continue
            function = raw_tool_call.get("function") or {}
            self._upsert_tool_call(
                state,
                tool_call_id=str(raw_tool_call.get("id") or ""),
                tool_name=str(function.get("name") or ""),
                arguments=str(function.get("arguments") or ""),
            )

    def _apply_tool_result(
        self,
        state: _TurnState,
        tool_call_id: str,
        result: str,
        status: str,
    ) -> None:
        tool_name = ""
        display_name = ""
        for index, tool_call in enumerate(state.tool_calls):
            if tool_call.id != tool_call_id:
                continue
            state.tool_calls[index] = tool_call.model_copy(
                update={"status": status, "result": result}
            )
            tool_name = tool_call.tool_name
            display_name = tool_call.display_name
            break
        state.blocks.append(
            ContentBlock(
                type="tool_result",
                content=result,
                tool_call_id=tool_call_id,
                tool_name=tool_name or None,
                display_name=display_name or None,
            )
        )

    def _upsert_tool_call(
        self,
        state: _TurnState,
        *,
        tool_call_id: str,
        tool_name: str,
        arguments: str,
    ) -> None:
        if not tool_call_id:
            tool_call_id = self._next_turn_id("tool")
        display_name = self._display_name(tool_name)
        for index, tool_call in enumerate(state.tool_calls):
            if tool_call.id != tool_call_id:
                continue
            state.tool_calls[index] = tool_call.model_copy(
                update={
                    "tool_name": tool_name or tool_call.tool_name,
                    "display_name": display_name or tool_call.display_name,
                    "arguments": arguments or tool_call.arguments,
                }
            )
            break
        else:
            state.tool_calls.append(
                ToolCallProjection(
                    id=tool_call_id,
                    tool_name=tool_name,
                    display_name=display_name,
                    arguments=arguments,
                    status="pending",
                    result=None,
                )
            )

        for index, block in enumerate(state.blocks):
            if block.type != "tool_use" or block.tool_call_id != tool_call_id:
                continue
            state.blocks[index] = block.model_copy(
                update={
                    "content": arguments or block.content,
                    "tool_name": tool_name or block.tool_name,
                    "display_name": display_name or block.display_name,
                }
            )
            break
        else:
            state.blocks.append(
                ContentBlock(
                    type="tool_use",
                    content=arguments,
                    tool_call_id=tool_call_id,
                    tool_name=tool_name or None,
                    display_name=display_name or None,
                )
            )

    def _append_text_block(self, state: _TurnState, block_type: str, content: Any) -> None:
        if content in (None, ""):
            return
        if state.blocks and state.blocks[-1].type == block_type:
            previous = state.blocks[-1]
            if isinstance(previous.content, str):
                state.blocks[-1] = previous.model_copy(
                    update={"content": previous.content + str(content)}
                )
                return
        state.blocks.append(ContentBlock(type=block_type, content=str(content)))

    def _should_finalize_after_tool_results(self, state: _TurnState) -> bool:
        if not state.tool_calls:
            return True
        if any(tool_call.status == "pending" for tool_call in state.tool_calls):
            return False
        return not any(tool_call.tool_name in _PAUSE_TOOL_NAMES for tool_call in state.tool_calls)

    def _finalize(
        self,
        loop_id: str,
        status: str,
        finished_at: datetime,
    ) -> TurnProjection | None:
        state = self._active_turns.pop(loop_id, None)
        if state is None:
            return None
        projection = state.snapshot(
            sequence=self._next_sequence(),
            status=status,
            finished_at=finished_at,
        )
        self._last_turn_ids[loop_id] = projection.turn_id
        return projection

    def _emit_marker(
        self,
        block_type: str,
        loop_id: str,
        timestamp: datetime,
        *,
        content: Any = "",
    ) -> TurnProjection:
        turn_id = self._next_turn_id(block_type)
        return TurnProjection(
            id=turn_id,
            sequence=self._next_sequence(),
            turn_id=turn_id,
            loop_id=loop_id,
            role="assistant",
            status="completed",
            blocks=[ContentBlock(type=block_type, content=content)],
            tool_calls=[],
            model=None,
            usage=None,
            duration_ms=0,
        )

    def _history_marker(
        self,
        *,
        turn_id: str,
        loop_id: str,
        block_type: str,
        content: Any = "",
        tool_call_id: str | None = None,
    ) -> TurnProjection:
        return TurnProjection(
            id=turn_id,
            sequence=0,
            turn_id=turn_id,
            loop_id=loop_id,
            role="assistant",
            status="completed",
            blocks=[
                ContentBlock(
                    type=block_type,
                    content=content,
                    tool_call_id=tool_call_id,
                )
            ],
            tool_calls=[],
            model=None,
            usage=None,
            duration_ms=0,
        )

    @staticmethod
    def _mode_change_content(from_mode: Any, to_mode: Any) -> dict[str, str]:
        content: dict[str, str] = {}
        if from_mode not in (None, ""):
            content["from"] = str(from_mode)
        if to_mode not in (None, ""):
            content["to"] = str(to_mode)
        return content

    def _sync_patch(self, state: _TurnState) -> PatchEnvelope:
        sequence = self._next_sequence()
        turn = state.snapshot(sequence=sequence, status="streaming")
        self._last_turn_ids[state.loop_id] = turn.turn_id
        return PatchEnvelope(
            sequence=sequence,
            turn_id=state.turn_id,
            loop_id=state.loop_id,
            patch_type="sync",
            data={"turn": turn.model_dump(mode="json")},
        )

    def _workspace_changed_patch(
        self,
        loop_id: str,
        payload: dict[str, Any],
    ) -> PatchEnvelope:
        sequence = self._next_sequence()
        state = self._active_turns.get(loop_id)
        data: dict[str, Any] = {
            "workspace_changed": {
                "tool_call_id": self._as_optional_str(payload.get("tool_call_id")),
                "tool_name": self._tool_name_from_payload(payload) or None,
            }
        }
        turn_id = self._last_turn_ids.get(loop_id) or self._next_turn_id(f"workspace:{loop_id}")
        if state is not None:
            turn = state.snapshot(sequence=sequence, status="streaming")
            self._last_turn_ids[loop_id] = turn.turn_id
            data["turn"] = turn.model_dump(mode="json")
            turn_id = turn.turn_id
        return PatchEnvelope(
            sequence=sequence,
            turn_id=turn_id,
            loop_id=loop_id,
            patch_type="workspace_changed",
            data=data,
        )

    def _emit_system_notification(
        self,
        loop_id: str,
        notification_type: str,
        timestamp: datetime,
        *,
        status: str,
        title: str,
        detail: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> TurnProjection:
        turn_id = self._next_turn_id(notification_type)
        self._last_turn_ids[loop_id] = turn_id
        return TurnProjection(
            id=turn_id,
            sequence=self._next_sequence(),
            turn_id=turn_id,
            loop_id=loop_id,
            role="system",
            status="completed",
            blocks=[
                ContentBlock(
                    type="system_notification",
                    content={
                        "notification_type": notification_type,
                        "status": status,
                        "title": title,
                        "detail": detail,
                        "metadata": metadata or {},
                    },
                )
            ],
            tool_calls=[],
            model=None,
            usage=None,
            duration_ms=0,
        )

    def _append_system_notification(
        self,
        state: _TurnState,
        *,
        notification_type: str,
        status: str,
        title: str,
        detail: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        state.blocks.append(
            ContentBlock(
                type="system_notification",
                content={
                    "notification_type": notification_type,
                    "status": status,
                    "title": title,
                    "detail": detail,
                    "metadata": metadata or {},
                },
            )
        )

    def _next_sequence(self) -> int:
        self._sequence += 1
        return self._sequence

    def _display_name(self, tool_name: str) -> str:
        return self._display_name_resolver(tool_name) if tool_name else tool_name

    def _next_turn_id(self, prefix: str) -> str:
        self._synthetic_counter += 1
        return f"{prefix}:{self._synthetic_counter}:{uuid4().hex}"

    @staticmethod
    def _tool_name_from_payload(payload: dict[str, Any]) -> str:
        function = payload.get("function")
        if isinstance(function, dict):
            return str(function.get("name") or "")
        return str(payload.get("tool_name") or "")

    @staticmethod
    def _tool_arguments_from_payload(payload: dict[str, Any]) -> str:
        function = payload.get("function")
        if isinstance(function, dict):
            return str(function.get("arguments") or "")
        return ""

    @staticmethod
    def _as_optional_str(value: Any) -> str | None:
        if value in (None, ""):
            return None
        return str(value)
