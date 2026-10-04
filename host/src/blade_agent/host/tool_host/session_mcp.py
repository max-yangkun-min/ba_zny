"""Native Streamable HTTP MCP tools for one chat run."""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import io
import json
import logging
import re
import time
from collections.abc import Awaitable, Callable
from itertools import chain
from typing import Any
from urllib.parse import unquote

import httpx2
from jsonschema import Draft202012Validator
from mcp.shared.exceptions import MCPError
from mcp.types import CallToolResult, Tool
from PIL import Image, UnidentifiedImageError

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

from .registry import DynamicToolEntry, MutableLoopToolRegistry

logger = logging.getLogger(__name__)
_OUTPUT_LIMIT = 20_000  # UTF-8 bytes, to bound high-token Unicode tool results.
_TRUNCATION_NOTE = "\n[结果已截断]"
_IMAGE_DATA_LIMIT = 3_000_000  # About 2 MB of decoded image data.
_IMAGE_COUNT_LIMIT = 16
_IMAGE_PIXEL_LIMIT = 16_000_000
_IMAGE_TOTAL_PIXEL_LIMIT = 32_000_000
_IMAGE_MIME_TYPES = {"image/png", "image/jpeg", "image/gif", "image/webp"}
_DISCOVERY_TIMEOUT = 15
_TOOL_SCHEMA_LIMIT = 32_000
_SOURCE_SCHEMA_LIMIT = 512_000
_EAGER_TOOL_LIMIT = 32
_EAGER_SCHEMA_LIMIT = 64_000
CredentialLoader = Callable[[str], Awaitable[tuple[str | None, bool]]]


