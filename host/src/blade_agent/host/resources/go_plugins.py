"""Cold installation publication to the Go plugin owner."""
from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from typing import Any

import httpx2

from .mcp_apps import MCPAppCallbackError

logger = logging.getLogger(__name__)


class GoPluginPublisher:
    def __init__(self, workspace: Path) -> None:
        self._workspace = workspace
        self._catalog_tasks: set[asyncio.Task[None]] = set()

    async def request(self, operation: str, payload: dict[str, Any]) -> Any:
        key = await asyncio.to_thread((self._workspace / ".runner-service-key").read_bytes)
        if len(key) != 32:
            raise ValueError("插件服务身份不可用")
        timeout = 30 if operation in {"publish", "list", "search-catalog", "session-tools"} else 150
        async with httpx2.AsyncClient(timeout=timeout, trust_env=False) as client:
            response = await client.post(
                f"http://127.0.0.1:18021/api/internal/runner/plugins/{operation}",
                headers={"Authorization": "Bearer " + key.hex()}, json=payload,
            )
        if response.status_code != 200:
            raise ValueError("插件服务暂不可用，请重试")
        return await asyncio.to_thread(response.json)

    async def installed(self, session_id: str, items: list[Any]) -> None:
        await self.request("publish", {"session_id": session_id, "installed": [
            {"name": item.name, "digest": item.digest} for item in items
        ]})

    async def package(self, session_id: str, name: str, digest: str, root: Path) -> None:
        await self.request("publish", {"session_id": session_id, "plugin": name,
                                       "digest": digest, "package": str(root)})

    def schedule_catalog(self, session_id: str, name: str) -> asyncio.Task[None]:
        """Installation/configuration returns without waiting for cold discovery."""
        task = asyncio.create_task(self.prepare_catalog(session_id, name))
        self._catalog_tasks.add(task)
        task.add_done_callback(self._catalog_tasks.discard)
        return task

    async def close(self) -> None:
        tasks = list(self._catalog_tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def prepare_catalog(self, session_id: str, name: str) -> None:
        try:
            await self.request("prepare-catalog", {"session_id": session_id, "source": name})
        except (ValueError, OSError, httpx2.HTTPError):
            # Metadata discovery must not block installation of independent Skills
            # or filling in configuration. Search reports the missing directory.
            logger.warning("plugin tool catalog preparation unavailable: %s", name, exc_info=True)


class GoPluginApps(GoPluginPublisher):
    """Existing App archive callbacks call the sole Go admission boundary."""

    async def check(self, session_id: str, source: str) -> None:
        try:
            await self.request("app-inspect", {"session_id": session_id, "source": source})
        except (ValueError, OSError, httpx2.HTTPError) as exc:
            raise MCPAppCallbackError("插件暂时不可用，请检查登录状态和会话选择") from exc

    async def call_tool(self, session_id: str, source: str, tool: str, arguments: dict[str, Any]) -> Any:
        return await self.request("app-run", {"session_id": session_id, "source": source,
                                              "tool": tool, "arguments": arguments})
