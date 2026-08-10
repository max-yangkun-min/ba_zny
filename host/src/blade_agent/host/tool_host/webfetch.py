"""Exa-backed WebFetch tool."""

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
from .web.exa_client import FetchedPage

# 一次读取返回的正文上限。再长的页面截断并告诉智能体要什么再问。
_MAX_CHARACTERS = 20000


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


class WebFetchProvider:
    name = "webfetch"

    def __init__(self, config_provider: Callable[[], WebAccessConfig]) -> None:
        # 见 SearchToolProvider：这里存函数而不是配置快照，理由相同。
        self._config_provider = config_provider

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="WebFetch",
                display_name="网页读取",
                description=(
                    "读取指定网页的正文内容，返回适合直接阅读的文本。"
                    "默认可能返回近期缓存的版本；页面内容会频繁变化、"
                    "或者需要确认是不是最新版本时，把 fresh 设为 true。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "url": {"type": "string", "description": "要读取的网页 URL"},
                        "fresh": {
                            "type": "boolean",
                            "description": (
                                "是否强制抓取当前最新版本。会明显变慢，"
                                "只在内容时效性重要时开启"
                            ),
                            "default": False,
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

        config = self._config_provider()
        if not config.enabled:
            return _json_error(WEB_ACCESS_DISABLED_MESSAGE)

        live = bool(arguments.get("fresh"))
        try:
            outcome = await ExaClient(config).fetch(
                [url], max_characters=_MAX_CHARACTERS, live=live
            )
        except WebAccessError as exc:
            return _json_error(f"网页读取失败: {exc.describe()}")

        if not outcome.pages:
            return _json_error("网页读取失败: 没有返回内容")

        page = outcome.pages[0]
        if not page.ok:
            hint = "" if live else "；可以把 fresh 设为 true 再试一次"
            return _json_error(f"网页读取失败: {page.error}{hint}")
        if not page.text.strip():
            return _json_error(
                "网页读取失败: 这个页面没有可读的正文，可能需要登录或由脚本动态生成"
            )

        return ToolResult(output=_render(page))


def _render(page: FetchedPage) -> str:
    lines: list[str] = []
    if page.title:
        lines.append(f"# {page.title}")
    lines.append(f"URL: {page.url}")
    if page.source == "cached":
        lines.append("内容来源：近期缓存。需要确认是最新版本时，把 fresh 设为 true 重新读取。")
    elif page.source == "crawled":
        lines.append("内容来源：实时抓取。")
    lines.append("")
    lines.append(page.text)
    if len(page.text) >= _MAX_CHARACTERS:
        lines.append("")
        # 别在这里许诺"再问一次就能拿到后面"——这个工具没有翻页参数，
        # 重试只会拿到同一段开头。给一条真能走通的路。
        lines.append(
            "（这个页面很长，以上只是开头部分，本工具取不到后面的内容。"
            "要找的信息如果不在上面，改用 WebSearch 限定 domains 搜这个站点，"
            "或者换一个更具体的页面地址。）"
        )
    return "\n".join(lines)
