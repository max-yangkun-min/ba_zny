"""Tool registry with runtime/LLM namespace conversion."""

from __future__ import annotations

import hashlib
import json
import re
from collections import OrderedDict
from contextlib import nullcontext
from dataclasses import dataclass
from typing import Any, Protocol, runtime_checkable

from blade_agent.core.protocols.tool_host import ToolProvider
from blade_agent.core.runtime.types import BUILTIN_PROVIDERS, ToolCallContext, ToolResult, ToolSpec

_OPENAI_FUNCTION_NAME_RE = re.compile(r"[^a-zA-Z0-9_-]+")


async def _call_provider(
    provider: ToolProvider,
    local_name: str,
    arguments: dict[str, Any],
    context: ToolCallContext,
) -> ToolResult:
    activate = getattr(provider, "activate_session", None)
    scope = (
        activate(context.session_id)
        if callable(activate)
        else nullcontext()
    )
    with scope:
        from ..sessions.image_assets import externalize_tool_result
        result = await provider.call_tool(local_name, arguments, context=context)
        return await externalize_tool_result(result)


def llm_visible_tool_name(runtime_name: str) -> str:
    """Map a runtime tool name into an OpenAI-compatible function name.

    We keep runtime names globally unique (e.g. ``{provider}:{tool}``) for dispatch,
    but OpenAI-compatible chat-completions APIs often restrict ``function.name`` to
    ``[a-zA-Z0-9_-]+``. For non-builtin providers, we expose a sanitized name to the LLM
    and map it back via ``ToolRegistry.resolve_from_llm``.
    """

    def _sanitize(fragment: str) -> str:
        s = _OPENAI_FUNCTION_NAME_RE.sub("_", (fragment or "").strip())
        s = re.sub(r"_+", "_", s).strip("_")
        return s or "x"

    provider, sep, local = runtime_name.partition(":")
    if sep and provider in BUILTIN_PROVIDERS:
        return local
    if not sep:
        return _sanitize(runtime_name)
    return f"{_sanitize(provider)}__{_sanitize(local)}"


class ToolConflictError(ValueError):
    """Raised when runtime or LLM-visible tool names collide."""


@dataclass(frozen=True, slots=True)
class _RegisteredTool:
    runtime_name: str
    llm_name: str
    provider_name: str
    local_name: str
    spec: ToolSpec
    provider: ToolProvider


@dataclass(frozen=True, slots=True)
class DynamicToolEntry:
    runtime_name: str
    llm_name: str
    spec: ToolSpec
    provider: ToolProvider
    local_name: str
    origin: dict[str, Any] | None = None


@runtime_checkable
class SupportsDynamicToolLoading(Protocol):
    def load_dynamic_tools(self, entries: list[DynamicToolEntry]) -> None: ...


class _ProviderSubset:
    def __init__(self, provider: ToolProvider, specs: list[ToolSpec]) -> None:
        self._provider = provider
        self.name = provider.name
        self._specs = specs

    def list_tools(self) -> list[ToolSpec]:
        return list(self._specs)

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        return await self._provider.call_tool(tool_name, arguments, context=context)

    async def call_for_runner(
        self, tool_name: str, arguments: dict[str, Any], *, context: ToolCallContext,
    ) -> ToolResult:
        call = getattr(self._provider, "call_for_runner", None)
        if callable(call):
            return await call(tool_name, arguments, context=context)
        return await self.call_tool(tool_name, arguments, context=context)


