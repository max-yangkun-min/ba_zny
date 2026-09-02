"""chat:send 带 kb_ids 时的知识库预检索与上下文说明。"""

from __future__ import annotations

import logging
import time
from typing import Any

from blade_agent.host.knowledge_base import (
    DEFAULT_TOP_K,
    KnowledgeBaseError,
    KnowledgeHit,
    KnowledgePresearch,
    build_turn_note,
    normalize_search_query,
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


async def run_knowledge_presearch(
    *,
    kb_ids: list[int],
    message: Any,
    registry_token: str | None,
) -> tuple[str, KnowledgePresearch | None]:
    """用户 @ 了知识库：先用原话搜一把。

    返回 `(前置在消息前的说明, 结构化结果)`。结构化结果交给 host orchestrator
    注入成一条真实的 kb_search 工具调用记录（`orchestrator/kb_presearch.py`），
    前端因此拿到证据卡片和可点的 [n] 角标；说明本身只讲「发生了什么、怎么引用」，
    不再重复一份命中正文。

    用户原话为空（比如只发了图片）时不发起检索，也就没有可注入的记录，返回
    `None`——说明里仍然如实交代这一轮指定了哪些库。检索失败同样不阻断对话：
    失败作为一次出错的 kb_search 记录展示，让用户看得见，模型也能自己重试。
    """
    # 记录下来的必须就是真正发给 Hub 的那个词（去空白 + 截断），不能是原文：
    # 合成记录会把它写进工具参数和工具输出，存原文等于把一段超长粘贴在上下文里
    # 又抄了两遍，卡片也会谎称检索了全文。
    query = normalize_search_query(extract_message_text(message))
    if not query:
        return build_turn_note(kb_ids=kb_ids, query="", hits=None, searched=False), None

    started = time.monotonic()
    hits: list[KnowledgeHit] | None = None
    error: str | None = None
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
    else:
        hits = result.hits
    presearch = KnowledgePresearch(
        query=query,
        kb_ids=list(kb_ids),
        hits=hits,
        error=error,
        duration_ms=round((time.monotonic() - started) * 1000),
        top_k=DEFAULT_TOP_K,
    )
    note = build_turn_note(kb_ids=kb_ids, query=query, hits=hits, error=error)
    return note, presearch
