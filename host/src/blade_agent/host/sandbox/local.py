"""Local filesystem-backed sandbox provider."""

from __future__ import annotations

import asyncio
import contextlib
import os
import shutil
import sys
import time
import uuid
from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.execution import ExecuteResult, LsEntry
from blade_agent.host.execution.background import BackgroundManager, BgTaskStatus

from ._background_ids import background_dir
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
        bg_logs_dir: Path | None = None,
        max_output_bytes: int = 100 * 1024,
        sandbox_id: str | None = None,
    ) -> None:
        self._root = root.resolve()
        self._root.mkdir(parents=True, exist_ok=True)
        self._bg_logs_dir = (
            bg_logs_dir.resolve()
            if bg_logs_dir is not None
            else (self._root / ".agent" / "bg_logs").resolve()
        )
        self._max_output_bytes = max_output_bytes
        self._id = sandbox_id or f"local-{uuid.uuid4().hex}"
        self._background_manager = BackgroundManager()
        self._bg_task_ids: dict[str, str] = {}
        self._bg_metadata: dict[str, _LocalBackgroundTask] = {}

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

    async def start_background(
        self,
        bg_id: str,
        command: str,
        *,
        cwd: str,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> None:
        del sandbox_type
        existing_task_id = self._bg_task_ids.get(bg_id)
        if existing_task_id is not None:
            existing_status = self._background_manager.get_status(existing_task_id)
            if existing_status is not None and existing_status.get("status") == BgTaskStatus.RUNNING.value:
                raise RuntimeError(f"后台任务仍在运行中: {bg_id}")

        actual_cwd = self._resolve_background_cwd(cwd)
        self._bg_logs_dir.mkdir(parents=True, exist_ok=True)
        bg_dir = self._background_dir(bg_id)
        if bg_dir.exists():
            shutil.rmtree(bg_dir)
        bg_dir.mkdir(parents=True, exist_ok=True)

        log_path = self._background_log_path(bg_id)
        run_nonce = uuid.uuid4().hex
        task_id = f"local-bg-{bg_id}-{uuid.uuid4().hex[:8]}"
        task_id = await self._background_manager.run(
            command,
            task_id=task_id,
            cwd=str(actual_cwd),
            env=dict(env or {}),
            log_path=log_path,
        )

        task = self._background_manager._tasks[task_id]
        pid = task._process.pid if task._process is not None else None
        self._bg_task_ids[bg_id] = task_id
        self._bg_metadata[bg_id] = _LocalBackgroundTask(
            task_id=task_id,
            run_nonce=run_nonce,
            started_at=time.time(),
            log_path=log_path,
            pid=pid,
            pgid=_get_pgid(pid),
        )

    async def stop_background(
        self,
        bg_id: str,
        *,
        sandbox_type: str = "default",
    ) -> None:
        del sandbox_type
        task_id = self._bg_task_ids.get(bg_id)
        if task_id is None:
            return
        metadata = self._bg_metadata.get(bg_id)
        if metadata is not None:
            metadata.stop_requested = True
        await self._background_manager.stop(task_id)

    async def read_background_status(self, bg_id: str) -> dict[str, Any] | None:
        metadata = self._bg_metadata.get(bg_id)
        task_id = self._bg_task_ids.get(bg_id)
        if metadata is None or task_id is None:
            return None

        task = self._background_manager._tasks.get(task_id)
        if task is None:
            return None

        if metadata.pid is None and task._process is not None:
            metadata.pid = task._process.pid
        if metadata.pgid is None and metadata.pid is not None:
            metadata.pgid = _get_pgid(metadata.pid)

        status = task.status.value
        if metadata.stop_requested and status == BgTaskStatus.DONE.value and task.exit_code not in (None, 0):
            status = BgTaskStatus.FAILED.value

        ended_at: float | None = None
        if task.finished_at is not None:
            ended_at = metadata.started_at + max(task.finished_at - task.started_at, 0.0)

        return {
            "run_nonce": metadata.run_nonce,
            "status": status,
            "started_at": metadata.started_at,
            "ended_at": ended_at,
            "pid": metadata.pid,
            "pgid": metadata.pgid,
            "exit_code": task.exit_code,
            "log_path": str(metadata.log_path),
            "extra": None,
        }

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str:
        metadata = self._bg_metadata.get(bg_id)
        if metadata is None:
            return ""

        def _read() -> str:
            try:
                content = metadata.log_path.read_text(encoding="utf-8", errors="replace")
            except FileNotFoundError:
                return ""
            normalized = content.replace("\r\n", "\n")
            if tail is None:
                return normalized
            return "\n".join(normalized.splitlines()[-max(tail, 0) :])

        return await asyncio.to_thread(_read)

    def _resolve_background_cwd(self, cwd: str) -> Path:
        candidate = Path(cwd)
        resolved = candidate.resolve() if candidate.is_absolute() else (self._root / candidate).resolve()
        resolved.relative_to(self._root)
        return resolved

    def _background_dir(self, bg_id: str) -> Path:
        return background_dir(self._bg_logs_dir, bg_id)

    def _background_log_path(self, bg_id: str) -> Path:
        return self._background_dir(bg_id) / "log"


@dataclass(slots=True)
class _LocalBackgroundTask:
    task_id: str
    run_nonce: str
    started_at: float
    log_path: Path
    pid: int | None
    pgid: int | None
    stop_requested: bool = False


def _get_pgid(pid: int | None) -> int | None:
    if pid is None or not hasattr(os, "getpgid"):
        return None
    try:
        return os.getpgid(pid)
    except ProcessLookupError:
        return None