class ToolRegistry:
    """Manage providers and convert between runtime and LLM tool names."""

    def __init__(self) -> None:
        self._providers: OrderedDict[str, ToolProvider] = OrderedDict()
        self._provider_tools: OrderedDict[str, list[_RegisteredTool]] = OrderedDict()
        self._runtime_tools: OrderedDict[str, _RegisteredTool] = OrderedDict()
        self._llm_to_runtime: dict[str, str] = {}
        self.revision = 0
        self._schema_digest: tuple[int, str] | None = None

    def register(self, provider: ToolProvider) -> None:
        provider_name = provider.name
        if provider_name in self._providers:
            raise ToolConflictError(f"Provider '{provider_name}' is already registered")

        pending_runtime: set[str] = set()
        pending_llm: set[str] = set()
        entries: list[_RegisteredTool] = []
        for spec in provider.list_tools():
            local_name = self._local_name(provider_name, spec.name)
            runtime_name = self._runtime_name(provider_name, local_name)
            llm_base = self._llm_name(provider_name, local_name)
            llm_name = llm_base
            if provider_name not in BUILTIN_PROVIDERS:
                suffix = 2
                while llm_name in self._llm_to_runtime or llm_name in pending_llm:
                    llm_name = f"{llm_base}_{suffix}"
                    suffix += 1

            if runtime_name in self._runtime_tools or runtime_name in pending_runtime:
                raise ToolConflictError(f"Runtime tool name conflict: '{runtime_name}'")
            if llm_name in self._llm_to_runtime or llm_name in pending_llm:
                raise ToolConflictError(f"LLM tool name conflict: '{llm_name}'")

            pending_runtime.add(runtime_name)
            pending_llm.add(llm_name)
            entries.append(
                _RegisteredTool(
                    runtime_name=runtime_name,
                    llm_name=llm_name,
                    provider_name=provider_name,
                    local_name=local_name,
                    spec=spec,
                    provider=provider,
                )
            )

        self._providers[provider_name] = provider
        self._provider_tools[provider_name] = entries
        for entry in entries:
            self._runtime_tools[entry.runtime_name] = entry
            self._llm_to_runtime[entry.llm_name] = entry.runtime_name
        self.revision += 1

    def unregister(self, provider_or_name: str | ToolProvider) -> None:
        provider_name = (
            provider_or_name.name
            if not isinstance(provider_or_name, str)
            else provider_or_name
        )
        entries = self._provider_tools.pop(provider_name, None)
        self._providers.pop(provider_name, None)
        if not entries:
            return
        for entry in entries:
            self._runtime_tools.pop(entry.runtime_name, None)
            self._llm_to_runtime.pop(entry.llm_name, None)
        self.revision += 1

    def schema_fingerprint(self) -> str:
        revision = self.revision
        cached = self._schema_digest
        if cached is not None and cached[0] == revision:
            return cached[1]
        # Include the runtime mapping and preserve registration order, which
        # determines schema order and may affect alias assignment.
        entries = [
            (entry.runtime_name, entry.llm_name, entry.spec.display_name,
             entry.spec.description, entry.spec.parameters)
            for entry in self._runtime_tools.values()
        ]
        encoded = json.dumps(entries, sort_keys=True, separators=(",", ":")).encode()
        digest = hashlib.sha256(encoded).hexdigest()
        self._schema_digest = (revision, digest)
        return digest

    def provider_names(self) -> list[str]:
        return list(self._providers)

    def list_runtime_names(self, *, include_providers: set[str] | None = None) -> list[str]:
        return [tool.name for tool in self.list_tools(include_providers=include_providers)]

    def get_tool_spec(self, runtime_name: str) -> ToolSpec | None:
        entry = self._runtime_tools.get(runtime_name)
        if entry is None:
            return None
        return ToolSpec(
            name=entry.runtime_name,
            display_name=entry.spec.display_name,
            description=entry.spec.description,
            parameters=entry.spec.parameters,
        )

    def list_tools(self, *, include_providers: set[str] | None = None) -> list[ToolSpec]:
        tools: list[ToolSpec] = []
        for entry in self._iter_entries(include_providers=include_providers):
            tools.append(
                ToolSpec(
                    name=entry.runtime_name,
                    display_name=entry.spec.display_name,
                    description=entry.spec.description,
                    parameters=entry.spec.parameters,
                )
            )
        return tools

    def to_llm_schema(self, *, include_providers: set[str] | None = None) -> list[dict[str, Any]]:
        schema: list[dict[str, Any]] = []
        for entry in self._iter_entries(include_providers=include_providers):
            schema.append(
                {
                    "type": "function",
                    "function": {
                        "name": entry.llm_name,
                        "description": entry.spec.description,
                        "parameters": entry.spec.parameters,
                    },
                }
            )
        return schema

    def resolve_from_llm(self, llm_tool_name: str) -> str | None:
        if llm_tool_name in self._llm_to_runtime:
            return self._llm_to_runtime[llm_tool_name]
        if llm_tool_name in self._runtime_tools:
            return llm_tool_name
        return None

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        entry = self._runtime_tools.get(tool_name)
        if entry is None:
            return ToolResult(
                output=json.dumps(
                    {
                        "error": (
                            f"Tool '{tool_name}' is not registered. "
                            "请先调用加载工具来激活工具，然后再重试。"
                        )
                    },
                    ensure_ascii=False,
                ),
                is_error=True,
            )
        return await _call_provider(
            entry.provider, entry.local_name, arguments, context
        )

    async def call_tool_for_runner(
        self, tool_name: str, arguments: dict[str, Any], *, context: ToolCallContext,
    ) -> ToolResult:
        entry = self._runtime_tools.get(tool_name)
        if entry is None:
            return await self.call_tool(tool_name, arguments, context=context)
        call = getattr(entry.provider, "call_for_runner", None)
        if not callable(call):
            return await self.call_tool(tool_name, arguments, context=context)
        activate = getattr(entry.provider, "activate_session", None)
        scope = activate(context.session_id) if callable(activate) else nullcontext()
        with scope:
            return await call(entry.local_name, arguments, context=context)

    def subset(
        self,
        *,
        include_providers: set[str] | None = None,
        include_tools: set[str] | None = None,
        exclude_tools: set[str] | None = None,
    ) -> ToolRegistry:
        subset = ToolRegistry()
        for provider_name, provider in self._providers.items():
            if include_providers is not None and provider_name not in include_providers:
                continue
            filtered_specs = [
                entry.spec
                for entry in self._provider_tools.get(provider_name, [])
                if (include_tools is None or entry.runtime_name in include_tools)
                and (exclude_tools is None or entry.runtime_name not in exclude_tools)
            ]
            if not filtered_specs:
                continue
            subset.register(_ProviderSubset(provider, filtered_specs))
        return subset

    def _iter_entries(
        self,
        *,
        include_providers: set[str] | None = None,
    ) -> list[_RegisteredTool]:
        entries: list[_RegisteredTool] = []
        for provider_name, provider_entries in self._provider_tools.items():
            if include_providers is not None and provider_name not in include_providers:
                continue
            entries.extend(provider_entries)
        return entries

    @staticmethod
    def _runtime_name(provider_name: str, local_name: str) -> str:
        return f"{provider_name}:{local_name}" if provider_name else local_name

    @staticmethod
    def _llm_name(provider_name: str, local_name: str) -> str:
        if provider_name in BUILTIN_PROVIDERS:
            return local_name
        return llm_visible_tool_name(ToolRegistry._runtime_name(provider_name, local_name))

    @staticmethod
    def _local_name(provider_name: str, raw_name: str) -> str:
        prefix = f"{provider_name}:"
        if raw_name.startswith(prefix):
            return raw_name[len(prefix) :]
        return raw_name


