"""Fork tool provider for spawning child agents."""

from __future__ import annotations

import inspect
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Awaitable, Callable

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

if TYPE_CHECKING:
    from .registry import ToolRegistry


@dataclass(frozen=True, slots=True)
class ForkRequest:
    description: str
    prompt: str
    skill_id: str | None
    context: ToolCallContext
    tool_registry: ToolRegistry | None
    plan_progress_tracker: Any | None = None
    max_turns: int = 300
    parent_tool_call_id: str | None = None
    include_providers: frozenset[str] | None = None
    exclude_tools: frozenset[str] = frozenset()


SpawnAgentFn = Callable[[ForkRequest], Awaitable[ToolResult] | ToolResult | str]


class ForkToolProvider:
    name = "fork"

    def __init__(
        self,
        spawn_agent: SpawnAgentFn,
        *,
        tool_registry: ToolRegistry | None = None,
        get_plan_tracker: Callable[[str], Any | None] | None = None,
        include_providers: set[str] | None = None,
        exclude_tools: set[str] | None = None,
    ) -> None:
        self._spawn_agent = spawn_agent
        self._tool_registry = tool_registry
        self._get_plan_tracker = get_plan_tracker
        self._include_providers = set(include_providers) if include_providers else None
        self._exclude_tools = set(exclude_tools or set())

    def bind_tool_registry(self, tool_registry: ToolRegistry) -> None:
        self._tool_registry = tool_registry

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="Agent",
                display_name="派生子智能体",
                description="启动一个子智能体执行子任务。",
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": (
                                "子任务的中文简短摘要，必须使用中文概括子智能体要做什么；"
                                "严禁直接使用英文短语；长度控制在 2-20 个汉字。"
                                "示例：分析日志、整理需求、核对数据"
                            ),
                        },
                        "prompt": {
                            "type": "string",
                            "description": "子智能体任务描述",
                        },
                        "skill_id": {
                            "type": "string",
                            "description": "推荐使用的技能 ID",
                        },
                    },
                    "required": ["description", "prompt"],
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
        local_name = tool_name.removeprefix(f"{self.name}:")
        if local_name != "Agent":
            return ToolResult(output=f"未知工具: {tool_name}", is_error=True)

        description = str(arguments.get("description", "")).strip()
        prompt = str(arguments.get("prompt", "")).strip()
        skill_id = arguments.get("skill_id")
        if not description:
            return ToolResult(output="description 参数必填", is_error=True)
        if not prompt:
            return ToolResult(output="prompt 参数必填", is_error=True)
        # 注：ship-attack v2 的"首次触发 skill 自动绑定"**不**覆盖此处——
        # Agent 派生的是子 agent，父 session 的绑定不应由子任务的 skill 推荐决定；
        # 真正的"使用 skill"在子 agent 执行 blade skill use/run（经 SkillUseService）时才会触发。
        source_registry = context.tool_registry or self._tool_registry
        scope_include: frozenset[str] | None = None
        scope_exclude = frozenset()
        if source_registry is not None:
            include, exclude = self._child_registry_scope(source_registry)
            scope_include = frozenset(include) if include is not None else None
            scope_exclude = frozenset(exclude)

        request = ForkRequest(
            description=description,
            prompt=prompt,
            skill_id=None if skill_id in (None, "") else str(skill_id),
            context=context,
            tool_registry=self._child_registry(context),
            plan_progress_tracker=(
                self._get_plan_tracker(context.session_id)
                if self._get_plan_tracker is not None
                else None
            ),
            max_turns=context.max_turns if context.max_turns is not None else 300,
            parent_tool_call_id=context.tool_call_id,
            include_providers=scope_include,
            exclude_tools=scope_exclude,
        )
        result = self._spawn_agent(request)
        if inspect.isawaitable(result):
            result = await result
        if isinstance(result, ToolResult):
            return result
        return ToolResult(output=str(result))

    def _child_registry(self, context: ToolCallContext) -> ToolRegistry | None:
        source_registry = context.tool_registry or self._tool_registry
        if source_registry is None:
            return None
        include, exclude = self._child_registry_scope(source_registry)
        return source_registry.subset(
            include_providers=include,
            exclude_tools=exclude,
        )

    def _child_registry_scope(
        self,
        source_registry: ToolRegistry,
    ) -> tuple[set[str] | None, set[str]]:
        include = (
            set(source_registry.provider_names())
            if self._include_providers is None
            else set(self._include_providers)
        )
        include.discard(self.name)
        exclude = set(self._exclude_tools)
        exclude.update(
            runtime_name
            for runtime_name in source_registry.list_runtime_names()
            if runtime_name.startswith(f"{self.name}:")
        )
        return include, exclude
