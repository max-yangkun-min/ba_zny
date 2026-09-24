"""Helpers for projecting child fork pauses into UI-facing tool-call states."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

from ._builder_helpers import ask_user_result_from_pause_payload
from .types import ContentBlock, PendingQuestionRef, ToolCallProjection


PendingChildPauseMap = dict[str, dict[str, str]]


def apply_child_pause(
    *,
    parent_turn: Any,
    child_turn: Any,
    parent_loop_name: str,
    parent_tool_call_id: str,
    pause_payload: dict[str, Any],
    display_name_resolver: Callable[[str], str],
    pending_child_pauses: PendingChildPauseMap,
) -> None:
    pause_tool_data, child_loop_name, child_tool_call_id, description = _normalize_child_pause(
        pause_payload,
        fallback_child_loop_name="",
    )
    if not child_tool_call_id:
        return

    pending_child_pauses[child_tool_call_id] = {
        "parent_loop_name": parent_loop_name,
        "parent_tool_call_id": parent_tool_call_id,
        "child_loop_name": child_loop_name,
        "child_tool_call_id": child_tool_call_id,
        "description": description,
    }
    apply_child_pause_to_child(
        child_turn=child_turn,
        pause_tool_data=pause_tool_data,
        child_loop_name=child_loop_name,
        child_tool_call_id=child_tool_call_id,
        description=description,
        display_name_resolver=display_name_resolver,
    )
    apply_child_pause_to_parent(
        parent_turn=parent_turn,
        parent_tool_call_id=parent_tool_call_id,
        child_loop_name=child_loop_name,
        child_tool_call_id=child_tool_call_id,
        description=description,
        display_name_resolver=display_name_resolver,
    )


def apply_child_pause_to_child(
    *,
    child_turn: Any,
    pause_tool_data: dict[str, Any],
    child_loop_name: str,
    child_tool_call_id: str,
    description: str,
    display_name_resolver: Callable[[str], str],
) -> None:
    if not child_tool_call_id:
        return

    apply_ask_user_pause_to_turn(
        turn=child_turn,
        pause_tool_data=pause_tool_data,
        tool_call_id=child_tool_call_id,
        child_loop_name=child_loop_name,
        description=description,
        display_name_resolver=display_name_resolver,
    )


def apply_ask_user_pause_to_turn(
    *,
    turn: Any,
    pause_tool_data: dict[str, Any],
    tool_call_id: str,
    child_loop_name: str,
    description: str,
    display_name_resolver: Callable[[str], str],
) -> None:
    if turn is None or not tool_call_id:
        return

    source_loop = {"loop_name": child_loop_name, "description": description} if child_loop_name else None
    existing = next((call for call in turn.tool_calls if call.id == tool_call_id), None)
    pause_name = str(pause_tool_data.get("name") or "AskUserQuestion")
    tool_name = (existing.tool_name if existing else "") or pause_name.rsplit(":", 1)[-1]
    display_name = (existing.display_name if existing else "") or display_name_resolver(tool_name)
    raw_arguments = (existing.arguments if existing else "") or json.dumps(
        pause_tool_data.get("arguments") or {}, ensure_ascii=False
    )
    arguments = _spaced_json(raw_arguments)
    result = ask_user_result_from_pause_payload(pause_tool_data, source_loop)
    _upsert_tool_call(
        turn,
        tool_call_id=tool_call_id,
        tool_name=tool_name,
        arguments=arguments,
        display_name_resolver=display_name_resolver,
        display_name=display_name,
    )
    _set_tool_call_status(
        turn,
        tool_call_id=tool_call_id,
        status="awaiting_answer",
        result=result,
        pending_question_ref=None,
    )
    _upsert_tool_result_block(
        turn,
        tool_call_id=tool_call_id,
        result=result,
        tool_name=tool_name,
        display_name=display_name,
    )


def apply_child_pause_to_parent(
    *,
    parent_turn: Any,
    parent_tool_call_id: str,
    child_loop_name: str,
    child_tool_call_id: str,
    description: str,
    display_name_resolver: Callable[[str], str],
) -> None:
    if not parent_tool_call_id:
        return
    _upsert_tool_call(
        parent_turn,
        tool_call_id=parent_tool_call_id,
        tool_name="Agent",
        arguments="",
        display_name_resolver=display_name_resolver,
    )
    _set_tool_call_status(
        parent_turn,
        tool_call_id=parent_tool_call_id,
        status="awaiting_answer",
        result=None,
        pending_question_ref=PendingQuestionRef(
            child_loop_name=child_loop_name,
            child_tool_call_id=child_tool_call_id,
            description=description or None,
        ),
    )


def clear_child_pause(
    *,
    answer_tool_call_id: str,
    pending_child_pauses: PendingChildPauseMap,
    parent_turn_lookup: Callable[[str], Any | None],
    child_turn_lookup: Callable[[str], Any | None],
) -> None:
    if not answer_tool_call_id:
        return
    pending = pending_child_pauses.pop(answer_tool_call_id, None)
    if pending is None:
        return

    child_turn = child_turn_lookup(pending["child_loop_name"])
    restore_answered_ask_user_json(child_turn, pending["child_tool_call_id"])
    _set_tool_call_status(
        child_turn,
        tool_call_id=pending["child_tool_call_id"],
        status="done",
        result=None,
        pending_question_ref=None,
    )
    parent_turn = parent_turn_lookup(pending["parent_loop_name"])
    _set_tool_call_status(
        parent_turn,
        tool_call_id=pending["parent_tool_call_id"],
        status="done",
        result=None,
        pending_question_ref=None,
    )


def clear_ask_user_pause(
    *,
    turn: Any,
    tool_call_id: str,
) -> None:
    restore_answered_ask_user_json(turn, tool_call_id)
    _set_tool_call_status(
        turn,
        tool_call_id=tool_call_id,
        status="done",
        result=None,
        pending_question_ref=None,
    )


def restore_answered_ask_user_json(turn: Any, tool_call_id: str) -> None:
    if turn is None or not tool_call_id:
        return
    for index, call in enumerate(turn.tool_calls):
        if call.id == tool_call_id:
            turn.tool_calls[index] = call.model_copy(
                update={"arguments": _compact_json(call.arguments)}
            )
    for index, block in enumerate(turn.blocks):
        if block.tool_call_id == tool_call_id and block.type in {"tool_use", "tool_result"}:
            turn.blocks[index] = block.model_copy(update={"content": _compact_json(block.content)})


def _compact_json(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    try:
        return json.dumps(json.loads(value), ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        return value


def _spaced_json(value: str) -> str:
    try:
        return json.dumps(json.loads(value), ensure_ascii=False)
    except (TypeError, ValueError):
        return value


def parse_child_pause_entry(
    entry: dict[str, Any],
) -> tuple[str, str, dict[str, Any]] | None:
    data = entry.get("data")
    if not isinstance(data, dict):
        return None
    pause_payload = data.get("pause_tool_data")
    if not isinstance(pause_payload, dict):
        return None
    return (
        str(entry.get("loop_name") or "root"),
        str(data.get("parent_fork_tool_call_id") or ""),
        dict(pause_payload),
    )


def collect_pending_child_pauses(
    entries: list[dict[str, Any]],
) -> PendingChildPauseMap:
    pending_child_pauses: PendingChildPauseMap = {}
    for entry in entries:
        kind = str(entry.get("kind") or "message")
        if kind == "child_pause":
            parsed = parse_child_pause_entry(entry)
            if parsed is None:
                continue
            parent_loop_name, parent_tool_call_id, pause_payload = parsed
            pause_tool_data, child_loop_name, child_tool_call_id, description = _normalize_child_pause(
                pause_payload,
                fallback_child_loop_name="",
            )
            del pause_tool_data
            if not child_tool_call_id:
                continue
            pending_child_pauses[child_tool_call_id] = {
                "parent_loop_name": parent_loop_name,
                "parent_tool_call_id": parent_tool_call_id,
                "child_loop_name": child_loop_name,
                "child_tool_call_id": child_tool_call_id,
                "description": description,
            }
            continue
        if kind == "ask_user_answer":
            data = entry.get("data")
            if not isinstance(data, dict):
                continue
            tool_call_id = str(data.get("tool_call_id") or "")
            if tool_call_id:
                pending_child_pauses.pop(tool_call_id, None)
    return pending_child_pauses


def _normalize_child_pause(
    pause_payload: dict[str, Any],
    *,
    fallback_child_loop_name: str,
) -> tuple[dict[str, Any], str, str, str]:
    pause_tool_data = (
        dict(pause_payload.get("pause_tool_data"))
        if isinstance(pause_payload.get("pause_tool_data"), dict)
        else dict(pause_payload)
    )
    source_loop = pause_tool_data.get("source_loop")
    if not isinstance(source_loop, dict):
        source_loop = pause_payload.get("source_loop")
    child_loop_name = (
        str(pause_payload.get("child_loop_name") or "")
        or (str(source_loop.get("name") or "") if isinstance(source_loop, dict) else "")
        or fallback_child_loop_name
    )
    child_tool_call_id = str(
        pause_payload.get("child_pause_tool_call_id")
        or pause_tool_data.get("tool_call_id")
        or ""
    )
    description = (
        str(source_loop.get("description") or "") if isinstance(source_loop, dict) else ""
    )
    if child_loop_name and description:
        pause_tool_data["source_loop"] = {
            "name": child_loop_name,
            "description": description,
        }
    return pause_tool_data, child_loop_name, child_tool_call_id, description


def _upsert_tool_call(
    turn: Any,
    *,
    tool_call_id: str,
    tool_name: str,
    arguments: str,
    display_name_resolver: Callable[[str], str],
    display_name: str | None = None,
) -> None:
    if turn is None or not tool_call_id:
        return
    if display_name is None:
        display_name = display_name_resolver(tool_name) if tool_name else tool_name
    for index, tool_call in enumerate(turn.tool_calls):
        if tool_call.id != tool_call_id:
            continue
        turn.tool_calls[index] = tool_call.model_copy(
            update={
                "tool_name": tool_name or tool_call.tool_name,
                "display_name": display_name or tool_call.display_name,
                "arguments": arguments or tool_call.arguments,
            }
        )
        break
    else:
        turn.tool_calls.append(
            ToolCallProjection(
                id=tool_call_id,
                tool_name=tool_name,
                display_name=display_name,
                arguments=arguments,
                status="pending",
            )
        )

    for index, block in enumerate(turn.blocks):
        if block.type != "tool_use" or block.tool_call_id != tool_call_id:
            continue
        turn.blocks[index] = block.model_copy(
            update={
                "content": arguments or block.content,
                "tool_name": tool_name or block.tool_name,
                "display_name": display_name or block.display_name,
            }
        )
        return
    turn.blocks.append(
        ContentBlock(
            type="tool_use",
            content=arguments,
            tool_call_id=tool_call_id,
            tool_name=tool_name or None,
            display_name=display_name or None,
        )
    )


def _set_tool_call_status(
    turn: Any,
    *,
    tool_call_id: str,
    status: str,
    result: str | None,
    pending_question_ref: PendingQuestionRef | None,
) -> None:
    if turn is None or not tool_call_id:
        return
    for index, tool_call in enumerate(turn.tool_calls):
        if tool_call.id != tool_call_id:
            continue
        update: dict[str, Any] = {
            "status": status,
            "result": result,
            "pending_question_ref": pending_question_ref,
        }
        turn.tool_calls[index] = tool_call.model_copy(update=update)
        return


def _upsert_tool_result_block(
    turn: Any,
    *,
    tool_call_id: str,
    result: str,
    tool_name: str,
    display_name: str,
) -> None:
    if turn is None or not tool_call_id:
        return
    for index, block in enumerate(turn.blocks):
        if block.type != "tool_result" or block.tool_call_id != tool_call_id:
            continue
        turn.blocks[index] = block.model_copy(update={"content": result})
        return
    turn.blocks.append(
        ContentBlock(
            type="tool_result",
            content=result,
            tool_call_id=tool_call_id,
            tool_name=tool_name or None,
            display_name=display_name or None,
        )
    )
