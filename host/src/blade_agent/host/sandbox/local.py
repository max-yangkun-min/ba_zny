"""Local filesystem-backed sandbox provider."""

from __future__ import annotations

import asyncio
import contextlib
import os
import signal
import stat
import shutil
import subprocess
import sys
import threading
import time
import uuid
from collections.abc import AsyncIterator, Mapping
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.execution import ExecuteResult, LsEntry
from blade_agent.host.execution import bg_state
from blade_agent.host.execution.bg_state import Probe

from ._background_ids import background_dir
from ._shell_output_text import decode_shell_output
from ._windows_process_tree import (
    close_windows_job as _close_windows_job,
    create_windows_job as _create_windows_job,
    resume_windows_process as _resume_windows_process,
    terminate_windows_job as _terminate_windows_job,
)
from .protocol import SandboxExecChunk

# 单条管道允许缓冲的原始字节上限（在 execute_command 按 UTF-8 长度截断之前先卡住内存）。
# headroom 覆盖解码/BOM 等与「字符上限」不完全对齐的情况。
_RAW_PIPE_BYTE_HEADROOM = 65536

# 单条 stdout/stderr 管道原始字节上限默认（高级配置可覆盖）；渐进增长，非预分配。
DEFAULT_MAX_PIPE_CAPTURE_BYTES = 10 * 1024 * 1024
_PROCESS_CANCEL_GRACE_SECONDS = 0.1
_WINDOWS_PROCESS_CREATION_FLAGS = 0x08000000 | 0x00000200 | 0x00000004


def _per_stream_pipe_byte_cap(max_output_bytes: int, max_pipe_capture_bytes: int) -> int:
    return min(max_output_bytes + _RAW_PIPE_BYTE_HEADROOM, max_pipe_capture_bytes)


def _windows_asyncio_subprocess_supported() -> bool:
    """If the current event loop is Selector, asyncio cannot create subprocess transports on Windows."""
    if sys.platform != "win32":
        return True
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return True
    proactor_cls = getattr(asyncio, "ProactorEventLoop", None)
    return proactor_cls is not None and isinstance(loop, proactor_cls)


def _shell_command(command: str) -> list[str]:
    if sys.platform == "win32":
        bash_or_sh = shutil.which("bash") or shutil.which("sh")
        if bash_or_sh:
            return [bash_or_sh, "-lc", command]
        return ["cmd.exe", "/d", "/s", "/c", command]
    shell = shutil.which("bash") or shutil.which("sh")
    if shell is not None:
        return [shell, "-lc", command]
    raise RuntimeError("No shell available for local sandbox")


def _kill_blocking_process_tree(
    proc: subprocess.Popen[Any],
    windows_job: Any | None = None,
) -> None:
    if sys.platform == "win32":
        if _terminate_windows_job(windows_job):
            return
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        return
    with contextlib.suppress(ProcessLookupError):
        os.killpg(proc.pid, signal.SIGKILL)


async def _retain_windows_job_cancellation_safe(
    process: asyncio.subprocess.Process,
) -> Any | None:
    acquisition = asyncio.create_task(
        asyncio.to_thread(_create_windows_job, process.pid)
    )
    try:
        return await asyncio.shield(acquisition)
    except asyncio.CancelledError:
        windows_job = await acquisition
        try:
            await _terminate_async_process_tree(process, windows_job)
        finally:
            _close_windows_job(windows_job)
        raise


async def _resume_windows_process_cancellation_safe(
    process: asyncio.subprocess.Process,
    windows_job: Any | None,
) -> None:
    resume = asyncio.create_task(
        asyncio.to_thread(_resume_windows_process, process.pid)
    )
    try:
        await asyncio.shield(resume)
    except asyncio.CancelledError:
        with contextlib.suppress(Exception):
            await resume
        try:
            await _terminate_async_process_tree(process, windows_job)
        finally:
            _close_windows_job(windows_job)
        raise
    except BaseException:
        try:
            await _terminate_async_process_tree(process, windows_job)
        finally:
            _close_windows_job(windows_job)
        raise


