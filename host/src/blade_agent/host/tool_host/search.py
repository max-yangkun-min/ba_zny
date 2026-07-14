"""Brave Search-backed tools."""

from __future__ import annotations

import json
import logging
from typing import Any

import httpx

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

logger = logging.getLogger(__name__)

_DEFAULT_BRAVE_BASE_URL = "https://api.search.brave.com"
_BRAVE_WEB_SEARCH_PATH = "/res/v1/web/search"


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


def _extract_results(payload: dict[str, Any]) -> list[dict[str, str]]:
    web = payload.get("web")
    if not isinstance(web, dict):
        return []
    raw_results = web.get("results")
    if not isinstance(raw_results, list):
        return []

    results: list[dict[str, str]] = []
    for item in raw_results:
        if not isinstance(item, dict):
            continue
        results.append(
            {
                "title": str(item.get("title") or ""),
                "url": str(item.get("url") or ""),
                "description": str(item.get("description") or ""),
            }
        )
    return results


class SearchToolProvider:
    name = "search"

    def __init__(self, api_key: str, *, base_url: str = _DEFAULT_BRAVE_BASE_URL) -> None:
        self._api_key = api_key
        self._base_url = base_url.rstrip("/") or _DEFAULT_BRAVE_BASE_URL

    @property
    def _web_search_url(self) -> str:
        return f"{self._base_url}{_BRAVE_WEB_SEARCH_PATH}"

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="WebSearch",
                display_name="网络搜索",
                description="搜索互联网获取最新信息。返回搜索结果的标题、摘要和链接。",
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "query": {"type": "string", "description": "搜索关键词"},
                        "count": {
                            "type": "integer",
                            "description": "返回结果数量，1-20，默认 5",
                            "default": 5,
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
        query = str(arguments.get("query", "")).strip()
        if not query:
            return _json_error("query 参数必填")
        if local_name != "WebSearch":
            return _json_error(f"未知工具: {tool_name}")

        params: dict[str, Any] = {"q": query}
        try:
            params["count"] = _coerce_count(arguments.get("count"))
        except ValueError as exc:
            return _json_error(str(exc))

        try:
            async with httpx.AsyncClient(
                headers={
                    "Accept": "application/json",
                    "X-Subscription-Token": self._api_key,
                },
            ) as client:
                response = await client.get(self._web_search_url, params=params)
                response.raise_for_status()
                payload = response.json()
        except httpx.HTTPError as exc:
            logger.warning(
                "Brave search failed: tool=%s query=%r exc_type=%s exc=%r",
                tool_name,
                query,
                type(exc).__name__,
                exc,
            )
            detail = str(exc) or type(exc).__name__
            return _json_error(f"搜索失败: {detail}")

        return ToolResult(output=json.dumps(_extract_results(payload), ensure_ascii=False))
