"""Tool registry setup helpers for chat orchestration."""

from __future__ import annotations

from ..sessions.modes import ToolFilter
from ..tool_host import MutableLoopToolRegistry, ToolRegistry


def build_mode_tool_registry(
    registry: ToolRegistry,
    tool_filter: ToolFilter,
    *,
    skill_tools_enabled: bool = True,
    expose_skill_search: bool | None = None,
    disable_tools: tuple[str, ...] | list[str] | None = None,
) -> MutableLoopToolRegistry:
    include_names = tool_filter.include_names
    exclude_names = set(tool_filter.exclude_names)
    if not skill_tools_enabled:
        exclude_names.update(
            runtime_name
            for runtime_name in registry.list_runtime_names()
            if is_skill_tool_runtime(runtime_name)
        )
    elif expose_skill_search is False:
        exclude_names.add("skill:SearchSkills")
    for item in disable_tools or ():
        text = str(item).strip()
        if not text:
            continue
        exclude_names.add(text)
        if ":" not in text:
            exclude_names.add(f"builtin:{text}")
    if include_names is None:
        if not exclude_names:
            return MutableLoopToolRegistry(registry)
        return MutableLoopToolRegistry(registry.subset(exclude_tools=exclude_names))

    allowed = set(include_names)
    exclude = set(registry.list_runtime_names()) - allowed
    exclude.update(exclude_names)
    return MutableLoopToolRegistry(registry.subset(exclude_tools=exclude or None))


def is_skill_tool_runtime(runtime_name: str) -> bool:
    return runtime_name.startswith("skill:") or runtime_name.startswith("skill_dynamic:")
