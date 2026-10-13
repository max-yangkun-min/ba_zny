"""Cold HTTP MCP discovery while creating a session; execution lives in Go."""
from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx2
from jsonschema import Draft202012Validator
from mcp.types import Tool


async def discover_session_mcp_catalog(sources: list[dict[str, Any]], *, user_id: str = "") -> dict[str, dict[str, Any]]:
    """Validate user-selected sources before persisting a new session.

    The source URL is only used here for initial discovery. Each later tool
    request goes through Go admission using its persisted session source ID.
    """
    async def discover(source: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        async with httpx2.AsyncClient(timeout=22, trust_env=False) as client:
            response = await client.post(
                "http://127.0.0.1:18021/api/internal/session-mcp/discover",
                json={"user_id": user_id, "source": {"url": source["url"], "bearer_token": source.get("bearer_token")}},
            )
        if response.status_code != 200:
            raise ValueError("MCP 来源连接或工具定义不可用，请检查服务和凭据")
        payload = await asyncio.to_thread(response.json)
        return source["id"], await asyncio.to_thread(_catalog, source, payload.get("tools"))

    results = await asyncio.gather(*(discover(source) for source in sources))
    return dict(results)


def _catalog(source: dict[str, Any], raw: Any) -> dict[str, Any]:
    if not isinstance(raw, list) or len(raw) > 256:
        raise ValueError("MCP 工具目录不可用或超过上限")
    tools = [Tool.model_validate(value) for value in raw]
    include = source.get("include_tools")
    names: set[str] = set()
    selected: list[dict[str, Any]] = []
    size = 0
    for tool in tools:
        if not tool.name or len(tool.name) > 128 or tool.name in names:
            raise ValueError("MCP 工具名称无效或重复")
        names.add(tool.name)
        if include is not None and tool.name not in include:
            continue
        schema = json.dumps(tool.input_schema).encode()
        if len(schema) > 32000:
            raise ValueError("MCP 工具参数定义超过上限")
        Draft202012Validator.check_schema(tool.input_schema)
        wire = tool.model_dump(mode="json", by_alias=True, exclude_none=True)
        size += len(json.dumps(wire).encode())
        if size > 512000:
            raise ValueError("MCP 工具目录超过上限")
        selected.append(wire)
    if set(include or ()) - names:
        raise ValueError("MCP 来源缺少已配置工具")
    return {"tools": selected}
