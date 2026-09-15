"""把 chat:send 的显式知识库选择解析成普通 Context 内容。"""

from __future__ import annotations

import logging
from typing import Any

from blade_agent.host.knowledge_base import (
    KnowledgeBaseSelection,
    build_selection,
    fetch_knowledge_base_infos,
)

log = logging.getLogger(__name__)


def extract_message_text(message: Any) -> str:
    """把 chat:send 的 message（纯文本或多模态 parts）压成一段文本。"""
    if isinstance(message, str):
        return message.strip()
    if isinstance(message, list):
        parts: list[str] = []
        for part in message:
            if isinstance(part, dict) and part.get("type") == "text":
                text = part.get("text")
                if isinstance(text, str) and text.strip():
                    parts.append(text.strip())
        return "\n".join(parts)
    return ""


async def build_knowledge_note(
    *,
    kb_ids: list[int],
    registry_token: str | None,
) -> KnowledgeBaseSelection:
    """把用户显式选择的库解析成 Context 内容；元数据失败时退回 id。"""
    infos = await fetch_knowledge_base_infos(kb_ids, registry_token=registry_token)
    return build_selection(kb_ids, infos)
