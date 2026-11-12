"""Connected account services, independent of Skills and chat selection."""

from __future__ import annotations

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import AssembleContext


def render_connector_guidance(context: AssembleContext) -> str | None:
    if context.is_tool_disabled("lazy:search", "lazy_tool_search") and context.is_tool_disabled(
        "lazy:run", "lazy_tool_run"
    ):
        return None
    return (
        "任务涉及已连接服务时，可根据 `<available_connectors>` 自主选择连接器，无需用户指定或在对话勾选。"
        "先用 `lazy_tool_search` 搜索连接器来源 ID 或任务用途，获取完整工具标识和参数，再用 `lazy_tool_run` 调用。"
        "连接器不需要加载 Skill；需要业务方法时仍按 Skill 工作流程处理。"
        "飞书目录中的 binding 是当前应用身份；外部引用的归属以产生该引用的查询结果中的 reference_scope 为准。"
        "使用 chat_id、message_id、分页标记等引用时，原样携带同一结果的 reference_scope。"
        "应用或连接变化后，历史引用不可沿用，应重新查询当前应用中的目标；不可给旧 ID 补上当前身份当作新引用。"
        "普通查询结果也会给出 reference_scope，无需固定先调用某个工具。"
        "发送结果未知时，保留原 operation_id 查询其结果，避免重复发送；旧连接的发送回执不能代表新连接中的操作。"
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.section(
        name="connectors:guidance",
        order=505,
        render=render_connector_guidance,
    )
