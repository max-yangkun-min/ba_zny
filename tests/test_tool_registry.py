from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.tool_host import (DynamicToolEntry, MutableLoopToolRegistry,
                                        ToolConflictError, ToolRegistry)


@dataclass
class RecordingProvider:
    name: str
    specs: list[ToolSpec]
    calls: list[tuple[str, dict[str, Any]]] | None = None

    def list_tools(self, *, include_providers=None) -> list[ToolSpec]:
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
        "mcp__github_search_issues",
    ]
    assert registry.resolve_from_llm("Bash") == "bash:Bash"
    assert registry.resolve_from_llm("mcp__github_search_issues") == "mcp:github:search_issues"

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


@pytest.mark.asyncio
async def test_mutable_loop_tool_registry_loads_dynamic_tools_without_polluting_subset() -> None:
    base = ToolRegistry()
    base.register(RecordingProvider("bash", [_tool("Bash")], calls=[]))
    dynamic_provider = RecordingProvider("skill_dynamic:demo", [_tool("demo_tool")], calls=[])
    loop_registry = MutableLoopToolRegistry(base)
    loop_registry.load_dynamic_tools(
        [
            DynamicToolEntry(
                runtime_name="skill_dynamic:demo:demo_tool",
                llm_name="demo_tool",
                spec=_tool("demo_tool"),
                provider=dynamic_provider,
                local_name="demo_tool",
                origin={"skill_id": "demo", "tool_name": "demo_tool"},
            )
        ]
    )

    assert loop_registry.resolve_from_llm("demo_tool") == "skill_dynamic:demo:demo_tool"
    assert loop_registry.list_runtime_names() == ["bash:Bash", "skill_dynamic:demo:demo_tool"]
    assert [item["function"]["name"] for item in loop_registry.to_llm_schema()] == [
        "Bash",
        "demo_tool",
    ]

    result = await loop_registry.call_tool(
        "skill_dynamic:demo:demo_tool",
        {"city": "shanghai"},
        context=ToolCallContext(session_id="s1", loop_name="root", cwd="."),
    )

    assert result.output == "skill_dynamic:demo:demo_tool"
    assert dynamic_provider.calls == [("demo_tool", {"city": "shanghai"})]
    assert loop_registry.subset().list_runtime_names() == ["bash:Bash"]


def test_mutable_loop_tool_registry_rejects_llm_name_conflicts() -> None:
    base = ToolRegistry()
    base.register(RecordingProvider("bash", [_tool("Bash")]))
    loop_registry = MutableLoopToolRegistry(base)

    with pytest.raises(ToolConflictError, match="LLM tool name conflict"):
        loop_registry.load_dynamic_tools(
            [
                DynamicToolEntry(
                    runtime_name="skill_dynamic:demo:Bash",
                    llm_name="Bash",
                    spec=_tool("Bash"),
                    provider=RecordingProvider("skill_dynamic:demo", [_tool("Bash")]),
                    local_name="Bash",
                )
            ]
        )
