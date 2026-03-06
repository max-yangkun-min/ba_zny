"""Planner: ReAct sub-agent for plan generation, plus legacy two-step functions."""

from __future__ import annotations

import json
import logging
import re
import warnings
from typing import Any

from ..events import EventHandler, emit
from ..llm import chat_completion
from ..skill_registry import SkillRegistry
from ..tool_loader import ToolDef
from .prompts import (
    PLAN_AGENT_SYSTEM,
    PLANNER_ANALYZE_SYSTEM,
    PLANNER_CREATE_PLAN_SYSTEM,
    analyze_intent_user_msg,
    plan_agent_user_msg,
    planner_create_plan_user_msg,
)

logger = logging.getLogger(__name__)


# ==================== New ReAct planner ====================


def _extract_matched_skills(plan_md: str, registry: SkillRegistry) -> list[str]:
    """Extract skill names referenced in the plan markdown.

    Handles new format paths like (skills/IT环境开通/SKILL.md) and
    old format [[SkillName]] references.
    """
    matched: list[str] = []
    seen: set[str] = set()

    # New format: [step] (skills/xxx/SKILL.md)
    for m in re.finditer(r"\(([^)]+\.md)\)", plan_md):
        path = m.group(1).strip()
        if path == "无":
            continue
        # Extract dir name from path
        parts = path.replace("\\", "/").split("/")
        if len(parts) >= 2:
            skill_dir = parts[-2]
            if skill_dir not in seen and registry.has(skill_dir):
                matched.append(skill_dir)
                seen.add(skill_dir)

    # Old format: [[SkillName]]
    for m in re.finditer(r"\[\[([^\]]+)\]\]", plan_md):
        name = m.group(1).strip()
        if name not in seen and registry.has(name):
            matched.append(name)
            seen.add(name)

    return matched


async def generate_plan(
    intent: str,
    registry: SkillRegistry,
    client: Any,
    model: str,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "",
    conversation_log: Any | None = None,
) -> tuple[str, list[str]]:
    """Generate plan using a ReAct sub-agent with search_skills / get_skill_content tools.

    Returns (plan_markdown, matched_skill_names).
    """
    # Lazy import to avoid circular dependency
    from ..executor.agent_loop import agent_loop

    emit(event_handler, "plan:start", session_id, intent=intent)

    # Define plan-specific tools as closures over registry
    async def search_skills_impl(args: dict, _history: list) -> str:
        query = args.get("query", args.get("desc", ""))
        if not query:
            return json.dumps({"error": "query 参数必填"}, ensure_ascii=False)
        try:
            results = registry.search(query)
            return json.dumps(
                [
                    {
                        "id": s.remote_id or s.name,
                        "description": s.description[:100],
                        "path": s.path,
                    }
                    for s in results
                ],
                ensure_ascii=False,
            )
        except Exception as e:
            logger.error("[planner:search_skills] exception: %s", e)
            return json.dumps({"error": f"搜索失败: {e}"}, ensure_ascii=False)

    async def get_skill_content_impl(args: dict, _history: list) -> str:
        skill_id = args.get("skill_id", "")
        if not skill_id:
            return json.dumps({"error": "skill_id 参数必填"}, ensure_ascii=False)
        try:
            # Local skill: read from filesystem
            if registry.has(skill_id):
                meta = registry.get(skill_id)
                if meta.local:
                    content = registry.get_content(meta.name)
                    return json.dumps(
                        {
                            "id": meta.remote_id or meta.name,
                            "description": meta.description,
                            "path": meta.path,
                            "content": content,
                        },
                        ensure_ascii=False,
                    )
            # Remote skill: always fetch from API, no caching
            content = registry.fetch_remote_content(skill_id)
            if content:
                return json.dumps(
                    {"id": skill_id, "content": content},
                    ensure_ascii=False,
                )
            return json.dumps(
                {"error": f"Skill '{skill_id}' not found"}, ensure_ascii=False
            )
        except Exception as e:
            logger.error("[planner:get_skill_content] exception: %s", e)
            return json.dumps({"error": f"获取失败: {e}"}, ensure_ascii=False)

    tool_defs = [
        ToolDef(
            name="search_skills",
            description="根据关键字语义搜索 skills。query 建议中英文混合以获得更好结果。",
            parameters={
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "搜索关键词（自然语言）",
                    },
                },
                "required": ["query"],
            },
        ),
        ToolDef(
            name="get_skill_content",
            description="获取特定 skill 的完整内容，包括 path 和 content 字段。",
            parameters={
                "type": "object",
                "properties": {
                    "skill_id": {
                        "type": "string",
                        "description": "skill ID（如 org/skill_name）",
                    },
                },
                "required": ["skill_id"],
            },
        ),
    ]

    builtin_tools = {
        "search_skills": search_skills_impl,
        "get_skill_content": get_skill_content_impl,
    }

    user_msg = plan_agent_user_msg(intent)
    messages = [{"role": "user", "content": user_msg}]

    plan_text, _history, _turns, _paused = await agent_loop(
        client=client,
        model=model,
        system_prompt=PLAN_AGENT_SYSTEM,
        messages=messages,
        tool_defs=tool_defs,
        max_turns=15,
        builtin_tools=builtin_tools,
        event_handler=event_handler,
        session_id=session_id,
        session_path=f"{session_path}/planner",
        session_name=session_name,
        loop_name="planner",
        stream_id="plan",
        conversation_log=conversation_log,
    )

    matched_skills = _extract_matched_skills(plan_text, registry)
    emit(
        event_handler,
        "plan:end",
        session_id,
        skills=matched_skills,
        plan_md=plan_text[:500],
    )

    return plan_text, matched_skills


