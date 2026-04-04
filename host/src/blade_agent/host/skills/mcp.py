"""MCP registry and client helpers for skill tools."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import socket
from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote

import uvicorn
from mcp import ClientSession
from mcp.client.sse import sse_client
from mcp.client.streamable_http import streamable_http_client
from starlette.responses import JSONResponse

from .loader import ToolDef, _extract_schema, _sanitize, ensure_dirs_on_path, find_tools_py, load_langchain_tools

logger = logging.getLogger(__name__)
_SKILL_PATH_RE = re.compile(r"^/skills/([^/]+)/mcp(/.*)?$")


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _mcp_schema_to_tooldef(tool: Any) -> ToolDef:
    params = tool.inputSchema if tool.inputSchema else {"type": "object", "properties": {}}
    return ToolDef(
        name=tool.name,
        description=(tool.description or "").strip()[:800],
        parameters=params,
    )


def _create_mcp_handler(lc_tools: list[Any], skill_dir_name: str) -> Any:
    from mcp.server import Server
    from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
    from mcp.types import TextContent, Tool as McpToolType

    server = Server(skill_dir_name)
    lc_registry: dict[str, Any] = {}
    tool_schemas: list[McpToolType] = []

    for lc_tool in lc_tools:
        lc_registry[lc_tool.name] = lc_tool
        tool_schemas.append(
            McpToolType(
                name=lc_tool.name,
                description=(lc_tool.description or "").strip()[:800],
                inputSchema=_extract_schema(lc_tool),
            )
        )

    @server.list_tools()
    async def list_tools() -> list[McpToolType]:
        return tool_schemas

    @server.call_tool()
    async def call_tool(name: str, arguments: dict[str, Any]) -> list[TextContent]:
        lc_tool = lc_registry.get(name)
        if lc_tool is None:
            return [TextContent(type="text", text=json.dumps({"error": f"Tool '{name}' not found"}))]
        try:
            result = await lc_tool.ainvoke(arguments)
            if isinstance(result, dict):
                text = json.dumps(_sanitize(result), ensure_ascii=False, default=str)
            else:
                text = str(result)
            return [TextContent(type="text", text=text)]
        except Exception as exc:
            return [
                TextContent(
                    type="text",
                    text=json.dumps({"error": str(exc), "tool": name}, ensure_ascii=False),
                )
            ]

    return StreamableHTTPSessionManager(app=server, stateless=True, json_response=True)


class _SkillRouter:
    def __init__(self, search_dirs: list[Path]) -> None:
        self._search_dirs = search_dirs
        self._handlers: dict[str, Any | None] = {}
        self._running_ctxs: list[Any] = []
        self._lock = asyncio.Lock()
        ensure_dirs_on_path(search_dirs)

    async def load_skill(self, skill_name: str) -> bool:
        if skill_name in self._handlers:
            return self._handlers[skill_name] is not None
        async with self._lock:
            if skill_name in self._handlers:
                return self._handlers[skill_name] is not None
            tools_py = find_tools_py(self._search_dirs, skill_name)
            if tools_py is None:
                self._handlers[skill_name] = None
                return False
            lc_tools = load_langchain_tools(tools_py, skill_name, pkg_prefix="_mcp_stub_pkg_")
            if not lc_tools:
                self._handlers[skill_name] = None
                return False
            handler = _create_mcp_handler(lc_tools, skill_name)
            ctx = handler.run()
            await ctx.__aenter__()
            self._running_ctxs.append(ctx)
            self._handlers[skill_name] = handler
            return True

    async def cleanup(self) -> None:
        for ctx in self._running_ctxs:
            try:
                await ctx.__aexit__(None, None, None)
            except Exception:
                pass
        self._running_ctxs.clear()
        self._handlers.clear()

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] == "lifespan":
            while True:
                message = await receive()
                if message["type"] == "lifespan.startup":
                    await send({"type": "lifespan.startup.complete"})
                elif message["type"] == "lifespan.shutdown":
                    await send({"type": "lifespan.shutdown.complete"})
                    return
            return

        if scope["type"] != "http":
            return
        path = scope.get("path", "")
        match = _SKILL_PATH_RE.match(path)
        if not match:
            response = JSONResponse({"error": "Not found"}, status_code=404)
            await response(scope, receive, send)
            return

        skill_name = unquote(match.group(1))
        remainder = match.group(2) or "/"
        handler = self._handlers.get(skill_name)
        if handler is None:
            response = JSONResponse({"error": f"No tools for skill '{skill_name}'"}, status_code=404)
            await response(scope, receive, send)
            return
        inner_scope = dict(scope, path=remainder)
        await handler.handle_request(inner_scope, receive, send)


class _ServerHandle:
    def __init__(self, url: str, server: uvicorn.Server, task: asyncio.Task[Any], router: _SkillRouter) -> None:
        self.url = url
        self.server = server
        self.task = task
        self.router = router


class McpRegistry:
    """Host a unified MCP server for skill tools."""

    def __init__(self, search_dirs: list[Path]) -> None:
        self._search_dirs = search_dirs
        self._handle: _ServerHandle | None = None

    async def _start_server(self) -> _ServerHandle:
        if self._handle is not None:
            return self._handle
        router = _SkillRouter(self._search_dirs)
        port = _find_free_port()
        config = uvicorn.Config(router, host="127.0.0.1", port=port, log_level="warning")
        server = uvicorn.Server(config)
        task = asyncio.create_task(server.serve())
        for _ in range(50):
            if server.started:
                break
            await asyncio.sleep(0.1)
        self._handle = _ServerHandle(f"http://127.0.0.1:{port}", server, task, router)
        return self._handle

    async def ensure_server(self, skill_dir_name: str) -> str | None:
        handle = await self._start_server()
        has_tools = await handle.router.load_skill(skill_dir_name)
        if not has_tools:
            return None
        return f"{handle.url}/skills/{quote(skill_dir_name, safe='')}/mcp"

    async def stop_all(self) -> None:
        if self._handle is None:
            return
        handle = self._handle
        self._handle = None
        await handle.router.cleanup()
        handle.server.should_exit = True
        try:
            await asyncio.wait_for(handle.task, timeout=5)
        except (asyncio.TimeoutError, Exception):
            handle.task.cancel()


class McpClient:
    """Connect to a single MCP endpoint."""

    def __init__(self) -> None:
        self._session: ClientSession | None = None
        self._exit_stack: AsyncExitStack | None = None
        self._tool_names: set[str] = set()
        self._tool_defs: list[ToolDef] = []

    async def connect(self, url: str, *, transport: str = "streamable-http") -> None:
        self._exit_stack = AsyncExitStack()
        await self._exit_stack.__aenter__()
        if transport == "sse":
            read_stream, write_stream = await self._exit_stack.enter_async_context(sse_client(url))
        else:
            read_stream, write_stream, _ = await self._exit_stack.enter_async_context(
                streamable_http_client(url)
            )
        self._session = await self._exit_stack.enter_async_context(
            ClientSession(read_stream, write_stream)
        )
        await self._session.initialize()
        result = await self._session.list_tools()
        self._tool_defs = [_mcp_schema_to_tooldef(tool) for tool in result.tools]
        self._tool_names = {tool.name for tool in self._tool_defs}

    def list_tools(self) -> list[ToolDef]:
        return list(self._tool_defs)

    def has_tool(self, name: str) -> bool:
        return name in self._tool_names

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> str:
        if self._session is None:
            return json.dumps({"error": "MCP client not connected"}, ensure_ascii=False)
        if name not in self._tool_names:
            return json.dumps({"error": f"Tool '{name}' not found in MCP server"}, ensure_ascii=False)
        try:
            result = await self._session.call_tool(name, arguments)
            parts: list[str] = []
            for item in result.content:
                if hasattr(item, "text"):
                    parts.append(item.text)  # type: ignore[union-attr]
                else:
                    parts.append(str(item))
            return "\n".join(parts) if parts else ""
        except Exception as exc:
            return json.dumps({"error": str(exc), "tool": name}, ensure_ascii=False)

    async def close(self) -> None:
        if self._exit_stack is not None:
            await self._exit_stack.aclose()
            self._exit_stack = None
        self._session = None
        self._tool_names.clear()
        self._tool_defs.clear()
