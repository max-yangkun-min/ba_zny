"""Brave Search-backed tools."""

from __future__ import annotations

import json
import logging
from typing import Any

import httpx

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec


logger = logging.getLogger(__name__)

_DEFAULT_BRAVE_BASE_URL = "https://api.search.brave.com"
_BRAVE_WEB_SEARCH_PATH = "/res/v1/web/search"
_BRAVE_SUMMARIZER_SEARCH_PATH = "/res/v1/summarizer/search"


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


def _extract_summary_key(payload: dict[str, Any]) -> str | None:
    summarizer = payload.get("summarizer")
    if not isinstance(summarizer, dict):
        return None
    key = summarizer.get("key")
    if not isinstance(key, str):
        return None
    key = key.strip()
    return key or None


def _collect_summary_text(value: Any) -> list[str]:
    if isinstance(value, str):
        text = value.strip()
        return [text] if text else []
    if isinstance(value, list):
        parts: list[str] = []
        for item in value:
            parts.extend(_collect_summary_text(item))
        return parts
    if not isinstance(value, dict):
        return []

    parts: list[str] = []
    for key in (
        "text",
        "raw_text",
        "summary",
        "description",
        "snippet",
        "content",
        "answer",
    ):
        parts.extend(_collect_summary_text(value.get(key)))
    parts.extend(_collect_summary_text(value.get("results")))
    parts.extend(_collect_summary_text(value.get("sentences")))
    return parts


def _extract_summary(payload: dict[str, Any]) -> str | None:
    parts = [
        *_collect_summary_text(payload.get("answer")),
        *_collect_summary_text(payload.get("response")),
        * _collect_summary_text(payload.get("summary")),
        *_collect_summary_text(payload.get("results")),
        * _collect_summary_text(payload.get("enrichments")),
    ]
    if not parts:
        return None

    deduped: list[str] = []
    seen: set[str] = set()
    for part in parts:
        if part in seen:
            continue
        seen.add(part)
        deduped.append(part)
    return "\n\n".join(deduped)


class SearchToolProvider:
    name = "search"

    def __init__(self, api_key: str, *, base_url: str = _DEFAULT_BRAVE_BASE_URL) -> None:
        self._api_key = api_key
        self._base_url = base_url.rstrip("/") or _DEFAULT_BRAVE_BASE_URL

    @property
    def _web_search_url(self) -> str:
        return f"{self._base_url}{_BRAVE_WEB_SEARCH_PATH}"

    @property
    def _summarizer_search_url(self) -> str:
        return f"{self._base_url}{_BRAVE_SUMMARIZER_SEARCH_PATH}"

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="WebSearch",
                display_name="网络搜索",
                description="搜索互联网获取最新信息。返回搜索结果的标题、摘要和链接。",
                parameters={
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "搜索关键词"},
                        "count": {
                            "type": "integer",
                            "description": "返回结果数量，1-20，默认 5",
                            "default": 5,
                        },
                    },
                    "required": ["query"],
                },
            ),
            ToolSpec(
                name="WebFetch",
                display_name="网页摘要",
                description="获取指定查询的深度搜索结果和 AI 摘要。适合需要深入了解某个主题时使用。",
                parameters={
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "查询内容"},
                    },
                    "required": ["query"],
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

        params: dict[str, Any] = {"q": query}
        if local_name == "WebSearch":
            try:
                params["count"] = _coerce_count(arguments.get("count"))
            except ValueError as exc:
                return _json_error(str(exc))
        elif local_name == "WebFetch":
            params["summary"] = 1
        else:
            return _json_error(f"未知工具: {tool_name}")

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

                if local_name == "WebSearch":
                    return ToolResult(output=json.dumps(_extract_results(payload), ensure_ascii=False))

                results = _extract_results(payload)
                summary_key = _extract_summary_key(payload)
                if summary_key is None:
                    return ToolResult(
                        output=json.dumps(
                            {
                                "summary": None,
                                "results": results,
                            },
                            ensure_ascii=False,
                        )
                    )

                summary_response = await client.get(
                    self._summarizer_search_url,
                    params={"key": summary_key},
                )
                summary_response.raise_for_status()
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

        return ToolResult(
            output=json.dumps(
                {
                    "summary": _extract_summary(summary_response.json()),
                    "results": results,
                },
                ensure_ascii=False,
            )
        )
