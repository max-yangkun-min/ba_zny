"""Compile stored history into one provider-ready message list.

The last step before sending is always ``repair_messages``: whatever state the
previous turn left behind, the next request must still be legal.
"""

from __future__ import annotations

import logging
from typing import Any

from .compat import OpenAICompat
from .images import (
    _IMAGE_PART_INDICES_FIELD,
    compress_message_images,
    strip_images,
)
from .repair import Repair, repair_messages

logger = logging.getLogger(__name__)


_REASONING_DETAIL_FRAGMENT_FIELDS = {"text", "summary", "data", "signature"}
_WIRE_INTERNAL_FIELDS = frozenset(
    {
        "_entry_id",
        "_context",
        "_decision_trace",
        "_started_at",
        "_duration_ms",
        "_first_token_ms",
        "_stream_duration_ms",
        "_ran_in_parallel",
        _IMAGE_PART_INDICES_FIELD,
        "source",
        "display",
        "revision",
    }
)
_WIRE_TOOL_CALL_INTERNAL_FIELDS = frozenset({"display_name"})


def _strip_wire_internal_fields(message: dict[str, Any]) -> dict[str, Any]:
    sanitized = {
        key: value for key, value in message.items() if key not in _WIRE_INTERNAL_FIELDS
    }
    tool_calls = sanitized.get("tool_calls")
    if isinstance(tool_calls, list):
        sanitized["tool_calls"] = [
            {
                key: value
                for key, value in tool_call.items()
                if key not in _WIRE_TOOL_CALL_INTERNAL_FIELDS
            }
            if isinstance(tool_call, dict)
            else tool_call
            for tool_call in tool_calls
        ]
    return sanitized


