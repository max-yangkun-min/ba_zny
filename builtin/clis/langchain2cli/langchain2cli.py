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
from typing import Any, BinaryIO, NoReturn


# BEGIN SKILL TOOL COMPATIBILITY
# This block is also embedded in langchain2cli.py for single-file delivery.
# After editing, run python scripts/sync_skill_tool_compat.py.
from copy import deepcopy
from importlib.abc import Loader, MetaPathFinder
from importlib.machinery import ModuleSpec
from inspect import Parameter, getdoc, iscoroutinefunction, signature
from textwrap import dedent
from types import ModuleType, UnionType
from typing import Annotated, Literal, Union, get_args, get_origin, get_type_hints


class InjectedToolArg:
    """Mark a tool parameter supplied by the runtime instead of the caller."""


class ToolInputError(ValueError):
    """Invalid input to a tool running without Pydantic."""


_TOOL_PACKAGES = ("langchain_core", "langchain")
_TOOL_MODULES = tuple(f"{package}.tools" for package in _TOOL_PACKAGES)


def _pydantic():
    try:
        import pydantic
    except ModuleNotFoundError as exc:
        if exc.name != "pydantic":
            raise
        return None
    return pydantic


def _tool_types(name: str, fallback: type) -> tuple[type, ...]:
    # Accept real tool classes from either import path, including older installs.
    return (fallback, *(
        cls for path in _TOOL_MODULES
        if isinstance(cls := getattr(sys.modules.get(path), name, None), type)
    ))


def is_base_tool(value: Any) -> bool:
    return isinstance(value, _tool_types("BaseTool", BaseTool))


def _is_injected(metadata: Any) -> bool:
    markers = _tool_types("InjectedToolArg", InjectedToolArg)
    return any(
        isinstance(item, markers) or (isinstance(item, type) and issubclass(item, markers))
        for item in metadata
    )


def injected_field_names(tool_obj: Any) -> list[str]:
    schema = getattr(tool_obj, "args_schema", None)
    names = list(getattr(tool_obj, "_injected_parameters", ()))
    for name, field in getattr(schema, "model_fields", {}).items():
        if name not in names and _is_injected(field.metadata):
            names.append(name)
    return names


def _schema_json(schema: Any) -> dict[str, Any]:
    if isinstance(schema, dict):
        return deepcopy(schema)
    if hasattr(schema, "model_json_schema"):
        return schema.model_json_schema()
    return schema.schema()


def _input_aliases(model: Any, name: str) -> list[str]:
    field = getattr(model, "model_fields", {}).get(name)
    alias = (field.validation_alias or field.alias) if field is not None else None
    choices = getattr(alias, "choices", (alias,))
    return [choice for choice in choices if isinstance(choice, str)]


def _without_injected(schema: dict[str, Any], names: list[str], model: Any) -> dict[str, Any]:
    if not names:
        return schema
    # Model field names are used for injections, while the JSON schema may use aliases.
    hidden = set(names)
    for name in names:
        hidden.update(_input_aliases(model, name))
    properties = schema.get("properties", {})
    for name in hidden:
        properties.pop(name, None)
    if "required" in schema:
        required = [name for name in schema["required"] if name not in hidden]
        if required:
            schema["required"] = required
        else:
            del schema["required"]
    return schema


def tool_input_schema(tool_obj: Any) -> dict[str, Any]:
    schema = getattr(tool_obj, "tool_call_schema", None)
    if schema is None:
        schema = {"type": "object", "properties": getattr(tool_obj, "args", {})}
    return _without_injected(
        _schema_json(schema),
        injected_field_names(tool_obj),
        getattr(tool_obj, "args_schema", None),
    )


def _annotation_schema(annotation: Any) -> dict[str, Any]:
    """Translate basic typing annotations when Pydantic is unavailable."""
    origin = get_origin(annotation)
    args = get_args(annotation)
    if origin is Annotated:
        return _annotation_schema(args[0])
    if origin in (Union, UnionType):
        return {"anyOf": [_annotation_schema(arg) for arg in args]}
    if origin is Literal:
        return {"enum": list(args)}

    if (origin or annotation) in (list, tuple, set, frozenset):
        schema: dict[str, Any] = {"type": "array"}
        if args and origin is tuple and args[-1] is not Ellipsis:
            schema.update(
                prefixItems=[_annotation_schema(arg) for arg in args],
                minItems=len(args),
                maxItems=len(args),
            )
        elif args:
            schema["items"] = _annotation_schema(args[0])
        if (origin or annotation) in (set, frozenset):
            schema["uniqueItems"] = True
        return schema
    if (origin or annotation) is dict:
        return (
            {"type": "object", "additionalProperties": _annotation_schema(args[1])}
            if args else {"type": "object"}
        )
    primitive_types = {
        str: "string", int: "integer", float: "number", bool: "boolean", type(None): "null",
    }
    kind = primitive_types.get(annotation)
    return {"type": kind} if kind else {}


