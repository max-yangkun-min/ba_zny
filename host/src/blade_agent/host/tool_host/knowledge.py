"""Blade Hub 知识库检索工具（kb_search）。"""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

from ..knowledge_base import (
    DEFAULT_TOP_K,
    MAX_TOP_K,
    KnowledgeBaseError,
    build_search_tool_output,
    coerce_kb_ids,
    coerce_top_k,
    search_knowledge_bases,
)

KB_SEARCH_TOOL_NAME = "kb_search"


def _json_error(message: str) -> ToolResult:
    return ToolResult(
        output=json.dumps({"error": message}, ensure_ascii=False), is_error=True
    )


class KnowledgeToolProvider:
    """把 blade_hub 的知识库检索暴露给智能体。

    用户票和「这一轮 @ 了哪些库」都按 session 解析（和 SkillKernel 拿 registry
    token 一个路子）：一次运行会把 provider 复制进自己的工具表，存快照会读到旧值。
    """

    name = "knowledge"

    def __init__(
        self,
        *,
        registry_token_resolver: Callable[[str], str | None],
        kb_scope_resolver: Callable[[str], list[int] | None] | None = None,
        registry_url_provider: Callable[[], str | None] | None = None,
        citation_range_allocator: Callable[[str, int], int] | None = None,
    ) -> None:
        self._registry_token_resolver = registry_token_resolver
        self._kb_scope_resolver = kb_scope_resolver
        self._registry_url_provider = registry_url_provider
        # 给这次调用的命中分配本轮内连续、不重叠的起始编号（见
        # `EngineSkillMixin.allocate_kb_citation_range`）；不传就退回每次都从 1
        # 开始的老行为，兼容没接这条 resolver 的调用方（比如单测直接构造 provider）。
        self._citation_range_allocator = citation_range_allocator

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name=KB_SEARCH_TOOL_NAME,
                display_name="检索知识库",
                description=(
                    "在用户的知识库里做语义 + 关键词混合检索，返回最相关的文档片段"
                    "（含来源文档、页码和正文）。用户在消息里 @ 了知识库时，"
                    "不传 kb_ids 就默认只在这些库里搜；没有 @ 时搜用户可见的全部库。"
                    "结果里每条带编号 n，回答引用到哪条就标注 [n]。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "query": {
                            "type": "string",
                            "description": "检索内容，写成一句完整的问题或描述，比堆关键词效果好",
                        },
                        "kb_ids": {
                            "type": "array",
                            "items": {"type": "integer"},
                            "description": "只在这些知识库里搜（知识库 id）。留空按上面的默认范围",
                        },
                        "top_k": {
                            "type": "integer",
                            "description": f"返回条数，1-{MAX_TOP_K}，默认 {DEFAULT_TOP_K}",
                            "default": DEFAULT_TOP_K,
                        },
                    },
                    "required": ["query"],
                },
            )
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        local_name = tool_name.removeprefix(f"{self.name}:")
        if local_name != KB_SEARCH_TOOL_NAME:
            return _json_error(f"未知工具: {tool_name}")

        query = str(arguments.get("query", "")).strip()
        if not query:
            return _json_error("query 参数必填")
        try:
            kb_ids = coerce_kb_ids(arguments.get("kb_ids"))
            top_k = coerce_top_k(arguments.get("top_k"))
        except ValueError as exc:
            return _json_error(str(exc))

        if not kb_ids and self._kb_scope_resolver is not None:
            kb_ids = list(self._kb_scope_resolver(context.session_id) or [])

        registry_url = (
            self._registry_url_provider() if self._registry_url_provider else None
        )
        try:
            result = await search_knowledge_bases(
                query,
                registry_token=self._registry_token_resolver(context.session_id),
                kb_ids=kb_ids or None,
                top_k=top_k,
                registry_url=registry_url,
            )
        except KnowledgeBaseError as exc:
            return _json_error(f"知识库检索失败: {exc}")

        start_index = (
            self._citation_range_allocator(context.session_id, len(result.hits))
            if self._citation_range_allocator is not None
            else 1
        )
        return ToolResult(
            output=build_search_tool_output(
                result.hits,
                query=query,
                kb_ids=kb_ids,
                took_ms=result.took_ms,
                start_index=start_index,
            )
        )
