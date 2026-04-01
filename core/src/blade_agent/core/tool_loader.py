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
    display_name: str = ""  # 用户可见的中文名称（来自 metadata["display_name"]）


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


def _clear_conflicting_modules(pkg_dir: Path) -> None:
    """Remove sub-package names from sys.modules to avoid cross-skill conflicts.

    Skills often bundle common sub-packages (``scripts/``, ``_common/``) that
    share names across skills.  Python caches the first package imported;
    subsequent skills would then fail.  We scan the *entire* skill directory
    tree for ``__init__.py`` markers and clear all matching top-level names
    from ``sys.modules`` so each skill gets a fresh import.
    """
    conflict_names: set[str] = set()
    for init_py in pkg_dir.rglob("__init__.py"):
        pkg_name = init_py.parent.name
        if pkg_name and init_py.parent != pkg_dir:
            conflict_names.add(pkg_name)
    # Remove matching entries from sys.modules
    for name in conflict_names:
        to_remove = [k for k in sys.modules if k == name or k.startswith(f"{name}.")]
        for k in to_remove:
            del sys.modules[k]


def load_langchain_tools(
    tools_py: Path, skill_dir_name: str, pkg_prefix: str = "_skill_pkg_"
) -> list[Any]:
    """Import tools.py and return LangChain tool objects."""
    pkg_dir = tools_py.parent
    pkg_name = f"{pkg_prefix}{skill_dir_name.replace('-', '_')}"

    # Clear sub-packages (e.g. ``scripts``) cached from previously loaded
    # skills so this skill's own ``scripts/`` is imported fresh.
    _clear_conflicting_modules(pkg_dir)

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
        raise ImportError(f"Failed to load {tools_py}: {e}") from e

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
            metadata = getattr(lc_tool, "metadata", None) or {}
            display_name = metadata.get("display_name", "")
            defs.append(
                ToolDef(
                    name=lc_tool.name,
                    description=lc_tool.description.strip()[:800],
                    parameters=_extract_schema(lc_tool),
                    display_name=display_name,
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

    async def execute_tool_with_injection(
        self, name: str, arguments: dict, *, session_dir: str | Path
    ) -> str:
        """Execute a tool, auto-injecting session_dir for InjectedToolArg fields."""
        lc_tool = self._lc_registry.get(name)
        if lc_tool is None:
            return json.dumps({"error": f"Tool '{name}' not found"})

        injected = _injected_field_names(lc_tool)
        final_args = {k: v for k, v in arguments.items() if k not in injected}
        if "session_dir" in injected:
            final_args["session_dir"] = str(session_dir)

        try:
            result = await lc_tool.ainvoke(final_args)
            if isinstance(result, dict):
                return json.dumps(_sanitize(result), ensure_ascii=False, default=str)
            return str(
                _sanitize(result) if isinstance(result, (list, float)) else result
            )
        except Exception as e:
            return json.dumps({"error": str(e), "tool": name})


def _injected_field_names(lc_tool: Any) -> set[str]:
    """Find InjectedToolArg fields in a LangChain tool's args_schema."""
    args_schema = getattr(lc_tool, "args_schema", None)
    model_fields = getattr(args_schema, "model_fields", None)
    if not isinstance(model_fields, dict):
        return set()

    try:
        from langchain_core.tools import InjectedToolArg
    except ImportError:
        return set()

    injected: set[str] = set()
    for field_name, field in model_fields.items():
        for item in getattr(field, "metadata", ()):
            if (
                item is InjectedToolArg
                or isinstance(item, InjectedToolArg)
                or (isinstance(item, type) and issubclass(item, InjectedToolArg))
            ):
                injected.add(field_name)
                break
    return injected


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
    """Extract JSON schema from a LangChain tool, excluding InjectedToolArg fields."""
    schema: dict | None = None
    if hasattr(lc_tool, "tool_call_schema") and lc_tool.tool_call_schema:
        try:
            s = lc_tool.tool_call_schema.model_json_schema()
            s.pop("title", None)
            s.pop("description", None)
            s.pop("$defs", None)
            schema = s
        except Exception:
            pass
    if schema is None:
        if hasattr(lc_tool, "args") and lc_tool.args:
            schema = {"type": "object", "properties": lc_tool.args}
        else:
            schema = {"type": "object", "properties": {}}

    # Remove InjectedToolArg fields from schema
    injected = _injected_field_names(lc_tool)
    if injected:
        props = dict(schema.get("properties", {}))
        for name in injected:
            props.pop(name, None)
        schema["properties"] = props
        required = schema.get("required")
        if isinstance(required, list):
            filtered = [r for r in required if r not in injected]
            if filtered:
                schema["required"] = filtered
            else:
                schema.pop("required", None)

    return schema
