"""Local filesystem-backed sandbox provider implementation."""

from __future__ import annotations

import asyncio
import contextlib
import os
import uuid
from pathlib import Path
from typing import Mapping

from .protocol import ExecuteResult, LsEntry


class LocalSandboxProvider:
    """本地沙盒实现。第三方开发者可参考此类实现 Docker 等其他沙盒。"""

    def __init__(
        self,
        root: Path,
        *,
        max_output_bytes: int = 100 * 1024,
        sandbox_id: str | None = None,
    ) -> None:
        self._root = root.resolve()
        self._root.mkdir(parents=True, exist_ok=True)
        self._max_output_bytes = max_output_bytes
        self._id = sandbox_id or f"local-{uuid.uuid4().hex}"

    @property
    def id(self) -> str:
        return self._id

    @property
    def root(self) -> Path:
        return self._root

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",  # 本地模式忽略
    ) -> ExecuteResult:
        actual_cwd = self._root / cwd
        proc = await asyncio.create_subprocess_shell(
            command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            cwd=str(actual_cwd),
            env={**os.environ, **dict(env or {})},
        )

        stdout = proc.stdout
        if stdout is None:
            raise RuntimeError("subprocess stdout pipe was not created")

        captured = bytearray()
        truncated = False

        async def _consume_stdout() -> None:
            nonlocal truncated
            while True:
                chunk = await stdout.read(8192)
                if not chunk:
                    break
                remaining = self._max_output_bytes - len(captured)
                if remaining > 0:
                    captured.extend(chunk[:remaining])
                if len(chunk) > max(remaining, 0) or len(captured) >= self._max_output_bytes:
                    truncated = True

        reader = asyncio.create_task(_consume_stdout())
        timed_out = False

        try:
            await asyncio.wait_for(reader, timeout=timeout)
            await proc.wait()
        except asyncio.TimeoutError:
            timed_out = True
            reader.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await reader
            proc.kill()
            with contextlib.suppress(ProcessLookupError):
                await proc.wait()

        output = bytes(captured).decode("utf-8", errors="replace")
        if truncated:
            output += "\n... (truncated)"
        if timed_out:
            if output:
                output += "\n"
            output += f"Command timed out after {timeout}s"
            return ExecuteResult(
                output=output,
                exit_code=-1,
                truncated=truncated,
                timed_out=True,
            )

        return ExecuteResult(
            output=output,
            exit_code=proc.returncode,
            truncated=truncated,
            timed_out=False,
        )

    async def read_file(self, path: str) -> str:
        resolved = self._root / path

        def _read() -> str:
            if not resolved.exists():
                raise FileNotFoundError(resolved)
            return resolved.read_text(encoding="utf-8", errors="replace")

        return await asyncio.to_thread(_read)

    async def write_file(self, path: str, content: str) -> None:
        resolved = self._root / path

        def _write() -> None:
            resolved.parent.mkdir(parents=True, exist_ok=True)
            resolved.write_text(content, encoding="utf-8")

        await asyncio.to_thread(_write)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        resolved = self._root / path

        def _ls() -> list[LsEntry]:
            if not resolved.exists():
                raise FileNotFoundError(resolved)

            entries: list[LsEntry] = []
            with os.scandir(resolved) as scanner:
                for entry in scanner:
                    try:
                        is_dir = entry.is_dir()
                        size = 0 if is_dir else entry.stat().st_size
                    except OSError:
                        continue
                    entries.append(LsEntry(name=entry.name, is_dir=is_dir, size=size))
            entries.sort(key=lambda item: (not item.is_dir, item.name))
            return entries

        return await asyncio.to_thread(_ls)

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None
