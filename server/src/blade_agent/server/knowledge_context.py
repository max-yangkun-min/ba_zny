"""chat:send 带 kb_ids 时的知识库上下文说明。

以前这里会先用用户原话预检索一把、再由 host 把结果伪造成一条 kb_search 工具调用
记录注入历史。那条 assistant 消息没有推理字段，DeepSeek 一类思考模式的接口回放
时直接 400（"reasoning_content must be passed back"）。现在只挂说明，检索由模型自己
发起，和 @skill 一个模式。
"""

from __future__ import annotations

import logging
from typing import Any

from blade_agent.host.knowledge_base import (
    KnowledgeBaseInfo,
    build_turn_note,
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
) -> tuple[str, dict[int, KnowledgeBaseInfo]]:
    """用户 @ 了知识库：返回前置在消息前的说明（库名 + 「先调 kb_search」）和库信息。

    库信息（名字 + agent_hint）交给 Engine 记在会话上，由 ContextProjector 投影进
    上下文，不拼进用户消息。从 Hub 拿不到只写 id，不阻塞对话。
    """
    infos = await fetch_knowledge_base_infos(kb_ids, registry_token=registry_token)
    return build_turn_note(kb_ids=kb_ids, infos=infos), infos
