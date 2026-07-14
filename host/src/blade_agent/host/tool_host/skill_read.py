"""planning 模式专用的只读技能工具。

executing 等模式下技能走 Blade CLI（blade skill use/run），但 planning 模式
的工具白名单没有 Bash，因此保留这个唯一的只读 LLM 工具：搜索+读取合一、
不执行技能工具、不安装依赖。executing 模式通过 ToolFilter 排除本工具。
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

if TYPE_CHECKING:
    from ..skills.use_service import SkillUseService

logger = logging.getLogger(__name__)

READ_SKILL_RUNTIME_NAME = "skill:ReadSkill"


class SkillReadToolProvider:
    name = "skill"

    def __init__(
        self,
        service_resolver: Callable[[], "SkillUseService | None"],
    ) -> None:
        # 延迟解析：Engine 注册 provider 时 SkillUseService 尚未创建
        self._service_resolver = service_resolver

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="ReadSkill",
                display_name="读取技能",
                description=(
                    "读取技能的完整内容（含子技能引用与工具清单）。"
                    "传入准确的技能 ID，或一个关键词（找不到精确匹配时自动搜索，"
                    "命中唯一结果直接返回，多个候选时返回 candidates 列表）。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "skill": {
                            "type": "string",
                            "description": "技能 ID 或搜索关键词",
                        },
                    },
                    "required": ["description", "skill"],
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
        from ..skills.use_service import (
            SkillAmbiguousError,
            SkillNotFoundError,
            SkillUseError,
        )

        service = self._service_resolver()
        if service is None:
            return _json_result({"error": "技能服务不可用"}, is_error=True)
        skill = str(arguments.get("skill", "")).strip()
        if not skill:
            return _json_result({"error": "skill 参数必填"}, is_error=True)
        try:
            payload = await service.use_skill(context.session_id, skill)
        except SkillAmbiguousError as exc:
            return _json_result({"candidates": exc.candidates})
        except SkillNotFoundError as exc:
            return _json_result(
                {
                    "error": f"Skill '{exc.skill}' not found",
                    "available_skills": exc.available_skills,
                },
                is_error=True,
            )
        except SkillUseError as exc:
            return _json_result({"error": str(exc)}, is_error=True)
        return _json_result(payload)


def _json_result(payload: dict[str, Any], *, is_error: bool = False) -> ToolResult:
    return ToolResult(output=json.dumps(payload, ensure_ascii=False), is_error=is_error)