async def _terminate_async_process_tree(
    process: asyncio.subprocess.Process,
    windows_job: Any | None = None,
) -> None:
    if sys.platform == "win32":
        if await asyncio.to_thread(_terminate_windows_job, windows_job):
            return
        await asyncio.to_thread(
            subprocess.run,
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        return

    with contextlib.suppress(ProcessLookupError):
        os.killpg(process.pid, signal.SIGTERM)
    await asyncio.sleep(_PROCESS_CANCEL_GRACE_SECONDS)
    with contextlib.suppress(ProcessLookupError):
        os.killpg(process.pid, signal.SIGKILL)
    if process.returncode is None:
        await process.wait()


def _blocking_subprocess_capped(
    argv: list[str],
    *,
    cwd: str,
    env: dict[str, str],
    creationflags: int,
    timeout: float,
    cap_out: int,
    cap_err: int,
    proc_sink: dict[str, Any] | None = None,
) -> tuple[int | None, bytes, bytes, bool]:
    """阻塞执行子进程；每条 PIPE 最多读取 cap_* 字节，超限则 kill，避免 communicate() 无界缓冲。"""
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=cwd,
        env=env,
        creationflags=creationflags,
    )
    windows_job = _create_windows_job(proc.pid)
    if proc_sink is not None:
        proc_sink["proc"] = proc
        proc_sink["windows_job"] = windows_job
        cancelled = proc_sink.get("cancelled")
        if isinstance(cancelled, threading.Event) and cancelled.is_set():
            _kill_blocking_process_tree(proc, windows_job)
        elif sys.platform == "win32":
            try:
                _resume_windows_process(proc.pid)
            except BaseException:
                _kill_blocking_process_tree(proc, windows_job)
                raise
    assert proc.stdout is not None and proc.stderr is not None

    out_box: dict[str, bytes] = {"v": b""}
    err_box: dict[str, bytes] = {"v": b""}
    overflow = threading.Event()

    def read_pipe(pipe: Any, cap: int, box: dict[str, bytes]) -> None:
        buf = bytearray()
        try:
            while len(buf) < cap:
                chunk = pipe.read(min(8192, cap - len(buf)))
                if not chunk:
                    break
                buf.extend(chunk)
                if len(buf) >= cap:
                    overflow.set()
                    try:
                        _kill_blocking_process_tree(proc, windows_job)
                    except ProcessLookupError:
                        pass
                    break
        finally:
            try:
                pipe.close()
            except OSError:
                pass
        box["v"] = bytes(buf)

    t_out = threading.Thread(target=read_pipe, args=(proc.stdout, cap_out, out_box), daemon=True)
    t_err = threading.Thread(target=read_pipe, args=(proc.stderr, cap_err, err_box), daemon=True)
    t_out.start()
    t_err.start()

    try:
        try:
            timed_out = False
            try:
                proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                timed_out = True
                try:
                    _kill_blocking_process_tree(proc, windows_job)
                except ProcessLookupError:
                    pass
                with contextlib.suppress(subprocess.TimeoutExpired):
                    proc.wait(timeout=5)

            t_out.join(timeout=30)
            t_err.join(timeout=30)

            return proc.returncode, out_box["v"], err_box["v"], timed_out
        finally:
            if proc_sink is not None:
                proc_sink.pop("windows_job", None)
    finally:
        _close_windows_job(windows_job)


