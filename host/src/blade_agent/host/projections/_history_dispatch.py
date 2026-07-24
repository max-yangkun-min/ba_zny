"""History rebuild/bootstrap helpers for ProjectionBuilder."""

from __future__ import annotations

import json
import logging
from typing import Any

from blade_agent.core.protocols.history import HistoryStore

from ._child_pause import (
    apply_ask_user_pause_to_turn as _apply_ask_user_pause_to_turn,
    apply_child_pause as _apply_child_pause,
    collect_pending_child_pauses as _collect_pending_child_pauses,
    clear_ask_user_pause as _clear_ask_user_pause,
    clear_child_pause as _clear_child_pause,
    parse_child_pause_entry as _parse_child_pause_entry,
)
from ._compaction import build_compaction_turn as _build_compaction_turn
from ._tool_bridge import (
    apply_history_tool_bridge_entry as _apply_history_tool_bridge_entry,
)
from ._tool_ui import apply_history_tool_ui_entry as _apply_history_tool_ui_entry
from ._state import VISIBLE_HISTORY_KINDS as _VISIBLE_HISTORY_KINDS
from .types import ContentBlock, MemoryRef, TurnProjection

logger = logging.getLogger(__name__)

_BOOTSTRAP_INTERNAL_MARKERS = (
    "本项目刚刚创建。当前会话已使用 app-dev/default 角色启动",
    "项目仓库初始化必须使用一条命令完成：",
)


def _bootstrap_field_value(line: str) -> str:
    for separator in ("：", ":"):
        if separator in line:
            return line.split(separator, 1)[1].strip()
    return ""


def _project_bootstrap_display_content(content: Any) -> Any:
    if not isinstance(content, str):
        return content
    is_internal = all(marker in content for marker in _BOOTSTRAP_INTERNAL_MARKERS)
    is_legacy_display = content.strip().startswith(
        "本项目刚刚创建，已进入应用开发工作台"
    )
    if not is_internal and not is_legacy_display:
        return content

    lines = content.splitlines()
    description: list[str] = []
    uploaded_files: list[str] = []
    project_name = ""
    collecting_description = False
    for raw_line in lines:
        line = raw_line.strip()
        if line.startswith("- ./"):
            uploaded_files.append(line)
        if line.startswith(("- 项目名称：", "- 项目名称:")):
            project_name = _bootstrap_field_value(line)
            continue
        if line.startswith(("- 项目描述：", "- 项目描述:")):
            collecting_description = True
            first_line = _bootstrap_field_value(line)
            if first_line:
                description.append(first_line)
            continue
        if collecting_description and line.startswith(
            ("- 本地代码源:", "- 代码源：", "- 代码仓库：")
        ):
            collecting_description = False
            continue
        if collecting_description and line:
            description.append(line)

    user_input = "\n".join(description).strip()
    parts = [project_name if not user_input or user_input == "未填写" else user_input]
    if uploaded_files:
        parts.append("已上传资料：\n" + "\n".join(uploaded_files))
    if "用户导入了项目文件" in content or "- 已导入项目文件" in content:
        parts.append("已导入项目文件")
    return "\n\n".join(part for part in parts if part)


def bootstrap_builder_state(
    builder: Any,
    store: HistoryStore,
    branch_tip: str | None = None,
) -> None:
    builder._active_turns = {}
    builder._last_turn_ids = {}
    builder._latest_turns = {}
    builder._active_compactions = {}
    builder._loop_descriptions = {}
    builder._pending_child_pauses = {}
    builder._pending_memory_inject = {}
    builder._stream_buffers = {}
    builder._last_patch_at = {}

    turns = build_turns_from_history(builder, store, branch_tip)
    for turn in turns:
        builder._latest_turns[turn.loop_id] = turn.model_copy(deep=True)
        builder._last_turn_ids[turn.loop_id] = turn.turn_id
    builder._pending_child_pauses = _collect_pending_child_pauses(
        store.entries(branch_tip=branch_tip)
    )


def build_turns_from_history(
    builder: Any,
    store: HistoryStore,
    branch_tip: str | None = None,
) -> list[TurnProjection]:
    projections: list[TurnProjection] = []
    last_assistant_by_loop: dict[str, TurnProjection] = {}
    pending_child_pauses: dict[str, dict[str, str]] = {}
    pending_memory_inject: dict[str, tuple[str, list[MemoryRef]]] = {}
    answered_tool_call_ids: set[str] = set()
    for entry in _entries_with_child_loop_branches(store, branch_tip):
        kind = str(entry.get("kind") or "message")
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
                        entry.get("id")
                        or builder._next_turn_id("workspace_change")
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
                )
            )
            continue

        if kind == "child_pause":
            parsed = _parse_child_pause_entry(entry)
            if parsed is None:
                continue
            parent_loop_name, parent_tool_call_id, pause_payload = parsed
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
            _apply_history_tool_bridge_entry(
                projections,
                entry,
                next_sequence=builder._next_sequence,
            )
            continue

        if kind == "compaction":
            data = entry.get("data") if isinstance(entry.get("data"), dict) else {}
            message = entry.get("message")
            if not isinstance(message, dict):
                continue
            compaction_id = str(
                data.get("compaction_id")
                or entry.get("id")
                or builder._next_turn_id("compaction")
            )
            projections.append(
                _build_compaction_turn(
                    sequence=builder._next_sequence(),
                    compaction_id=compaction_id,
                    loop_id=str(entry.get("loop_name") or "root"),
                    status="completed",
                    timestamp=None,
                    content=message.get("content"),
                    archived_files=data.get("archived_files"),
                    tokens_before=data.get("tokens_before"),
                    tokens_after=data.get("tokens_after"),
                    saved_ratio=data.get("saved_ratio"),
                    trigger=data.get("trigger"),
                    failure_reason=data.get("reason"),
                    fallback_applied=data.get("fallback_applied"),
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
                    tokens_before=data.get("tokens_before"),
                    tokens_after=data.get("tokens_after"),
                    saved_ratio=data.get("saved_ratio"),
                    trigger=data.get("trigger"),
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
            builder._attach_tool_result_to_projection(
                projection, tool_call_id, result, tool_dur
            )
            continue

        if role == "user":
            last_assistant_by_loop.pop(loop_id, None)
            pending_memory_inject.pop(loop_id, None)
            display_content = _project_bootstrap_display_content(
                message.get("_display_content", message.get("content", ""))
            )
            projections.append(
                TurnProjection(
                    id=entry_id,
                    sequence=builder._next_sequence(),
                    turn_id=entry_id,
                    loop_id=loop_id,
                    role="user",
                    status="completed",
                    blocks=[ContentBlock(type="text", content=display_content)],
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
        projection = builder._projection_from_assistant_message(
            entry_id=entry_id,
            loop_id=loop_id,
            message=message,
            sequence=builder._next_sequence(),
        )
        if refs:
            projection.memory_refs = refs
        projections.append(projection)
        last_assistant_by_loop[loop_id] = projection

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


def _entries_with_child_loop_branches(
    store: HistoryStore,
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