def _format_result(result: Any) -> ToolResult:
    """Normalize an MCP response off the event loop, with bounded model content."""
    blocks: list[dict[str, Any]] = []
    remaining = _OUTPUT_LIMIT - len(_TRUNCATION_NOTE.encode("utf-8"))
    has_text = False
    truncated = False
    image_count = 0
    image_size = 0
    image_pixels = 0
    unsupported: set[str] = set()
    for item in result.content:
        if item.type == "text":
            if remaining <= 0:
                truncated = True
                continue
            separator = "\n" if has_text else ""
            available = max(0, remaining - len(separator))
            prefix = item.text[:available]
            encoded = prefix.encode("utf-8", errors="replace")
            chunk = encoded[:available].decode("utf-8", errors="ignore")
            if chunk:
                blocks.append({"type": "text", "text": separator + chunk})
                remaining -= len(separator) + len(chunk.encode("utf-8"))
                has_text = True
            truncated |= len(item.text) > len(prefix) or len(encoded) > available
        elif item.type == "image":
            image_size += len(item.data)
            if image_size > _IMAGE_DATA_LIMIT or image_count >= _IMAGE_COUNT_LIMIT:
                return ToolResult(output="MCP 工具返回的图片超过数量或 2 MB 上限", is_error=True)
            if item.mime_type not in _IMAGE_MIME_TYPES:
                return ToolResult(output="MCP 工具返回了不支持的图片类型", is_error=True)
            try:
                decoded = base64.b64decode(item.data, validate=True)
                if not decoded:
                    raise ValueError("empty image")
                with Image.open(io.BytesIO(decoded)) as image:
                    pixels = image.width * image.height
                    if pixels > _IMAGE_PIXEL_LIMIT or image_pixels + pixels > _IMAGE_TOTAL_PIXEL_LIMIT:
                        return ToolResult(output="MCP 工具返回的图片像素超过上限", is_error=True)
                    image_pixels += pixels
            except (binascii.Error, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
                return ToolResult(output="MCP 工具返回了无效的图片数据", is_error=True)
            image_count += 1
            blocks.append({
                "type": "image_url",
                "image_url": {"url": f"data:{item.mime_type};base64,{item.data}"},
            })
        else:
            unsupported.add(item.type)

    if not has_text and result.structured_content is not None:
        # A rough preflight avoids serializing a huge object at all. The actual
        # JSON encoding runs on a worker and is truncated to the model budget.
        budget = _OUTPUT_LIMIT
        pending = [iter((result.structured_content,))]
        while pending and budget >= 0:
            try:
                value = next(pending[-1])
            except StopIteration:
                pending.pop()
                continue
            budget -= 1
            if isinstance(value, str):
                budget -= len(value)
            elif isinstance(value, dict):
                pending.append(chain(value.keys(), value.values()))
            elif isinstance(value, (list, tuple)):
                pending.append(iter(value))
        if budget < 0:
            return ToolResult(output="MCP 工具返回的结构化结果超过文本上限", is_error=True)
        serialized = json.dumps(result.structured_content, ensure_ascii=False)
        available = _OUTPUT_LIMIT - len(_TRUNCATION_NOTE.encode("utf-8"))
        prefix = serialized[:available]
        encoded = prefix.encode("utf-8", errors="replace")
        blocks.append({"type": "text", "text": encoded[:available].decode("utf-8", errors="ignore")})
        truncated |= len(serialized) > len(prefix) or len(encoded) > available
    if truncated:
        blocks.append({"type": "text", "text": _TRUNCATION_NOTE})
    if unsupported:
        blocks.append({"type": "text", "text": f"\n[MCP 内容类型暂不支持：{', '.join(sorted(unsupported))}]"})
    first_media = next((index for index, block in enumerate(blocks) if block["type"] != "text"), None)
    if first_media is None:
        output = "".join(block["text"] for block in blocks) or "MCP 工具未返回文本"
        extra = None
    else:
        output = "".join(block["text"] for block in blocks[:first_media]) or "MCP 工具返回了图片"
        extra = blocks[first_media:]
    return ToolResult(output=output, is_error=bool(result.is_error or unsupported), extra_content=extra)


def _discovery_reason(error: BaseException) -> str:
    pending = [error]
    while pending:
        current = pending.pop()
        if "凭据已撤销" in str(current):
            return "凭据已撤销"
        if "401" in str(current):
            return "鉴权失败"
        if isinstance(current, (TimeoutError, httpx2.TimeoutException)):
            return "连接超时"
        if isinstance(current, BaseExceptionGroup):
            pending.extend(current.exceptions)
        if current.__cause__ is not None:
            pending.append(current.__cause__)
    return "连接或工具定义不可用，请检查服务和凭据"


def _call_reason(error: BaseException) -> str:
    pending = [error]
    while pending:
        current = pending.pop()
        if "401" in str(current) or "403" in str(current):
            return "鉴权失败，请更新凭据或检查访问权限"
        if isinstance(current, (TimeoutError, httpx2.TimeoutException)):
            return "连接超时，请稍后重试"
        if isinstance(current, MCPError):
            if current.code == -32602:
                return "MCP 服务拒绝参数，请检查工具输入"
            return f"MCP 服务返回错误码 {current.code}，请检查服务端日志"
        if isinstance(current, BaseExceptionGroup):
            pending.extend(current.exceptions)
        if current.__cause__ is not None:
            pending.append(current.__cause__)
    return "连接或服务异常，请检查 MCP 服务"


def _definition_sizes(tool: Tool, source_id: str) -> tuple[int, int]:
    schema_bytes = len(json.dumps(tool.input_schema))
    definition_bytes = len(json.dumps({
        "type": "function",
        "function": {
            "name": f"mcp_{source_id}__{tool.name}",
            "description": tool.description or tool.name,
            "parameters": tool.input_schema,
        },
    }))
    return schema_bytes, definition_bytes


def _has_external_refs(schema: Any) -> bool:
    pending = [schema]
    while pending:
        value = pending.pop()
        if isinstance(value, dict):
            for key in ("$ref", "$dynamicRef", "$recursiveRef"):
                ref = value.get(key)
                if not isinstance(ref, str):
                    continue
                if key != "$ref" or not ref.startswith("#"):
                    return True
                if ref == "#":
                    continue
                if not ref.startswith("#/"):
                    return True
                target = schema
                for token in unquote(ref[2:]).split("/"):
                    if re.search(r"~(?![01])", token):
                        return True
                    token = token.replace("~1", "/").replace("~0", "~")
                    if isinstance(target, dict) and token in target:
                        target = target[token]
                    elif isinstance(target, list) and token.isdecimal() and int(token) < len(target):
                        target = target[int(token)]
                    else:
                        return True
                if not isinstance(target, (dict, bool)):
                    return True
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)
    return False


