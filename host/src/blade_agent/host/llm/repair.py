"""Make any conversation history sendable again.

Hard invariant: whatever went wrong on the previous turn — a crash mid tool call,
a rejected approval, a cancelled request, a truncating compaction — the next turn
must still produce a legal request. Only the LLM API being down may stop us.

This module is a pure function so it can be exhaustively fuzzed, and it reports
every repair it made: silently healing a broken history would bury the real bug.
"""

from __future__ import annotations

import json
import logging
from collections import deque
from dataclasses import dataclass
from typing import Any

from .compat import DEFAULT_COMPAT, OpenAICompat

logger = logging.getLogger(__name__)

# 工具调用被中断时补给模型的占位结果。文本对模型可读，便于它自行决定重试。
SYNTHETIC_TOOL_RESULT = (
    "工具没有返回结果（上一轮被中断、取消或未获批准）。"
    "如果这一步仍然必要，请重新调用；否则请继续当前任务。"
)
_ROLES_WITH_CONTENT = frozenset({"system", "user", "assistant", "tool", "developer"})
_IMAGE_PART_INDICES_FIELD = "_image_part_indices"
_IMAGE_PART_TYPES = frozenset({"image_url", "image"})


@dataclass(frozen=True, slots=True)
class Repair:
    """One applied fix, surfaced in the debug log."""

    kind: str
    detail: str
    source_entry_ids: tuple[str, ...] = ()
    output_index: int | None = None

    def as_dict(self) -> dict[str, Any]:
        result: dict[str, Any] = {"kind": self.kind, "detail": self.detail}
        if self.source_entry_ids:
            result["source_entry_ids"] = list(self.source_entry_ids)
        if self.output_index is not None:
            result["output_index"] = self.output_index
        return result


def validate_invariants(
    messages: list[dict[str, Any]],
    compat: OpenAICompat = DEFAULT_COMPAT,
) -> list[str]:
    """Return the invariants this message list violates. Empty means sendable."""
    problems: list[str] = []
    if not messages:
        return ["消息列表为空"]

    open_calls: dict[str, int] = {}
    previous_role = ""
    for index, message in enumerate(messages):
        if not isinstance(message, dict):
            problems.append(f"#{index} 不是消息对象")
            continue
        role = message.get("role")
        if role not in _ROLES_WITH_CONTENT:
            problems.append(f"#{index} 角色无效: {role!r}")
            continue
        if role == "user" and previous_role == "user":
            problems.append(f"#{index} 与上一条同为 user")
        if message.get("content") is None and not message.get("tool_calls"):
            problems.append(f"#{index} content 为 null")

        if role == "tool":
            call_id = message.get("tool_call_id")
            if not isinstance(call_id, str) or not call_id:
                problems.append(f"#{index} tool 消息缺少 tool_call_id")
            elif call_id not in open_calls:
                problems.append(f"#{index} tool 结果没有对应的 tool_call: {call_id}")
            else:
                open_calls.pop(call_id, None)
        else:
            if open_calls:
                problems.append(
                    f"#{index} 之前的 tool_call 未闭合: {sorted(open_calls)}"
                )
                open_calls.clear()

        if role == "assistant":
            for call in _tool_calls_of(message):
                call_id = call.get("id")
                if not isinstance(call_id, str) or not call_id:
                    problems.append(f"#{index} tool_call 缺少 id")
                    continue
                open_calls[call_id] = index
                arguments = (call.get("function") or {}).get("arguments")
                if isinstance(arguments, str) and arguments:
                    try:
                        json.loads(arguments)
                    except json.JSONDecodeError:
                        problems.append(f"#{index} tool_call 参数不是合法 JSON")
                if compat.tool_call_id_max_length and (
                    len(call_id) > compat.tool_call_id_max_length
                ):
                    problems.append(f"#{index} tool_call id 超长: {call_id}")
        previous_role = role

    if open_calls:
        problems.append(f"结尾仍有未闭合的 tool_call: {sorted(open_calls)}")
    return problems


