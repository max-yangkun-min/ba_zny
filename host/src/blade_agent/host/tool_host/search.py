"""Exa-backed web search tool."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

from .web import (
    WEB_ACCESS_DISABLED_MESSAGE,
    ExaClient,
    WebAccessConfig,
    WebAccessError,
)

# 每条结果附带的正文片段长度。带上它，多数问题一次搜索就够答，
# 不用再为每个链接跑一轮网页读取。
_SNIPPET_CHARACTERS = 1200


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


def _coerce_count(value: Any, *, default: int = 5) -> int:
    if value in (None, ""):
        return default
    try:
        count = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("count 必须是整数") from exc
    return max(1, min(count, 20))


def _coerce_domains(value: Any) -> list[str]:
    if value in (None, ""):
        return []
    if isinstance(value, str):
        items = [value]
    elif isinstance(value, list):
        items = [str(item) for item in value]
    else:
        raise ValueError("domains 必须是字符串数组")
    return [item.strip() for item in items if item and item.strip()]


def _coerce_published_after(value: Any) -> str:
    if value in (None, ""):
        return ""
    text = str(value).strip()
    if not text:
        return ""
    # Exa 要 ISO 8601；用户和模型习惯写 YYYY-MM-DD，这里补齐。
    if len(text) == 10:
        return f"{text}T00:00:00.000Z"
    return text


class SearchToolProvider:
    name = "search"

    def __init__(self, config_provider: Callable[[], WebAccessConfig]) -> None:
        # 存取配置的函数而不是配置本身：一次会话运行会把 provider 复制进自己的
        # 工具表（ToolRegistry.subset），拿住配置快照的话，管理员换了密钥或者
        # 关掉检索，正在跑的那轮还会继续用旧的直到结束。
        self._config_provider = config_provider

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="WebSearch",
                display_name="网络搜索",
                description=(
                    "搜索互联网获取最新信息。返回标题、链接和正文片段，"
                    "多数问题看片段就能回答，不必再逐个读网页。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "query": {
                            "type": "string",
                            "description": "搜索内容，写成一句自然语言描述比堆关键词效果好",
                        },
                        "count": {
                            "type": "integer",
                            "description": "返回结果数量，1-20，默认 5",
                            "default": 5,
                        },
                        "domains": {
                            "type": "array",
                            "items": {"type": "string"},
                            "description": (
                                "只在这些网站里搜，例如 chinatax.gov.cn。留空表示搜全网"
                            ),
                        },
                        "published_after": {
                            "type": "string",
                            "description": "只要这个日期之后发布的内容，格式 YYYY-MM-DD",
                        },
                    },
                    "required": ["description", "query"],
                },
            ),
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        del context
        local_name = tool_name.removeprefix(f"{self.name}:")
        if local_name != "WebSearch":
            return _json_error(f"未知工具: {tool_name}")

        query = str(arguments.get("query", "")).strip()
        if not query:
            return _json_error("query 参数必填")

        try:
            count = _coerce_count(arguments.get("count"))
            domains = _coerce_domains(arguments.get("domains"))
            published_after = _coerce_published_after(arguments.get("published_after"))
        except ValueError as exc:
            return _json_error(str(exc))

        config = self._config_provider()
        if not config.enabled:
            return _json_error(WEB_ACCESS_DISABLED_MESSAGE)

        try:
            outcome = await ExaClient(config).search(
                query,
                count=count,
                include_domains=domains or None,
                start_published_date=published_after,
                text_characters=_SNIPPET_CHARACTERS,
            )
        except WebAccessError as exc:
            return _json_error(f"搜索失败: {exc.describe()}")

        results = [
            {
                "title": hit.title,
                "url": hit.url,
                "published_date": hit.published_date,
                "text": hit.text,
            }
            for hit in outcome.hits
        ]
        if not results:
            return ToolResult(
                output=json.dumps(
                    {"results": [], "note": "没有搜到结果，可以换个说法再试"},
                    ensure_ascii=False,
                )
            )
        return ToolResult(output=json.dumps(results, ensure_ascii=False))
