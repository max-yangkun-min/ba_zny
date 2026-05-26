#!/usr/bin/env python3
"""Standalone LangChain tool runner for host subprocess execution."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import importlib.util
import json
import math
import os
import re
import sys
import traceback
import types
from pathlib import Path
from typing import Any


def _clear_conflicting_modules(pkg_dir: Path) -> None:
    """Remove cached sub-packages that may conflict across skills."""
    conflict_names: set[str] = set()
    for init_py in pkg_dir.rglob("__init__.py"):
        pkg_name = init_py.parent.name
        if pkg_name and init_py.parent != pkg_dir:
            conflict_names.add(pkg_name)

    for name in conflict_names:
        to_remove = [key for key in sys.modules if key == name or key.startswith(f"{name}.")]
        for key in to_remove:
            del sys.modules[key]


def _ensure_dirs_on_path(dirs: list[Path]) -> None:
    directory_strs = [str(directory) for directory in dirs]
    remaining = [entry for entry in sys.path if entry not in directory_strs]
    sys.path[:] = [*directory_strs, *remaining]


def _clear_common_modules() -> None:
    for module_name in [key for key in sys.modules if key.startswith("_common")]:
        del sys.modules[module_name]


def _skill_import_dirs(skill_dir: Path) -> list[Path]:
    dirs = [skill_dir.parent, skill_dir]
    scripts_dir = skill_dir / "scripts"
    if scripts_dir.exists() and scripts_dir.is_dir():
        dirs.append(scripts_dir)
    return dirs


@contextlib.contextmanager
def _skill_import_scope(skill_dir: Path):
    original_path = list(sys.path)
    _clear_common_modules()
    try:
        _ensure_dirs_on_path(_skill_import_dirs(skill_dir))
        yield
    finally:
        sys.path[:] = original_path
        _clear_common_modules()


def _module_slug(value: str) -> str:
    slug = re.sub(r"\W+", "_", value, flags=re.UNICODE).strip("_")
    return slug or "skill"


def _skill_dir_from_tools_entry(tools_entry: Path) -> Path:
    if tools_entry.name == "__init__.py" and tools_entry.parent.name == "tools":
        return tools_entry.parent.parent
    return tools_entry.parent


def _load_langchain_tools(
    tools_py: Path,
    skill_dir_name: str,
    pkg_prefix: str = "_skill_pkg_",
) -> list[Any]:
    """Import a skill tool entry and return LangChain tool objects."""
    skill_dir = _skill_dir_from_tools_entry(tools_py)
    pkg_hash = hashlib.sha1(str(skill_dir.resolve()).encode("utf-8")).hexdigest()[:12]
    pkg_name = f"{pkg_prefix}{_module_slug(skill_dir_name)}_{pkg_hash}"

    _clear_conflicting_modules(skill_dir)

    if pkg_name not in sys.modules:
        pkg_mod = types.ModuleType(pkg_name)
        pkg_mod.__path__ = [str(skill_dir)]
        pkg_mod.__package__ = pkg_name
        sys.modules[pkg_name] = pkg_mod

    _ensure_dirs_on_path(_skill_import_dirs(skill_dir))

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
        raise ImportError(f"Failed to load {tools_py}: {exc}") from exc

    return [
        getattr(mod, name)
        for name in dir(mod)
        if all(hasattr(getattr(mod, name), attr) for attr in ("name", "invoke", "description"))
    ]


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
    """Replace inf/nan with null-compatible values for JSON serialization."""
    if isinstance(obj, float) and (math.isinf(obj) or math.isnan(obj)):
        return None
    if isinstance(obj, dict):
        return {key: _sanitize(value) for key, value in obj.items()}
    if isinstance(obj, list):
        return [_sanitize(value) for value in obj]
    return obj


def _serialize_result(result: Any) -> Any:
    if isinstance(result, (dict, list, float)):
        return _sanitize(result)
    return str(result)


def _load_request(path_arg: str) -> dict[str, Any]:
    request_path = Path(path_arg).resolve()
    raw = request_path.read_text(encoding="utf-8")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("Request JSON must be an object")
    return data


def _result_path(path_arg: str) -> Path:
    return Path(f"{Path(path_arg).resolve()}.result.json")


def _write_result(path_arg: str, payload: dict[str, Any]) -> None:
    _result_path(path_arg).write_text(
        json.dumps(payload, ensure_ascii=False, default=str),
        encoding="utf-8",
    )


def _report_result_write_failure(
    path_arg: str,
    payload: dict[str, Any],
    write_error: BaseException,
) -> None:
    original_error = payload.get("error", "unknown error")
    original_traceback = payload.get("traceback", "")
    message = [
        f"[langchain_runner] failed to write result file: {_result_path(path_arg)}",
        f"[langchain_runner] original error: {original_error}",
    ]
    if original_traceback:
        message.extend([
            "[langchain_runner] original traceback:",
            str(original_traceback),
        ])
    message.extend([
        "[langchain_runner] secondary write failure traceback:",
        traceback.format_exc(),
        f"[langchain_runner] write exception: {write_error}",
    ])
    print("\n".join(message), file=sys.stderr, flush=True)


def _find_tool(tools: list[Any], tool_name: str) -> Any:
    for tool in tools:
        if getattr(tool, "name", None) == tool_name:
            return tool
    raise ValueError(f"Tool '{tool_name}' not found")


async def _invoke_tool(tool: Any, arguments: dict[str, Any], injections: dict[str, Any]) -> Any:
    injected = _injected_field_names(tool)
    final_args = {key: value for key, value in arguments.items() if key not in injected}
    for field_name in injected:
        if field_name in injections:
            final_args[field_name] = injections[field_name]

    if hasattr(tool, "ainvoke"):
        return await tool.ainvoke(final_args)
    return tool.invoke(final_args)


async def _run(request: dict[str, Any]) -> dict[str, Any]:
    action = request.get("action", "invoke")
    tool_path_raw = request.get("tool_path")
    tool_name = request.get("tool_name")
    arguments = request.get("arguments", {})
    injections = request.get("injections", {})

    if not isinstance(tool_path_raw, str) or not tool_path_raw:
        raise ValueError("Request field 'tool_path' must be a non-empty string")
    tool_path = Path(tool_path_raw).resolve()
    if not tool_path.exists():
        raise FileNotFoundError(f"Tool file not found: {tool_path}")
    if tool_path.name != "tools.py" and not (
        tool_path.name == "__init__.py" and tool_path.parent.name == "tools"
    ):
        raise ValueError(f"Tool path must point to tools.py or tools/__init__.py: {tool_path}")

    skill_dir = _skill_dir_from_tools_entry(tool_path)
    skill_dir_name = skill_dir.name
    with _skill_import_scope(skill_dir):
        tools = _load_langchain_tools(tool_path, skill_dir_name)
        if action == "describe":
            tool_defs: list[dict[str, Any]] = []
            for tool in tools:
                metadata = getattr(tool, "metadata", None) or {}
                display_name = metadata.get("display_name", "")
                args_schema = getattr(tool, "tool_call_schema", None)
                if args_schema is not None:
                    try:
                        schema = args_schema.model_json_schema()
                        schema.pop("title", None)
                        schema.pop("description", None)
                        schema.pop("$defs", None)
                    except Exception:
                        schema = {"type": "object", "properties": getattr(tool, "args", {})}
                else:
                    schema = {"type": "object", "properties": getattr(tool, "args", {})}
                tool_defs.append(
                    {
                        "name": getattr(tool, "name", ""),
                        "description": getattr(tool, "description", ""),
                        "args_schema": schema,
                        "display_name": display_name,
                    }
                )
            return {"status": "ok", "tools": tool_defs}

        if not isinstance(tool_name, str) or not tool_name:
            raise ValueError("Request field 'tool_name' must be a non-empty string")
        if not isinstance(arguments, dict):
            raise ValueError("Request field 'arguments' must be an object")
        if not isinstance(injections, dict):
            raise ValueError("Request field 'injections' must be an object")

        tool = _find_tool(tools, tool_name)
        result = await _invoke_tool(tool, arguments, injections)
        return {"status": "ok", "result": _serialize_result(result)}


def main() -> None:
    if len(sys.argv) != 2:
        error = {
            "status": "error",
            "error": "Usage: langchain_runner.py <request.json>",
            "traceback": "",
        }
        try:
            _write_result("runner-invalid-usage", error)
        except BaseException as write_error:
            _report_result_write_failure("runner-invalid-usage", error, write_error)
        os._exit(1)

    exit_code = 0
    try:
        request = _load_request(sys.argv[1])
        response = asyncio.run(_run(request))
        _write_result(sys.argv[1], response)
    except BaseException as exc:
        exit_code = 1
        error = {
            "status": "error",
            "error": str(exc),
            "traceback": traceback.format_exc(),
        }
        try:
            _write_result(sys.argv[1], error)
        except BaseException as write_error:
            _report_result_write_failure(sys.argv[1], error, write_error)
    finally:
        # 强制终止进程，避免 skill 内部启动的后台线程（如 HTTP server）阻止退出
        os._exit(exit_code)


if __name__ == "__main__":
    main()
