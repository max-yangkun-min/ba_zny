"""Tool registry with runtime/LLM namespace conversion."""

from __future__ import annotations

import json
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any

from blade_agent.core.protocols.tool_host import ToolProvider
from blade_agent.core.runtime.types import BUILTIN_PROVIDERS, ToolCallContext, ToolResult, ToolSpec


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


class ToolRegistry:
    """Manage providers and convert between runtime and LLM tool names."""

    def __init__(self) -> None:
        self._providers: OrderedDict[str, ToolProvider] = OrderedDict()
        self._provider_tools: OrderedDict[str, list[_RegisteredTool]] = OrderedDict()
        self._runtime_tools: OrderedDict[str, _RegisteredTool] = OrderedDict()
        self._llm_to_runtime: dict[str, str] = {}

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
            llm_name = self._llm_name(provider_name, local_name)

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

    def provider_names(self) -> list[str]:
        return list(self._providers)

    def list_runtime_names(self, *, include_providers: set[str] | None = None) -> list[str]:
        return [tool.name for tool in self.list_tools(include_providers=include_providers)]

    def list_tool_names(self, *, include_providers: set[str] | None = None) -> list[str]:
        return self.list_runtime_names(include_providers=include_providers)

    def tool_names(self) -> list[str]:
        return self.list_runtime_names()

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
                    {"error": f"Tool '{tool_name}' is not registered"},
                    ensure_ascii=False,
                ),
                is_error=True,
            )
        return await entry.provider.call_tool(entry.local_name, arguments, context=context)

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
        return ToolRegistry._runtime_name(provider_name, local_name)

    @staticmethod
    def _local_name(provider_name: str, raw_name: str) -> str:
        prefix = f"{provider_name}:"
        if raw_name.startswith(prefix):
            return raw_name[len(prefix) :]
        return raw_name
