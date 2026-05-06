from __future__ import annotations

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.orchestrator.chat import _build_mode_tool_registry
from blade_agent.host.sessions.modes import ToolFilter


class FakeRegistry:
    def __init__(self) -> None:
        self.exclude_tools: set[str] | None = None

    def list_runtime_names(self) -> list[str]:
        return ["skill:SearchSkills", "template:ExtraTool", "builtin:Read"]

    def list_tools(self) -> list[ToolSpec]:
        return []

    def subset(self, *, exclude_tools: set[str] | None = None) -> "FakeRegistry":
        self.exclude_tools = exclude_tools
        return self


def test_solution_path_hides_search_skills_and_extra_tools_are_empty() -> None:
    registry = FakeRegistry()

    result = _build_mode_tool_registry(
        registry,  # type: ignore[arg-type]
        ToolFilter(),
        frozenset(),
        expose_skill_search=False,
    )

    assert result is registry
    assert registry.exclude_tools is not None
    assert "skill:SearchSkills" in registry.exclude_tools
    assert "template:ExtraTool" not in registry.exclude_tools
