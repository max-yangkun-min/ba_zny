"""``workflow:run`` 工具:主智能体前台跑一个 skill 的固定流程(flows/<name>.yaml)。

固定流程技能的 SKILL.md 正文会写明「调用工具 workflow:run」;混合型技能的正文里写
「运行流程 `name`」时也调本工具。这里只提供工具定义:Go runner 拦下调用,经
``/internal/runner/workflow-prepare`` 取校验好的步骤后逐步执行。子智能体看不到本工具。
"""

from __future__ import annotations

from typing import Any

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec


class WorkflowToolProvider:
    name = "workflow"

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="run",
                display_name="运行固定流程",
                description=(
                    "运行某个技能的固定流程(flows/<flow>.yaml):平台按流程文件逐步执行并返回最终输出,"
                    "中途不会问用户。只在技能的 SKILL.md 明确写了「按固定流程执行 / 运行流程 `x`」时调用;"
                    "skill_id 是技能 id(与技能目录里一致),flow 是流程名,主体流程为 main。"
                    "流程可声明输入参数:用户消息里的相关要求(如「参数名=值」或口头描述)必须映射进 inputs 一并传入;"
                    "缺必填会报错列出参数,此时补齐参数重试。结果里点名的未提供参数是可选项:"
                    "仅当用户确实提出过对应要求而你没传时才带参重跑,用户没提过的不要臆造值、不要重跑——步骤可能有副作用。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "skill_id": {"type": "string", "description": "技能 id,如 org/name"},
                        "flow": {"type": "string", "description": "流程名,默认 main(技能主体流程)"},
                        "inputs": {
                            "type": "object",
                            "additionalProperties": True,
                            "description": "流程声明的输入参数(键值对)。缺必填参数时工具会报错并列出参数名与说明,按提示补齐后重试。",
                        },
                    },
                    "required": ["skill_id"],
                },
            )
        ]

    async def call_tool(self, tool_name: str, arguments: dict[str, Any], *, context: ToolCallContext) -> ToolResult:
        # 与 fork 一样只保留工具定义;执行归 runner,这里不能再起一套流程
        return ToolResult(output="固定流程由 runner 执行", is_error=True)
