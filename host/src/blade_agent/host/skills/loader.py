"""Dynamic loading for LangChain skill tools."""

from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import json
import logging
import math
import re
import sys
import types
from dataclasses import dataclass
from pathlib import Path
from typing import Any


logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class ToolDef:
    name: str
    description: str
    parameters: dict[str, Any]
    display_name: str = ""


def ensure_dirs_on_path(directories: list[Path]) -> None:
    directory_strs = [str(directory) for directory in directories]
    remaining = [entry for entry in sys.path if entry not in directory_strs]
    sys.path[:] = [*directory_strs, *remaining]


def _clear_common_modules() -> None:
    for module_name in [key for key in sys.modules if key.startswith("_common")]:
        del sys.modules[module_name]


def _skill_import_dirs(pkg_dir: Path) -> list[Path]:
    dirs = [pkg_dir.parent, pkg_dir]
    scripts_dir = pkg_dir / "scripts"
    if scripts_dir.exists() and scripts_dir.is_dir():
        dirs.append(scripts_dir)
    return dirs


@contextlib.contextmanager
def skill_import_scope(skill_dir: Path):
    original_path = list(sys.path)
    _clear_common_modules()
    try:
        ensure_dirs_on_path(_skill_import_dirs(skill_dir))
        yield
    finally:
        sys.path[:] = original_path
        _clear_common_modules()


def find_tools_py(search_dirs: list[Path], skill_dir_name: str) -> Path | None:
    for base in search_dirs:
        candidate = base / skill_dir_name / "tools.py"
        if candidate.exists():
            return candidate
        package_candidate = base / skill_dir_name / "tools" / "__init__.py"
        if package_candidate.exists():
            return package_candidate
    return None


def _skill_dir_from_tools_entry(tools_entry: Path) -> Path:
    if tools_entry.name == "__init__.py" and tools_entry.parent.name == "tools":
        return tools_entry.parent.parent
    return tools_entry.parent


def _clear_conflicting_modules(pkg_dir: Path) -> None:
    conflict_names: set[str] = set()
    for init_py in pkg_dir.rglob("__init__.py"):
        pkg_name = init_py.parent.name
        if pkg_name and init_py.parent != pkg_dir:
            conflict_names.add(pkg_name)
    for name in conflict_names:
        for module_name in [key for key in sys.modules if key == name or key.startswith(f"{name}.")]:
            del sys.modules[module_name]


def _module_slug(value: str) -> str:
    slug = re.sub(r"\W+", "_", value, flags=re.UNICODE).strip("_")
    return slug or "skill"


def load_langchain_tools(
    tools_py: Path,
    skill_dir_name: str,
    pkg_prefix: str = "_skill_pkg_",
) -> list[Any]:
    skill_dir = _skill_dir_from_tools_entry(tools_py)
    pkg_hash = hashlib.sha1(str(skill_dir.resolve()).encode("utf-8")).hexdigest()[:12]
    pkg_name = f"{pkg_prefix}{_module_slug(skill_dir_name)}_{pkg_hash}"

    with skill_import_scope(skill_dir):
        _clear_conflicting_modules(skill_dir)

        if pkg_name not in sys.modules:
            pkg_mod = types.ModuleType(pkg_name)
            pkg_mod.__path__ = [str(skill_dir)]
            pkg_mod.__package__ = pkg_name
            sys.modules[pkg_name] = pkg_mod

        module_name = f"{pkg_name}.tools"
        spec_kwargs: dict[str, Any] = {}
        if tools_py.name == "__init__.py":
            spec_kwargs["submodule_search_locations"] = [str(tools_py.parent)]
        spec = importlib.util.spec_from_file_location(module_name, tools_py, **spec_kwargs)
        if spec is None or spec.loader is None:
            raise ImportError(f"Failed to create import spec for {tools_py}")

        mod = importlib.util.module_from_spec(spec)
        mod.__package__ = module_name if tools_py.name == "__init__.py" else pkg_name
        sys.modules[module_name] = mod
        try:
            spec.loader.exec_module(mod)
        except Exception as exc:
            logger.error("Failed to load %s: %s", tools_py, exc)
            raise ImportError(f"Failed to load {tools_py}: {exc}") from exc

        return [
            getattr(mod, name)
            for name in dir(mod)
            if all(
                hasattr(getattr(mod, name), attr)
                for attr in ("name", "invoke", "description")
            )
        ]


def _injected_field_names(lc_tool: Any) -> set[str]:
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
    if isinstance(obj, float) and (math.isinf(obj) or math.isnan(obj)):
        return str(obj)
    if isinstance(obj, dict):
        return {key: _sanitize(value) for key, value in obj.items()}
    if isinstance(obj, list):
        return [_sanitize(value) for value in obj]
    return obj


def _extract_schema(lc_tool: Any) -> dict[str, Any]:
    schema: dict[str, Any] | None = None
    if hasattr(lc_tool, "tool_call_schema") and lc_tool.tool_call_schema:
        try:
            schema = lc_tool.tool_call_schema.model_json_schema()
            schema.pop("title", None)
            schema.pop("description", None)
            schema.pop("$defs", None)
        except Exception:
            schema = None
    if schema is None:
        if hasattr(lc_tool, "args") and lc_tool.args:
            schema = {"type": "object", "properties": lc_tool.args}
        else:
            schema = {"type": "object", "properties": {}}

    injected = _injected_field_names(lc_tool)
    if injected:
        properties = dict(schema.get("properties", {}))
        for name in injected:
            properties.pop(name, None)
        schema["properties"] = properties
        required = schema.get("required")
        if isinstance(required, list):
            filtered = [name for name in required if name not in injected]
            if filtered:
                schema["required"] = filtered
            else:
                schema.pop("required", None)
    return schema


def langchain_tool_parameters_schema(lc_tool: Any) -> dict[str, Any]:
    """从 LangChain 工具对象提取 JSON Schema，供 ToolSpec、MCP 等复用。"""
    return _extract_schema(lc_tool)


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
            self._tool_skill_dirs[lc_tool.name] = _skill_dir_from_tools_entry(tools_py)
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

    async def execute_tool(self, name: str, arguments: dict[str, Any]) -> str:
        lc_tool = self._lc_registry.get(name)
        if lc_tool is None:
            return json.dumps({"error": f"Tool '{name}' not found"}, ensure_ascii=False)
        try:
            skill_dir = self._tool_skill_dirs.get(name)
            scope = (
                skill_import_scope(skill_dir)
                if skill_dir is not None
                else contextlib.nullcontext()
            )
            with scope:
                result = await lc_tool.ainvoke(arguments)
            if isinstance(result, dict):
                return json.dumps(_sanitize(result), ensure_ascii=False, default=str)
            return str(_sanitize(result) if isinstance(result, (list, float)) else result)
        except Exception as exc:
            return json.dumps(
                {"error": str(exc), "tool": name},
                ensure_ascii=False,
            )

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

        injected = _injected_field_names(lc_tool)
        final_args = {key: value for key, value in arguments.items() if key not in injected}
        if "session_dir" in injected:
            final_args["session_dir"] = str(session_dir)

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
