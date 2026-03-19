#!/usr/bin/env python3
from __future__ import annotations

import argparse
import contextlib
import importlib.util
import io
import json
import math
import sys
import traceback
import types
from pathlib import Path
from typing import Any

from langchain_core.tools import InjectedToolArg


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    skill_path = Path(args.skill_path).resolve()

    if args.list:
        print_json(list_tools(skill_path))
        return 0

    if args.detail is not None:
        print_json(get_tool_detail(skill_path, args.detail))
        return 0

    if args.run is not None:
        if not args.session_dir:
            parser.error("--run 需要 --session-dir")
        try:
            raw_args = json.loads(args.args or "{}")
        except json.JSONDecodeError as exc:
            print_json(
                {
                    "success": False,
                    "error": f"--args 不是合法 JSON: {exc.msg}",
                }
            )
            return 0

        if not isinstance(raw_args, dict):
            print_json(
                {
                    "success": False,
                    "error": "--args 必须是 JSON object",
                }
            )
            return 0

        print_json(run_tool(skill_path, args.run, Path(args.session_dir), raw_args))
        return 0

    parser.error("必须指定 --list、--detail 或 --run 之一")
    return 2


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Inspect and execute LangChain skill tools"
    )
    parser.add_argument("skill_path", help="技能目录路径")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--list", action="store_true", help="列出工具")
    group.add_argument("--detail", metavar="TOOL_NAME", help="查看工具详情")
    group.add_argument("--run", metavar="TOOL_NAME", help="执行工具")
    parser.add_argument("--session-dir", help="运行工具时注入的 session_dir")
    parser.add_argument("--args", default="{}", help="运行工具时的 JSON 参数")
    return parser


def print_json(payload: Any) -> None:
    """输出 JSON 到 stdout。使用 _REAL_STDOUT 确保不受 suppress_stdout 影响。"""
    _REAL_STDOUT.write(json.dumps(sanitize_json(payload), ensure_ascii=False) + "\n")
    _REAL_STDOUT.flush()


# 保留原始 stdout 引用，供 print_json 使用
_REAL_STDOUT = sys.stdout


def list_tools(skill_path: Path) -> list[dict[str, Any]]:
    tools = discover_tools(skill_path)
    return [
        {
            "name": tool.name,
            "description": getattr(tool, "description", "") or "",
        }
        for tool in tools.values()
    ]


def get_tool_detail(skill_path: Path, tool_name: str) -> dict[str, Any]:
    tools = discover_tools(skill_path)
    tool = tools.get(tool_name)
    if tool is None:
        return {
            "error": f"未找到工具: {tool_name}",
            "available_tools": sorted(tools),
        }

    return {
        "name": tool.name,
        "description": getattr(tool, "description", "") or "",
        "args_schema": extract_tool_schema(tool),
    }


def run_tool(
    skill_path: Path,
    tool_name: str,
    session_dir: Path,
    user_args: dict[str, Any],
) -> dict[str, Any]:
    if not skill_path.joinpath("tools.py").exists():
        return {
            "success": False,
            "error": f"未找到 tools.py: {skill_path / 'tools.py'}",
        }

    tools = discover_tools(skill_path)
    tool = tools.get(tool_name)
    if tool is None:
        return {
            "success": False,
            "error": f"未找到工具: {tool_name}",
            "available_tools": sorted(tools),
        }

    injected = injected_field_names(tool)
    payload = {k: v for k, v in user_args.items() if k not in injected}
    for field_name in injected:
        if field_name == "session_dir":
            payload[field_name] = str(session_dir)
        else:
            return {
                "success": False,
                "error": f"不支持的 InjectedToolArg 字段: {field_name}，仅支持 session_dir",
            }

    try:
        # Suppress stdout during tool execution to prevent print() noise from corrupting JSON
        with _suppress_stdout():
            result = run_async(tool.ainvoke(payload))
        return {
            "success": True,
            "result": result,
        }
    except Exception as exc:  # noqa: BLE001
        return {
            "success": False,
            "error": str(exc),
            "traceback": traceback.format_exc(),
        }


