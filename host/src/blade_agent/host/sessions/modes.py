"""Host-level mode policies and resolution helpers."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable

from blade_agent.core.protocols.history import HistoryStore
from blade_agent.core.runtime.types import ToolSpec


@dataclass(slots=True)
class ModePolicy:
    prompt_layers: list[Any] = field(default_factory=list)
    allowed_tools: set[str] | None = None
    allowed_providers: set[str] | None = None
    disallowed_tools: set[str] | None = None
    pause_on_tools: set[str] | None = None
    max_turns: int | None = None
    require_exit_tool: bool = False
    on_enter: Callable[..., Any] | None = None
    on_exit: Callable[..., Any] | None = None


class ModeManager:
    """Infer current mode and resolve mode policy into loop params."""

    def __init__(
        self,
        *,
        default_max_turns: int = 100,
        policies: dict[str, ModePolicy] | None = None,
    ) -> None:
        self._default_max_turns = default_max_turns
        self._policies = policies or {
            "planning": ModePolicy(
                allowed_tools={
                    "builtin:AskUserQuestion",
                    "builtin:ExitPlanMode",
                    "file_ops:Read",
                    "file_ops:Write",
                    "file_ops:Ls",
                    "file_ops:Grep",
                    "skill:SearchSkills",
                    "skill:GetSkillContent",
                },
                allowed_providers={"builtin", "file_ops", "skill"},
                pause_on_tools={"AskUserQuestion", "ExitPlanMode"},
                max_turns=default_max_turns,
                require_exit_tool=True,
            ),
            "executing": ModePolicy(
                pause_on_tools={"AskUserQuestion"},
                max_turns=default_max_turns,
            ),
        }

    def get_mode(
        self,
        history: HistoryStore,
        branch_tip: str | None = None,
    ) -> str:
        in_planning = False
        for entry in history.entries(branch_tip=branch_tip):
            kind = entry.get("kind")
            if kind == "planning_enter":
                in_planning = True
            elif kind == "planning_exit":
                in_planning = False
        return "planning" if in_planning else "executing"

    def get_policy(self, mode: str) -> ModePolicy:
        return self._policies[mode]

    def resolve_loop_params(self, policy: ModePolicy, tool_registry: Any) -> dict[str, Any]:
        tool_names = self._collect_tool_names(tool_registry)
        allowed_tools: set[str] | None
        if policy.allowed_tools is not None:
            allowed_tools = {
                name for name in tool_names if name in policy.allowed_tools
            }
        elif policy.allowed_providers is None:
            allowed_tools = set(tool_names)
        else:
            allowed_tools = {
                name
                for name in tool_names
                if self._provider_name(name) in policy.allowed_providers
            }
        if policy.disallowed_tools:
            allowed_tools.difference_update(policy.disallowed_tools)
        pause_on_tools = self._resolve_runtime_tool_names(
            policy.pause_on_tools,
            tool_registry,
        )
        return {
            "allowed_tools": (
                allowed_tools
                if (
                    policy.allowed_tools is not None
                    or policy.allowed_providers is not None
                    or policy.disallowed_tools
                )
                else None
            ),
            "pause_on_tools": pause_on_tools,
            "max_turns": policy.max_turns or self._default_max_turns,
            "prompt_layers": list(policy.prompt_layers),
            "require_exit_tool": policy.require_exit_tool,
        }

    def _collect_tool_names(self, tool_registry: Any) -> list[str]:
        for attr in ("list_runtime_names", "list_tool_names", "tool_names"):
            candidate = getattr(tool_registry, attr, None)
            if callable(candidate):
                values = candidate()
                return [str(value) for value in values]
        list_tools = getattr(tool_registry, "list_tools", None)
        if callable(list_tools):
            tools = list_tools()
            names: list[str] = []
            for item in tools:
                if isinstance(item, ToolSpec):
                    names.append(item.name)
                elif isinstance(item, dict) and "name" in item:
                    names.append(str(item["name"]))
                else:
                    names.append(str(getattr(item, "name", item)))
            return names
        tools_attr = getattr(tool_registry, "tools", None)
        if isinstance(tools_attr, dict):
            return [str(name) for name in tools_attr]
        return []

    @staticmethod
    def _resolve_runtime_tool_names(
        tool_names: set[str] | None,
        tool_registry: Any,
    ) -> set[str] | None:
        if tool_names is None:
            return None

        resolved_names = {str(name) for name in tool_names}
        if tool_registry is None:
            return resolved_names

        resolve_from_llm = getattr(tool_registry, "resolve_from_llm", None)
        if not callable(resolve_from_llm):
            return resolved_names

        runtime_names: set[str] = set()
        for tool_name in tool_names:
            resolved = resolve_from_llm(str(tool_name))
            runtime_names.add(str(resolved) if resolved is not None else str(tool_name))
        return runtime_names

    @staticmethod
    def _provider_name(tool_name: str) -> str:
        if ":" in tool_name:
            return tool_name.split(":", 1)[0]
        return "builtin"
