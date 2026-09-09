"""Session plugin MCP capability index as a projected, diff-capable Context atom."""

from __future__ import annotations

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    ContextLoadContext,
    ContextResult,
    ContextSource,
    ContextValue,
    Present,
    Unavailable,
)

# Engine resolver 用它表示“有选中插件但此刻读不到沙盒 snapshot”（执行环境短暂
# 不可用等）。投影器对 Unavailable 只做 retained，不写 removal——一个瞬时故障
# 不能把上一版已投影的工具清单当成“已取消”从模型上下文里删掉。
_PLUGIN_MCP_UNAVAILABLE = "__PLUGIN_MCP_UNAVAILABLE__"


def _plugin_mcp_result(content: str | None) -> ContextResult:
    if content == _PLUGIN_MCP_UNAVAILABLE:
        return Unavailable(error_code="plugin-mcp-unavailable")
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="runtime-context",
                form="diff",
                key="plugin-mcp-capabilities",
            ),
            display={"title": "已启用插件的工具"},
        )
    )


async def load_plugin_mcp_capabilities(
    context: ContextLoadContext,
) -> ContextResult:
    """Load the engine-resolved plugin MCP snapshot content if any exists.

    The content is a secret-free, order-stable index (see
    ``resources.plugin_mcp_prompt``); the projector appends it only when its
    revision changes and writes a removal entry once it disappears (deselection).
    """
    fetcher = context.services.plugin_mcp_capabilities
    if fetcher is None:
        return Absent()
    try:
        content = await fetcher(context)
    except Exception:
        return Unavailable(error_code="plugin-mcp-unavailable")
    return _plugin_mcp_result(content)


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="runtime-plugin-mcp-capabilities",
        order=362,
        load=load_plugin_mcp_capabilities,
    )
