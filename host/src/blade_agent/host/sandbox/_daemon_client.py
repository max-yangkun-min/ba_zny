"""Unix socket client for sandbox blade daemon."""

from __future__ import annotations

import asyncio
import base64
import struct
import json
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.execution import LsEntry

from ._docker_stats import record_docker_client_call


class SandboxDaemonError(RuntimeError):
    pass


@dataclass(frozen=True, slots=True)
class SandboxDaemonClient:
    socket_path: Path

    async def ping(self) -> None:
        await self._call("ping")

    async def write_file(self, path: str, content: bytes) -> None:
        await self._call(
            "write_file",
            {
                "path": path,
                "content_base64": base64.b64encode(content).decode("ascii"),
            },
        )

    async def read_file(self, path: str) -> bytes:
        result = await self._call("read_file", {"path": path})
        content_base64 = str(result.get("content_base64") or "")
        return base64.b64decode(content_base64)

    async def list_dir(self, path: str) -> list[LsEntry]:
        result = await self._call("list_dir", {"path": path})
        rows = result if isinstance(result, list) else []
        return [
            LsEntry(
                name=str(row.get("name") or ""),
                is_dir=bool(row.get("is_dir")),
                size=int(row.get("size") or 0),
            )
            for row in rows
        ]

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        result = await self._call(
            "execute_command",
            {
                "command": command,
                "cwd": cwd,
                "timeout_sec": timeout,
                "env": env or {},
            },
        )
        return result if isinstance(result, dict) else {}

    async def _call(self, method: str, params: dict[str, Any] | None = None) -> Any:
        started = time.perf_counter()
        try:
            reader, writer = await asyncio.open_unix_connection(str(self.socket_path))
        except Exception as exc:
            duration_ms = (time.perf_counter() - started) * 1000.0
            record_docker_client_call(
                f"daemon.rpc.{method}.connect_failed",
                duration_ms=duration_ms,
            )
            raise SandboxDaemonError(f"connect daemon failed: {exc}") from exc
        try:
            payload = {"method": method}
            if params is not None:
                payload["params"] = params
            writer.write(json.dumps(payload, ensure_ascii=False).encode("utf-8") + b"\n")
            await writer.drain()
            header = await reader.readexactly(4)
            payload_size = struct.unpack(">I", header)[0]
            raw = await reader.readexactly(payload_size)
            if not raw:
                duration_ms = (time.perf_counter() - started) * 1000.0
                record_docker_client_call(
                    f"daemon.rpc.{method}.empty_response",
                    duration_ms=duration_ms,
                )
                raise SandboxDaemonError("daemon returned empty response")
            response = json.loads(raw.decode("utf-8"))
            if not bool(response.get("ok")):
                duration_ms = (time.perf_counter() - started) * 1000.0
                record_docker_client_call(
                    f"daemon.rpc.{method}.response_failed",
                    duration_ms=duration_ms,
                )
                raise SandboxDaemonError(str(response.get("error") or "daemon call failed"))
            duration_ms = (time.perf_counter() - started) * 1000.0
            record_docker_client_call(f"daemon.rpc.{method}.ok", duration_ms=duration_ms)
            return response.get("result")
        finally:
            writer.close()
            await writer.wait_closed()
