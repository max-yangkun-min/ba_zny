"""Shared validation and error translation for topic REST resources."""

from fastapi import HTTPException
from blade_agent.host.sessions.chat_groups import TopicAccessError


def validate_topic_text(value: str, *, field: str, limit: int) -> str:
    if any(
        (ord(char) < 32 or ord(char) == 127) and char not in "\n\r\t" for char in value
    ):
        raise ValueError(f"{field} 含有不支持的控制字符")
    text = value.strip()
    if not text or len(text) > limit:
        raise ValueError(f"{field} 长度必须为 1-{limit} 个字符")
    return text


def call_topic_store(operation, *args, **kwargs):
    try:
        return operation(*args, **kwargs)
    except TopicAccessError as exc:
        raise HTTPException(exc.status_code, str(exc)) from exc
