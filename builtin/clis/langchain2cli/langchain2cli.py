#!/usr/bin/env python3
"""List and invoke LangChain tools from a standalone Python file."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import importlib.util
import json
import math
import os
import sys
import tempfile
from pathlib import Path
from types import ModuleType
from typing import Any, BinaryIO, NoReturn


class CLIError(Exception):
    """An expected failure with a stable machine-readable code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="langchain2cli",
        description="List and invoke LangChain tools exported by a Python file.",
    )
    parser.add_argument("tools_file", help="Python file that exports LangChain tools")
    parser.add_argument("tool_name", nargs="?", help="Tool name to invoke")
    parser.add_argument("--list", dest="list_tools", action="store_true", help="List tools")
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument("--args", default=None, help="Tool arguments as a JSON object")
    inputs.add_argument(
        "--args-file",
        help="Read tool arguments from a JSON file, or '-' for stdin",
    )
    return parser


def _exception_text(exc: BaseException) -> str:
    try:
        message = str(exc)
    except BaseException:
        message = ""
    return message or type(exc).__name__


def _load_module(path: Path) -> ModuleType:
    if not path.is_file():
        raise CLIError("FILE_NOT_FOUND", f"Tool file not found: {path}")
    if path.suffix != ".py":
        raise CLIError("INVALID_FILE", f"Tool file must be a Python file: {path}")

    module_name = f"_langchain2cli_{hashlib.sha256(str(path).encode()).hexdigest()[:12]}"
    spec = importlib.util.spec_from_file_location(module_name, path)
    if spec is None or spec.loader is None:
        raise CLIError("IMPORT_ERROR", f"Cannot load Python module from: {path}")

    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    try:
        spec.loader.exec_module(module)
    except BaseException as exc:
        raise CLIError(
            "IMPORT_ERROR", f"Failed to import {path}: {_exception_text(exc)}"
        ) from exc
    return module


def _langchain_types() -> tuple[type[Any], type[Any]]:
    try:
        from langchain_core.tools import BaseTool, InjectedToolArg
    except ImportError as exc:
        raise CLIError(
            "DEPENDENCY_ERROR",
            "langchain-core is required in the current Python environment",
        ) from exc
    return BaseTool, InjectedToolArg


def _discover_tools(module: ModuleType) -> list[Any]:
    base_tool, _ = _langchain_types()
    if hasattr(module, "TOOLS"):
        exports = getattr(module, "TOOLS")
        if isinstance(exports, str | bytes):
            raise CLIError("INVALID_EXPORT", "TOOLS must be an iterable of BaseTool objects")
        try:
            tools = list(exports)
        except TypeError as exc:
            raise CLIError(
                "INVALID_EXPORT", "TOOLS must be an iterable of BaseTool objects"
            ) from exc
    elif hasattr(module, "__all__"):
        names = getattr(module, "__all__")
        if isinstance(names, str | bytes):
            raise CLIError("INVALID_EXPORT", "__all__ must be an iterable of names")
        try:
            names = list(names)
        except TypeError as exc:
            raise CLIError("INVALID_EXPORT", "__all__ must be an iterable of names") from exc
        if not all(isinstance(name, str) for name in names):
            raise CLIError("INVALID_EXPORT", "__all__ entries must be strings")
        missing = [name for name in names if not hasattr(module, name)]
        if missing:
            raise CLIError(
                "INVALID_EXPORT", f"__all__ contains unknown names: {', '.join(missing)}"
            )
        tools = [getattr(module, name) for name in names]
    else:
        tools = [value for value in vars(module).values() if isinstance(value, base_tool)]

    if not tools:
        raise CLIError("NO_TOOLS", "No LangChain tools were found in the module")
    invalid = [type(tool).__name__ for tool in tools if not isinstance(tool, base_tool)]
    if invalid:
        raise CLIError(
            "INVALID_EXPORT",
            f"Exported objects must be LangChain BaseTool instances: {', '.join(invalid)}",
        )
    names = [str(tool.name) for tool in tools]
    duplicates = sorted({name for name in names if names.count(name) > 1})
    if duplicates:
        raise CLIError("DUPLICATE_TOOL", f"Duplicate tool names: {', '.join(duplicates)}")
    return tools


def _injected_fields(tool: Any) -> list[str]:
    _, injected_type = _langchain_types()
    fields = getattr(getattr(tool, "args_schema", None), "model_fields", None)
    if not isinstance(fields, dict):
        return []

    injected: list[str] = []
    for name, field in fields.items():
        for metadata in getattr(field, "metadata", ()):
            if (
                metadata is injected_type
                or isinstance(metadata, injected_type)
                or (isinstance(metadata, type) and issubclass(metadata, injected_type))
            ):
                injected.append(name)
                break
    return injected


def _input_schema(tool: Any) -> dict[str, Any]:
    schema_type = getattr(tool, "tool_call_schema", None)
    if isinstance(schema_type, dict):
        return schema_type
    if schema_type is not None and hasattr(schema_type, "model_json_schema"):
        return schema_type.model_json_schema()
    args = getattr(tool, "args", {})
    return {"type": "object", "properties": args if isinstance(args, dict) else {}}


def _sanitize(value: Any) -> Any:
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        return None
    if isinstance(value, dict):
        return {str(key): _sanitize(item) for key, item in value.items()}
    if isinstance(value, tuple | list | set):
        return [_sanitize(item) for item in value]
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        return _sanitize(model_dump())
    return value