class MutableLoopToolRegistry(SupportsDynamicToolLoading):
    """Loop-local registry wrapper that supports runtime skill-tool injection."""

    def __init__(self, base: ToolRegistry) -> None:
        if isinstance(base, MutableLoopToolRegistry):
            base = base._base
        self._base = base
        self._dynamic_tools: OrderedDict[str, _RegisteredTool] = OrderedDict()
        self._dynamic_llm_to_runtime: dict[str, str] = {}

    def load_dynamic_tools(self, entries: list[DynamicToolEntry]) -> None:
        pending_runtime: set[str] = set()
        pending_llm: set[str] = set()
        normalized: list[_RegisteredTool] = []

        for item in entries:
            existing_runtime = self._dynamic_tools.get(item.runtime_name)
            existing_llm = self._dynamic_llm_to_runtime.get(item.llm_name)
            if existing_runtime is not None or existing_llm is not None:
                if existing_runtime is not None and existing_runtime.llm_name == item.llm_name:
                    continue
                if existing_llm == item.runtime_name:
                    continue
                raise ToolConflictError(
                    f"Dynamic tool conflict: runtime='{item.runtime_name}', llm='{item.llm_name}'"
                )

            if self._base.resolve_from_llm(item.llm_name) is not None:
                raise ToolConflictError(f"LLM tool name conflict: '{item.llm_name}'")
            if self._base.get_tool_spec(item.runtime_name) is not None:
                raise ToolConflictError(f"Runtime tool name conflict: '{item.runtime_name}'")
            if item.runtime_name in pending_runtime:
                raise ToolConflictError(f"Runtime tool name conflict: '{item.runtime_name}'")
            if item.llm_name in pending_llm:
                raise ToolConflictError(f"LLM tool name conflict: '{item.llm_name}'")

            pending_runtime.add(item.runtime_name)
            pending_llm.add(item.llm_name)
            normalized.append(
                _RegisteredTool(
                    runtime_name=item.runtime_name,
                    llm_name=item.llm_name,
                    provider_name=item.provider.name,
                    local_name=item.local_name,
                    spec=item.spec,
                    provider=item.provider,
                )
            )

        for entry in normalized:
            self._dynamic_tools[entry.runtime_name] = entry
            self._dynamic_llm_to_runtime[entry.llm_name] = entry.runtime_name

    def dynamic_tool_entries(
        self,
        *,
        include_tools: set[str] | None = None,
    ) -> list[DynamicToolEntry]:
        entries: list[DynamicToolEntry] = []
        for entry in self._dynamic_tools.values():
            if include_tools is not None and entry.runtime_name not in include_tools:
                continue
            entries.append(
                DynamicToolEntry(
                    runtime_name=entry.runtime_name,
                    llm_name=entry.llm_name,
                    spec=entry.spec,
                    provider=entry.provider,
                    local_name=entry.local_name,
                )
            )
        return entries

    def provider_names(self) -> list[str]:
        return self._base.provider_names()

    def list_runtime_names(self, *, include_providers: set[str] | None = None) -> list[str]:
        names = self._base.list_runtime_names(include_providers=include_providers)
        if include_providers is not None:
            return names
        return [*names, *self._dynamic_tools]

    def get_tool_spec(self, runtime_name: str) -> ToolSpec | None:
        entry = self._dynamic_tools.get(runtime_name)
        if entry is not None:
            return ToolSpec(
                name=entry.runtime_name,
                display_name=entry.spec.display_name,
                description=entry.spec.description,
                parameters=entry.spec.parameters,
            )
        getter = getattr(self._base, "get_tool_spec", None)
        if callable(getter):
            return getter(runtime_name)
        return None

    def list_tools(self, *, include_providers: set[str] | None = None) -> list[ToolSpec]:
        tools = self._base.list_tools(include_providers=include_providers)
        if include_providers is not None:
            return tools
        tools.extend(
            ToolSpec(
                name=entry.spec.name,
                display_name=entry.spec.display_name,
                description=entry.spec.description,
                parameters=entry.spec.parameters,
            )
            for entry in self._dynamic_tools.values()
        )
        return tools

    def to_llm_schema(self, *, include_providers: set[str] | None = None) -> list[dict[str, Any]]:
        schema = self._base.to_llm_schema(include_providers=include_providers)
        if include_providers is not None:
            return schema
        schema.extend(
            {
                "type": "function",
                "function": {
                    "name": entry.llm_name,
                    "description": entry.spec.description,
                    "parameters": entry.spec.parameters,
                },
            }
            for entry in self._dynamic_tools.values()
        )
        return schema

    def resolve_from_llm(self, llm_tool_name: str) -> str | None:
        if llm_tool_name in self._dynamic_llm_to_runtime:
            return self._dynamic_llm_to_runtime[llm_tool_name]
        if llm_tool_name in self._dynamic_tools:
            return llm_tool_name
        return self._base.resolve_from_llm(llm_tool_name)

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        entry = self._dynamic_tools.get(tool_name)
        if entry is not None:
            return await _call_provider(
                entry.provider, entry.local_name, arguments, context
            )
        return await self._base.call_tool(tool_name, arguments, context=context)

    def subset(
        self,
        *,
        include_providers: set[str] | None = None,
        include_tools: set[str] | None = None,
        exclude_tools: set[str] | None = None,
    ) -> MutableLoopToolRegistry:
        subset = self._base.subset(
            include_providers=include_providers,
            include_tools=include_tools,
            exclude_tools=exclude_tools,
        )
        return MutableLoopToolRegistry(subset)
