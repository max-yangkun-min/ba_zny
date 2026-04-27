from __future__ import annotations

import base64
import binascii
import io
import json
import math
from typing import Any

from PIL import Image

from .types import CompactionConfig

SAFETY_FACTOR = 1.3
_QWEN_IMAGE_UNKNOWN_TOKENS = 258
_IMAGE_PART_TYPES = frozenset({"image_url", "image"})


def rough_estimate(messages: list[dict[str, Any]], *, supports_vision: bool = True) -> int:
    if not messages:
        return 0
    text_messages, image_tokens = _strip_images_and_estimate_tokens(messages)
    serialized = json.dumps(text_messages, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    text_tokens = max(1, int(len(serialized) / 4 * SAFETY_FACTOR))
    if not supports_vision:
        return text_tokens
    return text_tokens + image_tokens


def estimate_qwen_image_tokens(width: int, height: int) -> int:
    """Qwen 视觉 token 估算：32x32 分块，外加 2 个起止标记。"""
    width_blocks = math.ceil(max(1, int(width)) / 32)
    height_blocks = math.ceil(max(1, int(height)) / 32)
    return (width_blocks * height_blocks) + 2


def find_last_usage_baseline(
    history_entries: list[dict[str, Any]],
) -> tuple[int, int] | None:
    for index in range(len(history_entries) - 1, -1, -1):
        entry = history_entries[index]
        if entry.get("kind") != "message":
            continue
        message = entry.get("message")
        if not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        usage = message.get("_usage")
        if not isinstance(usage, dict):
            continue
        prompt_tokens = usage.get("prompt_tokens")
        if isinstance(prompt_tokens, int) and prompt_tokens > 0:
            return prompt_tokens, index
    return None


def estimate_tokens(
    llm_messages: list[dict[str, Any]],
    *,
    history_entries: list[dict[str, Any]] | None = None,
    supports_vision: bool = True,
) -> int:
    if not llm_messages:
        return 0
    if not history_entries:
        return rough_estimate(llm_messages, supports_vision=supports_vision)

    baseline = find_last_usage_baseline(history_entries)
    if baseline is None:
        return rough_estimate(llm_messages, supports_vision=supports_vision)

    baseline_tokens, baseline_index = baseline
    if _history_rewrites_context_after(history_entries, baseline_index):
        return rough_estimate(llm_messages, supports_vision=supports_vision)
    delta_messages = _delta_messages_after_baseline(llm_messages, history_entries, baseline_index)
    if delta_messages is None:
        return rough_estimate(llm_messages, supports_vision=supports_vision)
    return baseline_tokens + rough_estimate(delta_messages, supports_vision=supports_vision)


def should_compact(
    llm_messages: list[dict[str, Any]],
    config: CompactionConfig,
    *,
    history_entries: list[dict[str, Any]] | None = None,
) -> bool:
    if not config.enabled:
        return False
    return (
        estimate_tokens(
            llm_messages,
            history_entries=history_entries,
            supports_vision=config.supports_vision,
        )
        > config.trigger_threshold
    )


def _delta_messages_after_baseline(
    llm_messages: list[dict[str, Any]],
    history_entries: list[dict[str, Any]],
    baseline_index: int,
) -> list[dict[str, Any]] | None:
    """
    返回基线（某条 assistant）之后的 LLM 消息增量。

    不能用"内容相等 + 从后向前找"的锚定方式：相同短文本（例如多次"好的"）会误锚到错的那次，
    把中间的消息丢进"基线之前"，导致 token 估算偏低。

    正确做法：按 history_entries 从 baseline_index+1 之后计数"LLM 可见"消息数量 n，
    直接取 llm_messages 末尾 n 条作为增量。前提：llm_messages 的尾部顺序与 history_entries
    的 LLM 可见条目顺序一致（ContextBuilder 保证这一点）。
    """
    delta_count = 0
    for entry in history_entries[baseline_index + 1 :]:
        if entry.get("kind") not in {"message", "planning_summary", "compaction"}:
            continue
        message = entry.get("message")
        if isinstance(message, dict):
            delta_count += 1
    if delta_count > len(llm_messages):
        return None
    if delta_count == 0:
        return []
    return llm_messages[-delta_count:]


def _history_rewrites_context_after(
    history_entries: list[dict[str, Any]],
    baseline_index: int,
) -> bool:
    rewrite_kinds = {"compaction", "tool_result_archive"}
    return any(
        entry.get("kind") in rewrite_kinds
        for entry in history_entries[baseline_index + 1 :]
    )


def _strip_images_and_estimate_tokens(
    messages: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], int]:
    sanitized_messages: list[dict[str, Any]] = []
    image_tokens = 0
    for message in messages:
        copied = dict(message)
        content = copied.get("content")
        sanitized_content, message_image_tokens = _sanitize_content(content)
        copied["content"] = sanitized_content
        image_tokens += message_image_tokens
        sanitized_messages.append(copied)
    return sanitized_messages, image_tokens


def _sanitize_content(content: Any) -> tuple[Any, int]:
    if not isinstance(content, list):
        return content, 0

    sanitized_parts: list[Any] = []
    image_tokens = 0
    for part in content:
        if not isinstance(part, dict):
            sanitized_parts.append(part)
            continue
        part_type = str(part.get("type") or "")
        if part_type not in _IMAGE_PART_TYPES:
            sanitized_parts.append(part)
            continue
        image_tokens += _estimate_image_part_tokens(part)
    return sanitized_parts, image_tokens


def _estimate_image_part_tokens(part: dict[str, Any]) -> int:
    size = _image_size_from_part(part)
    if size is None:
        return _QWEN_IMAGE_UNKNOWN_TOKENS
    return estimate_qwen_image_tokens(*size)


def _image_size_from_part(part: dict[str, Any]) -> tuple[int, int] | None:
    part_type = str(part.get("type") or "")
    if part_type == "image_url":
        payload = part.get("image_url")
        if not isinstance(payload, dict):
            return None
        width = payload.get("width")
        height = payload.get("height")
        if isinstance(width, int) and isinstance(height, int):
            return width, height
        url = payload.get("url")
        if not isinstance(url, str):
            return None
        return _size_from_data_url(url)

    if part_type == "image":
        source = part.get("source")
        if not isinstance(source, dict):
            return None
        width = source.get("width")
        height = source.get("height")
        if isinstance(width, int) and isinstance(height, int):
            return width, height
        if str(source.get("type") or "") != "base64":
            return None
        data = source.get("data")
        if not isinstance(data, str) or not data:
            return None
        return _size_from_base64_payload(data)

    return None


def _size_from_data_url(url: str) -> tuple[int, int] | None:
    if not url.startswith("data:image/"):
        return None
    header, separator, payload = url.partition(",")
    if separator != "," or ";base64" not in header.lower():
        return None
    return _size_from_base64_payload(payload)


def _size_from_base64_payload(payload: str) -> tuple[int, int] | None:
    try:
        image_bytes = base64.b64decode(payload, validate=False)
    except (ValueError, binascii.Error):
        return None
    try:
        with Image.open(io.BytesIO(image_bytes)) as image:
            return int(image.width), int(image.height)
    except Exception:
        return None


def _same_message(left: dict[str, Any], right: dict[str, Any]) -> bool:
    return (
        left.get("role") == right.get("role")
        and left.get("content") == right.get("content")
        and left.get("tool_call_id") == right.get("tool_call_id")
        and left.get("name") == right.get("name")
    )
