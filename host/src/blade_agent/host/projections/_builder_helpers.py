"""Extracted helper functions for ProjectionBuilder."""

from __future__ import annotations

import json
from datetime import datetime
from typing import Any, Callable

from ._state import (
    TurnState as _TurnState,
    tool_status_from_result as _tool_status_from_result,
)
from .types import ContentBlock, ToolCallProjection, TurnProjection


def projection_from_assistant_message(
    *,
    entry_id: str,
    loop_id: str,
    message: dict[str, Any],
    sequence: int,
    started_at: str | None = None,
    display_name: Callable[[str], str],
    blocks_from_history_message: Callable[[dict[str, Any]], list[ContentBlock]],
    as_optional_str: Callable[[Any], str | None],
) -> TurnProjection:
    # _error 只标记 LLM 断流时落盘的部分 assistant 消息。此时 canonical
    # tool_calls 也可能只是半截参数，必须和流式 chat:end failed 一样丢弃；
    # 正常完成后发生的工具错误记录在 tool result 上，不会走这条分支。
    tool_calls = (
        []
        if message.get("_error")
        else [
            ToolCallProjection(
                id=str(tool_call.get("id") or ""),
                tool_name=str((tool_call.get("function") or {}).get("name") or ""),
                display_name=str(tool_call.get("display_name") or "")
                or display_name(
                    str((tool_call.get("function") or {}).get("name") or "")
                ),
                arguments=str((tool_call.get("function") or {}).get("arguments") or ""),
                status="pending",
                result=None,
            )
            for tool_call in message.get("tool_calls", []) or []
            if isinstance(tool_call, dict)
        ]
    )

    blocks = blocks_from_history_message(message)
    if message.get("_error"):
        blocks = [block for block in blocks if block.type != "tool_use"]
    # 真实时序来源：只有消息里带 `_started_at` 才是生产者上报的起点；`started_at`
    # 参数是旧会话的落盘回落。折叠时必须让真实值优先，否则 native 轮次的起点会
    # 被第一条（仅有落盘时刻的）条目固定住（#2581 I1/I2）。
    has_reported_timing = isinstance(message.get("_started_at"), str) and bool(
        message["_started_at"]
    )
    return TurnProjection(
        id=entry_id,
        sequence=sequence,
        turn_id=entry_id,
        loop_id=loop_id,
        role="assistant",
        status=(
            "interrupted"
            if message.get("_interrupted")
            else "failed"
            if message.get("_error")
            else "completed"
        ),
        error_message=(
            message.get("_error_message")
            if message.get("_error") and isinstance(message.get("_error_message"), str)
            else None
        ),
        blocks=blocks,
        tool_calls=tool_calls,
        model=as_optional_str(message.get("_model") or message.get("model")),
        usage=message.get("_usage")
        if isinstance(message.get("_usage"), dict)
        else None,
        duration_ms=(
            round(message["_duration_ms"])
            if isinstance(message.get("_duration_ms"), (int, float))
            and message["_duration_ms"] >= 0
            else None
        ),
        first_token_ms=(
            round(message["_first_token_ms"])
            if isinstance(message.get("_first_token_ms"), (int, float))
            and message["_first_token_ms"] >= 0
            else None
        ),
        stream_duration_ms=(
            round(message["_stream_duration_ms"])
            if isinstance(message.get("_stream_duration_ms"), (int, float))
            and message["_stream_duration_ms"] >= 0
            else None
        ),
        parent_fork_tool_call_id=as_optional_str(
            message.get("_parent_fork_tool_call_id")
        ),
        # 真实时序优先：persisted `_started_at` 是 provider 请求起点；`started_at`
        # 参数只是旧会话的回落（entry 落盘时刻），不得冒充真实起点（#2581 A1）。
        started_at=(
            str(message["_started_at"]) if has_reported_timing else started_at
        ),
        has_reported_timing=has_reported_timing,
    )


def attach_tool_result_to_projection(
    projection: TurnProjection,
    tool_call_id: str,
    result: str | list,
    *,
    duration_ms: int | None,
    source_loop: dict[str, str] | None,
    ran_in_parallel: bool | None = None,
    is_error: bool = False,
    started_at: str | None = None,
) -> None:
    status = "error" if is_error else _tool_status_from_result(result)
    for index, tool_call in enumerate(projection.tool_calls):
        if tool_call.id != tool_call_id:
            continue
        enriched_result: str | list = (
            maybe_enrich_ask_user_result(tool_call.tool_name, result, source_loop)
            if isinstance(result, str)
            else result
        )
        update: dict[str, Any] = {"status": status, "result": enriched_result}
        if duration_ms is not None:
            update["duration_ms"] = duration_ms
        if ran_in_parallel is not None:
            update["ran_in_parallel"] = ran_in_parallel
        if started_at is not None:
            update["started_at"] = started_at
        projection.tool_calls[index] = tool_call.model_copy(update=update)
        result = enriched_result
        break
    tool_name = ""
    display_name = ""
    for tool_call in projection.tool_calls:
        if tool_call.id == tool_call_id:
            tool_name = tool_call.tool_name
            display_name = tool_call.display_name
            break
    _upsert_tool_result_block(
        projection.blocks,
        tool_call_id=tool_call_id,
        content=result,
        tool_name=tool_name,
        display_name=display_name,
    )


