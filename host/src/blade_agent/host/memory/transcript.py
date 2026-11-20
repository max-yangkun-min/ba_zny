"""Text-only history for memory extraction; never serialize image bytes as text."""

from __future__ import annotations

from typing import Any


def memory_message_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts: list[str] = []
    for part in content:
        if not isinstance(part, dict):
            continue
        if part.get("type") == "text" and isinstance(part.get("text"), str):
            parts.append(part["text"])
        elif part.get("type") in {"image_url", "image"}:
            parts.append("[image omitted from memory review]")
    return "\n".join(parts)


def memory_message(message: dict[str, Any]) -> dict[str, Any]:
    result = {
        key: message[key]
        for key in ("role", "name", "tool_call_id", "tool_calls", "history_source")
        if key in message
    }
    result["content"] = memory_message_text(message.get("content"))
    return result
