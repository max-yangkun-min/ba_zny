from __future__ import annotations

import base64
import binascii
import io
import json
import math
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal, Protocol

from PIL import Image

from ..context import LLM_CONTEXT_KINDS
from .types import CompactionConfig

SAFETY_FACTOR = 1.3
_QWEN_IMAGE_UNKNOWN_TOKENS = 258
_IMAGE_PART_TYPES = frozenset({"image_url", "image"})
_COUNT_INTERNAL_FIELDS = frozenset(
    {
        "_blocks",
        "_display_content",
        "_duration_ms",
        "_started_at",
        "_first_token_ms",
        "_stream_duration_ms",
        "_finish_reason",
        "_image_part_indices",
        "_reasoning_details",
        "_skill_origin",
        "_usage",
    }
)


@dataclass(frozen=True, slots=True)
class TokenCountResult:
    tokens: int
    method: Literal["exact", "rough"]
    model: str | None = None
    reason: str | None = None


class MessageTokenCounter(Protocol):
    def count_messages(self, messages: list[dict[str, Any]]) -> TokenCountResult:
        """Count tokens for already LLM-visible messages."""
        ...


class RoughMessageTokenCounter:
    def __init__(self, *, supports_vision: bool = True, reason: str | None = None) -> None:
        self._supports_vision = supports_vision
        self._reason = reason

    def count_messages(self, messages: list[dict[str, Any]]) -> TokenCountResult:
        return TokenCountResult(
            tokens=rough_estimate(messages, supports_vision=self._supports_vision),
            method="rough",
            reason=self._reason,
        )


class TokenizerMessageTokenCounter:
    def __init__(
        self,
        *,
        tokenizer: Any,
        fallback: MessageTokenCounter,
        model: str | None = None,
        enable_thinking: bool | None = None,
        prepare_messages: Callable[[list[dict[str, Any]]], list[dict[str, Any]]] | None = None,
        count_tool_call_reasoning: bool = False,
    ) -> None:
        self._tokenizer = tokenizer
        self._fallback = fallback
        self._model = model
        self._enable_thinking = enable_thinking
        self._prepare_messages = prepare_messages
        self._count_tool_call_reasoning = count_tool_call_reasoning

    def count_messages(self, messages: list[dict[str, Any]]) -> TokenCountResult:
        # An empty usage delta is not a request: do not synthesize a user message
        # or count a generation prompt that is already included in the baseline.
        if not messages:
            return TokenCountResult(tokens=0, method="exact", model=self._model)
        try:
            prepared_messages = (
                self._prepare_messages(messages)
                if self._prepare_messages is not None
                else messages
            )
            count_messages = sanitize_messages_for_token_count(prepared_messages)
            text_count_messages, image_tokens = _strip_images_and_estimate_tokens(count_messages)
            tokens = int(
                self._tokenizer.count_tokens_from_messages(
                    text_count_messages,
                    add_generation_prompt=True,
                    enable_thinking=self._enable_thinking,
                )
            )
            tokens += image_tokens
            if self._count_tool_call_reasoning:
                tokens += _count_tool_call_reasoning_tokens(self._tokenizer, text_count_messages)
        except Exception as exc:
            fallback = self._fallback.count_messages(messages)
            return TokenCountResult(
                tokens=fallback.tokens,
                method=fallback.method,
                model=fallback.model,
                reason=f"exact token count failed: {exc}",
            )
        return TokenCountResult(tokens=tokens, method="exact", model=self._model)


