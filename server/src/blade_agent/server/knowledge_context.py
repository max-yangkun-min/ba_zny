"""chat:send 带 kb_ids 时的知识库预检索与上下文说明。"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from blade_agent.host.knowledge_base import (
    DEFAULT_TOP_K,
    KnowledgeBaseError,
    KnowledgeHit,
    build_turn_note,
    list_knowledge_bases,
    search_knowledge_bases,
)

log = logging.getLogger(__name__)


def extract_message_text(message: Any) -> str:
    """把 chat:send 的 message（纯文本或多模态 parts）压成一段检索用的文本。"""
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


async def build_knowledge_turn_note(
    *,
    kb_ids: list[int],
    message: Any,
    registry_token: str | None,
) -> str:
    """用户 @ 了知识库：先用原话搜一把，把结果和使用说明整理成前置在消息前的说明。

    检索失败不阻断对话——说明里如实交代失败原因，让智能体自己再调 kb_search。
    库名单独拉一次 `GET /api/kb`（和检索并发），只为说明里能写出库名。
    """
    query = extract_message_text(message)
    hits: list[KnowledgeHit] | None = None
    error: str | None = None
    kb_names: dict[int, str] = {}

    async def _search() -> None:
        nonlocal hits, error
        if not query:
            hits = []
            return
        try:
            result = await search_knowledge_bases(
                query,
                registry_token=registry_token,
                kb_ids=kb_ids,
                top_k=DEFAULT_TOP_K,
            )
        except KnowledgeBaseError as exc:
            error = str(exc)
            log.warning("knowledge base pre-search failed: %s", exc)
            return
        hits = result.hits

    async def _names() -> None:
        try:
            for item in await list_knowledge_bases(registry_token=registry_token):
                kb_names[item.id] = item.name
        except KnowledgeBaseError as exc:
            log.info("knowledge base list unavailable for turn note: %s", exc)

    await asyncio.gather(_search(), _names())
    return build_turn_note(
        kb_ids=kb_ids,
        kb_names=kb_names,
        query=query,
        hits=hits,
        error=error,
    )
