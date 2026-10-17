"""Connected account services, independent of Skills and chat selection."""

from __future__ import annotations

from html import escape

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembleContext,
    ContextLoadContext,
    ContextResult,
    ContextSource,
    ContextValue,
    Present,
    Unavailable,
)


async def load_connectors(context: ContextLoadContext) -> ContextResult:
    fetcher = context.services.connected_connectors
    if fetcher is None:
        return Absent()
    try:
        entries = await fetcher(context)
    except Exception:
        return Unavailable(error_code="connector-catalog-read-failed")
    if not entries:
        return Absent()
    lines = [
        "<available_connectors>",
        "以下是当前用户已连接的服务；按任务需要搜索并调用其工具。",
    ]
    for item in sorted(entries, key=lambda item: item["id"]):
        source = escape(item["id"], quote=True)
        name = escape(item.get("display_name") or item["id"], quote=True)
        description = escape(item.get("description") or "", quote=False)
        lines.append(
            f'  <connector source="{source}" name="{name}">{description}</connector>'
        )
    lines.append("</available_connectors>")
    return Present(
        ContextValue(
            content="\n".join(lines),
            source=ContextSource(
                kind="connector-catalog", form="catalog", key="connected-connectors"
            ),
            display={"title": "已连接的服务"},
        )
    )


def render_connector_guidance(context: AssembleContext) -> str | None:
    return (
        "任务涉及已连接服务时，可根据 `<available_connectors>` 自主选择连接器，无需用户指定或在对话勾选。"
        "先用 `lazy_tool_search` 搜索连接器来源 ID 或任务用途，获取完整工具标识和参数，再用 `lazy_tool_run` 调用。"
        "连接器不需要加载 Skill；需要业务方法时仍按 Skill 工作流程处理。"
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(name="connector-catalog", order=532, load=load_connectors)
    registry.section(
        name="connectors:guidance",
        order=505,
        render=render_connector_guidance,
    )