def rough_estimate(messages: list[dict[str, Any]], *, supports_vision: bool = True) -> int:
    if not messages:
        return 0
    text_messages, image_tokens = _strip_images_and_estimate_tokens(
        sanitize_messages_for_token_count(messages)
    )
    serialized = json.dumps(text_messages, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    text_tokens = max(1, int(len(serialized) / 4 * SAFETY_FACTOR))
    if not supports_vision:
        return text_tokens
    return text_tokens + image_tokens


def sanitize_messages_for_token_count(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return a count-only copy of messages without internal display/debug fields.

    This function must not be used to prepare API payloads. It intentionally
    leaves the runtime LLM request path untouched and only prevents internal
    history fields from inflating compaction token estimates.
    """
    return [_sanitize_message_for_token_count(message) for message in messages]


def _sanitize_message_for_token_count(message: dict[str, Any]) -> dict[str, Any]:
    copied: dict[str, Any] = {}
    for key, value in message.items():
        if key in _COUNT_INTERNAL_FIELDS:
            continue
        if key.startswith("_"):
            continue
        if key == "content":
            copied[key] = _sanitize_count_content(value)
            continue
        copied[key] = value
    return copied


def _sanitize_count_content(content: Any) -> Any:
    if not isinstance(content, list):
        return content
    sanitized: list[Any] = []
    for part in content:
        if not isinstance(part, dict):
            sanitized.append(part)
            continue
        sanitized.append(
            {
                key: value
                for key, value in part.items()
                if not (isinstance(key, str) and key.startswith("_"))
            }
        )
    return sanitized


def _count_tool_call_reasoning_tokens(
    tokenizer: Any,
    messages: list[dict[str, Any]],
) -> int:
    tokens = 0
    last_user_index = _find_last_user_or_developer_index(messages)
    for index, message in enumerate(messages):
        if index >= last_user_index:
            continue
        text = _tool_call_reasoning_text(message)
        if text:
            tokens += int(tokenizer.count_tokens_from_prompt(text))
    return tokens


def _find_last_user_or_developer_index(messages: list[dict[str, Any]]) -> int:
    for index in range(len(messages) - 1, -1, -1):
        if messages[index].get("role") in {"user", "developer"}:
            return index
    return -1


def _tool_call_reasoning_text(message: dict[str, Any]) -> str:
    if message.get("role") != "assistant" or not message.get("tool_calls"):
        return ""
    for key in ("reasoning_content", "reasoning"):
        value = message.get(key)
        if isinstance(value, str) and value:
            return value
    details = message.get("reasoning_details")
    if isinstance(details, list):
        parts: list[str] = []
        for item in details:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                parts.append(item["text"])
            elif isinstance(item, str):
                parts.append(item)
        return "".join(parts)
    return ""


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
    token_counter: MessageTokenCounter | None = None,
) -> int:
    return estimate_token_count(
        llm_messages,
        history_entries=history_entries,
        supports_vision=supports_vision,
        token_counter=token_counter,
    ).tokens


def estimate_token_count(
    llm_messages: list[dict[str, Any]],
    *,
    history_entries: list[dict[str, Any]] | None = None,
    supports_vision: bool = True,
    token_counter: MessageTokenCounter | None = None,
) -> TokenCountResult:
    counter = token_counter or RoughMessageTokenCounter(supports_vision=supports_vision)
    if not llm_messages:
        return counter.count_messages([])
    if not history_entries:
        return counter.count_messages(llm_messages)

    baseline = find_last_usage_baseline(history_entries)
    if baseline is None:
        return counter.count_messages(llm_messages)

    baseline_tokens, baseline_index = baseline
    if _history_rewrites_context_after(history_entries, baseline_index):
        return counter.count_messages(llm_messages)
    delta_messages = _delta_messages_after_baseline(llm_messages, history_entries, baseline_index)
    if delta_messages is None:
        return counter.count_messages(llm_messages)
    delta = counter.count_messages(delta_messages)
    return TokenCountResult(
        tokens=baseline_tokens + delta.tokens,
        method=delta.method,
        model=delta.model,
        reason=delta.reason,
    )


def should_compact(
    llm_messages: list[dict[str, Any]],
    config: CompactionConfig,
    *,
    history_entries: list[dict[str, Any]] | None = None,
    token_counter: MessageTokenCounter | None = None,
) -> bool:
    if not config.enabled:
        return False
    return (
        estimate_tokens(
            llm_messages,
            history_entries=history_entries,
            supports_vision=config.supports_vision,
            token_counter=token_counter,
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
        if entry.get("kind") not in LLM_CONTEXT_KINDS:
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
        if url.startswith("/api/sessions/") and "/media/" in url:
            # A model asset is bounded even when Go cannot decode its original format.
            # Keep this conservative estimate out of presentation dimensions.
            from ..image_assets import MODEL_IMAGE_MAX_EDGE
            return MODEL_IMAGE_MAX_EDGE, MODEL_IMAGE_MAX_EDGE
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