def _inspect_source_page(
    page_tools: list[Tool], source_id: str, included: set[str] | None,
    seen_names: set[str], total_size: int,
) -> tuple[list[Tool], set[str], dict[str, int], set[str], int]:
    if len(seen_names) + len(page_tools) > 256:
        raise ValueError(f"MCP 来源 {source_id} 的工具数超过 256")
    selected: list[Tool] = []
    page_names: set[str] = set()
    schema_sizes: dict[str, int] = {}
    external_ref_tools: set[str] = set()
    for tool in page_tools:
        if len(tool.name) > 128 or len(tool.title or "") > 256 or len(tool.description or "") > 4_000:
            raise ValueError(f"MCP 来源 {source_id} 的工具定义过长")
        if tool.name in seen_names or tool.name in page_names:
            raise ValueError(f"MCP 来源 {source_id} 返回了重复工具名")
        page_names.add(tool.name)
        if included is not None and tool.name not in included:
            continue
        retained = Tool(
            name=tool.name, title=tool.title, description=tool.description,
            input_schema=tool.input_schema,
        )
        schema_bytes, definition_bytes = _definition_sizes(retained, source_id)
        if schema_bytes > _TOOL_SCHEMA_LIMIT:
            raise ValueError(f"MCP 来源 {source_id} 的工具参数定义过大")
        schema_sizes[tool.name] = definition_bytes
        total_size += len(retained.model_dump_json(by_alias=True).encode("utf-8"))
        if total_size > _SOURCE_SCHEMA_LIMIT:
            raise ValueError(f"MCP 来源 {source_id} 的工具定义总量过大")
        if _has_external_refs(tool.input_schema):
            external_ref_tools.add(tool.name)
        Draft202012Validator.check_schema(tool.input_schema)
        selected.append(retained)
    return selected, page_names, schema_sizes, external_ref_tools, total_size


async def _go_mcp_request(operation: str, source: dict[str, Any], **params: Any) -> dict[str, Any]:
    async with httpx2.AsyncClient(timeout=22.0, trust_env=False) as client:
        response = await client.post(
            f"http://127.0.0.1:18021/api/internal/session-mcp/{operation}",
            json={"source": {"url": source["url"], "bearer_token": source.get("bearer_token")}, **params},
        )
    payload = await asyncio.to_thread(response.json)
    if not isinstance(payload, dict):
        raise ValueError("MCP Go connector returned an invalid response")
    if response.status_code >= 400:
        message = str(payload.get("error", "MCP Go connector failed"))[:300]
        if payload.get("timed_out"):
            raise TimeoutError(message)
        code = payload.get("error_code")
        if isinstance(code, int) and not isinstance(code, bool):
            raise MCPError(code, message)
        raise ValueError(message)
    return payload


