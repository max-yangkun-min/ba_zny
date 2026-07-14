"""Jina Reader-backed WebFetch tool."""

from __future__ import annotations

import logging
import urllib.parse
from typing import Any

import httpx

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

from .search import _json_error


logger = logging.getLogger(__name__)

_DEFAULT_JINA_BASE_URL = "https://r.jina.ai"


class JinaWebFetchProvider:
    name = "webfetch"

    def __init__(self, api_key: str, *, base_url: str = _DEFAULT_JINA_BASE_URL) -> None:
        self._api_key = api_key
        self._base_url = base_url.rstrip("/") or _DEFAULT_JINA_BASE_URL

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="WebFetch",
                display_name="网页读取",
                description="读取指定网页的正文内容，返回适合直接阅读的 Markdown。",
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "url": {"type": "string", "description": "要读取的网页 URL"},
                        "prompt": {
                            "type": "string",
                            "description": "可选的内容裁剪指令，建议 5 个词以内",
                        },
                    },
                    "required": ["description", "url"],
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
        del context
        local_name = tool_name.removeprefix(f"{self.name}:")
        if local_name != "WebFetch":
            return _json_error(f"未知工具: {tool_name}")

        url = str(arguments.get("url", "")).strip()
        if not url:
            return _json_error("url 参数必填")

        headers = {
            "Accept": "text/markdown",
            "Authorization": f"Bearer {self._api_key}",
        }
        prompt = str(arguments.get("prompt", "")).strip()
        if prompt:
            # HTTP header values must be latin-1; URL-encode to safely carry UTF-8.
            headers["X-Instruction"] = urllib.parse.quote(prompt, safe="")

        try:
            async with httpx.AsyncClient(headers=headers, timeout=60.0) as client:
                response = await client.get(self._reader_url(url))
                response.raise_for_status()
        except httpx.HTTPError as exc:
            logger.warning(
                "Jina web fetch failed: tool=%s url=%r exc_type=%s exc=%r",
                tool_name,
                url,
                type(exc).__name__,
                exc,
            )
            detail = str(exc) or type(exc).__name__
            return _json_error(f"网页读取失败: {detail}")

        return ToolResult(output=response.text)

    def _reader_url(self, target_url: str) -> str:
        return f"{self._base_url}/{target_url.lstrip('/')}"