def _basic_value(value: Any, annotation: Any) -> Any:
    """Bind basic JSON values to the equivalent Python parameter types."""
    origin = get_origin(annotation)
    args = get_args(annotation)
    kind = origin or annotation
    if origin is Annotated:
        return _basic_value(value, args[0])
    if origin in (Union, UnionType):
        for choice in args:
            try:
                return _basic_value(value, choice)
            except ToolInputError:
                pass
    elif origin is Literal:
        if any(type(value) is type(choice) and value == choice for choice in args):
            return value
    elif kind in (list, tuple, set, frozenset):
        if isinstance(value, (list, tuple, set, frozenset)):
            if origin is tuple and args and args[-1] is not Ellipsis:
                if len(value) == len(args):
                    return tuple(_basic_value(item, item_type) for item, item_type in zip(value, args))
            else:
                return kind(_basic_value(item, args[0] if args else Any) for item in value)
    elif kind is dict:
        if isinstance(value, dict):
            if not args:
                return value
            return {_basic_value(key, args[0]): _basic_value(item, args[1]) for key, item in value.items()}
    elif kind in (str, int, float, bool, type(None)):
        if type(value) is kind or (kind is float and type(value) is int):
            return value
    else:
        return value
    raise ToolInputError(f"Expected {annotation}, got {value!r}")


def _docstring(function: Any, parse: bool) -> tuple[str, dict[str, str]]:
    doc = getdoc(function) or ""
    if not parse:
        return doc, {}
    sections = doc.split("\n\n")
    descriptions: dict[str, str] = {}
    summary: list[str] = []
    reading_summary = True
    for section in sections:
        if section.startswith("Args:\n"):
            current = ""
            for line in dedent(section.removeprefix("Args:\n")).splitlines():
                name, sep, description = line.partition(":")
                if sep and name and not name[0].isspace():
                    current = name.split()[0]
                    descriptions[current] = description.strip()
                elif current:
                    descriptions[current] += f" {line.strip()}"
            reading_summary = False
        elif section.startswith(("Returns:", "Raises:", "Examples:")):
            reading_summary = False
        elif reading_summary:
            summary.append(section)
    return " ".join(summary), descriptions