def repair_messages(
    messages: list[dict[str, Any]],
    compat: OpenAICompat = DEFAULT_COMPAT,
) -> tuple[list[dict[str, Any]], list[Repair]]:
    """Repair the history into a sendable request, reporting every change."""
    repairs: list[Repair] = []
    repaired = _repair_once(messages, compat, repairs)
    empty_stage = "input" if not messages else "first_repair" if not repaired else None

    if validate_invariants(repaired, compat):
        # 不该走到这里。宁可丢一轮，也要保证下一轮发得出去。
        truncated, truncate_repairs = _truncate_to_safe_boundary(repaired)
        repairs.extend(truncate_repairs)
        repaired = _repair_once(truncated, compat, repairs)
        if not repaired and empty_stage is None:
            empty_stage = "safe_boundary"

    remaining = validate_invariants(repaired, compat)
    if remaining:
        source_entry_ids = _source_entry_ids(*messages)
        has_user = any(message.get("role") == "user" for message in repaired)
        outcome = "保留最后一条用户消息" if has_user else "无用户消息，合成“请继续。”"
        repaired = _last_resort(repaired)
        last_resort_repair = Repair(
            "last_resort",
            f"{outcome}（首次空列表阶段：{empty_stage or 'not_empty'}；残留问题：{remaining[0]}）",
            source_entry_ids=source_entry_ids,
        )
        repairs.append(last_resort_repair)
        last_resort_remaining = validate_invariants(repaired, compat)
        if last_resort_remaining:
            logger.error(
                "history repair could not satisfy invariants after last resort: %s; repair=%s",
                last_resort_remaining,
                last_resort_repair.as_dict(),
            )
    return repaired, repairs


def _repair_once(
    messages: list[dict[str, Any]],
    compat: OpenAICompat,
    repairs: list[Repair],
) -> list[dict[str, Any]]:
    cleaned = _drop_invalid_messages(messages, repairs)
    cleaned = _normalize_tool_calls(cleaned, compat, repairs)
    cleaned = _match_tool_results(cleaned, repairs)
    cleaned = _merge_consecutive_users(cleaned, repairs)
    return cleaned


def _drop_invalid_messages(
    messages: list[dict[str, Any]],
    repairs: list[Repair],
) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for message in messages:
        if (
            not isinstance(message, dict)
            or message.get("role") not in _ROLES_WITH_CONTENT
        ):
            repairs.append(
                Repair(
                    "drop_invalid_message",
                    f"丢弃无效消息: {message!r:.80}",
                    source_entry_ids=_source_entry_ids(message),
                )
            )
            continue
        result.append(dict(message))
    return result


def _normalize_tool_calls(
    messages: list[dict[str, Any]],
    compat: OpenAICompat,
    repairs: list[Repair],
) -> list[dict[str, Any]]:
    """Give every tool call a unique, dialect-legal id and parsable arguments."""
    seen_ids: set[str] = set()
    result: list[dict[str, Any]] = []
    index = 0

    while index < len(messages):
        message = messages[index]
        if message.get("role") != "assistant" or not _tool_calls_of(message):
            result.append(message)
            index += 1
            continue

        # 原始 id → 本轮内按出现顺序的最终 id 队列。改名只作用于紧随本轮的
        # 工具结果：结果与调用的配对本就以相邻为准（_match_tool_results），
        # 跨轮的全局映射会把后一轮的真实结果错改成前一轮被中断调用的 id。
        renames: dict[str, deque[str]] = {}
        calls: list[dict[str, Any]] = []
        source_entry_ids = _source_entry_ids(message)
        for order, call in enumerate(_tool_calls_of(message)):
            call = dict(call)
            original = call.get("id")
            call_id = original if isinstance(original, str) else ""
            if not call_id:
                call_id = f"call_{index}_{order}"
                repairs.append(
                    Repair(
                        "tool_call_id_generated",
                        f"补齐缺失的调用 id {call_id}",
                        source_entry_ids=source_entry_ids,
                    )
                )
            if (
                compat.tool_call_id_max_length
                and len(call_id) > compat.tool_call_id_max_length
            ):
                call_id = call_id[: compat.tool_call_id_max_length]
                repairs.append(
                    Repair(
                        "tool_call_id_truncated",
                        f"截短调用 id 为 {call_id}",
                        source_entry_ids=source_entry_ids,
                    )
                )
            while call_id in seen_ids:
                call_id = f"{call_id}_{order}"
                repairs.append(
                    Repair(
                        "tool_call_id_deduped",
                        f"重复调用 id 改为 {call_id}",
                        source_entry_ids=source_entry_ids,
                    )
                )
            seen_ids.add(call_id)
            if isinstance(original, str) and original:
                renames.setdefault(original, deque()).append(call_id)
            call["id"] = call_id
            call.setdefault("type", "function")
            call["function"] = _repair_arguments(
                call.get("function"),
                repairs,
                source_entry_ids=source_entry_ids,
            )
            calls.append(call)

        repaired = {**message, "tool_calls": calls}
        if (
            compat.requires_assistant_content_for_tool_calls
            and repaired.get("content") is None
        ):
            repaired["content"] = ""
            repairs.append(
                Repair(
                    "assistant_content_filled",
                    "工具调用轮次的 content 补为空串",
                    source_entry_ids=source_entry_ids,
                )
            )
        result.append(repaired)
        index += 1

        while index < len(messages) and messages[index].get("role") == "tool":
            result.append(_apply_tool_call_renames(messages[index], renames))
            index += 1

    return result


