"""Headless execution System Section."""

from __future__ import annotations

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import AssembleContext
from blade_agent.host.tool_host.headless import HEADLESS_RESULT_DESCRIPTION


def build_headless_constraint(output_schema: dict | None = None) -> str:
    schema_hint = ""
    if output_schema:
        schema_hint = "\n- 调用方要求结构化 JSON 输出；submit_result 的参数 schema 已按要求配置。"
    return (
        "<headless-mode>\n"
        "当前为 headless 执行模式，无人会在过程中与你交互。\n"
        "- 禁止向用户提问，禁止产出面向用户的对话式回复。\n"
        "- 禁止派生子智能体。\n"
        "- 完成任务或确认无法完成时，必须调用 submit_result 工具交付最终结果。\n"
        f"- submit_result.description：{HEADLESS_RESULT_DESCRIPTION}\n"
        "- 成功时填写业务字段并将 err_msg 设为空字符串；失败或无法完成时，将原因写入 err_msg。"
        f"{schema_hint}\n"
        "</headless-mode>"
    )


def render_headless_constraint(context: AssembleContext) -> str | None:
    if not context.headless:
        return None
    return build_headless_constraint(context.output_schema)


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.section(
        name="headless:contract",
        order=1300,
        render=render_headless_constraint,
    )