class BaseTool:
    """The tool execution and schema interface used by historical Blade skills."""

    metadata = None
    args_schema = None
    return_direct = False

    def __init__(self, **kwargs: Any) -> None:
        self.__dict__.update(kwargs)
        self._configure(self._run if type(self)._run is not BaseTool._run else self._arun)

    def _configure(self, function: Any, descriptions: dict[str, str] | None = None) -> None:
        descriptions = descriptions or {}
        self._signature = signature(function)
        annotations = get_type_hints(function, include_extras=True)
        self._parameters = {
            field.name: field for field in self._signature.parameters.values()
            if field.kind not in (Parameter.VAR_POSITIONAL, Parameter.VAR_KEYWORD)
        }
        self._annotations = {
            name: annotations.get(name, Any) for name in self._parameters
        }
        self._injected_parameters = [
            name for name, annotation in self._annotations.items()
            if get_origin(annotation) is Annotated and _is_injected(get_args(annotation)[1:])
        ]
        self._basic_schema = False
        if self.args_schema is None:
            self.args_schema = self._infer_schema(descriptions)
            self._basic_schema = isinstance(self.args_schema, dict)

    def _infer_schema(self, descriptions: dict[str, str]) -> Any:
        pydantic = _pydantic()
        if pydantic is not None:
            fields = {}
            for name, parameter in self._parameters.items():
                default = ... if parameter.default is Parameter.empty else parameter.default
                if name in descriptions:
                    default = pydantic.Field(default, description=descriptions[name])
                fields[name] = (self._annotations[name], default)
            return pydantic.create_model(
                self.name, __config__=pydantic.ConfigDict(arbitrary_types_allowed=True), **fields,
            )

        properties = {}
        required = []
        for name, parameter in self._parameters.items():
            field = _annotation_schema(self._annotations[name])
            if name in descriptions:
                field["description"] = descriptions[name]
            if parameter.default is Parameter.empty:
                required.append(name)
            else:
                try:
                    json.dumps(parameter.default, allow_nan=False)
                except (TypeError, ValueError):
                    pass
                else:
                    field["default"] = parameter.default
            properties[name] = field
        schema: dict[str, Any] = {"type": "object", "properties": properties}
        if required:
            schema["required"] = required
        return schema

    @property
    def args(self) -> dict[str, Any]:
        return _schema_json(self.args_schema).get("properties", {})

    @property
    def tool_call_schema(self) -> Any:
        names = injected_field_names(self)
        if not names:
            return self.args_schema
        if isinstance(self.args_schema, dict):
            return _without_injected(deepcopy(self.args_schema), names, self.args_schema)
        fields = getattr(self.args_schema, "model_fields", None)
        if fields is None:
            return self.args_schema
        # Generate only public fields, so injected runtime-only types need no JSON Schema.
        return _pydantic().create_model(
            self.name,
            __config__=self.args_schema.model_config,
            __doc__=self.description,
            **{name: (field.annotation, field) for name, field in fields.items() if name not in names},
        )

    def _bind(self, arguments: dict[str, Any]) -> tuple[tuple, dict[str, Any]]:
        values = dict(arguments)
        model = self.args_schema
        if isinstance(model, dict) and not self._basic_schema:
            # A declared JSON Schema describes the input. The function owns validation.
            return (), values
        injected = injected_field_names(self)
        if hasattr(model, "model_validate"):
            fields = model.model_fields
            for name in injected:
                aliases = _input_aliases(model, name)
                if name in values and aliases and aliases[0] != name:
                    values[aliases[0]] = values.pop(name)
            validated = model.model_validate(values)
            values = {
                name: getattr(validated, name)
                for name in fields if name in validated.model_fields_set or not fields[name].is_required()
            } | {name: arguments[name] for name in injected if name in arguments and name not in fields}
        elif hasattr(model, "parse_obj"):
            validated = model.parse_obj(values)
            values = {name: getattr(validated, name) for name in model.__fields__}
        elif self._basic_schema:
            values = {
                name: _basic_value(value, self._annotations[name])
                for name, value in values.items() if name in self._parameters
            }

        positional = []
        for name, parameter in self._parameters.items():
            if parameter.kind is not Parameter.POSITIONAL_ONLY:
                continue
            if name in values:
                positional.append(values.pop(name))
            elif parameter.default is not Parameter.empty:
                positional.append(parameter.default)
            else:
                raise ToolInputError(f"Missing required argument: {name}")
        try:
            bound = self._signature.bind(*positional, **values)
        except TypeError as exc:
            raise ToolInputError(str(exc)) from exc
        return bound.args, bound.kwargs

    def invoke(self, input_dict: dict[str, Any]) -> Any:
        args, kwargs = self._bind(input_dict)
        return self._run(*args, **kwargs)

    async def ainvoke(self, input_dict: dict[str, Any]) -> Any:
        if type(self)._arun is BaseTool._arun:
            return await asyncio.to_thread(self.invoke, input_dict)
        args, kwargs = self._bind(input_dict)
        return await self._arun(*args, **kwargs)

    def _run(self, *args: Any, **kwargs: Any) -> Any:
        raise NotImplementedError("This tool only supports async invocation")

    async def _arun(self, *args: Any, **kwargs: Any) -> Any:
        return await asyncio.to_thread(self._run, *args, **kwargs)


