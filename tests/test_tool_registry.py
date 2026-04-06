from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.tool_host import ToolConflictError, ToolRegistry


@dataclass
class RecordingProvider:
    name: str
    specs: list[ToolSpec]
    calls: list[tuple[str, dict[str, Any]]] | None = None

    def list_tools(self) -> list[ToolSpec]:
        return list(self.specs)

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        del context
        if self.calls is not None:
            self.calls.append((tool_name, arguments))
        return ToolResult(output=f"{self.name}:{tool_name}")


def _tool(name: str) -> ToolSpec:
    return ToolSpec(name=name, display_name=f"中文{name}", description=f"desc:{name}", parameters={})


@pytest.mark.asyncio
async def test_tool_registry_namespaces_and_dispatch() -> None:
    registry = ToolRegistry()
    builtin = RecordingProvider("bash", [_tool("Bash"), _tool("BgBash")], calls=[])
    external = RecordingProvider("mcp:github", [_tool("search_issues")], calls=[])
    registry.register(builtin)
    registry.register(external)

    assert registry.list_runtime_names() == [
        "bash:Bash",
        "bash:BgBash",
        "mcp:github:search_issues",
    ]
    assert [item["function"]["name"] for item in registry.to_llm_schema()] == [
        "Bash",
        "BgBash",
        "mcp:github:search_issues",
    ]
    assert registry.resolve_from_llm("Bash") == "bash:Bash"
    assert registry.resolve_from_llm("mcp:github:search_issues") == "mcp:github:search_issues"

    context = ToolCallContext(session_id="s1", loop_name="root", cwd=".")
    result = await registry.call_tool(
        "bash:Bash",
        {"command": "pwd", "description": "print working directory"},
        context=context,
    )

    assert result.output == "bash:Bash"
    assert builtin.calls == [("Bash", {"command": "pwd", "description": "print working directory"})]


def test_tool_registry_detects_runtime_and_llm_conflicts() -> None:
    registry = ToolRegistry()
    registry.register(RecordingProvider("bash", [_tool("Bash")]))

    with pytest.raises(ToolConflictError, match="LLM tool name conflict"):
        registry.register(RecordingProvider("skill", [_tool("Bash")]))

    with pytest.raises(ToolConflictError, match="already registered"):
        registry.register(RecordingProvider("bash", [_tool("Other")]))


def test_tool_registry_unregister_and_subset() -> None:
    registry = ToolRegistry()
    registry.register(RecordingProvider("bash", [_tool("Bash")]))
    registry.register(RecordingProvider("skill", [_tool("SearchSkills")]))
    registry.register(RecordingProvider("fork", [_tool("Agent")]))

    subset = registry.subset(include_providers={"bash", "skill"}, exclude_tools={"bash:Bash"})

    assert subset.list_runtime_names() == ["skill:SearchSkills"]

    registry.unregister("skill")
    assert registry.list_runtime_names() == ["bash:Bash", "fork:Agent"]
