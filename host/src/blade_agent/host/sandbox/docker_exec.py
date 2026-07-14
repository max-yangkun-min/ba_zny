"""Docker exec and streaming helpers."""

from __future__ import annotations

import asyncio
import logging
import math
import tarfile
import time
from collections.abc import AsyncIterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from typing import TYPE_CHECKING, Any

from blade_agent.core.protocols.execution import ExecuteResult

from ._daemon_client import SandboxDaemonError
from ._docker_async_exec import (
    AsyncDockerExec,
    AsyncDockerExecError,
    AsyncDockerExecUnavailable,
)
from ._docker_stats import docker_operation_source, record_docker_client_call
from .docker_bg import HEARTBEAT_FILE
from .docker_utils import close_docker_stream, shell_quote, unwrap_exec_id
from .protocol import SandboxExecChunk

if TYPE_CHECKING:
    import docker.models.containers

_HEARTBEAT_DEBOUNCE_SECS = 60.0
_DEFAULT_DOCKER_STREAM_MAX_WORKERS = 200
_DOCKER_STREAM_EXECUTOR = ThreadPoolExecutor(
    max_workers=_DEFAULT_DOCKER_STREAM_MAX_WORKERS,
    thread_name_prefix="blade-docker-stream",
)


class DockerExecMixin:
    _background_tasks: set[asyncio.Task[Any]]
    _max_output_bytes: int
    CONTAINER_SESSION_DIR: str
    _heartbeat_last_flushed_at: dict[str, float]
    _heartbeat_pending_flushes: dict[str, asyncio.Task[None]]

    def _comm_error(self, message: str) -> Exception:
        from .docker import SandboxCommError

        return SandboxCommError(message)

    async def _ensure_container(self, sandbox_type: str) -> docker.models.containers.Container:
        raise NotImplementedError

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        daemon_getter = getattr(self, "_maybe_get_daemon_client", None)
        if callable(daemon_getter):
            daemon = await daemon_getter()
            if daemon is not None:
                try:
                    result = await daemon.execute_command(
                        command,
                        cwd=cwd,
                        timeout=timeout,
                        env=dict(env) if env else None,
                    )
                    return ExecuteResult(
                        output=str(result.get("output") or ""),
                        exit_code=(
                            int(result["exit_code"])
                            if result.get("exit_code") is not None
                            else None
                        ),
                        truncated=False,
                        timed_out=bool(result.get("timed_out")),
                    )
                except Exception:
                    logging.getLogger(__name__).debug(
                        "sandbox daemon execute_command failed, fallback to docker exec",
                        exc_info=True,
                    )
        parts: list[str] = []
        total_bytes = 0
        truncated = False
        exit_code: int | None = None
        timed_out = False

        async for chunk in self.execute_stream(
            command, cwd=cwd, timeout=timeout, env=env, sandbox_type=sandbox_type,
        ):
            if chunk.kind in ("stdout", "stderr"):
                data = chunk.data
                if not truncated:
                    remaining = self._max_output_bytes - total_bytes
                    encoded = data.encode("utf-8", errors="replace")
                    if len(encoded) > remaining:
                        data = encoded[:remaining].decode("utf-8", errors="replace")
                        truncated = True
                    total_bytes += len(encoded)
                    parts.append(data)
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
        container = await self._ensure_container(sandbox_type)
        container_session_dir = self.CONTAINER_SESSION_DIR
        if cwd and cwd != ".":
            workdir = cwd if cwd.startswith("/") else f"{container_session_dir}/{cwd}"
        else:
            workdir = container_session_dir

        async for chunk in self._exec_stream_internal(
            container, command, workdir=workdir, timeout=timeout, env=env,
        ):
            yield chunk

    async def _exec_stream_internal(
        self,
        container: docker.models.containers.Container,
        command: str,
        *,
        workdir: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
    ) -> AsyncIterator[SandboxExecChunk]:
        import logging

        logger = logging.getLogger(__name__)
        assert container.client is not None, "Container has no Docker client"
        api = container.client.api
        timeout_sec = max(1, math.ceil(timeout))
        wrapped_cmd = f"timeout {timeout_sec} bash -c {shell_quote(command)}"
        exec_env = dict(env) if env else None

        async def _heartbeat_loop() -> None:
            while True:
                await asyncio.sleep(_HEARTBEAT_DEBOUNCE_SECS)
                await self._persist_heartbeat(container)

        await self._persist_heartbeat(container)
        async_heartbeat_task = asyncio.create_task(_heartbeat_loop())
        try:
            async with AsyncDockerExec() as async_exec:
                await async_exec.create(
                    container.id,
                    command=["bash", "-c", wrapped_cmd],
                    workdir=workdir,
                    env=exec_env,
                )
                async with asyncio.timeout(timeout_sec + 5):
                    async for output in async_exec.stream():
                        yield SandboxExecChunk(
                            kind=output.stream,
                            data=output.data.decode("utf-8", errors="replace"),
                        )
                exit_code = await async_exec.inspect_exit_code()
            timed_out = exit_code == 124
            await self._persist_heartbeat(container)
            yield SandboxExecChunk(
                kind="end", exit_code=exit_code, timed_out=timed_out
            )
            return
        except AsyncDockerExecUnavailable:
            logger.debug("async Docker exec unavailable, use SDK fallback", exc_info=True)
        except asyncio.TimeoutError:
            yield SandboxExecChunk(kind="end", exit_code=-1, timed_out=True)
            return
        except AsyncDockerExecError as exc:
            raise self._comm_error(f"异步 Docker 执行失败: {exc}") from exc
        finally:
            async_heartbeat_task.cancel()
            try:
                await async_heartbeat_task
            except asyncio.CancelledError:
                pass

        try:
            resp = await asyncio.to_thread(
                api.exec_create,
                container.id,
                cmd=["bash", "-c", wrapped_cmd],
                workdir=workdir,
                environment=exec_env,
            )
            exec_id = unwrap_exec_id(resp)
        except Exception as exc:
            raise self._comm_error(
                f"与容器 {container.short_id} 通信失败: {exc}"
            ) from exc

        try:
            output_gen = await asyncio.to_thread(
                api.exec_start, exec_id, stream=True, demux=True,
            )
        except Exception as exc:
            raise self._comm_error(f"启动流式执行失败: {exc}") from exc

        heartbeat_task = asyncio.create_task(_heartbeat_loop())

        chunk_queue: asyncio.Queue[SandboxExecChunk | None] = asyncio.Queue()
        loop = asyncio.get_running_loop()
        cancelled = False

        def _consume_stream() -> None:
            try:
                for stdout_bytes, stderr_bytes in output_gen:
                    if cancelled:
                        break
                    if stdout_bytes:
                        loop.call_soon_threadsafe(
                            chunk_queue.put_nowait,
                            SandboxExecChunk(
                                kind="stdout",
                                data=stdout_bytes.decode("utf-8", errors="replace"),
                            ),
                        )
                    if stderr_bytes:
                        loop.call_soon_threadsafe(
                            chunk_queue.put_nowait,
                            SandboxExecChunk(
                                kind="stderr",
                                data=stderr_bytes.decode("utf-8", errors="replace"),
                            ),
                        )
            except Exception as exc:
                if not cancelled:
                    logger.warning("读取流式输出失败: %s", exc)
                    loop.call_soon_threadsafe(
                        chunk_queue.put_nowait,
                        SandboxExecChunk(kind="stderr", data=f"Stream error: {exc}"),
                    )
            finally:
                loop.call_soon_threadsafe(chunk_queue.put_nowait, None)

        # Do not consume Docker's blocking stream in asyncio's default pool.
        # A long-running/silent command would otherwise occupy one of the
        # workers shared by every other `asyncio.to_thread` Docker operation.
        consume_future = loop.run_in_executor(
            _DOCKER_STREAM_EXECUTOR,
            _consume_stream,
        )

        try:
            while True:
                try:
                    chunk = await asyncio.wait_for(
                        chunk_queue.get(), timeout=timeout_sec + 5,
                    )
                except asyncio.TimeoutError:
                    yield SandboxExecChunk(kind="end", exit_code=-1, timed_out=True)
                    return

                if chunk is None:
                    break
                yield chunk
        finally:
            cancelled = True
            if heartbeat_task is not None:
                heartbeat_task.cancel()
                try:
                    await heartbeat_task
                except asyncio.CancelledError:
                    pass
            close_docker_stream(output_gen)
            try:
                await asyncio.wait_for(asyncio.shield(consume_future), timeout=5.0)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                logger.warning(
                    "流式输出消费线程未能及时结束: container=%s", container.short_id,
                )

        try:
            inspect = await asyncio.to_thread(api.exec_inspect, exec_id)
            exit_code = inspect.get("ExitCode", -1)
        except Exception:
            exit_code = -1

        timed_out = exit_code == 124
        await self._persist_heartbeat(container)

        yield SandboxExecChunk(kind="end", exit_code=exit_code, timed_out=timed_out)

    def _fire_and_forget_heartbeat(
        self, container: docker.models.containers.Container,
    ) -> None:
        try:
            loop = asyncio.get_running_loop()
            task = loop.create_task(self._persist_heartbeat(container))
            self._background_tasks.add(task)
            task.add_done_callback(self._background_tasks.discard)
        except RuntimeError:
            pass

    async def _persist_heartbeat(
        self, container: docker.models.containers.Container,
    ) -> None:
        container_id = container.id or container.short_id or ""
        now = time.monotonic()
        last_flushed_at = self._heartbeat_last_flushed_at.get(container_id, 0.0)
        delay = _HEARTBEAT_DEBOUNCE_SECS - (now - last_flushed_at)
        pending = self._heartbeat_pending_flushes.get(container_id)
        if delay > 0:
            if pending is None or pending.done():
                async def delayed_flush() -> None:
                    try:
                        await asyncio.sleep(delay)
                        await self._persist_heartbeat_now(container)
                    finally:
                        current = self._heartbeat_pending_flushes.get(container_id)
                        if current is asyncio.current_task():
                            self._heartbeat_pending_flushes.pop(container_id, None)

                task = asyncio.create_task(delayed_flush())
                self._heartbeat_pending_flushes[container_id] = task
                self._background_tasks.add(task)
                task.add_done_callback(self._background_tasks.discard)
            return
        await self._persist_heartbeat_now(container)

    async def _persist_heartbeat_now(
        self,
        container: docker.models.containers.Container,
    ) -> None:
        import io

        logger = logging.getLogger(__name__)
        daemon_getter = getattr(self, "_maybe_get_daemon_client", None)
        if callable(daemon_getter):
            daemon = await daemon_getter(container=container)
            if daemon is not None:
                try:
                    await daemon.write_file(HEARTBEAT_FILE, str(time.time()).encode("utf-8"))
                    record_docker_client_call("daemon.write_file.heartbeat.ok")
                    self._heartbeat_last_flushed_at[container.id or container.short_id or ""] = time.monotonic()
                    return
                except SandboxDaemonError:
                    record_docker_client_call("daemon.write_file.heartbeat.failed")
                    logger.debug("sandbox daemon heartbeat failed, fallback to put_archive", exc_info=True)
        wall_time = str(time.time())
        try:
            buf = io.BytesIO()
            with tarfile.open(fileobj=buf, mode="w") as tar:
                data = wall_time.encode("utf-8")
                info = tarfile.TarInfo(name=HEARTBEAT_FILE.rsplit("/", 1)[-1])
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
            buf.seek(0)
            with docker_operation_source("containers.put_archive", "heartbeat"):
                await asyncio.to_thread(
                    container.put_archive,
                    HEARTBEAT_FILE.rsplit("/", 1)[0],
                    buf,
                )
            self._heartbeat_last_flushed_at[container.id or container.short_id or ""] = time.monotonic()
        except Exception:
            logger.debug("写入心跳文件失败: container=%s", container.short_id)
