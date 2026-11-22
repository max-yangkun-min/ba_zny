"""Text matching rules for automatic Skill discovery."""

from __future__ import annotations

import re

def extract_message_text(message: object) -> str:
    if isinstance(message, str):
        return message.strip()
    if isinstance(message, list):
        parts: list[str] = []
        for item in message:
            if not isinstance(item, dict) or item.get("type") != "text":
                continue
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                parts.append(text.strip())
        return "\n".join(parts).strip()
    return str(message).strip()


def query_fragments(query: str) -> set[str]:
    normalized = re.sub(r"\s+", "", query.lower())
    fragments: set[str] = {
        token for token in re.findall(r"[a-z0-9]+", normalized) if len(token) >= 2
    }
    for chunk in re.findall(r"[\u4e00-\u9fff]+", normalized):
        if len(chunk) >= 2:
            fragments.add(chunk)
        max_size = min(4, len(chunk))
        for size in range(2, max_size + 1):
            for index in range(len(chunk) - size + 1):
                fragments.add(chunk[index : index + size])
    return fragments


def matches_query(query: str, *texts: str) -> bool:
    lowered_texts = [text.lower() for text in texts if text]
    query_lower = query.lower()
    if any(query_lower in text or text in query_lower for text in lowered_texts):
        return True
    fragments = query_fragments(query)
    return any(fragment in text for fragment in fragments for text in lowered_texts)