class McpSourceProvider:
    def __init__(
        self, source: dict[str, Any], tools: list[Tool], schema_sizes: dict[str, int],
        credential_loader: CredentialLoader | None = None,
        external_ref_tools: set[str] | None = None,
    ) -> None:
        self.source = source
        self.name = f"mcp_{source['id']}"
        self.tools = {tool.name: tool for tool in tools}
        self.schema_sizes = schema_sizes
        self.credential_loader = credential_loader
        self.external_ref_tools = external_ref_tools if external_ref_tools is not None else {
            tool.name for tool in tools if _has_external_refs(tool.input_schema)
        }

    @classmethod
    async def discover(cls, source: dict[str, Any], credential_loader: CredentialLoader | None = None) -> McpSourceProvider:
        if source.get("credential_revoked"):
            raise ValueError("MCP 凭据已撤销")
        tools: list[Tool] = []
        seen_names: set[str] = set()
        schema_sizes: dict[str, int] = {}
        external_ref_tools: set[str] = set()
        total_size = 0
        include = source.get("include_tools")
        included = set(include) if include is not None else None
        payload = await _go_mcp_request("discover", source)
        remote_tools = await asyncio.to_thread(
            lambda: [Tool.model_validate(value) for value in payload["tools"]],
        )
        selected, page_names, sizes, refs, total_size = await asyncio.to_thread(
            _inspect_source_page, remote_tools, source["id"], included, seen_names, total_size,
        )
        tools.extend(selected)
        seen_names.update(page_names)
        schema_sizes.update(sizes)
        external_ref_tools.update(refs)
        missing = set(include or ()) - seen_names
        missing_eager = set(source.get("eager_tools", ())) - seen_names
        if missing or missing_eager:
            raise ValueError(f"MCP 来源 {source['id']} 缺少已配置的工具：{', '.join(sorted(missing | missing_eager))}")
        if set(source.get("eager_tools", ())) - {tool.name for tool in tools}:
            raise ValueError(f"MCP 来源 {source['id']} 的 eager 工具被 include_tools 排除")
        return cls(source, tools, schema_sizes, credential_loader, external_ref_tools)

    def catalog(self) -> dict[str, Any]:
        """Persist the validated tool definitions without source credentials."""
        return {
            "tools": [tool.model_dump(by_alias=True, exclude_none=True) for tool in self.tools.values()],
            "schema_sizes": self.schema_sizes,
            "external_ref_tools": sorted(self.external_ref_tools),
        }

    @classmethod
    def from_catalog(
        cls, source: dict[str, Any], catalog: dict[str, Any],
        credential_loader: CredentialLoader | None = None,
    ) -> McpSourceProvider:
        tools = [Tool.model_validate(value) for value in catalog["tools"]]
        return cls(
            source, tools, dict(catalog["schema_sizes"]), credential_loader,
            set(catalog["external_ref_tools"]),
        )

    def list_tools(self) -> list[ToolSpec]:
        return [self.spec(tool) for tool in self.tools.values()]

    def spec(self, tool: Tool) -> ToolSpec:
        return ToolSpec(
            name=f"{self.name}:{tool.name}",
            display_name=tool.title or tool.name,
            description=tool.description or tool.name,
            parameters=tool.input_schema,
        )

    async def call_tool(
        self, tool_name: str, arguments: dict[str, Any], *, context: ToolCallContext
    ) -> ToolResult:
        result = await self._call_tool(tool_name, arguments, context=context)
        tool = self.tools.get(tool_name)
        if tool is not None:
            # Only catalog identity crosses the presentation boundary. Transport
            # configuration and rotating credentials remain provider-owned.
            result.metadata = {**(result.metadata or {}), "mcp_identity": {
                "server_id": self.source["id"], "tool_name": tool.name,
                "display_name": tool.title or tool.name,
            }}
        return result

    async def _call_tool(
        self, tool_name: str, arguments: dict[str, Any], *, context: ToolCallContext
    ) -> ToolResult:
        if context.mode == "planning":
            return ToolResult(output="规划模式不能调用外部 MCP 工具", is_error=True)
        tool = self.tools.get(tool_name)
        if tool is None:
            return ToolResult(output="MCP 工具不存在或未对本会话启用", is_error=True)
        if tool_name in self.external_ref_tools:
            return ToolResult(output="MCP 工具参数定义包含外部或无法解析的引用", is_error=True)
        # The MCP server owns argument validation. Never execute an untrusted
        # schema against agent arguments in the BA process.
        try:
            source = self.source
            if self.credential_loader is not None:
                current_token, revoked = await self.credential_loader(self.source["id"])
                if revoked:
                    return ToolResult(output="MCP 凭据已撤销，请更新凭据后重试", is_error=True)
                source = {**source, "bearer_token": current_token}
            payload = await _go_mcp_request("call", source, name=tool_name, arguments=arguments, meta={
                "blade_session_id": context.session_id,
                "blade_tool_call_id": context.tool_call_id,
            })
            result = await asyncio.to_thread(CallToolResult.model_validate, payload["result"])
            return await asyncio.to_thread(_format_result, result)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("MCP tool failed source=%s tool=%s error=%s", self.source["id"], tool_name, type(exc).__name__)
            return ToolResult(output=f"MCP 工具调用失败：{_call_reason(exc)}", is_error=True)


