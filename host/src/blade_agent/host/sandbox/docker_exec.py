"""Docker exec and streaming helpers."""

from __future__ import annotations

import asyncio
import logging
import math
import shutil
import tarfile
import time
import uuid
from collections.abc import AsyncIterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from blade_agent.core.protocols.execution import ExecuteResult

from ._docker_threads import docker_to_thread, sandbox_support_to_thread
from ._daemon_client import SandboxDaemonError, SandboxDaemonPrepareFailed
from ._docker_async_exec import (
    AsyncDockerExec,
    AsyncDockerExecError,
    AsyncDockerExecUnavailable,
    DockerExecContainerStopped,
)
from ._docker_stats import docker_operation_source, record_docker_client_call
from .docker_bg import (
    BACKGROUND_MOUNT_PATH,
    HEARTBEAT_FILE,
    FG_WRAPPER_CONTAINER_PATH,
)
from .docker_utils import (
    close_docker_stream,
    merge_package_registry_env,
    shell_quote,
    unwrap_exec_id,
)
from .protocol import SandboxExecChunk

if TYPE_CHECKING:
    import docker.models.containers

_HEARTBEAT_DEBOUNCE_SECS = 60.0
_DEFAULT_DOCKER_STREAM_MAX_WORKERS = 200
_DOCKER_STREAM_EXECUTOR = ThreadPoolExecutor(
    max_workers=_DEFAULT_DOCKER_STREAM_MAX_WORKERS,
    thread_name_prefix="blade-docker-stream",
)
_FOREGROUND_CANCEL_GRACE_SECONDS = 0.1
_DOCKER_STREAM_CLOSE_WAIT_SECONDS = 0.25


@dataclass(slots=True)
class _ForegroundExecution:
    execution_id: str
    execution_dir: Path
    container: Any
    control_prefix: bytes
    control_buffer: bytearray
    trusted_pgid: int | None = None
    control_consumed: bool = False
    start_may_have_succeeded: bool = False
    terminated: bool = False
    wrapper_finished: bool = False
    docker_exec_id: str | None = None


def _consume_foreground_stdout(
    execution: _ForegroundExecution,
    data: bytes,
) -> bytes:
    """Capture the wrapper's first control line before exposing command output."""
    if execution.control_consumed:
        return data

    execution.control_buffer.extend(data)
    buffered = bytes(execution.control_buffer)
    prefix = execution.control_prefix
    if len(buffered) < len(prefix) and prefix.startswith(buffered):
        return b""
    if not buffered.startswith(prefix):
        execution.control_consumed = True
        execution.control_buffer.clear()
        return buffered

    line_end = buffered.find(b"\n", len(prefix))
    if line_end < 0:
        return b""

    execution.control_consumed = True
    execution.control_buffer.clear()
    try:
        pgid = int(buffered[len(prefix):line_end])
    except ValueError:
        return buffered
    if pgid <= 1:
        return buffered
    execution.trusted_pgid = pgid
    return buffered[line_end + 1:]


def _flush_foreground_stdout(execution: _ForegroundExecution) -> bytes:
    if execution.control_consumed or not execution.control_buffer:
        return b""
    execution.control_consumed = True
    buffered = bytes(execution.control_buffer)
    execution.control_buffer.clear()
    return buffered