class LocalSandboxProvider:
    """Cross-platform local sandbox with streaming command support."""

    def __init__(
        self,
        root: Path,
        *,
        bg_logs_dir: Path | None = None,
        max_output_bytes: int = 100 * 1024,
        max_pipe_capture_bytes: int = DEFAULT_MAX_PIPE_CAPTURE_BYTES,
        sandbox_id: str | None = None,
    ) -> None:
        self._root = root.resolve()
        self._root.mkdir(parents=True, exist_ok=True)
        self._bg_logs_dir = (
            bg_logs_dir.resolve()
            if bg_logs_dir is not None
            else (self._root / ".agent" / "bg_tasks").resolve()
        )
        self._max_output_bytes = max_output_bytes
        self._max_pipe_capture_bytes = max(1, max_pipe_capture_bytes)
        self._id = sandbox_id or f"local-{uuid.uuid4().hex}"

    @property
    def id(self) -> str:
        return self._id

    @property
    def root(self) -> Path:
        return self._root

    async def read_baked_agents_md(self) -> str | None:
        return None

    def cached_agents_md(self) -> str | None:
        return None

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
        if not _windows_asyncio_subprocess_supported():
            async for chunk in self._execute_stream_blocking_fallback(
                command,
                actual_cwd=actual_cwd,
                timeout=timeout,
                env=env,
                sandbox_type=sandbox_type,
            ):
                yield chunk
            return

        exec_kwargs: dict[str, Any] = {}
        if sys.platform == "win32":
            # 服务进程继承的 stdin 无输入时，子进程可能异常阻塞（常见于 uvicorn）；
            # 同时为控制台类工具避免额外弹出窗口。
            exec_kwargs["creationflags"] = _WINDOWS_PROCESS_CREATION_FLAGS
        else:
            exec_kwargs["start_new_session"] = True

        process = await asyncio.create_subprocess_exec(
            *_shell_command(command),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(actual_cwd),
            env={**os.environ, **dict(env or {})},
            **exec_kwargs,
        )
        windows_job = (
            await _retain_windows_job_cancellation_safe(process)
            if sys.platform == "win32"
            else None
        )
        if sys.platform == "win32":
            await _resume_windows_process_cancellation_safe(process, windows_job)

        queue: asyncio.Queue[SandboxExecChunk | None] = asyncio.Queue()
        stdout_buf = bytearray()
        stderr_buf = bytearray()
        cap_out = cap_err = _per_stream_pipe_byte_cap(
            self._max_output_bytes,
            self._max_pipe_capture_bytes,
        )
        kill_lock = asyncio.Lock()
        killed = False

        async def _kill_process_once() -> None:
            nonlocal killed
            async with kill_lock:
                if killed:
                    return
                killed = True
                await _terminate_async_process_tree(process, windows_job)

        async def _accumulate_stream(
            stream: asyncio.StreamReader | None,
            buf: bytearray,
            *,
            cap: int,
        ) -> None:
            if stream is None:
                return
            while True:
                if len(buf) >= cap:
                    await _kill_process_once()
                    break
                block = await stream.read(8192)
                if not block:
                    break
                space = cap - len(buf)
                if space <= 0:
                    await _kill_process_once()
                    break
                take = block if len(block) <= space else block[:space]
                buf.extend(take)
                if len(block) > space or len(buf) >= cap:
                    await _kill_process_once()
                    break

        stdout_task = asyncio.create_task(_accumulate_stream(process.stdout, stdout_buf, cap=cap_out))
        stderr_task = asyncio.create_task(_accumulate_stream(process.stderr, stderr_buf, cap=cap_err))

        async def _wait_process() -> tuple[int | None, bool]:
            try:
                await asyncio.wait_for(process.wait(), timeout=timeout)
                return process.returncode, False
            except asyncio.TimeoutError:
                await _terminate_async_process_tree(process, windows_job)
                return -1, True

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
                text_out = decode_shell_output(bytes(stdout_buf))
                text_err = decode_shell_output(bytes(stderr_buf))
                if text_out:
                    await queue.put(SandboxExecChunk(kind="stdout", data=text_out))
                if text_err:
                    await queue.put(SandboxExecChunk(kind="stderr", data=text_err))
                await queue.put(None)

        waiter = asyncio.create_task(_wait_and_signal())

        terminate_on_exit = True
        try:
            while True:
                chunk = await queue.get()
                if chunk is None:
                    break
                yield chunk
            exit_code, timed_out = waiter.result()
            # Timeout/output-limit paths already terminated the tree. Reaching
            # a normal result must preserve intentionally detached children.
            terminate_on_exit = False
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
            try:
                if terminate_on_exit:
                    await _terminate_async_process_tree(process, windows_job)
                for task in (stdout_task, stderr_task, waiter):
                    if not task.done():
                        task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await task
            finally:
                _close_windows_job(windows_job)

    async def _execute_stream_blocking_fallback(
        self,
        command: str,
        *,
        actual_cwd: Path,
        timeout: float,
        env: Mapping[str, str] | None,
        sandbox_type: str,
    ) -> AsyncIterator[SandboxExecChunk]:
        """Fallback path for Windows Selector loop: execute in a thread with blocking subprocess."""
        del sandbox_type
        argv = _shell_command(command)
        merged_env = {**os.environ, **dict(env or {})}
        creation = _WINDOWS_PROCESS_CREATION_FLAGS if sys.platform == "win32" else 0
        cap_out = cap_err = _per_stream_pipe_byte_cap(
            self._max_output_bytes,
            self._max_pipe_capture_bytes,
        )

        cancelled = threading.Event()
        proc_holder: dict[str, Any] = {"cancelled": cancelled}

        def _run_capped() -> tuple[int | None, bytes, bytes, bool]:
            return _blocking_subprocess_capped(
                argv,
                cwd=str(actual_cwd),
                env=merged_env,
                creationflags=creation,
                timeout=timeout,
                cap_out=cap_out,
                cap_err=cap_err,
                proc_sink=proc_holder,
            )

        try:
            exit_code, out_b, err_b, timed_out = await asyncio.to_thread(_run_capped)
        except asyncio.CancelledError:
            cancelled.set()
            proc = proc_holder.get("proc")
            if isinstance(proc, subprocess.Popen):
                await asyncio.to_thread(
                    _kill_blocking_process_tree,
                    proc,
                    proc_holder.get("windows_job"),
                )
            raise

        if out_b:
            yield SandboxExecChunk(
                kind="stdout",
                data=decode_shell_output(out_b),
            )
        if err_b:
            yield SandboxExecChunk(
                kind="stderr",
                data=decode_shell_output(err_b),
            )
        if timed_out:
            yield SandboxExecChunk(
                kind="stdout",
                data=f"命令在 {timeout} 秒后超时",
            )
        yield SandboxExecChunk(
            kind="end",
            exit_code=exit_code if exit_code is not None else (-1 if timed_out else None),
            timed_out=timed_out,
        )

    async def read_file(self, path: str) -> str:
        resolved = (self._root / path).resolve()

        def _read() -> str:
            if not resolved.exists():
                raise FileNotFoundError(f"文件不存在: {resolved}")
            with resolved.open("r", encoding="utf-8", errors="replace", newline=None) as handle:
                return handle.read()

        content = await asyncio.to_thread(_read)
        return content.replace("\r\n", "\n")

    async def read_file_bytes(self, path: str, *, max_bytes: int | None = None) -> bytes:
        resolved = (self._root / path).resolve()

        def _read() -> bytes:
            if not resolved.exists():
                raise FileNotFoundError(f"文件不存在: {resolved}")
            if max_bytes is None:
                return resolved.read_bytes()
            if max_bytes <= 0:
                raise ValueError("文件读取上限必须为正数")
            descriptor = os.open(resolved, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0))
            with os.fdopen(descriptor, "rb") as handle:
                if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                    raise ValueError("有界读取仅支持普通文件")
                content = handle.read(max_bytes + 1)
            if len(content) > max_bytes:
                raise ValueError("文件超过读取大小上限")
            return content

        return await asyncio.to_thread(_read)

    async def write_file(self, path: str, content: str) -> None:
        resolved = (self._root / path).resolve()

        def _write() -> None:
            resolved.parent.mkdir(parents=True, exist_ok=True)
            resolved.write_text(content, encoding="utf-8")

        await asyncio.to_thread(_write)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        resolved = (self._root / path).resolve()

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
        run_nonce: str,
        description: str = "",
        owner: str | None = None,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> None:
        """Start the same wrapper the Docker provider uses, in a new session.

        `start_new_session=True` is the local equivalent of `setsid`: the
        wrapper becomes the process-group leader, so the pid we verify is the
        pgid we later signal.
        """
        del sandbox_type
        actual_cwd = self._resolve_background_cwd(cwd)
        self._bg_logs_dir.mkdir(parents=True, exist_ok=True)
        bg_dir = self._background_dir(bg_id)
        if bg_dir.exists():
            shutil.rmtree(bg_dir)
        bg_dir.mkdir(parents=True, exist_ok=True)
        (bg_dir / "artifacts").mkdir(exist_ok=True)

        bg_state.atomic_write_text(bg_dir / bg_state.CMD_FILE, command)
        (bg_dir / bg_state.CMD_FILE).chmod(0o700)
        bg_state.atomic_write_json(
            bg_dir / bg_state.META_FILE,
            {
                "id": bg_id,
                "command": command,
                "description": description,
                "cwd": cwd,
                "run_nonce": run_nonce,
                "owner": owner,
                "backend": "local",
                "log_path": str(self._background_log_path(bg_id)),
                "created_at": time.time(),
            },
        )

        wrapper = _wrapper_script_path()
        process_env = {
            **os.environ,
            **{str(k): str(v) for k, v in dict(env or {}).items()},
            "BLADE_BG_ROOT": str(self._bg_logs_dir),
        }
        await asyncio.to_thread(
            lambda: subprocess.Popen(  # noqa: S603
                ["sh", str(wrapper), bg_id, run_nonce, str(actual_cwd), "-lc"],
                env=process_env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
                cwd=str(self._root),
            )
        )

    async def probe_background_identities(
        self,
        specs: Mapping[int, str],
        *,
        sandbox_type: str = "default",
    ) -> dict[int, Probe]:
        """Verify pgid identity via `ps`.

        The Docker provider reads `/proc`, which does not exist on macOS or
        Windows, so the local provider uses `ps` for the same check.
        """
        del sandbox_type
        if not specs:
            return {}

        def _probe() -> dict[int, Probe]:
            pids = [str(pid) for pid in specs]
            try:
                completed = subprocess.run(  # noqa: S603
                    ["ps", "-o", "pid=,command=", "-p", ",".join(pids)],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
            except (OSError, subprocess.SubprocessError):
                return dict.fromkeys(specs, Probe.UNKNOWN)

            cmdlines: dict[int, str] = {}
            for line in completed.stdout.splitlines():
                head, _, rest = line.strip().partition(" ")
                try:
                    cmdlines[int(head)] = rest.strip()
                except ValueError:
                    continue
            return {
                pid: (
                    Probe.MATCH
                    if pattern and pattern in cmdlines.get(pid, "")
                    else Probe.MISMATCH
                )
                for pid, pattern in specs.items()
            }

        return await asyncio.to_thread(_probe)

    async def signal_background_group(
        self,
        pgid: int,
        *,
        sig: str = "TERM",
        sandbox_type: str = "default",
    ) -> bool:
        del sandbox_type
        if pgid <= 0:
            return False
        signum = signal.SIGKILL if sig.upper() == "KILL" else signal.SIGTERM

        def _kill() -> bool:
            try:
                os.killpg(pgid, signum)
            except (ProcessLookupError, PermissionError, OSError):
                return False
            return True

        return await asyncio.to_thread(_kill)

    def background_host_root(self) -> Path:
        return self._bg_logs_dir

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str:
        def _read() -> str:
            try:
                content = self._background_log_path(bg_id).read_text(
                    encoding="utf-8", errors="replace"
                )
            except (FileNotFoundError, NotADirectoryError, OSError):
                return ""
            normalized = content.replace("\r\n", "\n")
            if tail is None:
                return normalized
            return "\n".join(normalized.splitlines()[-max(tail, 0) :])

        return await asyncio.to_thread(_read)

    def _tracker_check_container_alive(self) -> bool:
        return True

    def _resolve_background_cwd(self, cwd: str) -> Path:
        candidate = Path(cwd)
        return (
            candidate.resolve()
            if candidate.is_absolute()
            else (self._root / candidate).resolve()
        )

    def _background_dir(self, bg_id: str) -> Path:
        return background_dir(self._bg_logs_dir, bg_id)

    def _background_log_path(self, bg_id: str) -> Path:
        return self._background_dir(bg_id) / bg_state.LOG_FILE

    def _background_logical_path(self, bg_id: str) -> str:
        return str(self._background_log_path(bg_id))


def _wrapper_script_path() -> Path:
    source = Path(__file__).resolve().parent / "_bg_wrapper.sh"
    if source.is_file():
        return source
    from importlib import resources

    resource = resources.files("blade_agent.host.sandbox").joinpath("_bg_wrapper.sh")
    with resources.as_file(resource) as resolved:
        return Path(resolved)
