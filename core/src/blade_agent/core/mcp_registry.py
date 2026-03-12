"""MCP registry: unified server hosting all skill tools on sub-paths.

Each skill is served at ``/skills/{skill_dir_name}/mcp`` with lazy loading --
tools are imported only on first access.  All skills share a single uvicorn
process and port.

TODO: Replace with remote MCP registry client when available.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import socket
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote

import uvicorn
from starlette.responses import JSONResponse

from .tool_loader import (
    _extract_schema,
    _sanitize,
    ensure_dirs_on_path,
    find_tools_py,
    load_langchain_tools,
)

logger = logging.getLogger(__name__)

_SKILL_PATH_RE = re.compile(r"^/skills/([^/]+)/mcp(/.*)?$")


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _create_mcp_handler(lc_tools: list[Any], skill_dir_name: str) -> Any:
    """Create an MCP StreamableHTTPSessionManager wrapping LangChain tools."""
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
    async def list_tools():
        return tool_schemas

    @server.call_tool()
    async def call_tool(name: str, arguments: dict) -> list[TextContent]:
        lc_tool = lc_registry.get(name)
        if lc_tool is None:
            return [
                TextContent(
                    type="text", text=json.dumps({"error": f"Tool '{name}' not found"})
                )
            ]
        try:
            result = await lc_tool.ainvoke(arguments)
            if isinstance(result, dict):
                text = json.dumps(_sanitize(result), ensure_ascii=False, default=str)
            else:
                text = str(result)
            return [TextContent(type="text", text=text)]
        except Exception as e:
            return [
                TextContent(
                    type="text", text=json.dumps({"error": str(e), "tool": name})
                )
            ]

    return StreamableHTTPSessionManager(app=server, stateless=True, json_response=True)


# ---------------------------------------------------------------------------
# ASGI router: dispatches /skills/{name}/mcp/* to per-skill MCP handlers
# ---------------------------------------------------------------------------


class _SkillRouter:
    """ASGI app routing ``/skills/{name}/mcp`` to per-skill MCP handlers.

    Handlers are created lazily via :meth:`load_skill` -- called by
    :class:`McpRegistry` before the first MCP client connects.
    """

    def __init__(self, search_dirs: list[Path]) -> None:
        self._search_dirs = search_dirs
        self._handlers: dict[str, Any | None] = {}  # skill -> session_manager | None
        self._running_ctxs: list[Any] = []
        self._lock = asyncio.Lock()
        ensure_dirs_on_path(search_dirs)

    async def load_skill(self, skill_name: str) -> bool:
        """Load a skill's tools (lazy, idempotent). Returns True if the skill has tools."""
        if skill_name in self._handlers:
            return self._handlers[skill_name] is not None

        async with self._lock:
            # Double-check after acquiring lock
            if skill_name in self._handlers:
                return self._handlers[skill_name] is not None

            tools_py = find_tools_py(self._search_dirs, skill_name)
            if tools_py is None:
                self._handlers[skill_name] = None
                return False

            lc_tools = load_langchain_tools(
                tools_py, skill_name, pkg_prefix="_mcp_stub_pkg_"
            )
            if not lc_tools:
                self._handlers[skill_name] = None
                return False

            handler = _create_mcp_handler(lc_tools, skill_name)
            ctx = handler.run()
            await ctx.__aenter__()
            self._running_ctxs.append(ctx)
            self._handlers[skill_name] = handler
            logger.info("Loaded %d MCP tools for skill '%s'", len(lc_tools), skill_name)
            return True

    async def cleanup(self) -> None:
        """Stop all running session managers."""
        for ctx in self._running_ctxs:
            try:
                await ctx.__aexit__(None, None, None)
            except Exception:
                pass
        self._running_ctxs.clear()
        self._handlers.clear()

    # -- ASGI interface --

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        if scope["type"] == "lifespan":
            # Acknowledge lifespan events; actual cleanup is done by McpRegistry.stop_all()
            while True:
                msg = await receive()
                if msg["type"] == "lifespan.startup":
                    await send({"type": "lifespan.startup.complete"})
                elif msg["type"] == "lifespan.shutdown":
                    await send({"type": "lifespan.shutdown.complete"})
                    return
            return

        if scope["type"] != "http":
            return

        path = scope.get("path", "")
        m = _SKILL_PATH_RE.match(path)
        if not m:
            resp = JSONResponse({"error": "Not found"}, status_code=404)
            await resp(scope, receive, send)
            return

        skill_name = unquote(m.group(1))
        remainder = m.group(2) or "/"

        handler = self._handlers.get(skill_name)
        if handler is None:
            resp = JSONResponse(
                {"error": f"No tools for skill '{skill_name}'"},
                status_code=404,
            )
            await resp(scope, receive, send)
            return

        # Strip /skills/{name}/mcp prefix so the MCP handler sees its own root
        inner_scope = dict(scope, path=remainder)
        await handler.handle_request(inner_scope, receive, send)


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


class _ServerHandle:
    """Tracks the single running unified server."""

    def __init__(
        self, url: str, server: uvicorn.Server, task: asyncio.Task, router: _SkillRouter
    ) -> None:
        self.url = url
        self.server = server
        self.task = task
        self.router = router


class McpRegistry:
    """Unified MCP server hosting all skills on sub-paths with lazy loading.

    URL pattern: ``http://127.0.0.1:{port}/skills/{skill_dir_name}/mcp``

    TODO: Replace with remote MCP registry client when available.
    """

    def __init__(self, search_dirs: list[Path]) -> None:
        self._search_dirs = search_dirs
        self._handle: _ServerHandle | None = None

    async def _start_server(self) -> _ServerHandle:
        """Start the unified server if not already running."""
        if self._handle is not None:
            return self._handle

        router = _SkillRouter(self._search_dirs)
        port = _find_free_port()
        config = uvicorn.Config(
            router, host="127.0.0.1", port=port, log_level="warning"
        )
        server = uvicorn.Server(config)
        task = asyncio.create_task(server.serve())

        for _ in range(50):
            if server.started:
                break
            await asyncio.sleep(0.1)
        else:
            logger.warning("Unified MCP server did not start in time")

        base_url = f"http://127.0.0.1:{port}"
        self._handle = _ServerHandle(base_url, server, task, router)
        logger.info("Unified MCP server started at %s", base_url)
        return self._handle

    async def ensure_server(self, skill_dir_name: str) -> str | None:
        """Ensure skill tools are loaded and return the MCP endpoint URL.

        Returns ``None`` if the skill has no ``tools.py`` or no tools.
        """
        handle = await self._start_server()
        has_tools = await handle.router.load_skill(skill_dir_name)
        if not has_tools:
            return None
        return f"{handle.url}/skills/{quote(skill_dir_name, safe='')}/mcp"

    async def stop_all(self) -> None:
        """Stop the unified server and release all resources."""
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
