"""Extract the user's original words from a chat message.

The query is what the user actually typed. It never includes attachments,
app context, runtime reminders or knowledge-base notes, and it is never
normalized or truncated — recall sources must quote the user's own words.
"""

from __future__ import annotations

from typing import Any

from blade_agent.host.prompting.types import MessageContent


def user_query(message: MessageContent | None) -> str | None:
    """Return the user's text, or ``None`` when there is no usable query.

    Content-part messages contribute only their ``text`` parts; image-only,
    whitespace-only and ``None`` messages yield no query.
    """
    if message is None:
        return None
    if isinstance(message, str):
        text = message.strip()
        return text or None
    if not isinstance(message, list):
        return None
    texts: list[str] = []
    for part in message:
        if not isinstance(part, dict):
            continue
        if part.get("type") != "text":
            continue
        text = part.get("text")
        if isinstance(text, str) and text.strip():
            texts.append(text)
    joined = "\n".join(texts).strip()
    return joined or None


def message_text(message: Any | None) -> str | None:
    """Best-effort text for callers holding an opaque message object."""
    if isinstance(message, (str, list)) or message is None:
        return user_query(message)
    return None