def _repair_arguments(
    function: Any,
    repairs: list[Repair],
    *,
    source_entry_ids: tuple[str, ...],
) -> dict[str, Any]:
    payload = dict(function) if isinstance(function, dict) else {}
    payload.setdefault("name", "")
    arguments = payload.get("arguments")
    if isinstance(arguments, dict):
        payload["arguments"] = json.dumps(arguments, ensure_ascii=False)
        return payload
    if not isinstance(arguments, str) or not arguments:
        payload["arguments"] = "{}"
        return payload
    try:
        json.loads(arguments)
    except json.JSONDecodeError as exc:
        # 半截 JSON 常见于流被中断。保留原文让模型能自行判断该重试什么。
        payload["arguments"] = json.dumps(
            {
                "error": (
                    f"你的工具调用参数 JSON 格式错误（{exc.msg}），无法解析。"
                    "原始参数保存在 original_malformed_arguments 中，"
                    "请检查并重新发起正确的工具调用。"
                ),
                "original_malformed_arguments": arguments,
            },
            ensure_ascii=False,
        )
        repairs.append(
            Repair(
                "tool_arguments_repaired",
                f"修复非法参数 JSON: {exc.msg}",
                source_entry_ids=source_entry_ids,
            )
        )
    return payload


def _apply_tool_call_renames(
    message: dict[str, Any],
    renames: dict[str, deque[str]],
) -> dict[str, Any]:
    """按出现顺序消费改名队列；多出的孤儿结果保留原 id，交由后续配对丢弃。"""
    if message.get("role") != "tool":
        return message
    call_id = message.get("tool_call_id")
    if isinstance(call_id, str):
        queue = renames.get(call_id)
        if queue:
            return {**message, "tool_call_id": queue.popleft()}
    return message


def _match_tool_results(
    messages: list[dict[str, Any]],
    repairs: list[Repair],
) -> list[dict[str, Any]]:
    """Pair every tool call with exactly one result, in order."""
    result: list[dict[str, Any]] = []
    index = 0
    while index < len(messages):
        message = messages[index]
        role = message.get("role")

        if role == "tool":
            # 前面没有发起调用的 assistant：无法凭空造出来，只能丢弃。
            repairs.append(
                Repair(
                    "orphan_tool_result_dropped",
                    f"丢弃没有对应调用的工具结果 {message.get('tool_call_id')!r}",
                    source_entry_ids=_source_entry_ids(message),
                )
            )
            index += 1
            continue

        result.append(message)
        index += 1
        if role != "assistant":
            continue

        expected = [call["id"] for call in _tool_calls_of(message)]
        if not expected:
            continue

        collected: dict[str, dict[str, Any]] = {}
        while index < len(messages) and messages[index].get("role") == "tool":
            tool_message = messages[index]
            call_id = tool_message.get("tool_call_id")
            if (
                isinstance(call_id, str)
                and call_id in expected
                and call_id not in collected
            ):
                collected[call_id] = tool_message
            else:
                repairs.append(
                    Repair(
                        "orphan_tool_result_dropped",
                        f"丢弃与本轮调用不匹配的工具结果 {call_id!r}",
                        source_entry_ids=_source_entry_ids(tool_message),
                    )
                )
            index += 1

        for call_id in expected:
            found = collected.get(call_id)
            if found is not None:
                result.append(found)
                continue
            repairs.append(
                Repair(
                    "synthetic_tool_result",
                    f"为中断的调用 {call_id} 补合成结果",
                    source_entry_ids=_source_entry_ids(message),
                )
            )
            result.append(
                {
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": SYNTHETIC_TOOL_RESULT,
                }
            )
    return result