# ==================== Legacy functions (deprecated) ====================


def _parse_json(text: str) -> dict[str, Any]:
    """Extract JSON object from LLM output (plain, fenced, or embedded)."""
    stripped = text.strip()
    try:
        data = json.loads(stripped)
        if isinstance(data, dict):
            return data
    except json.JSONDecodeError:
        pass

    m = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", stripped, re.DOTALL)
    if m:
        try:
            data = json.loads(m.group(1))
            if isinstance(data, dict):
                return data
        except json.JSONDecodeError:
            pass

    m = re.search(r"\{.*\}", stripped, re.DOTALL)
    if m:
        try:
            data = json.loads(m.group(0))
            if isinstance(data, dict):
                return data
        except json.JSONDecodeError:
            pass

    return {}


async def analyze_intent(
    intent: str,
    registry: SkillRegistry,
    client: Any,
    model: str,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "",
) -> tuple[list[str], str]:
    """Analyze intent and return matching skills (0..N) with reasoning.

    .. deprecated::
        Use :func:`generate_plan` instead.
    """
    warnings.warn(
        "analyze_intent is deprecated, use generate_plan instead",
        DeprecationWarning,
        stacklevel=2,
    )
    emit(event_handler, "plan:analyze:start", session_id, intent=intent)

    skills_xml = registry.metadata_xml()
    messages = [
        {"role": "system", "content": PLANNER_ANALYZE_SYSTEM},
        {"role": "user", "content": analyze_intent_user_msg(intent, skills_xml)},
    ]

    resp = await chat_completion(
        client,
        model,
        messages,
        session_id=session_id,
        session_path=f"{session_path}/analyze",
        session_name=session_name,
    )
    text = resp.get("content", "")

    parsed = _parse_json(text)
    raw_skills = parsed.get("skills", [])
    if isinstance(raw_skills, str):
        raw_skills = [raw_skills] if raw_skills else []
    reasoning = parsed.get("reasoning", text)

    valid_skills = [s for s in raw_skills if registry.has(s)]
    invalid = [s for s in raw_skills if not registry.has(s)]
    if invalid:
        reasoning += f" (注意：{', '.join(invalid)} 不在注册表中，已移除)"

    emit(
        event_handler,
        "plan:analyze:end",
        session_id,
        skills=valid_skills,
        reasoning=reasoning,
    )
    return valid_skills, reasoning


async def create_plan(
    intent: str,
    top_skills: list[str],
    registry: SkillRegistry,
    client: Any,
    model: str,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "",
) -> str:
    """Load skill bodies and create execution plan. Returns raw LLM markdown text.

    .. deprecated::
        Use :func:`generate_plan` instead.
    """
    warnings.warn(
        "create_plan is deprecated, use generate_plan instead",
        DeprecationWarning,
        stacklevel=2,
    )
    emit(event_handler, "plan:create:start", session_id, top_skills=top_skills)

    orchestrators = [s for s in top_skills if registry.referenced_skills(s)]
    body_skills = orchestrators if orchestrators else top_skills
    logger.debug(
        "top_skills=%s, orchestrators=%s, body_skills=%s",
        top_skills,
        orchestrators,
        body_skills,
    )

    skill_bodies: dict[str, str] = {}
    for skill_name in body_skills:
        try:
            body = registry.get_body(skill_name)
            skill_bodies[skill_name] = body
            logger.debug("Loaded body for '%s' (%d chars)", skill_name, len(body))
        except KeyError:
            logger.warning(
                "Skill '%s' not found in registry, skipping body", skill_name
            )

    logger.debug("skill_bodies keys: %s", list(skill_bodies.keys()))
    skills_xml = registry.metadata_xml()
    messages = [
        {"role": "system", "content": PLANNER_CREATE_PLAN_SYSTEM},
        {
            "role": "user",
            "content": planner_create_plan_user_msg(
                intent, top_skills, skill_bodies, skills_xml
            ),
        },
    ]

    resp = await chat_completion(
        client,
        model,
        messages,
        session_id=session_id,
        session_path=f"{session_path}/create",
        session_name=session_name,
    )
    text = resp.get("content", "")

    emit(event_handler, "plan:create:end", session_id, markdown=text[:500])
    return text
