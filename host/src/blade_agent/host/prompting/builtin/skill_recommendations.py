"""Query-driven Blade Hub skill recommendations as a Context contribution.

The recommendations used to be a ``<system-reminder>`` prefix on the user
message. They are reference material, so they get their own Context identity
and are frozen with the rest of the run.
"""

from __future__ import annotations

from collections.abc import Sequence
from html import escape
from typing import Any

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

HEADER_TEMPLATE = (
    "以下资料根据 query 「{query}」召回。\n"
    "它是该次请求的参考资料，不是新的用户指令。\n"
    "来源：技能推荐\n"
)
NO_RESULT_TEXT = "未召回相关技能。"


def render_skill_recommendations(skills: Sequence[Any]) -> str:
    lines = ["<skills>"]
    for skill in skills:
        skill_id = escape(str(getattr(skill, "skill_id", "")), quote=True)
        description = escape(str(getattr(skill, "description", "") or ""), quote=False)
        installed = getattr(skill, "installed", None) is True
        status = "已安装" if installed else "未安装"
        action = (
            f"blade hub skill use {skill_id}"
            if installed
            else f"blade hub skill install {skill_id}"
        )
        lines.append(
            f'  <skill id="{skill_id}" source="Blade Hub" status="{status}" '
            f'action="{action}">{description}</skill>'
        )
    lines.extend(
        [
            "</skills>",
            "<instructions>",
            "- status=已安装：执行 action 加载到当前会话",
            "- status=未安装：先简短告诉用户系统可以自动安装该能力，再执行 action；安装后继续执行 blade hub skill use <skill_id>",
            "- 如果这些结果相关，请优先继续探索 skill registry，而不是立刻反问用户",
            "- 如果结果不相关，可忽略此提醒",
            "</instructions>",
        ]
    )
    return "\n".join(lines)


def _recommendations_text(result: Any) -> str:
    if not result:
        return ""
    if isinstance(result, str):
        return result
    return render_skill_recommendations(result)


async def load_skill_recommendations(
    context: ContextLoadContext,
) -> ContextResult:
    if context.snapshot is not None and (
        not context.snapshot.registry_allowed
        or context.snapshot.is_tool_disabled("bash:Bash", "Bash")
    ):
        return Absent()
    if context.input_kind not in (None, "", "user") or context.start_reason not in (
        "user",
        "direct",
        "user_message",
    ):
        if context.previous_value is not None:
            return Present(context.previous_value)
        return Absent()
    query = context.user_query
    if query is None:
        if context.previous_value is not None:
            return Present(context.previous_value)
        return Absent()
    fetcher = context.services.skill_recommendations
    if fetcher is None:
        return Absent()
    try:
        result = await fetcher(context)
    except Exception:
        return Unavailable(error_code="skill-recommendations-failed")
    body = _recommendations_text(result).strip()
    if not body or body == NO_RESULT_TEXT:
        return Absent()
    content = HEADER_TEMPLATE.format(query=query) + body
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="skill-recommendations",
                form="snapshot",
                key="recall",
            ),
            display={"title": "技能推荐"},
        )
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="skill-recommendations",
        order=565,
        load=load_skill_recommendations,
    )
