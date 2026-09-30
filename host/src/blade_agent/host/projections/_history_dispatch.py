"""History rebuild/bootstrap helpers for ProjectionBuilder."""

from __future__ import annotations

import json
import logging
from typing import Any, NamedTuple, Protocol

from blade_agent.core.protocols.history import HistoryStore

from ._child_pause import (
    apply_ask_user_pause_to_turn as _apply_ask_user_pause_to_turn,
    apply_child_pause as _apply_child_pause,
    collect_pending_child_pauses as _collect_pending_child_pauses,
    clear_ask_user_pause as _clear_ask_user_pause,
    clear_child_pause as _clear_child_pause,
    parse_child_pause_entry as _parse_child_pause_entry,
)
from ._compaction import (
    build_compaction_turn as _build_compaction_turn,
    compaction_failure_reason as _compaction_failure_reason,
)
from ._context import build_context_turn as _build_context_turn
from ._tool_bridge import (
    apply_history_tool_bridge_entry as _apply_history_tool_bridge_entry,
)
from ._tool_ui import apply_history_tool_ui_entry as _apply_history_tool_ui_entry
from ._state import VISIBLE_HISTORY_KINDS as _VISIBLE_HISTORY_KINDS
from .types import (
    ContentBlock,
    FinalArtifact,
    MemoryRef,
    PostChatFollowup,
    RunTiming,
    TurnProjection,
)

logger = logging.getLogger(__name__)


class ProjectionHistoryStore(Protocol):
    """Minimal read-only history contract required by projection rebuilds."""

    def entries(
        self,
        *,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]: ...


def bootstrap_builder_state(
    builder: Any,
    store: HistoryStore,
    branch_tip: str | None = None,
) -> None:
    builder._active_turns = {}
    builder._last_turn_ids = {}
    builder._latest_turns = {}
    builder._turns_by_id = {}
    builder._active_compactions = {}
    builder._loop_descriptions = {}
    builder._pending_child_pauses = {}
    builder._pending_memory_inject = {}
    builder._stream_buffers = {}
    builder._last_patch_at = {}

    turns = build_turns_from_history(builder, store, branch_tip)
    for turn in turns:
        copied = turn.model_copy(deep=True)
        builder._latest_turns[turn.loop_id] = copied
        builder._turns_by_id[turn.turn_id] = copied
        builder._last_turn_ids[turn.loop_id] = turn.turn_id
    builder._pending_child_pauses = _collect_pending_child_pauses(
        store.entries(branch_tip=branch_tip)
    )