class StructuredTool(BaseTool):
    def __init__(
        self, *, func: Any = None, coroutine: Any = None,
        descriptions: dict[str, str] | None = None, **kwargs: Any,
    ) -> None:
        self.__dict__.update(kwargs)
        self.func = func
        self.coroutine = coroutine
        self._configure(func or coroutine, descriptions)

    @classmethod
    def from_function(
        cls, func: Any = None, coroutine: Any = None, name: str | None = None,
        description: str | None = None, return_direct: bool = False,
        args_schema: Any = None, infer_schema: bool = True, *,
        parse_docstring: bool = False, error_on_invalid_docstring: bool = False,
        **kwargs: Any,
    ) -> StructuredTool:
        if coroutine is None and iscoroutinefunction(func):
            func, coroutine = None, func
        function = func or coroutine
        if function is None:
            raise ValueError("A function or coroutine is required")
        summary, descriptions = _docstring(function, parse_docstring)
        if parse_docstring and error_on_invalid_docstring:
            parameters = signature(function).parameters
            if descriptions.keys() - parameters.keys() or (parameters and not descriptions):
                raise ValueError("Invalid Google-style tool docstring")
        if description is None:
            description = summary or (
                args_schema.get("description") if isinstance(args_schema, dict)
                else getattr(args_schema, "__doc__", None)
            )
        if description is None:
            raise ValueError("Function must have a docstring if description not provided.")
        schema = {} if not infer_schema and args_schema is None else args_schema
        return cls(
            func=func, coroutine=coroutine, name=name or function.__name__,
            description=description.strip(), return_direct=return_direct,
            args_schema=schema, descriptions=descriptions, **kwargs,
        )

    def _run(self, *args: Any, **kwargs: Any) -> Any:
        if self.func is None:
            return super()._run(*args, **kwargs)
        return self.func(*args, **kwargs)

    async def ainvoke(self, input_dict: dict[str, Any]) -> Any:
        if self.coroutine is None:
            return await asyncio.to_thread(self.invoke, input_dict)
        args, kwargs = self._bind(input_dict)
        return await self.coroutine(*args, **kwargs)


def tool(name_or_callable: Any = None, **kwargs: Any) -> Any:
    """Decorator supporting the historical bare, named, and configured forms."""
    def decorate(function: Any) -> StructuredTool:
        name = name_or_callable if isinstance(name_or_callable, str) else None
        return StructuredTool.from_function(function, name=name, **kwargs)

    return decorate(name_or_callable) if callable(name_or_callable) else decorate


class _SkillToolImports(MetaPathFinder, Loader):
    """Provide the historical tool imports only after installed packages have had a chance."""

    def find_spec(self, fullname: str, path: Any = None, target: Any = None) -> ModuleSpec | None:
        if fullname in _TOOL_PACKAGES:
            return ModuleSpec(fullname, self, is_package=True)
        if fullname in _TOOL_MODULES or fullname in {f"{package}.pydantic_v1" for package in _TOOL_PACKAGES}:
            return ModuleSpec(fullname, self)
        return None

    def create_module(self, spec: ModuleSpec) -> None:
        return None

    def exec_module(self, module: ModuleType) -> None:
        if module.__name__ in _TOOL_MODULES:
            module.tool = tool
            module.BaseTool = BaseTool
            module.StructuredTool = StructuredTool
            module.InjectedToolArg = InjectedToolArg
        elif module.__name__.endswith(".pydantic_v1"):
            pydantic = _pydantic()
            if pydantic is None:
                raise ImportError(f"{module.__name__} requires Pydantic")
            module.BaseModel = pydantic.BaseModel
            module.Field = pydantic.Field


def install_skill_tool_imports() -> None:
    if not any(isinstance(finder, _SkillToolImports) for finder in sys.meta_path):
        sys.meta_path.append(_SkillToolImports())


def is_tool_validation_error(exc: BaseException) -> bool:
    if isinstance(exc, ToolInputError):
        return True
    pydantic = _pydantic()
    return pydantic is not None and isinstance(exc, pydantic.ValidationError)


# END SKILL TOOL COMPATIBILITY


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
    install_skill_tool_imports()
    try:
        spec.loader.exec_module(module)
    except BaseException as exc:
        raise CLIError(
            "IMPORT_ERROR", f"Failed to import {path}: {_exception_text(exc)}"
        ) from exc
    return module


def _discover_tools(module: ModuleType) -> list[Any]:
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
        tools = [value for value in vars(module).values() if is_base_tool(value)]

    if not tools:
        raise CLIError("NO_TOOLS", "No LangChain tools were found in the module")
    invalid = [type(tool).__name__ for tool in tools if not is_base_tool(tool)]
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
            "input_schema": tool_input_schema(tool),
        }
        injected = injected_field_names(tool)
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
    injected = injected_field_names(tool)
    if injected:
        raise CLIError(
            "UNSUPPORTED_INJECTED_ARG",
            f"Tool '{tool.name}' requires injected arguments: {', '.join(injected)}",
        )
    try:
        return await tool.ainvoke(arguments)
    except BaseException as exc:
        code = "VALIDATION_ERROR" if is_tool_validation_error(exc) else "TOOL_ERROR"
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