def merge_reasoning_detail_fragments(
    current: list[dict[str, Any]],
    fragments: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Merge OpenRouter reasoning-detail stream fragments by block index.

    OpenRouter may emit the readable thinking text and its Anthropic signature in
    separate SSE events with the same ``index``.  Replaying those events as two
    independent blocks makes the signature invalid.  Unindexed details stay in
    their original order because there is no reliable identity to merge on.
    """
    merged = [dict(item) for item in current]
    positions = {
        item["index"]: position
        for position, item in enumerate(merged)
        if isinstance(item.get("index"), int)
    }

    for fragment in fragments:
        item = dict(fragment)
        index = item.get("index")
        if not isinstance(index, int) or index not in positions:
            if isinstance(index, int):
                positions[index] = len(merged)
            merged.append(item)
            continue

        target = merged[positions[index]]
        for key, value in item.items():
            previous = target.get(key)
            if (
                key in _REASONING_DETAIL_FRAGMENT_FIELDS
                and isinstance(previous, str)
                and isinstance(value, str)
                and previous
                and value
                and previous != value
            ):
                target[key] = previous + value
            elif value is not None and (previous is None or previous == ""):
                target[key] = value

    return merged


def prepare_messages_for_request(
    messages: list[dict[str, Any]],
    compat: OpenAICompat,
    repairs: list[Repair] | None = None,
    *,
    for_send: bool = False,
) -> list[dict[str, Any]]:
    prepared = [dict(message) for message in messages]

    result: list[dict[str, Any]] = []
    pending_tool_images: list[dict[str, Any]] = []

    def _flush_pending_tool_images() -> None:
        if not pending_tool_images:
            return
        result.append({
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": (
                        "<system-reminder>\n"
                        "<tool-observation>\n"
                        "以下图片来自上一条工具调用结果，不是用户的新请求。\n"
                        "请把它当作当前任务的观察材料，继续完成当前任务，不要重新开始。\n"
                        "</tool-observation>\n"
                        "</system-reminder>"
                    ),
                },
                *pending_tool_images,
            ],
        })
        pending_tool_images.clear()

    for message in prepared:
        if pending_tool_images and message.get("role") != "tool":
            _flush_pending_tool_images()
        converted = dict(message)
        if message.get("role") == "assistant" and compat.requires_reasoning_replay:
            reasoning = message.get("_reasoning") or message.get("reasoning")
            reasoning_details = message.get("_reasoning_details") or message.get(
                "reasoning_details"
            )
            has_reasoning_details = (
                compat.replay_reasoning_details
                and isinstance(reasoning_details, list)
                and bool(reasoning_details)
            )
            if has_reasoning_details:
                # 合并旧历史里按 SSE 事件分开落盘的正文/签名片段；不改写片段内容。
                converted["reasoning_details"] = merge_reasoning_detail_fragments(
                    [], reasoning_details
                )
            if compat.replay_reasoning_mode == "keep":
                if reasoning and not has_reasoning_details:
                    if compat.replay_assistant_reasoning_content:
                        converted["reasoning_content"] = reasoning
                    else:
                        converted["reasoning"] = reasoning
                elif (
                    not has_reasoning_details
                    and compat.replay_assistant_reasoning_content
                    and message.get("tool_calls")
                ):
                    # 少数模型同一轮只出 tool_calls、流里未单独给推理段，仍须带空串以满足校验。
                    converted["reasoning_content"] = ""
            elif compat.replay_reasoning_mode == "textify" and reasoning:
                content = converted.get("content", "")
                thinking_text = f"<thinking>\n{reasoning}\n</thinking>"
                converted["content"] = (
                    f"{thinking_text}\n\n{content}" if content else thinking_text
                )
            elif compat.replay_reasoning_mode == "drop":
                converted.pop("reasoning", None)
                converted.pop("reasoning_details", None)

        converted.pop("_usage", None)
        converted.pop("_finish_reason", None)
        converted.pop("_reasoning", None)
        converted.pop("_reasoning_details", None)
        if not compat.replay_reasoning_details:
            converted.pop("reasoning_details", None)
        converted.pop("_blocks", None)
        converted.pop("_duration_ms", None)
        converted.pop("_skill_origin", None)
        converted.pop("_error", None)
        converted.pop("_interrupted", None)
        if converted.get("content") is None:
            converted["content"] = ""
        if converted.get("role") == "tool":
            converted.pop("name", None)
        if converted.get("role") == "tool" and isinstance(
            converted.get("content"), list
        ):
            if compat.supports_image_input and compat.tool_result_image_mode == "inline":
                pass  # 保留多模态 content list
            elif compat.supports_image_input and compat.tool_result_image_mode == "user_message":
                # 提取图片，tool message 只保留文本
                image_parts = []
                text_parts = []
                for part in converted["content"]:
                    if isinstance(part, dict) and part.get("type") in {"image_url", "image"}:
                        image_parts.append(part)
                    elif isinstance(part, dict) and part.get("type") == "text":
                        text_parts.append(part.get("text", ""))
                converted["content"] = "\n".join(text_parts) or ""
                result.append(converted)
                if image_parts:
                    pending_tool_images.extend(image_parts)
                continue
            else:
                # 不支持图片或 disabled：降级为纯文本
                text_parts = [
                    p.get("text", "") for p in converted["content"]
                    if isinstance(p, dict) and p.get("type") == "text"
                ]
                converted["content"] = "\n".join(text_parts) or ""
        result.append(converted)
    _flush_pending_tool_images()

    # 发送前的最后一步：无论上一轮出了什么错，都必须修复成一个合法请求。
    repaired, applied = repair_messages(result, compat)
    if applied:
        if repairs is not None:
            repairs.extend(applied)
        log = logger.warning if for_send else logger.debug
        log(
            "normalized request copy (%s): %s",
            "send" if for_send else "preview",
            ", ".join(f"{item.kind}({item.detail})" for item in applied[:5]),
        )
    if not compat.supports_image_input:
        repaired = strip_images(repaired)
    else:
        repaired = compress_message_images(repaired)
    return [_strip_wire_internal_fields(message) for message in repaired]
