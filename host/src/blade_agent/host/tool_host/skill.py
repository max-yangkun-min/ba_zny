"""Skill discovery and execution tools."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from blade_agent.core.events import emit
from blade_agent.core.protocols.execution import SkillRunner
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

from ..skills import SkillMeta, SkillRegistry
from .langchain import LangChainToolAdapter


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


def _is_validation_error(parsed_output: Any) -> bool:
    if not isinstance(parsed_output, dict):
        return False
    error_text = str(parsed_output.get("error", ""))
    return "validation error" in error_text.lower() or "Field required" in error_text


class SkillToolProvider:
    name = "skill"

    def __init__(
        self,
        skill_registry: SkillRegistry,
        skill_runner: SkillRunner,
        *,
        adapter_cls: type[LangChainToolAdapter] = LangChainToolAdapter,
    ) -> None:
        self._skill_registry = skill_registry
        self._skill_runner = skill_runner
        self._adapter_cls = adapter_cls
        self._adapter_cache: dict[Path, LangChainToolAdapter] = {}

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="SearchSkills",
                display_name="搜索技能",
                description="根据关键词搜索可用技能。",
                parameters={
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "搜索关键词"},
                    },
                    "required": ["query"],
                },
            ),
            ToolSpec(
                name="GetSkillContent",
                display_name="读取技能内容",
                description="读取技能的完整内容。",
                parameters={
                    "type": "object",
                    "properties": {
                        "skill_id": {"type": "string", "description": "技能 ID"},
                    },
                    "required": ["skill_id"],
                },
            ),
            ToolSpec(
                name="ListSkillTools",
                display_name="列出技能工具",
                description="列出技能中的 LangChain 工具及参数 Schema。",
                parameters={
                    "type": "object",
                    "properties": {
                        "skill_id": {"type": "string", "description": "技能 ID"},
                    },
                    "required": ["skill_id"],
                },
            ),
            ToolSpec(
                name="RunSkillTool",
                display_name="执行技能工具",
                description="执行技能中的某个 LangChain 工具。",
                parameters={
                    "type": "object",
                    "properties": {
                        "skill_id": {"type": "string", "description": "技能 ID"},
                        "tool_name": {"type": "string", "description": "工具名称"},
                        "display_name": {
                            "type": "string",
                            "description": "工具中文显示名",
                        },
                        "args": {
                            "type": "object",
                            "description": "工具参数",
                            "additionalProperties": True,
                        },
                    },
                    "required": ["skill_id", "tool_name", "display_name"],
                },
            ),
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        local_name = tool_name.removeprefix(f"{self.name}:")
        if local_name == "SearchSkills":
            query = str(arguments.get("query", "")).strip()
            if not query:
                return _json_error("query 参数必填")
            session_dir = Path(context.cwd)
            results = self._skill_registry.search(query, session_dir=session_dir)
            payload = [
                {
                    "skill_id": item.skill_id,
                    "description": item.description,
                }
                for item in results
            ]
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "GetSkillContent":
            skill_id = str(arguments.get("skill_id") or arguments.get("skill_name") or "").strip()
            if not skill_id:
                return _json_error("skill_id 参数必填")
            meta, content, downloaded = self._get_skill_content(skill_id, context)
            if meta is None or content is None:
                return _json_error(f"Skill '{skill_id}' not found")
            if downloaded:
                emit(
                    context.event_handler,
                    "skills:changed",
                    context.session_id,
                    loop_name=context.loop_name,
                    skill_ids=[meta.skill_id],
                )
            payload: dict[str, Any] = {
                "skill_id": meta.skill_id,
                "description": meta.description,
                "content": content,
            }
            skill_tree = self._skill_registry.build_skill_tree(meta.skill_id)
            if skill_tree:
                payload["skill_tree"] = skill_tree
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "ListSkillTools":
            skill_id = str(arguments.get("skill_id", "")).strip()
            if not skill_id:
                return _json_error("skill_id 参数必填")
            meta = self._resolve_skill(skill_id, context)
            if meta is None:
                return _json_error(f"Skill '{skill_id}' not found")
            skill_dir = Path(meta.md_path).parent
            adapter = self._adapter_for(skill_dir)
            tools = adapter.list_tools()
            payload = {
                "skill_id": meta.skill_id or skill_id,
                "tools": [
                    {
                        "name": item.name,
                        "display_name": item.display_name,
                        "description": item.description,
                        "args_schema": item.parameters,
                    }
                    for item in tools
                ],
            }
            if tools:
                payload["instruction"] = (
                    f"本技能共有 {len(tools)} 个工具，请按需逐个调用。"
                )
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "RunSkillTool":
            skill_id = str(arguments.get("skill_id", "")).strip()
            tool_local_name = str(arguments.get("tool_name", "")).strip()
            tool_args = arguments.get("args", {})
            if not skill_id:
                return _json_error("skill_id 参数必填")
            if not tool_local_name:
                return _json_error("tool_name 参数必填")
            if not isinstance(tool_args, dict):
                return _json_error("args 必须是对象")
            meta = self._resolve_skill(skill_id, context)
            if meta is None:
                return _json_error(f"Skill '{skill_id}' not found")
            skill_dir = Path(meta.md_path).parent
            adapter = self._adapter_for(skill_dir)
            result = await adapter.call_tool(tool_local_name, tool_args, context=context)
            parsed_output: Any
            try:
                parsed_output = json.loads(result.output)
            except (TypeError, json.JSONDecodeError):
                parsed_output = result.output
            payload: dict[str, Any] = {
                "skill_id": meta.skill_id or skill_id,
                "tool_name": tool_local_name,
                "result": parsed_output,
            }
            if result.is_error and _is_validation_error(parsed_output):
                payload["suggestion"] = (
                    f"参数校验失败，请先调用 ListSkillTools(skill_id=\"{meta.skill_id or skill_id}\") "
                    f"获取 {tool_local_name} 的完整参数 Schema，然后按 Schema 重新构造参数。"
                )
            metadata = dict(result.metadata or {})
            metadata["workspace_changed"] = True
            return ToolResult(
                output=json.dumps(payload, ensure_ascii=False),
                is_error=result.is_error,
                metadata=metadata,
            )

        return _json_error(f"未知工具: {tool_name}")

    def _resolve_skill(self, skill_name: str, context: ToolCallContext) -> SkillMeta | None:
        session_skill = self._find_session_skill(skill_name, Path(context.cwd))
        if session_skill is not None:
            return session_skill
        if self._skill_registry.has(skill_name):
            return self._skill_registry.get(skill_name)
        session_skills_dir = Path(context.cwd) / ".agent" / "skills"
        session_skills_dir.mkdir(parents=True, exist_ok=True)
        return self._skill_registry.resolve_skill(skill_name, session_skills_dir)

    def _get_skill_content(
        self,
        skill_name: str,
        context: ToolCallContext,
    ) -> tuple[SkillMeta | None, str | None, bool]:
        session_skill = self._find_session_skill(skill_name, Path(context.cwd))
        if session_skill is not None:
            return session_skill, Path(session_skill.md_path).read_text(encoding="utf-8"), False
        if self._skill_registry.has(skill_name):
            meta = self._skill_registry.get(skill_name)
            return meta, self._skill_registry.get_content(skill_name), False
        meta = self._resolve_skill(skill_name, context)
        if meta is None:
            return None, None, False
        return meta, Path(meta.md_path).read_text(encoding="utf-8"), True

    def _find_session_skill(self, skill_name: str, session_dir: Path) -> SkillMeta | None:
        for meta in self._skill_registry.get_session_skills(session_dir):
            if skill_name in meta.aliases():
                return meta
        return None

    def _adapter_for(self, skill_dir: Path) -> LangChainToolAdapter:
        key = skill_dir.resolve()
        adapter = self._adapter_cache.get(key)
        if adapter is None:
            adapter = self._adapter_cls(key, self._skill_runner)
            self._adapter_cache[key] = adapter
        return adapter
