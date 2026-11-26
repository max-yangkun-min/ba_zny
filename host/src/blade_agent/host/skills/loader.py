"""Dynamic loading for LangChain skill tools."""

from __future__ import annotations

import contextlib
import json
import logging
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..execution.langchain_runner import (
    bind_tool_injections,
    load_skill_tool_module,
    skill_dir_from_tools_entry,
    skill_import_scope,
    tool_parameters_schema,
)


logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class ToolDef:
    name: str
    description: str
    parameters: dict[str, Any]
    display_name: str = ""


def find_tools_py(search_dirs: list[Path], skill_dir_name: str) -> Path | None:
    for base in search_dirs:
        candidate = base / skill_dir_name / "tools.py"
        if candidate.exists():
            return candidate
        package_candidate = base / skill_dir_name / "tools" / "__init__.py"
        if package_candidate.exists():
            return package_candidate
    return None


def load_langchain_tools(
    tools_py: Path,
    skill_dir_name: str,
    pkg_prefix: str = "_skill_pkg_",
) -> list[Any]:
    with skill_import_scope(skill_dir_from_tools_entry(tools_py)):
        try:
            return load_skill_tool_module(tools_py, skill_dir_name, pkg_prefix)
        except ImportError as exc:
            logger.error("%s", exc)
            raise


def _sanitize(obj: Any) -> Any:
    if isinstance(obj, float) and (math.isinf(obj) or math.isnan(obj)):
        return str(obj)
    if isinstance(obj, dict):
        return {key: _sanitize(value) for key, value in obj.items()}
    if isinstance(obj, list):
        return [_sanitize(value) for value in obj]
    return obj


def langchain_tool_parameters_schema(lc_tool: Any) -> dict[str, Any]:
    """从 LangChain 工具对象提取 JSON Schema，供 ToolSpec、MCP 等复用。"""
    return tool_parameters_schema(lc_tool)


class ToolLoader:
    """Load and cache LangChain tools from skill directories."""

    def __init__(self, search_dirs: list[Path]) -> None:
        self._search_dirs = search_dirs
        self._lc_registry: dict[str, Any] = {}
        self._tool_skill_dirs: dict[str, Path] = {}
        self._schema_cache: dict[str, list[ToolDef]] = {}

    def load_skill_tools(self, skill_dir_name: str) -> list[ToolDef]:
        if skill_dir_name in self._schema_cache:
            return self._schema_cache[skill_dir_name]

        tools_py = find_tools_py(self._search_dirs, skill_dir_name)
        if tools_py is None:
            self._schema_cache[skill_dir_name] = []
            return []

        defs: list[ToolDef] = []
        for lc_tool in load_langchain_tools(tools_py, skill_dir_name):
            self._lc_registry[lc_tool.name] = lc_tool
            self._tool_skill_dirs[lc_tool.name] = skill_dir_from_tools_entry(tools_py)
            metadata = getattr(lc_tool, "metadata", None) or {}
            defs.append(
                ToolDef(
                    name=lc_tool.name,
                    description=(lc_tool.description or "").strip()[:800],
                    parameters=langchain_tool_parameters_schema(lc_tool),
                    display_name=metadata.get("display_name", ""),
                )
            )
        self._schema_cache[skill_dir_name] = defs
        return defs

    async def execute_tool_with_injection(
        self,
        name: str,
        arguments: dict[str, Any],
        *,
        session_dir: str | Path,
    ) -> str:
        lc_tool = self._lc_registry.get(name)
        if lc_tool is None:
            return json.dumps({"error": f"Tool '{name}' not found"}, ensure_ascii=False)

        final_args = bind_tool_injections(lc_tool, arguments, {"session_dir": str(session_dir)})

        try:
            skill_dir = self._tool_skill_dirs.get(name)
            scope = (
                skill_import_scope(skill_dir)
                if skill_dir is not None
                else contextlib.nullcontext()
            )
            with scope:
                result = await lc_tool.ainvoke(final_args)
            if isinstance(result, dict):
                return json.dumps(_sanitize(result), ensure_ascii=False, default=str)
            return str(_sanitize(result) if isinstance(result, (list, float)) else result)
        except Exception as exc:
            return json.dumps(
                {"error": str(exc), "tool": name},
                ensure_ascii=False,
            )