class DockerExecMixin:
    _background_tasks: set[asyncio.Task[Any]]
    _max_output_bytes: int
    CONTAINER_SESSION_DIR: str
    _heartbeat_last_flushed_at: dict[str, float]
    _heartbeat_pending_flushes: dict[str, asyncio.Task[None]]

    def _background_container_root(self) -> str:
        return BACKGROUND_MOUNT_PATH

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
        daemon_result = await self._execute_with_daemon(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
            sandbox_type=sandbox_type,
        )
        if daemon_result is not None:
            return daemon_result

        parts: list[str] = []
        total_bytes = 0
        truncated = False
        exit_code: int | None = None
        timed_out = False

        async for chunk in self._execute_stream_with_docker(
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

    async def _execute_with_daemon(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None,
        sandbox_type: str,
    ) -> ExecuteResult | None:
        # The resident daemon and its shared socket belong to the default
        # sandbox. Other targets must keep their Docker container selection.
        if sandbox_type != "default":
            return None
        daemon_getter = getattr(self, "_maybe_get_daemon_client", None)
        if callable(daemon_getter):
            daemon = await daemon_getter()
            if daemon is not None:
                try:
                    env = await self._refresh_command_session_env(env, sandbox_type)
                    exec_env = merge_package_registry_env(
                        getattr(self, "_config", None),
                        dict(env) if env else None,
                    )
                    result = await daemon.execute_command(
                        command,
                        cwd=cwd,
                        timeout=timeout,
                        env=exec_env or None,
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
                except SandboxDaemonPrepareFailed:
                    # prepare_execution has not acknowledged this execution ID,
                    # so the user command has not been dispatched. A stopped
                    # container can leave both the health and daemon-ready
                    # caches stale; clear them before the Docker exec fallback.
                    container = await self._ensure_container(sandbox_type)
                    container_id = str(getattr(container, "id", None) or getattr(container, "short_id", ""))
                    cache = getattr(self, "_health_cache", None)
                    if cache is not None:
                        cache.pop(container_id, None)
                    drop_client = getattr(self, "_drop_daemon_client", None)
                    if callable(drop_client):
                        await drop_client(container_id)
                    record_docker_client_call("daemon.execute_command.prepare_failed")
                    return None
                except Exception as exc:
                    # Once dispatch has started, replaying the same command through
                    # Docker exec can duplicate side effects.  The daemon error is
                    # also the useful diagnosis (for example, an invalid cwd);
                    # fallback is only safe when no daemon client was acquired.
                    record_docker_client_call("daemon.execute_command.failed")
                    logging.getLogger(__name__).warning(
                        "sandbox daemon execute_command failed; command was not replayed",
                        exc_info=True,
                    )
                    return ExecuteResult(
                        output=f"sandbox daemon execute failed: {exc}",
                        exit_code=1,
                        truncated=False,
                        timed_out=False,
                    )
        return None

    async def _refresh_command_session_env(
        self,
        env: Mapping[str, str] | None,
        sandbox_type: str,
    ) -> Mapping[str, str] | None:
        refresher = getattr(self, "_refresh_appmirrord_session_token_env", None)
        if callable(refresher):
            return await refresher(env, sandbox_type)
        return env

    async def execute_stream(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]:
        daemon_result = await self._execute_with_daemon(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
            sandbox_type=sandbox_type,
        )
        if daemon_result is not None:
            if daemon_result.output:
                yield SandboxExecChunk(kind="stdout", data=daemon_result.output)
            yield SandboxExecChunk(
                kind="end",
                exit_code=daemon_result.exit_code,
                timed_out=daemon_result.timed_out,
            )
            return

        async for chunk in self._execute_stream_with_docker(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
            sandbox_type=sandbox_type,
        ):
            yield chunk

    async def _execute_stream_with_docker(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]:
        container_session_dir = self.CONTAINER_SESSION_DIR
        if cwd and cwd != ".":
            workdir = cwd if cwd.startswith("/") else f"{container_session_dir}/{cwd}"
        else:
            workdir = container_session_dir

        for attempt in range(2):
            container = await self._ensure_container(sandbox_type)
            exec_env = await self._refresh_command_session_env(env, sandbox_type)
            try:
                async for chunk in self._exec_stream_internal(
                    container, command, workdir=workdir, timeout=timeout, env=exec_env,
                ):
                    yield chunk
                return
            except DockerExecContainerStopped as exc:
                if attempt:
                    raise self._comm_error(f"容器恢复后仍无法执行命令: {exc}") from exc
                # Docker 明确拒绝 exec create：命令尚未启动，可以清掉过时的健康
                # 缓存，让下一次 ensure 重新确认状态并启动这个容器。
                key = str(getattr(container, "id", None) or getattr(container, "short_id", ""))
                cache = getattr(self, "_health_cache", None)
                if cache is not None:
                    cache.pop(key, None)

    def _prepare_foreground_execution(
        self,
        container: docker.models.containers.Container,
        command: str,
        *,
        timeout_sec: int,
    ) -> _ForegroundExecution:
        execution_id = f".foreground-{uuid.uuid4().hex}"
        execution_dir = self._bg_logs_root / execution_id
        execution_dir.mkdir(parents=True, exist_ok=False)
        wrapped_command = f"timeout {timeout_sec} bash -c {shell_quote(command)}"
        command_path = execution_dir / "cmd.sh"
        command_path.write_text(wrapped_command, encoding="utf-8")
        command_path.chmod(0o700)
        execution = _ForegroundExecution(
            execution_id=execution_id,
            execution_dir=execution_dir,
            container=container,
            control_prefix=f"BLADE_FOREGROUND_PGID:{execution_id}:".encode(),
            control_buffer=bytearray(),
        )
        return execution

    async def _terminate_foreground_execution(
        self,
        execution: _ForegroundExecution,
        *,
        wait_for_target: bool = True,
    ) -> bool:
        cancel_path = execution.execution_dir / "cancel"
        try:
            cancel_path.touch(exist_ok=True)
        except OSError:
            logging.getLogger(__name__).warning(
                "写入 Docker 前台取消标记失败: execution=%s",
                execution.execution_id,
                exc_info=True,
            )

        pgid: int | None = None
        attempts = 10 if wait_for_target else 1
        for _ in range(attempts):
            if execution.trusted_pgid is not None:
                pgid = execution.trusted_pgid
                break
            if wait_for_target:
                await asyncio.sleep(0.01)
        if pgid is None and execution.docker_exec_id is None:
            logging.getLogger(__name__).debug(
                "Docker 前台取消尚无可信目标: execution=%s control_consumed=%s",
                execution.execution_id,
                execution.control_consumed,
            )
            return False
        if execution.terminated:
            return True

        if pgid is not None:
            # PGID 来自 wrapper 在启动用户命令前写入的 Docker 输出流，并只
            # 保留在主机内存中。可写挂载目录里的 pgid 文件不参与目标选择。
            cancel_script = (
                'kill -TERM "-$1" 2>/dev/null || exit 0; '
                f"sleep {_FOREGROUND_CANCEL_GRACE_SECONDS}; "
                'kill -KILL "-$1" 2>/dev/null || true'
            )
            cancel_arg = str(pgid)
        else:
            # Docker exec 的根进程在容器 PID namespace 中以 PPid 0 暴露。
            # 结合不可伪造的 exec 生命周期与随机 execution_id，可在控制目录
            # 被用户代码删除、且输出控制行尚未到达时，可信地定位 wrapper。
            cancel_script = (
                'for status in /proc/[0-9]*/status; do '
                'pid=${status#/proc/}; pid=${pid%/status}; '
                'ppid=$(sed -n "s/^PPid:[[:space:]]*//p" "$status" 2>/dev/null); '
                '[ "$ppid" = 0 ] || continue; '
                'cmdline="/proc/$pid/cmdline"; '
                'grep -aqF "_fg_wrapper.sh" "$cmdline" 2>/dev/null || continue; '
                'grep -aqF "$1" "$cmdline" 2>/dev/null || continue; '
                'kill -TERM "$pid" 2>/dev/null && exit 0; '
                'done; exit 1'
            )
            cancel_arg = execution.execution_id
        try:
            result = await asyncio.wait_for(
                docker_to_thread(
                    execution.container.exec_run,
                    cmd=["sh", "-c", cancel_script, "blade-cancel", cancel_arg],
                    workdir=self.CONTAINER_SESSION_DIR,
                ),
                timeout=1.0,
            )
            exit_code = (
                result[0]
                if isinstance(result, tuple)
                else getattr(result, "exit_code", 0)
            )
            if exit_code != 0:
                return False
            execution.terminated = True
            return True
        except (Exception, asyncio.CancelledError):
            logging.getLogger(__name__).warning(
                "终止 Docker 前台执行失败: container=%s execution=%s pgid=%s",
                execution.container.short_id,
                execution.execution_id,
                pgid,
                exc_info=True,
            )
            return False

    def _defer_foreground_cleanup(
        self,
        execution: _ForegroundExecution,
    ) -> None:
        async def finish_cancel() -> None:
            while True:
                if await self._terminate_foreground_execution(
                    execution,
                    wait_for_target=False,
                ) or await self._docker_foreground_execution_finished(execution):
                    await sandbox_support_to_thread(
                        shutil.rmtree, execution.execution_dir, ignore_errors=True
                    )
                    return
                await asyncio.sleep(0.1)

        task = asyncio.create_task(finish_cancel())
        cleanup_tasks = getattr(self, "_foreground_cleanup_tasks", None)
        if cleanup_tasks is None:
            cleanup_tasks = set()
            self._foreground_cleanup_tasks = cleanup_tasks
        cleanup_tasks.add(task)
        task.add_done_callback(cleanup_tasks.discard)

    async def _docker_foreground_execution_finished(
        self,
        execution: _ForegroundExecution,
    ) -> bool:
        exec_id = execution.docker_exec_id
        client = getattr(execution.container, "client", None)
        api = getattr(client, "api", None)
        if exec_id is None or api is None:
            return False
        try:
            inspect = await docker_to_thread(api.exec_inspect, exec_id)
        except Exception as exc:
            import docker.errors

            if isinstance(exc, docker.errors.NotFound):
                execution.wrapper_finished = True
                return True
            return False
        exit_code = inspect.get("ExitCode")
        finished = (
            not bool(inspect.get("Running"))
            and isinstance(exit_code, int)
            and exit_code >= 0
        )
        if finished:
            execution.wrapper_finished = True
        return finished

    async def _exec_stream_internal(
        self,
        container: docker.models.containers.Container,
        command: str,
        *,
        workdir: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
    ) -> AsyncIterator[SandboxExecChunk]:
        timeout_sec = max(1, math.ceil(timeout))
        execution = self._prepare_foreground_execution(
            container,
            command,
            timeout_sec=timeout_sec,
        )
        terminated = False
        try:
            async for chunk in self._exec_stream_process(
                container,
                execution,
                workdir=workdir,
                timeout_sec=timeout_sec,
                env=env,
            ):
                yield chunk
        finally:
            if not execution.wrapper_finished:
                terminated = await self._terminate_foreground_execution(execution)
            if (
                execution.wrapper_finished
                or terminated
                or not execution.start_may_have_succeeded
            ):
                # 智能体每跑一次前台工具都会走到这里，是确定的热路径：递归删除
                # 控制目录在事件循环上做就是逐次 syscall 阻塞整个 worker。
                await sandbox_support_to_thread(
                    shutil.rmtree, execution.execution_dir, ignore_errors=True
                )
            else:
                self._defer_foreground_cleanup(execution)

    async def _exec_stream_process(
        self,
        container: docker.models.containers.Container,
        execution: _ForegroundExecution,
        *,
        workdir: str,
        timeout_sec: int,
        env: Mapping[str, str] | None = None,
    ) -> AsyncIterator[SandboxExecChunk]:
        import logging

        logger = logging.getLogger(__name__)
        assert container.client is not None, "Container has no Docker client"
        api = container.client.api
        exec_command = [
            FG_WRAPPER_CONTAINER_PATH,
            execution.execution_id,
            workdir,
            "-c",
            execution.control_prefix.decode(),
        ]
        exec_env = {
            **merge_package_registry_env(
                getattr(self, "_config", None),
                dict(env) if env else None,
            ),
            "BLADE_BG_ROOT": self._background_container_root(),
        }

        async def _heartbeat_loop() -> None:
            while True:
                await asyncio.sleep(_HEARTBEAT_DEBOUNCE_SECS)
                await self._persist_heartbeat(container)

        await self._persist_heartbeat(container)
        async_heartbeat_task = asyncio.create_task(_heartbeat_loop())
        try:
            async with AsyncDockerExec() as async_exec:
                execution.docker_exec_id = await async_exec.create(
                    container.id,
                    command=exec_command,
                    workdir=workdir,
                    env=exec_env,
                )
                try:
                    async with asyncio.timeout(timeout_sec + 5):
                        async for output in async_exec.stream():
                            data = output.data
                            if output.stream == "stdout":
                                data = _consume_foreground_stdout(execution, data)
                            if data:
                                yield SandboxExecChunk(
                                    kind=output.stream,
                                    data=data.decode("utf-8", errors="replace"),
                                )
                finally:
                    execution.start_may_have_succeeded = (
                        execution.start_may_have_succeeded
                        or getattr(async_exec, "start_may_have_succeeded", False)
                    )
                pending_stdout = _flush_foreground_stdout(execution)
                if pending_stdout:
                    yield SandboxExecChunk(
                        kind="stdout",
                        data=pending_stdout.decode("utf-8", errors="replace"),
                    )
                exit_code = await async_exec.inspect_exit_code()
                execution.wrapper_finished = exit_code >= 0
            timed_out = exit_code == 124
            await self._persist_heartbeat(container)
            yield SandboxExecChunk(
                kind="end", exit_code=exit_code, timed_out=timed_out
            )
            return
        except DockerExecContainerStopped:
            raise
        except AsyncDockerExecUnavailable as exc:
            if execution.start_may_have_succeeded:
                raise self._comm_error(
                    f"异步 Docker 执行启动状态未知，拒绝重试以避免命令重复执行: {exc}"
                ) from exc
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
            resp = await docker_to_thread(
                api.exec_create,
                container.id,
                cmd=exec_command,
                workdir=workdir,
                environment=exec_env,
            )
            exec_id = unwrap_exec_id(resp)
            execution.docker_exec_id = exec_id
        except Exception as exc:
            import docker.errors

            if (
                isinstance(exc, docker.errors.APIError)
                and exc.status_code == 409
                and "is not running" in str(exc).lower()
            ):
                raise DockerExecContainerStopped(str(exc)) from exc
            raise self._comm_error(
                f"与容器 {container.short_id} 通信失败: {exc}"
            ) from exc

        previous_start_uncertainty = execution.start_may_have_succeeded
        execution.start_may_have_succeeded = True
        try:
            output_gen = await docker_to_thread(
                api.exec_start, exec_id, stream=True, demux=True,
            )
        except Exception as exc:
            import docker.errors

            if isinstance(exc, docker.errors.APIError):
                execution.start_may_have_succeeded = previous_start_uncertainty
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
                        stdout_bytes = _consume_foreground_stdout(
                            execution,
                            stdout_bytes,
                        )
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
                pending_stdout = _flush_foreground_stdout(execution)
                if pending_stdout and not cancelled:
                    loop.call_soon_threadsafe(
                        chunk_queue.put_nowait,
                        SandboxExecChunk(
                            kind="stdout",
                            data=pending_stdout.decode("utf-8", errors="replace"),
                        ),
                    )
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
                await asyncio.wait_for(
                    asyncio.shield(consume_future),
                    timeout=_DOCKER_STREAM_CLOSE_WAIT_SECONDS,
                )
            except (asyncio.TimeoutError, asyncio.CancelledError):
                logger.warning(
                    "流式输出消费线程未能及时结束: container=%s", container.short_id,
                )

        try:
            inspect = await docker_to_thread(api.exec_inspect, exec_id)
            exit_code = inspect.get("ExitCode", -1)
            execution.wrapper_finished = (
                not bool(inspect.get("Running"))
                and isinstance(exit_code, int)
                and exit_code >= 0
            )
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
                await docker_to_thread(
                    container.put_archive,
                    HEARTBEAT_FILE.rsplit("/", 1)[0],
                    buf,
                )
            self._heartbeat_last_flushed_at[container.id or container.short_id or ""] = time.monotonic()
        except Exception:
            logger.debug("写入心跳文件失败: container=%s", container.short_id)