def build_turns_from_history(
    builder: Any,
    store: ProjectionHistoryStore,
    branch_tip: str | None = None,
) -> list[TurnProjection]:
    projections: list[TurnProjection] = []
    last_assistant_by_loop: dict[str, TurnProjection] = {}
    pending_child_pauses: dict[str, dict[str, str]] = {}
    child_pause_entries: list[tuple[str, str, dict[str, Any]]] = []
    pending_memory_inject: dict[str, tuple[str, list[MemoryRef]]] = {}
    answered_tool_call_ids: set[str] = set()
    native_tool_turn_ids: set[str] = set()
    turn_entry_aliases: dict[str, TurnProjection] = {}
    latest_root_message: TurnProjection | None = None
    entries = visible_history_entries(store, branch_tip)
    annotations = getattr(store, "annotations", None)
    if callable(annotations):
        entries.extend(
            entry
            for entry in annotations()
            if isinstance(entry, dict)
            and entry.get("kind")
            in {"turn_timing", "post_chat_followup", "run_timing", "turn_error"}
        )
    for entry in entries:
        kind = str(entry.get("kind") or "message")
        if kind == "turn_error":
            data = entry.get("data")
            if isinstance(data, dict):
                target = turn_entry_aliases.get(str(data.get("turn_id") or ""))
                message = data.get("error_message")
                if target is not None and target.status == "failed" and isinstance(message, str):
                    target.error_message = message
            continue
        if kind == "run_timing":
            data = entry.get("data")
            if not isinstance(data, dict):
                continue
            run = _run_timing_from_annotation(data, entry)
            if run is None:
                continue
            if run.timing.scope != "subagent":
                # 用户轮运行区间只供统计折叠使用，不进投影契约。
                continue
            # 子运行区间挂在父工具调用上，仅作外层展示。
            for projection in projections:
                matched = next(
                    (
                        index
                        for index, tool_call in enumerate(projection.tool_calls)
                        if tool_call.id == run.parent_tool_call_id
                    ),
                    None,
                )
                if matched is None:
                    continue
                tool_call = projection.tool_calls[matched]
                projection.tool_calls[matched] = tool_call.model_copy(
                    update={"subagent_runs": [*tool_call.subagent_runs, run.timing]}
                )
                break
            continue
        if kind == "turn_timing":
            data = entry.get("data")
            if not isinstance(data, dict):
                continue
            turn_id = str(data.get("turn_id") or "")
            duration = data.get("first_token_delivery_ms")
            target = turn_entry_aliases.get(turn_id)
            if (
                target is not None
                and isinstance(duration, (int, float))
                and duration >= 0
            ):
                target.first_token_delivery_ms = float(duration)
            continue
        if kind == "post_chat_followup":
            data = entry.get("data")
            if not isinstance(data, dict) or latest_root_message is None:
                continue
            assistant_entry_id = str(data.get("assistant_entry_id") or "")
            if (
                latest_root_message.role == "assistant"
                and latest_root_message.turn_id == assistant_entry_id
            ):
                latest_root_message.post_chat_followup = _normalize_post_chat_followup(
                    data, assistant_entry_id
                )
            continue
        if kind not in _VISIBLE_HISTORY_KINDS:
            continue

        if kind == "planning_enter":
            projections.append(
                builder._history_marker(
                    turn_id=str(
                        entry.get("id") or builder._next_turn_id("planning_enter")
                    ),
                    loop_id=str(entry.get("loop_name") or "root"),
                    block_type="mode_change",
                    content={"from": "executing", "to": "planning"},
                )
            )
            continue

        if kind == "planning_exit":
            projections.append(
                builder._history_marker(
                    turn_id=str(
                        entry.get("id") or builder._next_turn_id("planning_exit")
                    ),
                    loop_id=str(entry.get("loop_name") or "root"),
                    block_type="mode_change",
                    content={"from": "planning", "to": "executing"},
                )
            )
            continue

        if kind == "mode_change":
            data = entry.get("data")
            projections.append(
                builder._history_marker(
                    turn_id=str(
                        entry.get("id") or builder._next_turn_id("mode_change")
                    ),
                    loop_id=str(entry.get("loop_name") or "root"),
                    block_type="mode_change",
                    content=(
                        builder._mode_change_content(data.get("from"), data.get("to"))
                        if isinstance(data, dict)
                        else {}
                    ),
                )
            )
            continue

        if kind == "workspace_change":
            data = entry.get("data")
            change = data if isinstance(data, dict) else {}
            projections.append(
                builder._workspace_change_notification(
                    loop_id=str(entry.get("loop_name") or "root"),
                    change=change,
                    turn_id=str(
                        entry.get("id") or builder._next_turn_id("workspace_change")
                    ),
                )
            )
            continue

        if kind == "plan_status":
            projections.append(
                builder._history_marker(
                    turn_id=str(
                        entry.get("id") or builder._next_turn_id("plan_status")
                    ),
                    loop_id=str(entry.get("loop_name") or "root"),
                    block_type="plan_status",
                    content=entry.get("data")
                    if isinstance(entry.get("data"), dict)
                    else "",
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
            tool_call_id = (
                str(data.get("tool_call_id"))
                if isinstance(data.get("tool_call_id"), str)
                else ""
            )
            if tool_call_id:
                answered_tool_call_ids.add(tool_call_id)
            _clear_child_pause(
                answer_tool_call_id=tool_call_id,
                pending_child_pauses=pending_child_pauses,
                parent_turn_lookup=last_assistant_by_loop.get,
                child_turn_lookup=last_assistant_by_loop.get,
            )
            _clear_ask_user_pause(
                turn=last_assistant_by_loop.get(str(entry.get("loop_name") or "root")),
                tool_call_id=tool_call_id,
            )
            projections.append(
                builder._history_marker(
                    turn_id=str(
                        entry.get("id") or builder._next_turn_id("ask_user_answer")
                    ),
                    loop_id=str(entry.get("loop_name") or "root"),
                    block_type="ask_user_answer",
                    content=dict(data),
                    tool_call_id=tool_call_id or None,
                    client_request_id=(
                        str(entry["client_request_id"])
                        if isinstance(entry.get("client_request_id"), str)
                        else None
                    ),
                    # 回答标记在消息列表里是一条**用户**发言：历史里记着它的时间，
                    # 不能在这一步丢掉（丢了下游的目录、时间线都只剩 null）。
                    started_at=(
                        str(entry["timestamp"]) if isinstance(entry.get("timestamp"), str) else None
                    ),
                )
            )
            continue

        if kind == "child_pause":
            parsed = _parse_child_pause_entry(entry)
            if parsed is None:
                continue
            parent_loop_name, parent_tool_call_id, pause_payload = parsed
            child_pause_entries.append((parent_loop_name, parent_tool_call_id, pause_payload))
            source_loop = pause_payload.get("source_loop")
            if isinstance(source_loop, dict):
                source_loop_name = str(source_loop.get("name") or "")
                source_loop_description = builder._as_optional_str(
                    source_loop.get("description")
                )
                if source_loop_name and source_loop_description:
                    builder._loop_descriptions[source_loop_name] = (
                        source_loop_description
                    )
            _apply_child_pause(
                parent_turn=last_assistant_by_loop.get(parent_loop_name),
                child_turn=last_assistant_by_loop.get(
                    str((source_loop or {}).get("name") or "")
                ),
                parent_loop_name=parent_loop_name,
                parent_tool_call_id=parent_tool_call_id,
                pause_payload=pause_payload,
                display_name_resolver=builder._display_name,
                pending_child_pauses=pending_child_pauses,
            )
            continue

        if kind == "tool_result":
            data = entry.get("data")
            if not isinstance(data, dict):
                continue
            projection = last_assistant_by_loop.get(
                str(entry.get("loop_name") or "root")
            )
            if projection is None:
                continue
            raw_content = data.get("content")
            content = (
                raw_content if isinstance(raw_content, list) else str(raw_content or "")
            )
            builder._attach_tool_result_to_projection(
                projection,
                str(data.get("tool_call_id") or ""),
                content,
                None,
                is_error=data.get("is_error") is True,
            )
            continue

        if kind == "tool_ui":
            _apply_history_tool_ui_entry(
                projections,
                entry,
                next_sequence=builder._next_sequence,
            )
            continue

        if kind == "tool_bridge":
            _apply_history_tool_bridge_entry(projections, entry)
            continue

        if kind == "context":
            projection = _build_context_turn(
                entry,
                sequence=builder._next_sequence(),
                fallback_turn_id=lambda: builder._next_turn_id("context"),
            )
            if projection is not None:
                projections.append(projection)
            continue

        if kind == "compaction":
            data = entry.get("data") if isinstance(entry.get("data"), dict) else {}
            message = entry.get("message")
            # A failed manual compaction can be persisted as metadata only.
            # Keep that failed turn visible so a history rebuild preserves the
            # same result that the live compaction:error event emitted.  A
            # successful metadata-only record has no user-visible summary and
            # remains hidden.
            failed = (
                data.get("status") == "failed" or data.get("fallback_applied") is True
            )
            interrupted = data.get("status") == "interrupted"
            if not isinstance(message, dict) and not (failed or interrupted):
                continue
            compaction_id = str(
                data.get("compaction_id")
                or entry.get("id")
                or builder._next_turn_id("compaction")
            )
            # 降级截断过的压缩在历史里也必须是 failed，否则刷新页面后这次失败
            # 就凭空消失了，与流式通道的渲染结果不一致
            fallback_applied = data.get("fallback_applied") is True
            if failed and "fallback_applied" not in data:
                # ``run_manual_compaction(wait=False)`` records a metadata-only
                # failure before emitting the live error, whose payload carries
                # an explicit false value. Keep history serialization aligned.
                fallback_applied = False
            projections.append(
                _build_compaction_turn(
                    sequence=builder._next_sequence(),
                    compaction_id=compaction_id,
                    loop_id=str(entry.get("loop_name") or "root"),
                    status="interrupted" if interrupted else "failed" if failed else "completed",
                    timestamp=None,
                    content=message.get("content")
                    if isinstance(message, dict)
                    else None,
                    archived_files=data.get("archived_files"),
                    archived_tool_calls=data.get("archived_tool_calls"),
                    tokens_before=data.get("tokens_before"),
                    tokens_after=data.get("tokens_after"),
                    saved_ratio=data.get("saved_ratio"),
                    trigger=data.get("trigger"),
                    failure_reason=_compaction_failure_reason(data),
                    fallback_applied=(
                        fallback_applied
                        if failed or "fallback_applied" in data
                        else data.get("fallback_applied")
                    ),
                    started_at=data.get("started_at"),
                    duration_ms=data.get("duration_ms"),
                )
            )
            continue

        if kind == "tool_result_archive":
            data = entry.get("data") if isinstance(entry.get("data"), dict) else {}
            compaction_id = str(
                data.get("compaction_id")
                or entry.get("id")
                or builder._next_turn_id("compaction")
            )
            archived_files = data.get("archived_files")
            archived_count = (
                len(archived_files) if isinstance(archived_files, list) else 0
            )
            projections.append(
                _build_compaction_turn(
                    sequence=builder._next_sequence(),
                    compaction_id=compaction_id,
                    loop_id=str(entry.get("loop_name") or "root"),
                    status="completed",
                    timestamp=None,
                    content=f"<compaction-summary>\n已归档 {archived_count} 个大型工具结果。\n</compaction-summary>",
                    archived_files=archived_files,
                    archived_tool_calls=data.get("archived_tool_calls"),
                    tokens_before=data.get("tokens_before"),
                    tokens_after=data.get("tokens_after"),
                    saved_ratio=data.get("saved_ratio"),
                    trigger=data.get("trigger"),
                    started_at=data.get("started_at"),
                    duration_ms=data.get("duration_ms"),
                )
            )
            continue

        message = entry.get("message")
        if not isinstance(message, dict):
            continue
        role = str(message.get("role") or "assistant")
        loop_id = str(entry.get("loop_name") or "root")
        entry_id = str(entry.get("id") or builder._next_turn_id(role))

        if role == "tool":
            projection = last_assistant_by_loop.get(loop_id)
            if projection is None:
                continue
            tool_call_id = str(message.get("tool_call_id") or "")
            raw_content = message.get("content")
            result = (
                raw_content if isinstance(raw_content, list) else str(raw_content or "")
            )
            raw_dur = message.get("_duration_ms")
            tool_dur = (
                int(raw_dur)
                if isinstance(raw_dur, (int, float)) and raw_dur >= 0
                else None
            )
            raw_started = message.get("_started_at")
            builder._attach_tool_result_to_projection(
                projection,
                tool_call_id,
                result,
                tool_dur,
                ran_in_parallel=message.get("_ran_in_parallel") is True,
                is_error=message.get("_error") is True,
                started_at=raw_started if isinstance(raw_started, str) else None,
            )
            continue

        if role == "user":
            last_assistant_by_loop.pop(loop_id, None)
            pending_memory_inject.pop(loop_id, None)
            display_content = message.get(
                "_display_content", message.get("content", "")
            )
            projection = TurnProjection(
                id=entry_id,
                sequence=builder._next_sequence(),
                turn_id=entry_id,
                loop_id=loop_id,
                role="user",
                status="completed",
                topic_asset_refs=message.get("topic_asset_refs"),
                blocks=[ContentBlock(type="text", content=display_content)] + (
                    [ContentBlock(
                        type="system_notification",
                        content={"notification_type": "bg:wakeup"},
                    )]
                    if message.get("_start_reason") == "background-completion" else []
                ),
                tool_calls=[],
                model=None,
                usage=None,
                # 用户消息是输入点，没有模型请求跨度。
                duration_ms=None,
                started_at=(
                    str(entry["timestamp"])
                    if isinstance(entry.get("timestamp"), str)
                    else None
                ),
                client_request_id=(
                    str(entry["client_request_id"])
                    if isinstance(entry.get("client_request_id"), str)
                    else None
                ),
            )
            projections.append(projection)
            turn_entry_aliases[entry_id] = projection
            if loop_id == "root":
                latest_root_message = projection
            continue

        # 记忆锚点只认它自己那一轮（和实时投影 `ProjectionBuilder._consume_memory_inject`
        # 同一套规则）：`memory_inject` 里记的 turn_id 就是本次 chat 首个模型回合的
        # entry id。无条件让「下一条 assistant 记录」领走的话，首个模型回合之前插入的
        # 记录（例如 @知识库 时系统发起的那次 kb_search 预检索）会被改写成同一个 id，
        # 重建出两条同 id 的 turn。老记录里 turn_id 可能为空，那时保留旧行为。
        pending = pending_memory_inject.get(loop_id)
        refs = None
        if pending is not None:
            inject_turn_id, pending_refs = pending
            if not inject_turn_id or inject_turn_id == entry_id:
                pending_memory_inject.pop(loop_id, None)
                refs = pending_refs
                if inject_turn_id:
                    entry_id = inject_turn_id
        projection = builder._projection_from_assistant_message(
            entry_id=entry_id,
            loop_id=loop_id,
            message=message,
            sequence=builder._next_sequence(),
            # Persisted assistant entries may carry the loop:turn timestamp;
            # fall back to entry persistence time for legacy sessions.
            started_at=(
                str(entry.get("started_at"))
                if isinstance(entry.get("started_at"), str)
                else (
                    str(entry["timestamp"])
                    if isinstance(entry.get("timestamp"), str)
                    else None
                )
            ),
        )
        if refs:
            projection.memory_refs = refs
        projection_has_native_tools = any(
            isinstance(tool_call, dict) and isinstance(tool_call.get("provider"), str)
            for tool_call in message.get("tool_calls", []) or []
        )
        previous = projections[-1] if projections else None
        if (
            previous is not None
            and previous.role == "assistant"
            and previous.loop_id == loop_id
            and previous.turn_id in native_tool_turn_ids
        ):
            previous_turn_id = previous.turn_id
            previous.blocks.extend(projection.blocks)
            previous.tool_calls.extend(projection.tool_calls)
            previous.status = projection.status
            previous.error_message = projection.error_message
            previous.model = projection.model or previous.model
            previous.usage = projection.usage or previous.usage
            previous.duration_ms = projection.duration_ms or previous.duration_ms
            if projection.first_token_ms is not None:
                previous.first_token_ms = projection.first_token_ms
            if projection.stream_duration_ms is not None:
                previous.stream_duration_ms = projection.stream_duration_ms
            # 折叠后的起点优先取生产者上报的真实值：先到的那条可能只有落盘回落，
            # 让回落固定住会得到与 live 不同的起点（#2581 I1）。
            if projection.has_reported_timing:
                previous.started_at = projection.started_at
                previous.has_reported_timing = True
            elif not previous.has_reported_timing:
                previous.started_at = previous.started_at or projection.started_at
            # Native providers persist tool items and final text as separate
            # assistant entries. The folded turn uses the terminal entry as
            # its public identity (follow-up/feedback/cursor key), while every
            # constituent entry remains an internal annotation alias.
            previous.id = projection.id
            previous.turn_id = projection.turn_id
            native_tool_turn_ids.discard(previous_turn_id)
            if projection_has_native_tools:
                native_tool_turn_ids.add(previous.turn_id)
            turn_entry_aliases[entry_id] = previous
            last_assistant_by_loop[loop_id] = previous
            if loop_id == "root":
                latest_root_message = previous
            continue
        projections.append(projection)
        turn_entry_aliases[entry_id] = projection
        last_assistant_by_loop[loop_id] = projection
        if projection_has_native_tools:
            native_tool_turn_ids.add(projection.turn_id)
        if loop_id == "root":
            latest_root_message = projection

    # A parent tool result is persisted after child_pause. Reapply unanswered
    # pauses so that result cannot turn the parent Agent call back to done.
    for parent_loop_name, parent_tool_call_id, pause_payload in child_pause_entries:
        child_tool_call_id = str(pause_payload.get("tool_call_id") or "")
        pending = pending_child_pauses.get(child_tool_call_id)
        if pending is None:
            continue
        _apply_child_pause(
            parent_turn=last_assistant_by_loop.get(parent_loop_name),
            child_turn=last_assistant_by_loop.get(pending["child_loop_name"]),
            parent_loop_name=parent_loop_name,
            parent_tool_call_id=parent_tool_call_id,
            pause_payload=pause_payload,
            display_name_resolver=builder._display_name,
            pending_child_pauses=pending_child_pauses,
        )

    root_turn = last_assistant_by_loop.get("root")
    if root_turn is not None:
        for tool_call in root_turn.tool_calls:
            if tool_call.id in answered_tool_call_ids:
                continue
            if tool_call.tool_name.split(":", 1)[-1] != "AskUserQuestion":
                continue
            if tool_call.status in {"error", "cancelled"}:
                continue
            pause_arguments = _parse_tool_arguments(tool_call.arguments)
            if isinstance(tool_call.result, str):
                result_arguments = _parse_tool_arguments(tool_call.result)
                if isinstance(result_arguments.get("questions"), list):
                    pause_arguments["questions"] = result_arguments["questions"]
            _apply_ask_user_pause_to_turn(
                turn=root_turn,
                pause_tool_data={
                    "name": tool_call.tool_name,
                    "tool_call_id": tool_call.id,
                    "arguments": pause_arguments,
                },
                tool_call_id=tool_call.id,
                child_loop_name="",
                description="",
                display_name_resolver=builder._display_name,
            )

    if pending_memory_inject:
        logger.debug(
            "Dropping stale memory refs during history rebuild for loops: %s",
            ", ".join(sorted(pending_memory_inject)),
        )
    return projections


class _ParsedRun(NamedTuple):
    timing: RunTiming
    parent_tool_call_id: str


def _run_timing_from_annotation(
    data: dict[str, Any], entry: dict[str, Any]
) -> _ParsedRun | None:
    run_id = str(data.get("run_id") or "")
    scope = str(data.get("scope") or "")
    if not run_id or scope not in {"chat", "subagent"}:
        return None
    started_at = data.get("started_at")
    duration_ms = data.get("duration_ms")
    raw_status = str(data.get("status") or "completed")
    status = (
        raw_status
        if raw_status in {"completed", "failed", "cancelled", "paused", "incomplete"}
        else "incomplete"
    )
    timing = RunTiming(
        run_id=run_id,
        scope=scope,  # type: ignore[arg-type]
        loop_id=str(entry.get("loop_name") or data.get("loop_id") or "root"),
        started_at=started_at if isinstance(started_at, str) and started_at else None,
        duration_ms=(
            round(duration_ms)
            if isinstance(duration_ms, (int, float)) and duration_ms >= 0
            else None
        ),
        status=status,  # type: ignore[arg-type]
    )
    return _ParsedRun(
        timing=timing,
        parent_tool_call_id=str(data.get("parent_fork_tool_call_id") or ""),
    )


def visible_history_entries(
    store: ProjectionHistoryStore,
    branch_tip: str | None,
) -> list[dict[str, Any]]:
    primary_entries = store.entries(branch_tip=branch_tip)
    child_loop_names = {
        str(entry.get("loop_name") or "root")
        for entry in primary_entries
        if str(entry.get("loop_name") or "root") != "root"
    }
    all_entries = getattr(store, "all_entries", None)
    if not child_loop_names or not callable(all_entries):
        return primary_entries

    primary_ids = {
        str(entry.get("id") or "") for entry in primary_entries if entry.get("id")
    }
    included_ids = set(primary_ids)
    merged: list[dict[str, Any]] = []
    for entry in all_entries():
        entry_id = str(entry.get("id") or "")
        parent_id = str(entry.get("parent_id") or "")
        loop_name = str(entry.get("loop_name") or "root")
        is_primary_entry = entry_id in primary_ids
        is_child_loop_continuation = (
            loop_name in child_loop_names and parent_id in included_ids
        )
        if not is_primary_entry and not is_child_loop_continuation:
            continue
        merged.append(entry)
        if entry_id:
            included_ids.add(entry_id)
    return merged


def _parse_tool_arguments(arguments: str) -> dict[str, Any]:
    if not arguments:
        return {}
    try:
        parsed = json.loads(arguments)
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _normalize_post_chat_followup(
    data: dict[str, Any], assistant_entry_id: str
) -> PostChatFollowup | None:
    suggestions: list[str] = []
    raw_suggestions = data.get("suggestions")
    if isinstance(raw_suggestions, list):
        for value in raw_suggestions:
            if not isinstance(value, str):
                continue
            text = value.strip()
            if text and text not in suggestions:
                suggestions.append(text)
    artifacts: list[FinalArtifact] = []
    seen_targets: set[str] = set()
    raw_artifacts = data.get("final_artifacts")
    if isinstance(raw_artifacts, list):
        for value in raw_artifacts:
            if not isinstance(value, dict):
                continue
            target = str(value.get("target") or "").strip()
            if not target or target in seen_targets:
                continue
            is_link = target.lower().startswith(("http://", "https://"))
            if not is_link and ".." in target.split("/"):
                continue
            seen_targets.add(target)
            artifacts.append(
                FinalArtifact(
                    kind="link" if is_link else "file",
                    target=target,
                    label=str(value.get("label") or "").strip(),
                )
            )
            if len(artifacts) == 20:
                break
    recaption = str(data.get("recaption") or "")
    feedback_eligible = data.get("feedback_eligible") is True
    if not suggestions and not recaption and not artifacts and not feedback_eligible:
        return None
    return PostChatFollowup(
        assistant_entry_id=assistant_entry_id,
        recaption=recaption,
        suggestions=suggestions[:3],
        final_artifacts=artifacts,
        feedback_eligible=feedback_eligible,
    )