def discover_tools(skill_path: Path) -> dict[str, Any]:
    tools_py = skill_path / "tools.py"
    if not tools_py.exists():
        return {}

    # Suppress stdout during import to prevent print() noise from corrupting JSON output
    with _suppress_stdout():
        module = load_tools_module(tools_py)
    exported_names = getattr(module, "__all__", None)
    if exported_names is None:
        exported_names = [name for name in dir(module) if not name.startswith("_")]

    discovered: dict[str, Any] = {}
    for export_name in exported_names:
        tool = getattr(module, export_name, None)
        if not is_langchain_tool(tool):
            continue
        discovered[getattr(tool, "name", export_name)] = tool
    return discovered


def load_tools_module(tools_py: Path) -> types.ModuleType:
    skill_path = tools_py.parent
    package_name = f"_skill_runner_{skill_path.name}"
    module_name = f"{package_name}.tools"

    if package_name not in sys.modules:
        package = types.ModuleType(package_name)
        package.__path__ = [str(skill_path)]
        package.__package__ = package_name
        sys.modules[package_name] = package

    skill_path_str = str(skill_path)
    if skill_path_str not in sys.path:
        sys.path.insert(0, skill_path_str)

    spec = importlib.util.spec_from_file_location(module_name, tools_py)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法导入 tools.py: {tools_py}")

    module = importlib.util.module_from_spec(spec)
    module.__package__ = package_name
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


def is_langchain_tool(candidate: Any) -> bool:
    return all(hasattr(candidate, attr) for attr in ("name", "description", "ainvoke"))


def extract_tool_schema(tool: Any) -> dict[str, Any]:
    args_schema = getattr(tool, "args_schema", None)
    if args_schema is None:
        return {"type": "object", "properties": {}}

    if hasattr(args_schema, "model_json_schema"):
        schema = args_schema.model_json_schema()
    elif hasattr(args_schema, "schema"):
        schema = args_schema.schema()
    else:
        return {"type": "object", "properties": {}}

    injected_fields = injected_field_names(tool)
    if not injected_fields:
        return schema

    schema = dict(schema)
    properties = dict(schema.get("properties", {}))
    for field_name in injected_fields:
        properties.pop(field_name, None)
    schema["properties"] = properties

    required = schema.get("required")
    if isinstance(required, list):
        filtered_required = [name for name in required if name not in injected_fields]
        if filtered_required:
            schema["required"] = filtered_required
        else:
            schema.pop("required", None)

    return schema


def injected_field_names(tool: Any) -> set[str]:
    args_schema = getattr(tool, "args_schema", None)
    model_fields = getattr(args_schema, "model_fields", None)
    if not isinstance(model_fields, dict):
        return set()

    injected: set[str] = set()
    for field_name, field in model_fields.items():
        metadata = getattr(field, "metadata", ())
        if any(is_injected_tool_arg(item) for item in metadata):
            injected.add(field_name)
    return injected


def is_injected_tool_arg(item: Any) -> bool:
    if item is InjectedToolArg:
        return True
    if isinstance(item, InjectedToolArg):
        return True
    if isinstance(item, type) and issubclass(item, InjectedToolArg):
        return True
    return False


def sanitize_json(value: Any) -> Any:
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        return str(value)
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, dict):
        return {str(key): sanitize_json(item) for key, item in value.items()}
    if isinstance(value, list):
        return [sanitize_json(item) for item in value]
    if isinstance(value, tuple):
        return [sanitize_json(item) for item in value]
    return value


@contextlib.contextmanager
def _suppress_stdout():
    """Redirect sys.stdout to devnull to prevent print() noise from corrupting JSON output."""
    old = sys.stdout
    sys.stdout = io.StringIO()
    try:
        yield
    finally:
        sys.stdout = old


def run_async(awaitable: Any) -> Any:
    import asyncio

    return asyncio.run(awaitable)


if __name__ == "__main__":
    raise SystemExit(main())
