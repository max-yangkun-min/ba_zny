"""Fork tool provider for spawning child agents."""

from __future__ import annotations

import inspect
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Awaitable, Callable, cast

from blade_agent.core.protocols.tool_host import ToolRegistry as RuntimeToolRegistry
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION
from .registry import MutableLoopToolRegistry

if TYPE_CHECKING:
    from .registry import ToolRegistry


@dataclass(frozen=True, slots=True)
class ForkRequest:
    description: str
    prompt: str
    context: ToolCallContext
    tool_registry: ToolRegistry | None
    plan_progress_tracker: Any | None = None
    max_turns: int = 300
    parent_tool_call_id: str | None = None
    include_providers: frozenset[str] | None = None
    exclude_tools: frozenset[str] = frozenset()
    skill_id: str | None = None
    # 固定流程的步骤只按自己的提示词干活:父对话里还挂着没出结果的 workflow:run,
    # 摘要给它只会让它误判(「父智能体的流程被中止了」)并去重复读技能
    inherit_parent_history: bool = True
    # 附在任务后的一句身份说明(固定流程步骤用):不说清楚,子智能体在技能目录里看到
    # 描述一样的流程技能本身,会去找它、读它(226 上实测),而不是直接干这一步
    task_note: str = ""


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
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "prompt": {
                            "type": "string",
                            "description": (
                                "子智能体任务描述。"
                                "如果希望子智能体使用某个技能，需要在任务描述中明确指出技能名称。"
                            ),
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
        if not description:
            return ToolResult(output="description 参数必填", is_error=True)
        if not prompt:
            return ToolResult(output="prompt 参数必填", is_error=True)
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
        child_registry = source_registry.subset(
            include_providers=include,
            exclude_tools=exclude,
        )
        if isinstance(source_registry, MutableLoopToolRegistry) and isinstance(child_registry, MutableLoopToolRegistry):
            mcp_entries = [
                entry for entry in source_registry.dynamic_tool_entries()
                if entry.runtime_name.startswith("mcp_")
                and entry.runtime_name not in exclude
                and (self._include_providers is None
                     or (include is not None and entry.runtime_name.partition(":")[0] in include))
            ]
            child_registry.load_dynamic_tools(mcp_entries)
        return cast("ToolRegistry", child_registry)

    def _child_registry_scope(
        self,
        source_registry: ToolRegistry | RuntimeToolRegistry,
    ) -> tuple[set[str] | None, set[str]]:
        include = (
            set(source_registry.provider_names())
            if self._include_providers is None
            else set(self._include_providers)
        )
        include.discard(self.name)
        include.discard("workflow")  # 工作流只能由主智能体前台触发
        exclude = set(self._exclude_tools)
        exclude.update(
            runtime_name
            for runtime_name in source_registry.list_runtime_names()
            if runtime_name.startswith(f"{self.name}:")
        )
        return include, exclude
