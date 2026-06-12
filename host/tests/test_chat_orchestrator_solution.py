from __future__ import annotations

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.orchestrator.chat import _build_mode_tool_registry
from blade_agent.host.sessions.modes import ToolFilter


class FakeRegistry:
    def __init__(self) -> None:
        self.exclude_tools: set[str] | None = None

    def list_runtime_names(self) -> list[str]:
        return ["skill:ReadSkill", "template:ExtraTool", "builtin:Read"]

    def list_tools(self, *, include_providers=None) -> list[ToolSpec]:
        return []

    def subset(self, *, exclude_tools: set[str] | None = None) -> "FakeRegistry":
        self.exclude_tools = exclude_tools
        return self


def test_solution_skill_tools_disabled_hides_skill_tools() -> None:
    registry = FakeRegistry()

    result = _build_mode_tool_registry(
        registry,  # type: ignore[arg-type]
        ToolFilter(),
        skill_tools_enabled=False,
    )

    assert result is not None
    assert registry.exclude_tools is not None
    assert "skill:ReadSkill" in registry.exclude_tools