def _json_text(payload: Any) -> str:
    return json.dumps(
        _sanitize(payload), ensure_ascii=False, allow_nan=False, default=str
    )


def _list_payload(tools: list[Any]) -> dict[str, Any]:
    definitions: list[dict[str, Any]] = []
    for tool in tools:
        definition = {
            "name": str(tool.name),
            "description": str(tool.description),
            "input_schema": _input_schema(tool),
        }
        injected = _injected_fields(tool)
        if injected:
            definition["unsupported"] = {
                "code": "UNSUPPORTED_INJECTED_ARG",
                "fields": injected,
            }
        definitions.append(definition)
    return {"tools": definitions}


def _read_arguments(inline: str | None, path_arg: str | None) -> dict[str, Any]:
    if path_arg == "-":
        raw = sys.stdin.read()
    elif path_arg:
        try:
            raw = Path(path_arg).expanduser().read_text(encoding="utf-8")
        except OSError as exc:
            raise CLIError("INVALID_JSON", f"Cannot read arguments file: {exc}") from exc
    else:
        raw = inline if inline is not None else "{}"

    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise CLIError("INVALID_JSON", f"Invalid arguments JSON: {exc.msg}") from exc
    if not isinstance(value, dict):
        raise CLIError("INVALID_JSON", "Tool arguments must be a JSON object")
    return value


async def _invoke(tool: Any, arguments: dict[str, Any]) -> Any:
    injected = _injected_fields(tool)
    if injected:
        raise CLIError(
            "UNSUPPORTED_INJECTED_ARG",
            f"Tool '{tool.name}' requires injected arguments: {', '.join(injected)}",
        )
    try:
        return await tool.ainvoke(arguments)
    except BaseException as exc:
        try:
            from pydantic import ValidationError
        except ImportError:  # pragma: no cover - langchain-core depends on pydantic
            ValidationError = ()  # type: ignore[assignment,misc]
        code = "VALIDATION_ERROR" if isinstance(exc, ValidationError) else "TOOL_ERROR"
        raise CLIError(
            code, f"Tool '{tool.name}' failed: {_exception_text(exc)}"
        ) from exc


async def _run(args: argparse.Namespace) -> dict[str, Any]:
    path = Path(args.tools_file).expanduser().resolve()
    original_path = list(sys.path)
    sys.path.insert(0, str(path.parent))
    try:
        tools = _discover_tools(_load_module(path))
        if args.list_tools:
            return _list_payload(tools)
        tool = next((item for item in tools if item.name == args.tool_name), None)
        if tool is None:
            raise CLIError("TOOL_NOT_FOUND", f"Tool '{args.tool_name}' not found")
        return {"result": await _invoke(tool, _read_arguments(args.args, args.args_file))}
    finally:
        sys.path[:] = original_path


def _run_until_result(args: argparse.Namespace) -> dict[str, Any]:
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    try:
        return loop.run_until_complete(_run(args))
    finally:
        asyncio.set_event_loop(None)
        loop.close()


def _write_all(fd: int, data: bytes) -> None:
    offset = 0
    while offset < len(data):
        offset += os.write(fd, data[offset:])


def _flush_runtime_streams() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except BaseException:
            pass


def _replay_log(log_file: BinaryIO, protocol_stderr: int) -> None:
    _flush_runtime_streams()
    captured_size = os.fstat(log_file.fileno()).st_size
    offset = 0
    while offset < captured_size:
        chunk = os.pread(
            log_file.fileno(), min(64 * 1024, captured_size - offset), offset
        )
        if not chunk:
            break
        _write_all(protocol_stderr, chunk)
        offset += len(chunk)


def _quarantine_output() -> tuple[int, int, BinaryIO]:
    _flush_runtime_streams()
    protocol_stdout = os.dup(1)
    protocol_stderr = os.dup(2)
    os.set_inheritable(protocol_stdout, False)
    os.set_inheritable(protocol_stderr, False)
    log_file = tempfile.TemporaryFile()
    os.dup2(log_file.fileno(), 1)
    os.dup2(log_file.fileno(), 2)
    return protocol_stdout, protocol_stderr, log_file


def main() -> NoReturn:
    parser = _parser()
    args = parser.parse_args()
    if args.list_tools == bool(args.tool_name):
        parser.error("choose exactly one of --list or TOOL_NAME")
    if args.list_tools and (args.args is not None or args.args_file is not None):
        parser.error("--args and --args-file can only be used when invoking a tool")

    protocol_stdout, protocol_stderr, log_file = _quarantine_output()
    exit_code = 1
    try:
        try:
            result = _run_until_result(args)
            try:
                output = _json_text(result)
            except BaseException as exc:
                raise CLIError(
                    "SERIALIZATION_ERROR",
                    f"Failed to serialize tool result: {_exception_text(exc)}",
                ) from exc
        except CLIError as exc:
            error = {"error": {"code": exc.code, "message": str(exc)}}
            _write_all(protocol_stderr, f"{_json_text(error)}\n".encode())
        except BaseException as exc:
            error = {
                "error": {
                    "code": "INTERNAL_ERROR",
                    "message": f"langchain2cli failed: {_exception_text(exc)}",
                }
            }
            _write_all(protocol_stderr, f"{_json_text(error)}\n".encode())
        else:
            _replay_log(log_file, protocol_stderr)
            _write_all(protocol_stdout, f"{output}\n".encode())
            exit_code = 0
    finally:
        log_file.close()
        os.close(protocol_stdout)
        os.close(protocol_stderr)
        os._exit(exit_code)


if __name__ == "__main__":
    main()
