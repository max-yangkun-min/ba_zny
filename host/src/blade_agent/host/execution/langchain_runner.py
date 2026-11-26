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


def tool_parameters_schema(tool_obj: Any) -> dict[str, Any]:
    """Expose the public schema for the host and sandbox skill catalog."""
    try:
        schema = tool_input_schema(tool_obj)
    except Exception:
        schema = _without_injected(
            {"type": "object", "properties": deepcopy(getattr(tool_obj, "args", {}))},
            injected_field_names(tool_obj),
            getattr(tool_obj, "args_schema", None),
        )
    schema.pop("title", None)
    schema.pop("description", None)
    return schema


def bind_tool_injections(
    tool_obj: Any, arguments: dict[str, Any], injections: dict[str, Any],
) -> dict[str, Any]:
    injected = injected_field_names(tool_obj)
    model = getattr(tool_obj, "args_schema", None)
    hidden = set(injected)
    for name in injected:
        hidden.update(_input_aliases(model, name))
    return (
        {key: value for key, value in arguments.items() if key not in hidden}
        | {name: injections[name] for name in injected if name in injections}
    )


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
def skill_import_scope(skill_dir: Path):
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


def skill_dir_from_tools_entry(tools_entry: Path) -> Path:
    if tools_entry.name == "__init__.py" and tools_entry.parent.name == "tools":
        return tools_entry.parent.parent
    return tools_entry.parent


def load_skill_tool_module(
    tools_py: Path,
    skill_dir_name: str,
    pkg_prefix: str = "_skill_pkg_",
) -> list[Any]:
    """Import a tool entry while the caller holds the skill's import scope."""
    skill_dir = skill_dir_from_tools_entry(tools_py)
    pkg_hash = hashlib.sha1(str(skill_dir.resolve()).encode("utf-8")).hexdigest()[:12]
    pkg_name = f"{pkg_prefix}{_module_slug(skill_dir_name)}_{pkg_hash}"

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

    install_skill_tool_imports()
    try:
        spec.loader.exec_module(mod)
    except Exception as exc:
        raise ImportError(f"Failed to load {tools_py}: {exc}") from exc

    return [
        value for name in dir(mod)
        if not isinstance(value := getattr(mod, name), type)
        and all(hasattr(value, attr) for attr in ("name", "invoke", "description"))
    ]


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
    final_args = bind_tool_injections(tool, arguments, injections)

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

    skill_dir = skill_dir_from_tools_entry(tool_path)
    skill_dir_name = skill_dir.name
    with skill_import_scope(skill_dir):
        tools = load_skill_tool_module(tool_path, skill_dir_name)
        if action == "describe":
            tool_defs: list[dict[str, Any]] = []
            for tool in tools:
                metadata = getattr(tool, "metadata", None) or {}
                display_name = metadata.get("display_name", "")
                schema = tool_parameters_schema(tool)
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
