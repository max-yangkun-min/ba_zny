"""Adapter for LangChain ``@tool`` functions stored in a skill directory."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.execution import SkillRunner
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

from ..skills.loader import ToolLoader
from ._util import activation_scope


class LangChainToolAdapter:
    """Load tool schemas locally and execute via ``SkillRunner`` isolation."""

    def __init__(self, skill_dir: Path, skill_runner: SkillRunner) -> None:
        self._skill_dir = skill_dir
        self._skill_runner = skill_runner
        self._loader = ToolLoader([skill_dir.parent])

    @property
    def skill_dir(self) -> Path:
        return self._skill_dir

    def list_tools(self) -> list[ToolSpec]:
        tool_defs = self._loader.load_skill_tools(self._skill_dir.name)
        return [
            ToolSpec(
                name=tool_def.name,
                display_name=tool_def.display_name or tool_def.name,
                description=tool_def.description,
                parameters=tool_def.parameters,
            )
            for tool_def in tool_defs
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
        injections: dict[str, Any] | None = None,
        env: Mapping[str, str] | None = None,
    ) -> ToolResult:
        final_injections = {"session_dir": str(Path(context.cwd))}
        if injections:
            final_injections.update(injections)
        with activation_scope(self._skill_runner, context.session_id):
            return await self._skill_runner.run_skill_tool(
                self._skill_dir,
                tool_name,
                arguments,
                injections=final_injections,
                env=env,
            )