class LazyMcpProvider:
    name = "mcp_lazy"

    def __init__(
        self, providers: list[McpSourceProvider], eager_registered: set[str],
        notices: list[str],
    ) -> None:
        self.notices = notices
        self.tools: dict[str, tuple[McpSourceProvider, Tool]] = {
            f"{provider.source['id']}:{tool.name}": (provider, tool)
            for provider in providers
            for tool in provider.tools.values()
            if f"{provider.name}:{tool.name}" not in eager_registered
        }

    def list_tools(self) -> list[ToolSpec]:
        catalog = ", ".join(self.tools)[:1800]
        notices = f" {'; '.join(self.notices)}." if self.notices else ""
        return [
            ToolSpec("mcp_lazy:search_tools", "Search MCP tools", f"Search available MCP tools. Names: {catalog}.{notices}", {
                "type": "object", "properties": {"query": {"type": "string"}, "offset": {"type": "integer", "minimum": 0}},
            }),
            ToolSpec("mcp_lazy:inspect_tool", "Inspect MCP tool", "Read the full schema of a lazy MCP tool before calling it.", {
                "type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"],
            }),
            ToolSpec("mcp_lazy:call_tool", "Call MCP tool", "Call a lazy MCP tool using its inspected schema.", {
                "type": "object", "properties": {"name": {"type": "string"}, "arguments": {"type": "object"}}, "required": ["name", "arguments"],
            }),
        ]

    def _search_tools(self, query: str, offset: int) -> ToolResult:
        total = 0
        page: list[dict[str, str]] = []
        for name, (_, tool) in self.tools.items():
            if query and query not in name.casefold() and query not in (tool.description or "").casefold():
                continue
            if offset <= total < offset + 20:
                page.append({"name": name, "description": (tool.description or "")[:500]})
            total += 1
        return ToolResult(output=json.dumps({
            "total": total, "offset": offset, "items": page,
            "notices": self.notices,
        }, ensure_ascii=False))

    async def call_tool(self, tool_name: str, arguments: dict[str, Any], *, context: ToolCallContext) -> ToolResult:
        if context.mode == "planning":
            return ToolResult(output="规划模式不能调用外部 MCP 工具", is_error=True)
        if tool_name == "search_tools":
            query = str(arguments.get("query", "")).casefold().strip()
            offset = arguments.get("offset", 0)
            if not isinstance(offset, int) or offset < 0:
                return ToolResult(output="offset 必须是非负整数", is_error=True)
            return await asyncio.to_thread(self._search_tools, query, offset)
        name = arguments.get("name")
        entry = self.tools.get(name) if isinstance(name, str) else None
        if entry is None:
            return ToolResult(output="MCP 工具不存在或未对本会话启用", is_error=True)
        provider, tool = entry
        if tool_name == "inspect_tool":
            return ToolResult(output=json.dumps({"name": name, "description": tool.description, "input_schema": tool.input_schema}, ensure_ascii=False))
        if tool_name == "call_tool":
            params = arguments.get("arguments")
            if not isinstance(params, dict):
                return ToolResult(output="arguments 必须是对象", is_error=True)
            return await provider.call_tool(tool.name, params, context=context)
        return ToolResult(output="未知 MCP 内置工具", is_error=True)


