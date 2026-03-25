"""MCP client: connect to MCP servers, discover tools, call tools."""

from __future__ import annotations

import json
import logging
from contextlib import AsyncExitStack
from typing import Any

from mcp import ClientSession
from mcp.client.sse import sse_client
from mcp.client.streamable_http import streamable_http_client

from .tool_loader import ToolDef

logger = logging.getLogger(__name__)


def _mcp_schema_to_tooldef(tool: Any) -> ToolDef:
    """Convert an MCP tool object to our ToolDef."""
    params = (
        tool.inputSchema if tool.inputSchema else {"type": "object", "properties": {}}
    )
    return ToolDef(
        name=tool.name,
        description=(tool.description or "").strip()[:800],
        parameters=params,
    )


class McpClient:
    """Connects to a single MCP server and provides tool listing + calling."""

    def __init__(self) -> None:
        self._session: ClientSession | None = None
        self._exit_stack: AsyncExitStack | None = None
        self._tool_names: set[str] = set()
        self._tool_defs: list[ToolDef] = []

    async def connect(self, url: str, *, transport: str = "streamable-http") -> None:
        """Connect to an MCP server. Supports 'sse' and 'streamable-http' transports."""
        self._exit_stack = AsyncExitStack()
        await self._exit_stack.__aenter__()

        if transport == "sse":
            read_stream, write_stream = await self._exit_stack.enter_async_context(
                sse_client(url)
            )
        else:
            read_stream, write_stream, _ = await self._exit_stack.enter_async_context(
                streamable_http_client(url)
            )

        self._session = await self._exit_stack.enter_async_context(
            ClientSession(read_stream, write_stream)
        )
        await self._session.initialize()

        # Cache tool definitions
        result = await self._session.list_tools()
        self._tool_defs = [_mcp_schema_to_tooldef(t) for t in result.tools]
        self._tool_names = {td.name for td in self._tool_defs}
        logger.info(
            "MCP client connected to %s, %d tools discovered", url, len(self._tool_defs)
        )

    def list_tools(self) -> list[ToolDef]:
        return list(self._tool_defs)

    def has_tool(self, name: str) -> bool:
        return name in self._tool_names

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> str:
        """Call a tool and return the result as a string."""
        if not self._session:
            return json.dumps({"error": "MCP client not connected"})
        if name not in self._tool_names:
            return json.dumps({"error": f"Tool '{name}' not found in MCP server"})
        try:
            result = await self._session.call_tool(name, arguments)
            # MCP returns content as a list of content objects
            parts = []
            for item in result.content:
                if hasattr(item, "text"):
                    parts.append(item.text)  # type: ignore[union-attr]
                else:
                    parts.append(str(item))
            return "\n".join(parts) if parts else ""
        except Exception as e:
            return json.dumps({"error": str(e), "tool": name})

    async def close(self) -> None:
        if self._exit_stack:
            await self._exit_stack.aclose()
            self._exit_stack = None
        self._session = None
        self._tool_names.clear()
        self._tool_defs.clear()
