"""Convert runtime events and persisted history into UI-facing turn projections."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, TypeAlias
from uuid import uuid4

from blade_agent.core.events import Event
from blade_agent.core.protocols.history import HistoryStore

from ._builder_helpers import (
    apply_tool_result as _apply_tool_result,
    append_tool_result_delta as _append_tool_result_delta,
    attach_tool_result_to_projection as _attach_tool_result_to_projection,
    emit_marker as _emit_marker_helper,
    finalize_turn as _finalize_turn,
    history_marker as _history_marker_helper,
    projection_from_assistant_message as _projection_from_assistant_message,
    source_loop_for as _source_loop_for,
)
from ._compaction import (
    build_compaction_turn as _build_compaction_turn,
    compaction_failure_reason as _compaction_failure_reason,
)
from ._context import (
    CONTEXT_ENTRY_EVENT as _CONTEXT_ENTRY_EVENT,
    build_context_turn as _build_context_turn,
)
from ._child_pause import (
    apply_ask_user_pause_to_turn as _apply_ask_user_pause_to_turn,
    apply_child_pause as _apply_child_pause,
    apply_child_pause_to_child as _apply_child_pause_to_child,
    clear_ask_user_pause as _clear_ask_user_pause,
    clear_child_pause as _clear_child_pause,
)
from ._history_dispatch import (
    ProjectionHistoryStore,
    bootstrap_builder_state as _bootstrap_builder_state,
    build_turns_from_history as _build_turns_from_history,
)
from ._notifications import (
    background_task_status,
    build_system_notification_block as _build_system_notification_block,
    build_system_notification_turn as _build_system_notification_turn,
)
from ._state import (
    PAUSE_TOOL_NAMES as _PAUSE_TOOL_NAMES,
    TurnState as _TurnState,
    blocks_from_history_message as _blocks_from_history_message,
    extract_text as _extract_text,
    tool_status_from_result as _tool_status_from_result,
)
from .._tool_ui_meta import extract_tool_ui_payload as _extract_tool_ui_payload
from ._tool_bridge import (
    handle_tool_bridge_event as _handle_tool_bridge_event,
    sanitize_tool_result_content as _sanitize_tool_bridge_result_content,
)
from ._tool_ui import attach_tool_ui_block as _attach_tool_ui_block
from .types import (
    ContentBlock,
    MemoryRef,
    PatchEnvelope,
    RunTiming,
    ToolCallProjection,
    TurnProjection,
)

logger = logging.getLogger(__name__)

ProjectionEventPayload: TypeAlias = PatchEnvelope | TurnProjection
ProjectionEventResult: TypeAlias = (
    ProjectionEventPayload | list[ProjectionEventPayload] | None
)

# 流式 delta 的合并窗口：窗口内的 token / tool-call 参数 delta 只累积不构建投影，
# 到点才做一次快照 + 广播。前端渲染是逐帧的，50ms 聚合肉眼无感，但能把
# 投影构建和 Socket.IO emit 的次数砍 1~2 个数量级（#1142）。
STREAM_DELTA_FLUSH_INTERVAL = 0.05


@dataclass(slots=True)
class _StreamBuffer:
    """尚未合并进 TurnState 的连续同类 delta。"""

    state: _TurnState
    kind: str  # "thinking" | "text" | "tool_args" | "tool_result"
    tool_call_id: str = ""
    parts: list[str] = field(default_factory=list)


class ProjectionBuilder:
    """Build turn-level UI projections from runtime events or persisted history."""

    def __init__(
        self,
        display_name_resolver: Callable[[str], str] | None = None,
        *,
        sequence_provider: Callable[[], int] | None = None,
        delta_flush_interval: float = STREAM_DELTA_FLUSH_INTERVAL,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._sequence_provider = sequence_provider or self._local_sequence_provider()
        self._active_turns: dict[str, _TurnState] = {}
        self._last_turn_ids: dict[str, str] = {}
        self._latest_turns: dict[str, TurnProjection] = {}
        self._turns_by_id: dict[str, TurnProjection] = {}
        self._display_name_resolver = display_name_resolver or (lambda name: name)
        self._synthetic_counter = 0
        self._active_compactions: dict[str, dict[str, Any]] = {}
        self._failed_compactions: dict[str, dict[str, Any]] = {}
        self._loop_descriptions: dict[str, str] = {}
        self._pending_child_pauses: dict[str, dict[str, str]] = {}
        self._pending_memory_inject: dict[str, tuple[str, list[MemoryRef]]] = {}
        self._delta_flush_interval = delta_flush_interval
        self._clock = clock or time.monotonic
        self._stream_buffers: dict[str, _StreamBuffer] = {}
        self._last_patch_at: dict[str, float] = {}
        # loop_name → (run_id, started_at)：正在运行的子智能体起点，agent:end 结算。
        self._active_subagent_runs: dict[str, tuple[str, str]] = {}

    def bootstrap(
        self,
        store: HistoryStore,
        branch_tip: str | None = None,
    ) -> None:
        _bootstrap_builder_state(self, store, branch_tip)

    def _consume_memory_inject(
        self, loop_id: str, turn_id: str
    ) -> list[MemoryRef] | None:
        """记忆锚点只认它自己那一轮。

        `memory:inject:done` 带的 `turn_id` 就是本次 chat 首个模型回合的 id
        （`orchestrator/chat.py` 的 `first_turn_id`，agent loop 的 turn_id_factory
        对第 1 轮产出的也是它）。原先是「下一个 loop:turn 无条件领走」，在首个模型
        回合之前还插了别的 turn（例如 @知识库 时系统发起的那次 kb_search 预检索）
        时，锚点会被前面那个 turn 领走、连带把它的 id 改写成 first_turn_id——随后
        真正的首轮回合用同一个 id 上来，前端按 id 替换，检索卡片就被回答覆盖了。

        按 id 认领之后，锚点只会落到本来就该拿它的那一轮。老记录里 `turn_id` 可能
        为空，那时退回「下一个回合领走」的旧行为。
        """
        pending = self._pending_memory_inject.get(loop_id)
        if pending is None:
            return None
        inject_turn_id, refs = pending
        if inject_turn_id and inject_turn_id != turn_id:
            return None
        self._pending_memory_inject.pop(loop_id, None)
        return refs

    def on_event(self, event: Event) -> ProjectionEventResult:
        event_type = event.type
        payload = event.payload
        loop_id = str(payload.get("loop_name") or "root")

        # 非 delta 事件到来时，先把该 loop 攒着的流式 delta 合并进 TurnState，
        # 保证后续快照 / finalize 不丢内容、块顺序与事件到达顺序一致。
        if not self._is_stream_delta_event(event_type, payload):
            self._apply_stream_buffer(loop_id)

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

        if event_type == _CONTEXT_ENTRY_EVENT:
            entry = payload.get("entry")
            if not isinstance(entry, dict):
                return None
            return _build_context_turn(
                entry,
                sequence=self._next_sequence(),
                fallback_turn_id=lambda: self._next_turn_id("context"),
            )

        if event_type == "loop:turn":
            turn_id = str(
                payload.get("turn_id") or self._next_turn_id(f"turn:{loop_id}")
            )
            memory_refs = self._consume_memory_inject(loop_id, turn_id)
            raw_cw = payload.get("context_window")
            context_window = (
                int(raw_cw) if isinstance(raw_cw, (int, float)) and raw_cw > 0 else 0
            )
            state = _TurnState(
                turn_id=turn_id,
                loop_id=loop_id,
                role="assistant",
                model=self._as_optional_str(payload.get("model")),
                started_at=event.timestamp,
                context_window=context_window,
                memory_refs=memory_refs,
            )
            self._active_turns[loop_id] = state
            self._last_turn_ids[loop_id] = turn_id
            projection = state.snapshot(
                sequence=self._next_sequence(), status="streaming"
            )
            self._latest_turns[loop_id] = projection
            self._turns_by_id[turn_id] = projection
            return projection

        if event_type == "mode:change":
            return self._emit_marker(
                "mode_change",
                loop_id,
                event.timestamp,
                turn_id=str(payload.get("entry_id") or ""),
                content=self._mode_change_content(
                    payload.get("from"), payload.get("to")
                ),
            )

        if event_type.startswith("compaction:"):
            return self._compaction_projection(
                event_type, loop_id, event.timestamp, payload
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
            patch = self._workspace_changed_patch(loop_id, payload)
            raw_change = payload.get("workspace_change")
            if isinstance(raw_change, dict):
                return [
                    self._workspace_change_notification(
                        loop_id=loop_id,
                        change=raw_change,
                        turn_id=self._next_turn_id("workspace_change"),
                    ),
                    patch,
                ]
            return patch

        if event_type == "agent:start":
            description = self._as_optional_str(payload.get("description"))
            if description:
                self._loop_descriptions[loop_id] = description
            started_at = self._as_optional_str(payload.get("started_at"))
            if started_at:
                self._active_subagent_runs[loop_id] = (
                    self._as_optional_str(payload.get("run_id")) or loop_id,
                    started_at,
                )
            return _build_system_notification_turn(
                sequence=self._next_sequence(),
                turn_id=self._next_turn_id("agent:start"),
                loop_id=loop_id,
                notification_type="agent:start",
                status="running",
                title=f"Agent: {payload.get('description') or payload.get('skill_id') or 'agent'}",
                detail=self._as_optional_str(payload.get("prompt")),
                metadata={
                    "skill_id": self._as_optional_str(payload.get("skill_id")),
                    "description": self._as_optional_str(payload.get("description")),
                    "parent_fork_tool_call_id": self._as_optional_str(
                        payload.get("parent_fork_tool_call_id")
                    ),
                },
            )

        if event_type == "bg:started":
            task_id = self._as_optional_str(payload.get("task_id")) or ""
            command = self._as_optional_str(payload.get("command"))
            description = self._as_optional_str(payload.get("description"))
            return _build_system_notification_turn(
                sequence=self._next_sequence(),
                turn_id=self._next_turn_id("bg:started"),
                loop_id=loop_id,
                notification_type="bg:started",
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
            return _build_system_notification_turn(
                sequence=self._next_sequence(),
                turn_id=self._next_turn_id("bg:tasks_completed"),
                loop_id=loop_id,
                notification_type="bg:tasks_completed",
                status=background_task_status(payload),
                title=f"Background tasks completed ({count})",
                detail=detail or None,
                metadata={"task_ids": task_ids, "count": count},
            )

        if event_type == "loop:ask_user_answer":
            tool_call_id = str(payload.get("tool_call_id") or "")
            parent_loop_id = self._pending_child_pauses.get(tool_call_id, {}).get(
                "parent_loop_name"
            )
            _clear_child_pause(
                answer_tool_call_id=tool_call_id,
                pending_child_pauses=self._pending_child_pauses,
                parent_turn_lookup=lambda target_loop_id: (
                    self._active_turns.get(target_loop_id)
                    or self._latest_turns.get(target_loop_id)
                ),
                child_turn_lookup=lambda target_loop_id: (
                    self._active_turns.get(target_loop_id)
                    or self._latest_turns.get(target_loop_id)
                ),
            )
            _clear_ask_user_pause(
                turn=self._active_turns.get(loop_id) or self._latest_turns.get(loop_id),
                tool_call_id=tool_call_id,
            )
            updates = self._collect_loop_updates(loop_id, parent_loop_id)
            entry_id = payload.get("entry_id")
            if not isinstance(entry_id, str) or not entry_id:
                return updates
            answer_data = payload.get("answer_data")
            marker = self._history_marker(
                turn_id=entry_id,
                loop_id=loop_id,
                block_type="ask_user_answer",
                content=answer_data if isinstance(answer_data, dict) else {},
                tool_call_id=tool_call_id or None,
                client_request_id=(
                    str(payload["client_request_id"])
                    if isinstance(payload.get("client_request_id"), str)
                    else None
                ),
                # 这条标记在消息列表里是一条用户发言：别让它比别的发言少一个时间戳，
                # 否则同一条回答在实时渲染、历史加载、定位之后三种路径下时间时有时无。
                # 格式与 _TurnState.snapshot 一致。
                started_at=(
                    event.timestamp.isoformat()
                    if isinstance(event.timestamp, datetime)
                    else event.timestamp
                ),
            )
            if updates is None:
                return marker
            if isinstance(updates, list):
                return [*updates, marker]
            return [updates, marker]

        if event_type == "llm:first_token:delivered":
            target_turn_id = str(payload.get("turn_id") or "")
            active_state = self._active_turns.get(loop_id)
            if active_state is not None and (
                not target_turn_id or active_state.turn_id == target_turn_id
            ):
                self._apply_first_token_delivery(active_state, payload)
                return self._sync_patch(active_state)
            latest = (
                self._turns_by_id.get(target_turn_id)
                if target_turn_id
                else self._latest_turns.get(loop_id)
            )
            duration = payload.get("first_token_delivery_ms")
            if (
                latest is None
                or latest.role != "assistant"
                or not isinstance(duration, (int, float))
                or duration < 0
            ):
                return None
            projection = latest.model_copy(
                update={
                    "sequence": self._next_sequence(),
                    "first_token_delivery_ms": duration,
                }
            )
            self._turns_by_id[projection.turn_id] = projection
            current_latest = self._latest_turns.get(loop_id)
            if (
                current_latest is not None
                and current_latest.turn_id == projection.turn_id
            ):
                self._latest_turns[loop_id] = projection
            return projection

        state = self._active_turns.get(loop_id)
        if state is None:
            if event_type == "chat:end":
                self._pending_memory_inject.pop(loop_id, None)
                return None
            if event_type == "agent:end":
                self._settle_subagent_run(loop_id, payload)
                return _build_system_notification_turn(
                    sequence=self._next_sequence(),
                    turn_id=self._next_turn_id("agent:end"),
                    loop_id=loop_id,
                    notification_type="agent:end",
                    status="done" if bool(payload.get("ok", True)) else "error",
                    title=f"Agent: {payload.get('description') or payload.get('skill_id') or 'agent'}",
                    detail=self._as_optional_str(payload.get("error")),
                    metadata={
                        "skill_id": self._as_optional_str(payload.get("skill_id")),
                        "description": self._as_optional_str(
                            payload.get("description")
                        ),
                        "parent_fork_tool_call_id": self._as_optional_str(
                            payload.get("parent_fork_tool_call_id")
                        ),
                        **({"run_status": payload["run_status"]} if isinstance(payload.get("run_status"), str) else {}),
                        "ok": bool(payload.get("ok", True)),
                    },
                )
            return None

        if event_type == "llm:stream:reset":
            state.blocks.clear()
            state.tool_calls.clear()
            state.usage = None
            state.response_done = False
            state.first_token_ms = None
            state.stream_duration_ms = None
            state.first_token_delivery_ms = None
            return self._sync_patch(state)

        if event_type == "llm:thinking:delta":
            self._apply_first_token_delivery(state, payload)
            return self._buffer_stream_delta(
                state, "thinking", "", str(payload.get("content") or "")
            )

        if event_type == "llm:content:delta":
            self._apply_first_token_delivery(state, payload)
            return self._buffer_stream_delta(
                state, "text", "", str(payload.get("content") or "")
            )

        if event_type == "llm:content:complete":
            self._replace_text_content(state, str(payload.get("content") or ""))
            return self._sync_patch(state)

        if event_type == "tool:result:delta":
            return self._buffer_stream_delta(
                state,
                "tool_result",
                str(payload.get("tool_call_id") or ""),
                str(payload.get("content") or ""),
            )

        if event_type == "llm:tool_call:arguments:delta" or (
            event_type == "llm:tool_call:created" and "arguments_delta" in payload
        ):
            self._apply_first_token_delivery(state, payload)
            delta = str(payload.get("arguments_delta") or "")
            tool_call_id = str(payload.get("id") or "")
            if delta and tool_call_id:
                return self._buffer_stream_delta(
                    state, "tool_args", tool_call_id, delta
                )
            return None

        if event_type == "llm:tool_call:created":
            self._apply_first_token_delivery(state, payload)
            self._upsert_tool_call(
                state,
                tool_call_id=str(payload.get("id") or ""),
                tool_name=self._tool_name_from_payload(payload),
                arguments=self._tool_arguments_from_payload(payload),
            )
            return self._sync_patch(state)

        if event_type == "llm:content:done":
            self._apply_stream_timing(state, payload)
            return self._sync_patch(state)

        if event_type == "llm:response:done":
            state.response_done = True
            self._apply_stream_timing(state, payload)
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
            raw_payload_content = payload.get("content", "")
            if isinstance(raw_payload_content, list):
                content: str | list = raw_payload_content
            else:
                text_content = str(raw_payload_content)
                text_content, _ = _extract_tool_ui_payload(text_content)
                content = _sanitize_tool_bridge_result_content(text_content)
            # Keep streaming projections consistent with history when the
            # event carries an explicit error bit.
            status = (
                "error"
                if payload.get("is_error") is True
                else _tool_status_from_result(content)
            )
            raw_duration = payload.get("duration_ms")
            tool_duration_ms = (
                round(raw_duration)
                if isinstance(raw_duration, (int, float)) and raw_duration >= 0
                else None
            )
            ran_in_parallel = payload.get("ran_in_parallel")
            raw_started_at = payload.get("started_at")
            self._apply_tool_result(
                state,
                tool_call_id,
                content,
                status,
                tool_duration_ms,
                ran_in_parallel=(
                    ran_in_parallel if isinstance(ran_in_parallel, bool) else None
                ),
                started_at=raw_started_at if isinstance(raw_started_at, str) else None,
            )
            if self._should_finalize_after_tool_results(state):
                return self._finalize(loop_id, "completed", event.timestamp)
            return self._sync_patch(state)

        if event_type == "loop:tool_ui":
            tool_call_id = str(payload.get("tool_call_id") or "")
            ui = payload.get("ui")
            if tool_call_id and isinstance(ui, dict):
                _attach_tool_ui_block(state, tool_call_id, dict(ui))
            return self._sync_patch(state)

        if event_type == "loop:tool_bridge":
            _handle_tool_bridge_event(state, payload)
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

        if event_type == "loop:child_pause":
            pause_tool_data = payload.get("pause_tool_data")
            if isinstance(pause_tool_data, dict):
                source_loop = pause_tool_data.get("source_loop")
                if isinstance(source_loop, dict):
                    source_loop_name = str(source_loop.get("name") or "")
                    source_loop_description = self._as_optional_str(
                        source_loop.get("description")
                    )
                    if source_loop_name and source_loop_description:
                        self._loop_descriptions[source_loop_name] = (
                            source_loop_description
                        )
                child_tool_call_id = str(
                    payload.get("child_pause_tool_call_id")
                    or pause_tool_data.get("tool_call_id")
                    or ""
                )
                if child_tool_call_id:
                    pending = self._pending_child_pauses.get(child_tool_call_id)
                    description = str(payload.get("description") or "")
                    parent_loop_name = str(
                        payload.get("parent_loop_name")
                        or (pending or {}).get("parent_loop_name")
                        or "root"
                    )
                    parent_tool_call_id = str(
                        payload.get("parent_fork_tool_call_id")
                        or (pending or {}).get("parent_tool_call_id")
                        or ""
                    )
                    child_loop_name = str(
                        payload.get("child_loop_name")
                        or (pending or {}).get("child_loop_name")
                        or (
                            source_loop.get("name")
                            if isinstance(source_loop, dict)
                            else ""
                        )
                        or loop_id
                    )
                    if pending is None:
                        self._pending_child_pauses[child_tool_call_id] = {
                            "parent_loop_name": parent_loop_name,
                            "parent_tool_call_id": parent_tool_call_id,
                            "child_loop_name": child_loop_name,
                            "child_tool_call_id": child_tool_call_id,
                            "description": description
                            or (
                                str(source_loop.get("description") or "")
                                if isinstance(source_loop, dict)
                                else ""
                            ),
                        }
                    else:
                        pending["parent_loop_name"] = parent_loop_name
                        pending["parent_tool_call_id"] = parent_tool_call_id
                        pending["child_loop_name"] = child_loop_name
                        if description:
                            pending["description"] = description
                    _apply_child_pause_to_child(
                        child_turn=state,
                        pause_tool_data=pause_tool_data,
                        child_loop_name=child_loop_name,
                        child_tool_call_id=child_tool_call_id,
                        description=self._pending_child_pauses[child_tool_call_id][
                            "description"
                        ],
                        display_name_resolver=self._display_name,
                    )
                    parent_turn = self._active_turns.get(
                        parent_loop_name
                    ) or self._latest_turns.get(parent_loop_name)
                    if parent_turn is not None:
                        _apply_child_pause(
                            parent_turn=parent_turn,
                            child_turn=None,
                            parent_loop_name=parent_loop_name,
                            parent_tool_call_id=parent_tool_call_id,
                            pause_payload=pause_tool_data,
                            display_name_resolver=self._display_name,
                            pending_child_pauses=self._pending_child_pauses,
                        )
                    return self._collect_loop_updates(loop_id, parent_loop_name)
            return self._sync_patch(state)

        if event_type == "chat:end":
            status = str(payload.get("status") or "completed")
            ask_pause = False
            pause_tool_data = payload.get("pause_tool_data")
            if isinstance(pause_tool_data, dict):
                pause_tool_name = str(pause_tool_data.get("name") or "")
                normalized_pause_tool_name = pause_tool_name.split(":", 1)[-1]
                source_loop = pause_tool_data.get("source_loop")
                if isinstance(source_loop, dict):
                    source_loop_name = str(source_loop.get("name") or "")
                    source_loop_description = self._as_optional_str(
                        source_loop.get("description")
                    )
                    if source_loop_name and source_loop_description:
                        self._loop_descriptions[source_loop_name] = (
                            source_loop_description
                        )
                    if status == "paused" and source_loop_name:
                        ask_pause = True
                        _apply_child_pause(
                            parent_turn=state,
                            child_turn=self._active_turns.get(source_loop_name),
                            parent_loop_name=loop_id,
                            parent_tool_call_id=str(
                                pause_tool_data.get("parent_fork_tool_call_id") or ""
                            ),
                            pause_payload=pause_tool_data,
                            display_name_resolver=self._display_name,
                            pending_child_pauses=self._pending_child_pauses,
                        )
                elif (
                    status == "paused"
                    and normalized_pause_tool_name == "AskUserQuestion"
                ):
                    ask_pause = True
                    _apply_ask_user_pause_to_turn(
                        turn=state,
                        pause_tool_data=pause_tool_data,
                        tool_call_id=str(pause_tool_data.get("tool_call_id") or ""),
                        child_loop_name="",
                        description="",
                        display_name_resolver=self._display_name,
                    )
            final_status = {
                "completed": "completed",
                "paused": "paused",
                "failed": "failed",
                "interrupted": "interrupted",
            }.get(status)
            if final_status is None:
                return None
            if ask_pause:
                final_status = "completed"
            if final_status == "failed":
                self._drop_incomplete_tool_calls(state)
            if loop_id not in self._active_turns:
                self._pending_memory_inject.pop(loop_id, None)
            return self._finalize(loop_id, final_status, event.timestamp)

        if event_type == "agent:end":
            ok = bool(payload.get("ok", True))
            self._settle_subagent_run(loop_id, payload)
            if not ok:
                self._drop_incomplete_tool_calls(state)
            state.blocks.append(
                _build_system_notification_block(
                    notification_type="agent:end",
                    status="done" if ok else "error",
                    title=f"Agent: {payload.get('description') or payload.get('skill_id') or 'agent'}",
                    detail=self._as_optional_str(payload.get("error")),
                    metadata={
                        "skill_id": self._as_optional_str(payload.get("skill_id")),
                        "description": self._as_optional_str(
                            payload.get("description")
                        ),
                        "parent_fork_tool_call_id": self._as_optional_str(
                            payload.get("parent_fork_tool_call_id")
                        ),
                        **({"run_status": payload["run_status"]} if isinstance(payload.get("run_status"), str) else {}),
                        "ok": ok,
                    },
                )
            )
            return self._finalize(
                loop_id, "completed" if ok else "failed", event.timestamp
            )

        return None

    def _attach_subagent_run(
        self, parent_tool_call_id: str, run: RunTiming
    ) -> None:
        """把一次子运行区间挂到父工具调用上；父调用不在当前投影里时丢弃。

        先写回父 loop 的活动 state（后续每次快照都从 state 重建），再同步已经在
        客户端手里的投影对象，让流式视图立刻能看到区间。
        """
        if not parent_tool_call_id:
            return
        for state in self._active_turns.values():
            for index, tool_call in enumerate(state.tool_calls):
                if tool_call.id != parent_tool_call_id:
                    continue
                state.tool_calls[index] = tool_call.model_copy(
                    update={"subagent_runs": [*tool_call.subagent_runs, run]}
                )
                break
        seen: set[int] = set()
        for projection in (
            *self._latest_turns.values(),
            *self._turns_by_id.values(),
        ):
            if id(projection) in seen:
                continue
            seen.add(id(projection))
            matched = next(
                (
                    index
                    for index, tool_call in enumerate(projection.tool_calls)
                    if tool_call.id == parent_tool_call_id
                ),
                None,
            )
            if matched is None:
                continue
            tool_call = projection.tool_calls[matched]
            projection.tool_calls[matched] = tool_call.model_copy(
                update={"subagent_runs": [*tool_call.subagent_runs, run]}
            )

    def _settle_subagent_run(self, loop_id: str, payload: dict[str, Any]) -> None:
        started = self._active_subagent_runs.pop(loop_id, None)
        started_at = started[1] if started else self._as_optional_str(
            payload.get("run_started_at")
        )
        run_id = started[0] if started else (
            self._as_optional_str(payload.get("run_id")) or loop_id
        )
        raw_duration = payload.get("run_duration_ms")
        duration_ms = (
            round(raw_duration)
            if isinstance(raw_duration, (int, float)) and raw_duration >= 0
            else None
        )
        raw_status = self._as_optional_str(payload.get("run_status"))
        status = (
            raw_status
            if raw_status
            in {"completed", "failed", "cancelled", "paused", "incomplete"}
            else ("completed" if bool(payload.get("ok", True)) else "failed")
        )
        self._attach_subagent_run(
            self._as_optional_str(payload.get("parent_fork_tool_call_id")) or "",
            RunTiming(
                run_id=run_id,
                scope="subagent",
                loop_id=loop_id,
                started_at=started_at,
                duration_ms=duration_ms,
                status=status,  # type: ignore[arg-type]
            ),
        )

    @staticmethod
    def _apply_first_token_delivery(state: _TurnState, payload: dict[str, Any]) -> None:
        first_token_ms = payload.get("first_token_ms")
        if (
            state.first_token_ms is None
            and isinstance(first_token_ms, (int, float))
            and first_token_ms >= 0
        ):
            state.first_token_ms = round(first_token_ms)
        duration = payload.get("first_token_delivery_ms")
        if (
            state.first_token_delivery_ms is None
            and isinstance(duration, (int, float))
            and duration >= 0
        ):
            state.first_token_delivery_ms = float(duration)

    @staticmethod
    def _drop_incomplete_tool_calls(state: _TurnState) -> None:
        if state.response_done:
            return
        state.tool_calls.clear()
        state.blocks = [block for block in state.blocks if block.type != "tool_use"]

    def from_history(
        self,
        store: ProjectionHistoryStore,
        branch_tip: str | None = None,
    ) -> list[TurnProjection]:
        return _build_turns_from_history(self, store, branch_tip)

    def _projection_from_assistant_message(
        self,
        *,
        entry_id: str,
        loop_id: str,
        message: dict[str, Any],
        sequence: int,
        started_at: str | None = None,
    ) -> TurnProjection:
        return _projection_from_assistant_message(
            entry_id=entry_id,
            loop_id=loop_id,
            message=message,
            sequence=sequence,
            started_at=started_at,
            display_name=self._display_name,
            blocks_from_history_message=self._blocks_from_history_message,
            as_optional_str=self._as_optional_str,
        )

    def _blocks_from_history_message(
        self, message: dict[str, Any]
    ) -> list[ContentBlock]:
        return _blocks_from_history_message(message, self._display_name)

    def _attach_tool_result_to_projection(
        self,
        projection: TurnProjection,
        tool_call_id: str,
        result: str | list,
        duration_ms: int | None = None,
        ran_in_parallel: bool | None = None,
        is_error: bool = False,
        started_at: str | None = None,
    ) -> None:
        _attach_tool_result_to_projection(
            projection,
            tool_call_id,
            result,
            duration_ms=duration_ms,
            ran_in_parallel=ran_in_parallel,
            is_error=is_error,
            started_at=started_at,
            source_loop=self._source_loop_for(projection.loop_id),
        )

    def _apply_response_payload(
        self, state: _TurnState, payload: dict[str, Any]
    ) -> None:
        tool_calls = payload.get("tool_calls")
        if isinstance(tool_calls, list):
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
        if not self._apply_response_block_order(state, payload.get("response_blocks")):
            if "content" in payload:
                self._replace_text_content(state, _extract_text(payload.get("content")))

    @staticmethod
    def _apply_response_block_order(state: _TurnState, value: Any) -> bool:
        # Keep this decision path aligned with agent-client applyResponseBlockOrder.
        if not isinstance(value, list):
            return False
        ordered: list[ContentBlock] = []
        for raw_block in value:
            if not isinstance(raw_block, dict):
                continue
            block_type = raw_block.get("type")
            if block_type in {"text", "thinking"}:
                content = str(raw_block.get(str(block_type)) or "")
                if content:
                    ordered.append(ContentBlock(type=block_type, content=content))
                continue
            if block_type != "tool_call":
                continue
            tool_call_id = str(raw_block.get("id") or "")
            tool_block = next(
                (
                    block
                    for block in state.blocks
                    if block.type == "tool_use" and block.tool_call_id == tool_call_id
                ),
                None,
            )
            if tool_block is not None:
                ordered.append(tool_block)
        if not ordered and value:
            return False
        unrelated_blocks = [
            block
            for block in state.blocks
            if block.type not in {"text", "thinking", "tool_use"}
        ]
        state.blocks = [*ordered, *unrelated_blocks]
        return True

    @staticmethod
    def _replace_text_content(state: _TurnState, content: str) -> None:
        current_content = "".join(
            str(block.content or "") for block in state.blocks if block.type == "text"
        )
        if current_content == content:
            return
        replacement = ContentBlock(type="text", content=content)
        blocks: list[ContentBlock] = []
        inserted = False
        for block in state.blocks:
            if block.type == "text":
                if content and not inserted:
                    blocks.append(replacement)
                    inserted = True
                continue
            blocks.append(block)
        if content and not inserted:
            tool_index = next(
                (
                    index
                    for index, block in enumerate(blocks)
                    if block.type == "tool_use"
                ),
                len(blocks),
            )
            blocks.insert(tool_index, replacement)
        state.blocks = blocks

    def _apply_tool_result(
        self,
        state: _TurnState,
        tool_call_id: str,
        result: str | list,
        status: str,
        duration_ms: int | None = None,
        ran_in_parallel: bool | None = None,
        started_at: str | None = None,
    ) -> None:
        _apply_tool_result(
            state,
            tool_call_id,
            result,
            status,
            duration_ms=duration_ms,
            ran_in_parallel=ran_in_parallel,
            started_at=started_at,
            source_loop=self._source_loop_for(state.loop_id),
        )

    def _apply_stream_timing(self, state: _TurnState, payload: dict[str, Any]) -> None:
        first_token_ms = payload.get("first_token_ms")
        stream_duration_ms = payload.get("stream_duration_ms")
        if isinstance(first_token_ms, (int, float)) and first_token_ms >= 0:
            state.first_token_ms = round(first_token_ms)
        if isinstance(stream_duration_ms, (int, float)) and stream_duration_ms >= 0:
            state.stream_duration_ms = round(stream_duration_ms)
        started_at = payload.get("started_at")
        duration_ms = payload.get("duration_ms")
        if isinstance(started_at, str) and started_at:
            state.model_started_at = started_at
            state.model_started_at_reported = True
        if isinstance(duration_ms, (int, float)) and duration_ms >= 0:
            state.model_duration_ms = round(duration_ms)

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

    def _append_text_block(
        self, state: _TurnState, block_type: str, content: Any
    ) -> None:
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
        return not any(
            tool_call.tool_name in _PAUSE_TOOL_NAMES for tool_call in state.tool_calls
        )

    def _finalize(
        self,
        loop_id: str,
        status: str,
        finished_at: datetime,
    ) -> TurnProjection | None:
        self._apply_stream_buffer(loop_id)
        self._last_patch_at.pop(loop_id, None)
        state = self._active_turns.pop(loop_id, None)
        projection = _finalize_turn(
            state,
            sequence=self._next_sequence(),
            status=status,
            finished_at=finished_at,
        )
        if projection is None:
            return None
        self._last_turn_ids[loop_id] = projection.turn_id
        self._latest_turns[loop_id] = projection
        self._turns_by_id[projection.turn_id] = projection
        return projection

    def _emit_marker(
        self,
        block_type: str,
        loop_id: str,
        timestamp: datetime,
        *,
        content: Any = "",
        turn_id: str = "",
    ) -> TurnProjection:
        del timestamp
        turn_id = turn_id or self._next_turn_id(block_type)
        return _emit_marker_helper(
            turn_id=turn_id,
            sequence=self._next_sequence(),
            loop_id=loop_id,
            block_type=block_type,
            content=content,
        )

    def _history_marker(
        self,
        *,
        turn_id: str,
        loop_id: str,
        block_type: str,
        content: Any = "",
        tool_call_id: str | None = None,
        client_request_id: str | None = None,
        started_at: str | None = None,
    ) -> TurnProjection:
        return _history_marker_helper(
            turn_id=turn_id,
            sequence=self._next_sequence(),
            loop_id=loop_id,
            block_type=block_type,
            content=content,
            tool_call_id=tool_call_id,
            client_request_id=client_request_id,
            started_at=started_at,
        )

    @staticmethod
    def _mode_change_content(from_mode: Any, to_mode: Any) -> dict[str, str]:
        content: dict[str, str] = {}
        if from_mode not in (None, ""):
            content["from"] = str(from_mode)
        if to_mode not in (None, ""):
            content["to"] = str(to_mode)
        return content

    @staticmethod
    def _is_stream_delta_event(event_type: str, payload: dict[str, Any]) -> bool:
        if event_type in ("llm:thinking:delta", "llm:content:delta"):
            return True
        if event_type == "tool:result:delta":
            return True
        return event_type == "llm:tool_call:arguments:delta" or (
            event_type == "llm:tool_call:created" and "arguments_delta" in payload
        )

    def _buffer_stream_delta(
        self,
        state: _TurnState,
        kind: str,
        tool_call_id: str,
        delta: str,
    ) -> PatchEnvelope | None:
        if not delta:
            return None
        buffer = self._stream_buffers.get(state.loop_id)
        if buffer is not None and (
            buffer.state is not state
            or buffer.kind != kind
            or buffer.tool_call_id != tool_call_id
        ):
            self._apply_stream_buffer(state.loop_id)
            buffer = None
        if buffer is None:
            buffer = _StreamBuffer(state=state, kind=kind, tool_call_id=tool_call_id)
            self._stream_buffers[state.loop_id] = buffer
        buffer.parts.append(delta)
        now = self._clock()
        if (
            now - self._last_patch_at.get(state.loop_id, 0.0)
            < self._delta_flush_interval
        ):
            return None
        return self._sync_patch(state)

    def _apply_stream_buffer(self, loop_id: str) -> None:
        buffer = self._stream_buffers.pop(loop_id, None)
        if buffer is None:
            return
        merged = "".join(buffer.parts)
        if buffer.kind == "tool_args":
            self._append_tool_call_arguments(buffer.state, buffer.tool_call_id, merged)
        elif buffer.kind == "tool_result":
            _append_tool_result_delta(buffer.state, buffer.tool_call_id, merged)
        else:
            self._append_text_block(buffer.state, buffer.kind, merged)

    def has_pending_deltas(self) -> bool:
        return bool(self._stream_buffers)

    def flush_pending_deltas(self) -> list[PatchEnvelope]:
        """把攒着的流式 delta 合并进 TurnState，并为仍在流式中的 turn 产出补丁。

        供 bridge 的尾部冲刷定时器调用：节流窗口内被压下的最后一批 delta
        由这里补发，避免流式停顿时前端停留在旧内容上。
        """
        patches: list[PatchEnvelope] = []
        for loop_id in list(self._stream_buffers):
            state = self._stream_buffers[loop_id].state
            if self._active_turns.get(loop_id) is state:
                patches.append(self._sync_patch(state))
            else:
                self._apply_stream_buffer(loop_id)
        return patches

    def _append_tool_call_arguments(
        self,
        state: _TurnState,
        tool_call_id: str,
        delta: str,
    ) -> None:
        new_args = ""
        for i, tc in enumerate(state.tool_calls):
            if tc.id == tool_call_id:
                new_args = tc.arguments + delta
                state.tool_calls[i] = tc.model_copy(
                    update={"arguments": new_args},
                )
                break
        else:
            return
        for i, block in enumerate(state.blocks):
            if block.type == "tool_use" and block.tool_call_id == tool_call_id:
                state.blocks[i] = block.model_copy(
                    update={"content": new_args},
                )
                break

    def _sync_patch(self, state: _TurnState) -> PatchEnvelope:
        self._apply_stream_buffer(state.loop_id)
        self._last_patch_at[state.loop_id] = self._clock()
        sequence = self._next_sequence()
        projection = state.snapshot(sequence=sequence, status="streaming")
        self._latest_turns[state.loop_id] = projection
        self._turns_by_id[projection.turn_id] = projection
        self._last_turn_ids[state.loop_id] = projection.turn_id
        return PatchEnvelope(
            sequence=sequence,
            turn_id=state.turn_id,
            loop_id=state.loop_id,
            patch_type="sync",
            data={"turn": projection.model_dump(mode="json")},
        )

    def _workspace_changed_patch(
        self,
        loop_id: str,
        payload: dict[str, Any],
    ) -> PatchEnvelope:
        sequence = self._next_sequence()
        state = self._active_turns.get(loop_id)
        raw_change = payload.get("workspace_change")
        workspace_path = (
            self._as_optional_str(raw_change.get("to"))
            if isinstance(raw_change, dict)
            else None
        )
        workspace_changed = {
            "tool_call_id": self._as_optional_str(payload.get("tool_call_id")),
            "tool_name": self._tool_name_from_payload(payload) or None,
        }
        if workspace_path:
            workspace_changed["workspace_path"] = workspace_path
        raw_paths = payload.get("paths")
        if isinstance(raw_paths, list):
            paths = [path for path in raw_paths if isinstance(path, str) and path]
            if paths:
                workspace_changed["paths"] = paths
        data: dict[str, Any] = {"workspace_changed": workspace_changed}
        turn_id = self._last_turn_ids.get(loop_id) or self._next_turn_id(
            f"workspace:{loop_id}"
        )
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

    def _workspace_change_notification(
        self,
        *,
        loop_id: str,
        change: dict[str, Any],
        turn_id: str,
    ) -> TurnProjection:
        source = str(change.get("source") or "")
        project_name = str(change.get("project_name") or "").strip()
        old_path = str(change.get("from") or "").strip()
        new_path = str(change.get("to") or "").strip()
        files_copied = int(change.get("files_copied") or 0)
        if source == "cli:blade" and project_name:
            title = f"项目「{project_name}」已创建"
            copy_note = (
                f"已复制 {files_copied} 项当前文件。"
                if files_copied
                else "已原地使用当前文件夹。"
            )
            detail = f"{copy_note} 后续工作将在 {new_path} 进行。"
        else:
            title = "工作目录已切换"
            detail = (
                f"工作目录已从 {old_path} 切换到 {new_path}。后续工作将在新目录进行。"
            )
        return _build_system_notification_turn(
            sequence=self._next_sequence(),
            turn_id=turn_id,
            loop_id=loop_id,
            notification_type="workspace_change",
            status="done",
            title=title,
            detail=detail,
            metadata=dict(change),
        )

    def _source_loop_for(self, loop_id: str) -> dict[str, str] | None:
        return _source_loop_for(loop_id, self._loop_descriptions)

    def _compaction_projection(
        self,
        event_type: str,
        loop_id: str,
        timestamp: datetime,
        payload: dict[str, Any],
    ) -> TurnProjection | None:
        compaction_id = str(payload.get("compaction_id") or "")
        if not compaction_id:
            return None

        current = dict(self._active_compactions.get(compaction_id, {}))
        current.update(payload)
        current["loop_id"] = loop_id

        if event_type == "compaction:start":
            status = "streaming"
            self._failed_compactions.pop(compaction_id, None)
        elif event_type == "compaction:end":
            status = "completed"
            self._active_compactions.pop(compaction_id, None)
        elif event_type == "compaction:abort":
            status = "interrupted"
            self._active_compactions.pop(compaction_id, None)
        elif event_type == "compaction:error":
            status = "failed"
            self._active_compactions.pop(compaction_id, None)
            self._failed_compactions[compaction_id] = dict(current)
        else:
            status = "streaming"
            self._active_compactions[compaction_id] = current

        # 降级为截断时 compaction:error 后面紧跟着 compaction:end，若让 end 覆盖，
        # 用户就再也看不到这次整理失败过。failed 是终态：同一个 compaction_id 一旦
        # 失败就保持失败，下一轮压缩是新的 compaction_id，不受影响。
        if (failed := self._failed_compactions.get(compaction_id)) is not None:
            if status != "failed":
                current = {**failed, **current}
                status = "failed"

        if status == "streaming":
            self._active_compactions[compaction_id] = current

        return _build_compaction_turn(
            sequence=self._next_sequence(),
            compaction_id=compaction_id,
            loop_id=loop_id,
            status=status,
            timestamp=timestamp,
            content=current.get("content"),
            archived_files=current.get("archived_files"),
            archived_tool_calls=current.get("archived_tool_calls"),
            archived_count=current.get("archived_count"),
            tokens_before=current.get("tokens_before"),
            tokens_after=current.get("tokens_after"),
            saved_ratio=current.get("saved_ratio"),
            trigger=current.get("trigger"),
            failure_reason=_compaction_failure_reason(current),
            fallback_applied=current.get("fallback_applied"),
            started_at=current.get("started_at"),
            duration_ms=current.get("duration_ms"),
        )

    def _collect_loop_updates(self, *loop_ids: str | None) -> ProjectionEventResult:
        updates = [
            projection
            for loop_id in loop_ids
            if loop_id
            for projection in [self._projection_update_for_loop(loop_id)]
            if projection is not None
        ]
        if not updates:
            return None
        if len(updates) == 1:
            return updates[0]
        return updates

    def _projection_update_for_loop(
        self, loop_id: str
    ) -> ProjectionEventPayload | None:
        state = self._active_turns.get(loop_id)
        if state is not None:
            return self._sync_patch(state)

        projection = self._latest_turns.get(loop_id)
        if projection is None:
            return None
        projection.sequence = self._next_sequence()
        self._latest_turns[loop_id] = projection
        return projection

    def _next_sequence(self) -> int:
        return self._sequence_provider()

    def _display_name(self, tool_name: str) -> str:
        return self._display_name_resolver(tool_name) if tool_name else tool_name

    def _next_turn_id(self, prefix: str) -> str:
        self._synthetic_counter += 1
        return f"{prefix}:{self._synthetic_counter}:{uuid4().hex}"

    @staticmethod
    def _local_sequence_provider() -> Callable[[], int]:
        sequence = 0

        def _next() -> int:
            nonlocal sequence
            sequence += 1
            return sequence

        return _next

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
