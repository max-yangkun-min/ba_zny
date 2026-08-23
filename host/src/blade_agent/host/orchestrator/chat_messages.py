"""Message helpers for chat orchestration."""

from __future__ import annotations

from typing import Any

from blade_agent.core.hooks import copy_messages


def replace_current_user_content(
    messages: list[dict[str, Any]],
    *,
    runtime_user_message: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    if runtime_user_message is None:
        return copy_messages(messages)
    replaced = copy_messages(messages)
    runtime_content = runtime_user_message.get("content")
    for index in range(len(replaced) - 1, -1, -1):
        message = replaced[index]
        if message.get("role") == "user" and message.get("content") == runtime_content:
            replaced[index] = {**message, **runtime_user_message}
            return replaced
    replaced.append(dict(runtime_user_message))
    return replaced


def message_text_for_memory(message: Any) -> str:
    if isinstance(message, str):
        return message
    if isinstance(message, list):
        parts: list[str] = []
        for item in message:
            if isinstance(item, dict):
                value = item.get("text") or item.get("content")
                if isinstance(value, str):
                    parts.append(value)
        return "\n".join(parts)
    if isinstance(message, dict):
        value = message.get("text") or message.get("content")
        return value if isinstance(value, str) else ""
    return str(message or "")


def inject_user_message(message: Any | None, injections: tuple[str, ...]) -> Any | None:
    if message is None:
        return None
    if not injections:
        return message
    prefix = "\n\n".join(item for item in injections if item)
    if not prefix:
        return message
    if isinstance(message, str):
        return f"{prefix}\n\n{message}"
    if isinstance(message, list):
        return [{"type": "text", "text": prefix}, *message]
    return f"{prefix}\n\n{message}"


def message_preview(message: Any | None) -> str:
    if message is None:
        return ""
    if isinstance(message, str):
        return message
    if isinstance(message, list):
        parts: list[str] = []
        for item in message:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text", "")))
        return " ".join(part for part in parts if part).strip()
    return str(message)