async def discover_session_mcp_catalog(sources: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Resolve the complete tool list once, before a session is created."""

    async def discover(source: dict[str, Any]) -> tuple[str, dict[str, Any] | Exception]:
        started = time.perf_counter()
        try:
            provider = await asyncio.wait_for(
                McpSourceProvider.discover(source), timeout=_DISCOVERY_TIMEOUT,
            )
            return source["id"], await asyncio.to_thread(provider.catalog)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            return source["id"], exc
        finally:
            logger.info(
                "MCP discovery source=%s duration_ms=%.1f", source["id"],
                (time.perf_counter() - started) * 1000,
            )

    results = await asyncio.gather(*(discover(source) for source in sources))
    for source_id, result in results:
        if isinstance(result, Exception):
            raise ValueError(f"MCP 来源 {source_id} 的工具发现失败：{_discovery_reason(result)}") from result
    return {source_id: result for source_id, result in results if isinstance(result, dict)}


async def load_session_mcp_tools(
    registry: MutableLoopToolRegistry, sources: list[dict[str, Any]],
    catalogs: dict[str, dict[str, Any]],
    *, credential_loader: CredentialLoader | None = None,
    allowed_tools: frozenset[str] | None = None,
    excluded_tools: set[str] | None = None,
) -> None:
    await asyncio.to_thread(
        load_session_mcp_tools_from_catalog, registry, sources, catalogs,
        credential_loader=credential_loader, allowed_tools=allowed_tools,
        excluded_tools=excluded_tools,
    )


def load_session_mcp_tools_from_catalog(
    registry: MutableLoopToolRegistry, sources: list[dict[str, Any]],
    catalogs: dict[str, dict[str, Any]],
    *, credential_loader: CredentialLoader | None = None,
    allowed_tools: frozenset[str] | None = None,
    excluded_tools: set[str] | None = None,
) -> None:
    """Register an already validated catalog; call off the event loop."""
    if not sources:
        return
    excluded = excluded_tools or set()

    def permitted(runtime_name: str) -> bool:
        return runtime_name not in excluded and (allowed_tools is None or runtime_name in allowed_tools)

    missing = {source["id"] for source in sources} - catalogs.keys()
    if missing:
        raise ValueError(f"MCP 工具快照缺失：{', '.join(sorted(missing))}")
    providers = [
        McpSourceProvider.from_catalog(source, catalogs[source["id"]], credential_loader)
        for source in sources
    ]
    for provider in providers:
        provider.tools = {
            name: tool for name, tool in provider.tools.items()
            if permitted(provider.spec(tool).name)
        }
    entries: list[DynamicToolEntry] = []
    llm_names: set[str] = set()
    eager_registered: set[str] = set()
    eager_schema_size = 0
    overflow = 0
    name_conflicts = 0
    eager_candidates = [
        (provider, tool)
        for provider in providers
        for tool in provider.tools.values()
        if provider.source.get("exposure", "lazy") == "eager"
        or tool.name in provider.source.get("eager_tools", [])
    ]
    # Explicit eager selections take priority over a source-wide eager setting.
    eager_candidates.sort(key=lambda item: (
        item[1].name not in item[0].source.get("eager_tools", []),
        item[0].source["id"], item[1].name,
    ))
    for provider, tool in eager_candidates:
        spec = provider.spec(tool)
        if tool.name in provider.external_ref_tools:
            continue
        if registry.get_tool_spec(spec.name) is not None:
            name_conflicts += 1
            continue
        size = provider.schema_sizes[tool.name]
        if len(eager_registered) >= _EAGER_TOOL_LIMIT or eager_schema_size + size > _EAGER_SCHEMA_LIMIT:
            overflow += 1
            continue
        base_name = re.sub(r"[^A-Za-z0-9_-]", "_", f"mcp_{provider.source['id']}__{tool.name}")
        digest = hashlib.sha256(spec.name.encode()).hexdigest()[:16]
        llm_name = f"{base_name[:47]}_{digest}"
        if llm_name in llm_names or registry.resolve_from_llm(llm_name) is not None:
            name_conflicts += 1
            continue
        llm_names.add(llm_name)
        eager_registered.add(spec.name)
        eager_schema_size += size
        entries.append(DynamicToolEntry(spec.name, llm_name, spec, provider, tool.name))
    notices = [f"{overflow} 个工具超过 eager 预算，已通过 lazy 目录提供"] if overflow else []
    if name_conflicts:
        notices.append(f"{name_conflicts} 个工具的函数名冲突，已通过 lazy 目录提供")
    lazy = LazyMcpProvider(providers, eager_registered, notices)
    if lazy.tools or lazy.notices:
        for spec in lazy.list_tools():
            if not permitted(spec.name):
                continue
            if registry.get_tool_spec(spec.name) is not None:
                continue
            local_name = spec.name.partition(":")[2]
            llm_base = f"mcp_lazy__{local_name}"
            llm_name = llm_base
            suffix = 2
            while llm_name in llm_names or registry.resolve_from_llm(llm_name) is not None:
                llm_name = f"{llm_base}_{suffix}"
                suffix += 1
            llm_names.add(llm_name)
            entries.append(DynamicToolEntry(spec.name, llm_name, spec, lazy, local_name))
    registry.load_dynamic_tools(entries)