def apply_tool_result(
    state: _TurnState,
    tool_call_id: str,
    result: str | list,
    status: str,
    *,
    duration_ms: int | None,
    source_loop: dict[str, str] | None,
    ran_in_parallel: bool | None = None,
    started_at: str | None = None,
) -> None:
    tool_name = ""
    display_name = ""
    for index, tool_call in enumerate(state.tool_calls):
        if tool_call.id != tool_call_id:
            continue
        enriched_result: str | list = (
            maybe_enrich_ask_user_result(tool_call.tool_name, result, source_loop)
            if isinstance(result, str)
            else result
        )
        update: dict[str, Any] = {"status": status, "result": enriched_result}
        if duration_ms is not None:
            update["duration_ms"] = duration_ms
        if ran_in_parallel is not None:
            update["ran_in_parallel"] = ran_in_parallel
        if started_at is not None:
            update["started_at"] = started_at
        state.tool_calls[index] = tool_call.model_copy(update=update)
        tool_name = tool_call.tool_name
        display_name = tool_call.display_name
        result = enriched_result
        break
    _upsert_tool_result_block(
        state.blocks,
        tool_call_id=tool_call_id,
        content=result,
        tool_name=tool_name,
        display_name=display_name,
    )


def append_tool_result_delta(
    state: _TurnState,
    tool_call_id: str,
    delta: str,
) -> None:
    if not tool_call_id or not delta:
        return
    tool_name = ""
    display_name = ""
    current_result = ""
    for index, tool_call in enumerate(state.tool_calls):
        if tool_call.id != tool_call_id:
            continue
        tool_name = tool_call.tool_name
        display_name = tool_call.display_name
        if isinstance(tool_call.result, str):
            current_result = tool_call.result
        state.tool_calls[index] = tool_call.model_copy(
            update={"result": current_result + delta}
        )
        break

    for block in state.blocks:
        if block.type != "tool_result" or block.tool_call_id != tool_call_id:
            continue
        if isinstance(block.content, str):
            current_result = block.content
        break

    _upsert_tool_result_block(
        state.blocks,
        tool_call_id=tool_call_id,
        content=current_result + delta,
        tool_name=tool_name,
        display_name=display_name,
    )


def _upsert_tool_result_block(
    blocks: list[ContentBlock],
    *,
    tool_call_id: str,
    content: str | list,
    tool_name: str,
    display_name: str,
) -> None:
    for index, block in enumerate(blocks):
        if block.type != "tool_result" or block.tool_call_id != tool_call_id:
            continue
        blocks[index] = block.model_copy(
            update={
                "content": content,
                "tool_name": tool_name or block.tool_name,
                "display_name": display_name or block.display_name,
            }
        )
        return
    blocks.append(
        ContentBlock(
            type="tool_result",
            content=content,
            tool_call_id=tool_call_id,
            tool_name=tool_name or None,
            display_name=display_name or None,
        )
    )


def apply_pause_tool_payload(
    state: _TurnState,
    pause_tool_data: dict[str, Any],
    *,
    upsert_tool_call: Callable[..., None],
    apply_tool_result_fn: Callable[..., None],
    source_loop: dict[str, str] | None,
) -> None:
    tool_call_id = str(pause_tool_data.get("tool_call_id") or "")
    if not tool_call_id:
        return
    tool_name = str(pause_tool_data.get("name") or "")
    tool_arguments = pause_tool_data.get("arguments")
    upsert_tool_call(
        state,
        tool_call_id=tool_call_id,
        tool_name=tool_name,
        arguments=json.dumps(tool_arguments, ensure_ascii=False),
    )
    result = ask_user_result_from_pause_payload(pause_tool_data, source_loop)
    apply_tool_result_fn(
        state,
        tool_call_id,
        result,
        "done",
        duration_ms=None,
    )


def emit_marker(
    *,
    turn_id: str,
    sequence: int,
    loop_id: str,
    block_type: str,
    content: Any = "",
) -> TurnProjection:
    return TurnProjection(
        id=turn_id,
        sequence=sequence,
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


def history_marker(
    *,
    turn_id: str,
    sequence: int,
    loop_id: str,
    block_type: str,
    content: Any = "",
    tool_call_id: str | None = None,
    client_request_id: str | None = None,
    started_at: str | None = None,
) -> TurnProjection:
    return TurnProjection(
        id=turn_id,
        sequence=sequence,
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
        client_request_id=client_request_id,
        started_at=started_at,
    )


def source_loop_for(
    loop_id: str,
    loop_descriptions: dict[str, str],
) -> dict[str, str] | None:
    if loop_id == "root":
        return None
    description = loop_descriptions.get(loop_id)
    if not description:
        return None
    return {"loop_name": loop_id, "description": description}


def maybe_enrich_ask_user_result(
    tool_name: str,
    result: str,
    source_loop: dict[str, str] | None,
) -> str:
    if not source_loop:
        return result
    normalized_tool_name = tool_name.split(":", 1)[-1]
    if normalized_tool_name != "AskUserQuestion":
        return result
    try:
        payload = json.loads(result)
    except (TypeError, ValueError):
        return result
    if not isinstance(payload, dict):
        return result
    payload["source_loop"] = source_loop
    return json.dumps(payload, ensure_ascii=False)


def ask_user_result_from_pause_payload(
    pause_tool_data: dict[str, Any],
    source_loop: dict[str, str] | None,
) -> str:
    arguments = pause_tool_data.get("arguments")
    if not isinstance(arguments, dict):
        arguments = {}
    payload: dict[str, Any] = {"questions": arguments.get("questions", [])}
    if source_loop is not None:
        payload["source_loop"] = source_loop
    return json.dumps(payload, ensure_ascii=False)


def finalize_turn(
    state: _TurnState | None,
    *,
    sequence: int,
    status: str,
    finished_at: datetime,
) -> TurnProjection | None:
    if state is None:
        return None
    return state.snapshot(
        sequence=sequence,
        status=status,
        finished_at=finished_at,
    )
