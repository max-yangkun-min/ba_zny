"""Dynamically load LangChain @tool functions per skill.

Outputs OpenAI-compatible tool schemas and provides execute_tool() for invocation.
"""

from __future__ import annotations

import importlib.util
import json
import logging
import math
import sys
import types
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass
class ToolDef:
    """OpenAI-compatible tool definition."""

    name: str
    description: str
    parameters: dict


def ensure_dirs_on_path(dirs: list[Path]) -> None:
    """Add directories to sys.path if not already present."""
    for d in dirs:
        d_str = str(d)
        if d_str not in sys.path:
            sys.path.insert(0, d_str)


def find_tools_py(search_dirs: list[Path], skill_dir_name: str) -> Path | None:
    """Find tools.py for a skill across search directories."""
    for base in search_dirs:
        candidate = base / skill_dir_name / "tools.py"
        if candidate.exists():
            return candidate
    return None


def load_langchain_tools(
    tools_py: Path, skill_dir_name: str, pkg_prefix: str = "_skill_pkg_"
) -> list[Any]:
    """Import tools.py and return LangChain tool objects."""
    pkg_dir = tools_py.parent
    pkg_name = f"{pkg_prefix}{skill_dir_name.replace('-', '_')}"

    if pkg_name not in sys.modules:
        pkg_mod = types.ModuleType(pkg_name)
        pkg_mod.__path__ = [str(pkg_dir)]
        pkg_mod.__package__ = pkg_name
        sys.modules[pkg_name] = pkg_mod

    pkg_dir_str = str(pkg_dir)
    if pkg_dir_str not in sys.path:
        sys.path.insert(0, pkg_dir_str)

    module_name = f"{pkg_name}.tools"
    spec = importlib.util.spec_from_file_location(module_name, tools_py)
    if spec is None or spec.loader is None:
        return []

    mod = importlib.util.module_from_spec(spec)
    mod.__package__ = pkg_name
    sys.modules[module_name] = mod

    try:
        spec.loader.exec_module(mod)
    except Exception as e:
        logging.getLogger(__name__).error("Failed to load %s: %s", tools_py, e)
        return []

    return [
        getattr(mod, name)
        for name in dir(mod)
        if all(
            hasattr(getattr(mod, name), a) for a in ("name", "invoke", "description")
        )
    ]


class ToolLoader:
    """Loads and caches LangChain tools from skill/tool directories."""

    def __init__(self, search_dirs: list[Path]) -> None:
        self._search_dirs = search_dirs
        self._lc_registry: dict[str, Any] = {}
        self._schema_cache: dict[str, list[ToolDef]] = {}
        ensure_dirs_on_path(search_dirs)

    def load_skill_tools(self, skill_dir_name: str) -> list[ToolDef]:
        """Load tools for a skill. Returns OpenAI-compatible ToolDef list. Cached."""
        if skill_dir_name in self._schema_cache:
            return self._schema_cache[skill_dir_name]

        tools_py = find_tools_py(self._search_dirs, skill_dir_name)
        if tools_py is None:
            self._schema_cache[skill_dir_name] = []
            return []

        lc_tools = load_langchain_tools(tools_py, skill_dir_name)
        defs = []
        for lc_tool in lc_tools:
            self._lc_registry[lc_tool.name] = lc_tool
            defs.append(
                ToolDef(
                    name=lc_tool.name,
                    description=lc_tool.description.strip()[:800],
                    parameters=_extract_schema(lc_tool),
                )
            )

        self._schema_cache[skill_dir_name] = defs
        return defs

    async def execute_tool(self, name: str, arguments: dict) -> str:
        """Execute a registered LangChain tool by name. Returns string result."""
        lc_tool = self._lc_registry.get(name)
        if lc_tool is None:
            return json.dumps({"error": f"Tool '{name}' not found"})
        try:
            result = await lc_tool.ainvoke(arguments)
            if isinstance(result, dict):
                return json.dumps(_sanitize(result), ensure_ascii=False, default=str)
            return str(
                _sanitize(result) if isinstance(result, (list, float)) else result
            )
        except Exception as e:
            return json.dumps({"error": str(e), "tool": name})


def _sanitize(obj: Any) -> Any:
    """Replace inf/nan with strings for JSON compliance."""
    if isinstance(obj, float) and (math.isinf(obj) or math.isnan(obj)):
        return str(obj)
    if isinstance(obj, dict):
        return {k: _sanitize(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize(v) for v in obj]
    return obj


def _extract_schema(lc_tool: Any) -> dict:
    """Extract JSON schema from a LangChain tool."""
    if hasattr(lc_tool, "tool_call_schema") and lc_tool.tool_call_schema:
        try:
            schema = lc_tool.tool_call_schema.model_json_schema()
            schema.pop("title", None)
            schema.pop("description", None)
            schema.pop("$defs", None)
            return schema
        except Exception:
            pass
    if hasattr(lc_tool, "args") and lc_tool.args:
        return {"type": "object", "properties": lc_tool.args}
    return {"type": "object", "properties": {}}
