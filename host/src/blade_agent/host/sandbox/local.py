"""Local filesystem-backed sandbox provider."""

from __future__ import annotations

import asyncio
import contextlib
import os
import shutil
import sys
import uuid
from collections.abc import AsyncIterator, Mapping
from pathlib import Path

from blade_agent.core.protocols.execution import ExecuteResult, LsEntry

from .protocol import SandboxExecChunk


def _shell_command(command: str) -> list[str]:
    if sys.platform == "win32":
        return ["cmd.exe", "/d", "/s", "/c", command]
    shell = shutil.which("bash") or shutil.which("sh")
    if shell is None:
        raise RuntimeError("No shell available for local sandbox")
    return [shell, "-lc", command]


class LocalSandboxProvider:
    """Cross-platform local sandbox with streaming command support."""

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
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        parts: list[str] = []
        total_bytes = 0
        truncated = False
        exit_code: int | None = None
        timed_out = False
        async for chunk in self.execute_stream(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
            sandbox_type=sandbox_type,
        ):
            if chunk.kind in {"stdout", "stderr"}:
                encoded = chunk.data.encode("utf-8", errors="replace")
                if not truncated:
                    remaining = self._max_output_bytes - total_bytes
                    if len(encoded) > remaining:
                        parts.append(encoded[:remaining].decode("utf-8", errors="replace"))
                        truncated = True
                    else:
                        parts.append(chunk.data)
                    total_bytes += len(encoded)
            elif chunk.kind == "end":
                exit_code = chunk.exit_code
                timed_out = chunk.timed_out

        output = "".join(parts)
        if truncated:
            output += "\n... (truncated)"
        if timed_out and exit_code is None:
            exit_code = -1
        return ExecuteResult(
            output=output,
            exit_code=exit_code,
            truncated=truncated,
            timed_out=timed_out,
        )

    async def execute_stream(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]:
        actual_cwd = (self._root / cwd).resolve()
        actual_cwd.relative_to(self._root)
        process = await asyncio.create_subprocess_exec(
            *_shell_command(command),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(actual_cwd),
            env={**os.environ, **dict(env or {})},
        )

        queue: asyncio.Queue[SandboxExecChunk | None] = asyncio.Queue()

        async def _read_stream(stream: asyncio.StreamReader | None, kind: str) -> None:
            if stream is None:
                return
            while True:
                chunk = await stream.read(8192)
                if not chunk:
                    break
                await queue.put(
                    SandboxExecChunk(
                        kind=kind,
                        data=chunk.decode("utf-8", errors="replace"),
                    )
                )

        stdout_task = asyncio.create_task(_read_stream(process.stdout, "stdout"))
        stderr_task = asyncio.create_task(_read_stream(process.stderr, "stderr"))

        async def _wait_process() -> tuple[int | None, bool]:
            try:
                await asyncio.wait_for(process.wait(), timeout=timeout)
                return process.returncode, False
            except asyncio.TimeoutError:
                process.kill()
                with contextlib.suppress(ProcessLookupError):
                    await process.wait()
                return -1, True

        done_event = asyncio.Event()

        async def _wait_and_signal() -> tuple[int | None, bool]:
            try:
                result = await _wait_process()
                await stdout_task
                await stderr_task
                return result
            except BaseException:
                for t in (stdout_task, stderr_task):
                    if not t.done():
                        t.cancel()
                        with contextlib.suppress(asyncio.CancelledError):
                            await t
                raise
            finally:
                # Always signal the consumer so queue.get() never blocks forever.
                await queue.put(None)
                done_event.set()

        waiter = asyncio.create_task(_wait_and_signal())

        try:
            while True:
                chunk = await queue.get()
                if chunk is None:
                    break
                yield chunk
            exit_code, timed_out = waiter.result()
            if timed_out:
                yield SandboxExecChunk(
                    kind="stdout",
                    data=f"Command timed out after {timeout}s",
                )
            yield SandboxExecChunk(
                kind="end",
                exit_code=exit_code,
                timed_out=timed_out,
            )
        finally:
            for task in (stdout_task, stderr_task, waiter):
                if not task.done():
                    task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await task

    async def read_file(self, path: str) -> str:
        resolved = (self._root / path).resolve()
        resolved.relative_to(self._root)

        def _read() -> str:
            if not resolved.exists():
                raise FileNotFoundError(f"文件不存在: {resolved}")
            with resolved.open("r", encoding="utf-8", errors="replace", newline=None) as handle:
                return handle.read()

        content = await asyncio.to_thread(_read)
        return content.replace("\r\n", "\n")

    async def write_file(self, path: str, content: str) -> None:
        resolved = (self._root / path).resolve()
        resolved.relative_to(self._root)

        def _write() -> None:
            resolved.parent.mkdir(parents=True, exist_ok=True)
            resolved.write_text(content, encoding="utf-8")

        await asyncio.to_thread(_write)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        resolved = (self._root / path).resolve()
        resolved.relative_to(self._root)

        def _ls() -> list[LsEntry]:
            if not resolved.exists():
                raise FileNotFoundError(f"目录不存在: {resolved}")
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
