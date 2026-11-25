"""Cold HTTP MCP discovery while creating a session; execution lives in Go."""
from __future__ import annotations

import asyncio
import json
import re
from typing import Any

import httpx2
from jsonschema import Draft202012Validator
from jsonschema.exceptions import SchemaError
from mcp.types import Tool


class SessionMcpDiscoveryError(ValueError):
    """The MCP source could not supply a usable catalog."""


class SessionMcpConfigurationError(ValueError):
    """The requested tools are absent from a discovered catalog."""

    def __init__(self, source: dict[str, Any], missing: list[str], discovered_count: int):
        super().__init__("MCP 来源缺少已配置工具，请核对工具名单后重新提交。")
        credential = source.get("bearer_token")
        source_id = source["id"]
        self.source_id = (
            source_id
            if re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,31}", source_id)
            and (not credential or credential not in source_id)
            else "[redacted]"
        )
        # Request tool names can contain arbitrary text. Only expose plain identifiers.
        self.missing_tools = [
            name for name in missing
            if re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", name)
            and (not credential or credential not in name)
        ][:10]
        self.missing_count = len(missing)
        self.discovered_count = discovered_count


async def discover_session_mcp_catalog(sources: list[dict[str, Any]], *, user_id: str = "") -> dict[str, dict[str, Any]]:
    """Validate user-selected sources before persisting a new session.

    The source URL is only used here for initial discovery. Each later tool
    request goes through Go admission using its persisted session source ID.
    """
    async def discover(source: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        connection_error = "MCP 来源连接或工具定义不可用，请检查服务和凭据"
        try:
            async with httpx2.AsyncClient(timeout=22, trust_env=False) as client:
                response = await client.post(
                    "http://127.0.0.1:18021/api/internal/session-mcp/discover",
                    json={"user_id": user_id, "source": {"url": source["url"], "bearer_token": source.get("bearer_token")}},
                )
        except httpx2.RequestError as exc:
            raise SessionMcpDiscoveryError(connection_error) from exc
        if response.status_code != 200:
            raise SessionMcpDiscoveryError(connection_error)
        return source["id"], await asyncio.to_thread(_catalog_from_response, source, response)

    results = await asyncio.gather(*(discover(source) for source in sources))
    return dict(results)


def _catalog_from_response(source: dict[str, Any], response: httpx2.Response) -> dict[str, Any]:
    try:
        payload = response.json()
    except ValueError as exc:
        raise SessionMcpDiscoveryError("MCP 工具目录格式无效") from exc
    if not isinstance(payload, dict):
        raise SessionMcpDiscoveryError("MCP 工具目录格式无效")
    return _catalog(source, payload.get("tools"))


def _catalog(source: dict[str, Any], raw: Any) -> dict[str, Any]:
    if not isinstance(raw, list) or len(raw) > 256:
        raise SessionMcpDiscoveryError("MCP 工具目录不可用或超过上限")
    try:
        tools = [Tool.model_validate(value) for value in raw]
    except ValueError as exc:
        raise SessionMcpDiscoveryError("MCP 工具定义格式无效") from exc
    include = source.get("include_tools")
    names: set[str] = set()
    selected: list[dict[str, Any]] = []
    size = 0
    for tool in tools:
        if not tool.name or len(tool.name) > 128 or tool.name in names:
            raise SessionMcpDiscoveryError("MCP 工具名称无效或重复")
        names.add(tool.name)
        if include is not None and tool.name not in include:
            continue
        schema = json.dumps(tool.input_schema).encode()
        if len(schema) > 32000:
            raise SessionMcpDiscoveryError("MCP 工具参数定义超过上限")
        try:
            Draft202012Validator.check_schema(tool.input_schema)
        except SchemaError as exc:
            raise SessionMcpDiscoveryError("MCP 工具参数定义无效") from exc
        wire = tool.model_dump(mode="json", by_alias=True, exclude_none=True)
        size += len(json.dumps(wire).encode())
        if size > 512000:
            raise SessionMcpDiscoveryError("MCP 工具目录超过上限")
        selected.append(wire)
    missing = sorted(set(include or ()) - names)
    if missing:
        raise SessionMcpConfigurationError(source, missing, len(names))
    return {"tools": selected}
