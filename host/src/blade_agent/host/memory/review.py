"""Session-level memory review gating."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

DEFAULT_MEMORY_REVIEW_IDLE_SECONDS = 10 * 60

_LOW_VALUE_UTTERANCES = {
    "hi",
    "hello",
    "hey",
    "你好",
    "在吗",
    "谢谢",
    "多谢",
    "好的",
    "ok",
    "嗯",
    "嗯嗯",
}


@dataclass(frozen=True, slots=True)
class MemoryReviewDecision:
    should_review: bool
    reason: str


def parse_iso_datetime(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _message_text(message: dict[str, Any]) -> str:
    content = message.get("content", "")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                parts.append(item["text"])
        return "\n".join(parts).strip()
    return ""


def _effective_user_text(messages: list[dict[str, Any]]) -> str:
    return "\n".join(
        text for msg in messages
        if msg.get("role") == "user" and (text := _message_text(msg))
    ).strip()


def is_low_value_session(messages: list[dict[str, Any]]) -> bool:
    user_text = _effective_user_text(messages)
    if not user_text:
        return True
    normalized = "".join(user_text.lower().split())
    if normalized in _LOW_VALUE_UTTERANCES:
        return True
    user_turns = sum(1 for msg in messages if msg.get("role") == "user")
    has_tool_result = any(msg.get("role") == "tool" for msg in messages)
    if user_turns <= 1 and len(normalized) < 12 and not has_tool_result:
        return True
    return False


def should_start_memory_review(
    pending: dict[str, Any],
    *,
    now: datetime | None = None,
    has_running_chat: bool = False,
    has_pending_background_task: bool = False,
    idle_seconds: int = DEFAULT_MEMORY_REVIEW_IDLE_SECONDS,
) -> MemoryReviewDecision:
    if has_running_chat:
        return MemoryReviewDecision(False, "session_active")
    if has_pending_background_task:
        return MemoryReviewDecision(False, "background_task_active")

    messages = pending.get("messages")
    if not isinstance(messages, list) or is_low_value_session(messages):
        return MemoryReviewDecision(False, "low_value_session")

    if pending.get("force_review") is True:
        return MemoryReviewDecision(True, "forced")

    last_user = parse_iso_datetime(pending.get("last_user_message_at"))
    if last_user is None:
        return MemoryReviewDecision(False, "missing_last_user_message_at")

    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    if current - last_user < timedelta(seconds=idle_seconds):
        return MemoryReviewDecision(False, "idle_window_not_elapsed")

    return MemoryReviewDecision(True, "eligible")