def _merge_consecutive_users(
    messages: list[dict[str, Any]],
    repairs: list[Repair],
) -> list[dict[str, Any]]:
    """Some services require strict alternation; merging is always safe."""
    result: list[dict[str, Any]] = []
    index = 0
    while index < len(messages):
        message = messages[index]
        if message.get("content") is None and not message.get("tool_calls"):
            message = {**message, "content": ""}
            repairs.append(
                Repair(
                    "null_content_filled",
                    "content 为 null，补为空串",
                    source_entry_ids=_source_entry_ids(message),
                )
            )
        if message.get("role") != "user":
            result.append(message)
            index += 1
            continue

        group = [message]
        index += 1
        while index < len(messages) and messages[index].get("role") == "user":
            next_message = messages[index]
            if next_message.get("content") is None and not next_message.get(
                "tool_calls"
            ):
                next_message = {**next_message, "content": ""}
                repairs.append(
                    Repair(
                        "null_content_filled",
                        "content 为 null，补为空串",
                        source_entry_ids=_source_entry_ids(next_message),
                    )
                )
            group.append(next_message)
            index += 1

        merged_message = dict(group[0])
        for current in group[1:]:
            merged_message["content"] = _merge_content(
                merged_message.get("content"), current.get("content")
            )
        _refresh_image_part_indices(merged_message)
        output_index = len(result)
        result.append(merged_message)
        if len(group) > 1:
            repairs.append(
                Repair(
                    "user_messages_merged",
                    f"合并相邻的 {len(group)} 条用户消息",
                    source_entry_ids=_source_entry_ids(*group),
                    output_index=output_index,
                )
            )
    return result


def _merge_content(first: Any, second: Any) -> Any:
    if isinstance(first, str) and isinstance(second, str):
        return f"{first}\n\n{second}" if first and second else first or second
    first_parts = first if isinstance(first, list) else [{"type": "text", "text": str(first)}]
    second_parts = second if isinstance(second, list) else [{"type": "text", "text": str(second)}]
    return [*first_parts, *second_parts]


def _refresh_image_part_indices(message: dict[str, Any]) -> None:
    content = message.get("content")
    if not isinstance(content, list):
        message.pop(_IMAGE_PART_INDICES_FIELD, None)
        return
    indices = [
        index
        for index, part in enumerate(content)
        if isinstance(part, dict) and part.get("type") in _IMAGE_PART_TYPES
    ]
    if indices:
        message[_IMAGE_PART_INDICES_FIELD] = indices
    else:
        message.pop(_IMAGE_PART_INDICES_FIELD, None)


def _source_entry_ids(*messages: Any) -> tuple[str, ...]:
    return tuple(
        entry_id
        for message in messages
        if isinstance(message, dict)
        and isinstance((entry_id := message.get("_entry_id")), str)
        and entry_id
    )


def _truncate_to_safe_boundary(
    messages: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[Repair]]:
    """Walk back to the last complete user message and drop everything after."""
    for index in range(len(messages) - 1, -1, -1):
        if messages[index].get("role") == "user":
            if index == len(messages) - 1:
                break
            return (
                messages[: index + 1],
                [
                    Repair(
                        "truncated_to_safe_boundary",
                        f"回退到第 {index} 条用户消息，丢弃其后 {len(messages) - index - 1} 条",
                        source_entry_ids=_source_entry_ids(*messages[index + 1 :]),
                    )
                ],
            )
    return messages, []


def _last_resort(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    system = [message for message in messages if message.get("role") == "system"]
    last_user = next(
        (message for message in reversed(messages) if message.get("role") == "user"),
        {"role": "user", "content": "请继续。"},
    )
    return [*system[:1], last_user]


def _tool_calls_of(message: dict[str, Any]) -> list[dict[str, Any]]:
    tool_calls = message.get("tool_calls")
    if not isinstance(tool_calls, list):
        return []
    return [call for call in tool_calls if isinstance(call, dict)]
