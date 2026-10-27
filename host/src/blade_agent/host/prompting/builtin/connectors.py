"""Connected account services, independent of Skills and chat selection."""

from __future__ import annotations

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import AssembleContext


def render_connector_guidance(context: AssembleContext) -> str | None:
    return (
        "任务涉及已连接服务时，可根据 `<available_connectors>` 自主选择连接器，无需用户指定或在对话勾选。"
        "先用 `lazy_tool_search` 搜索连接器来源 ID 或任务用途，获取完整工具标识和参数，再用 `lazy_tool_run` 调用。"
        "连接器不需要加载 Skill；需要业务方法时仍按 Skill 工作流程处理。"
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.section(
        name="connectors:guidance",
        order=505,
        render=render_connector_guidance,
    )
