"""Session-scoped execution runtime router."""

from __future__ import annotations

import asyncio
import contextvars
import logging
import threading
import time
from collections.abc import Callable, Mapping
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.execution import (
    EditResult,
    ExecutionRuntime,
    ExecuteResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    WriteResult,
)
from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.sandbox.protocol import DEFAULT_MAX_PIPE_CAPTURE_BYTES
from blade_agent.host.sandbox.protocol import SandboxProvider

from .bg_state import WAKE_STATUSES, Probe
from .bg_store import BgStore
from .local import LocalExecutionRuntime

logger = logging.getLogger(__name__)

SandboxProviderFactory = Callable[[Path, str], SandboxProvider | None]
SessionDirResolver = Callable[[str], Path]
WorkspaceDisplayResolver = Callable[[str], str]


class SessionExecutionRuntime(ExecutionRuntime):
    """Route execution calls to per-session runtimes rooted at each session dir.

    Session routing uses two mechanisms (priority order):
    1. **Explicit session context** — ``activate_session(session_id)`` context
       manager sets a ``ContextVar`` so all runtime calls within the scope
       route to the correct session without path parsing.
    2. **Path-based fallback** — ``_session_id_from_path(path)`` extracts the
       session id from a workspace-relative path.  This is kept for backward
       compatibility but is fragile and should be phased out.
    """

    _active_session: contextvars.ContextVar[str | None] = contextvars.ContextVar(
        "_active_session",
        default=None,
    )

    @contextmanager
    def activate_session(self, session_id: str):
        """Set the active session for the current async context."""
        token = self._active_session.set(session_id)
        try:
            yield
        finally:
            self._active_session.reset(token)

    def __init__(
        self,
        workspace_root: Path,
        *,
        session_dir_resolver: SessionDirResolver,
        workspace_display_resolver: WorkspaceDisplayResolver | None = None,
        runtime_state_dir_resolver: SessionDirResolver | None = None,
        sandbox_provider_factory: SandboxProviderFactory | None = None,
        bg_root_resolver: SessionDirResolver | None = None,
        background_control_factory=None,
        sandbox_max_pipe_capture_bytes: int = DEFAULT_MAX_PIPE_CAPTURE_BYTES,
    ) -> None:
        self._workspace_root = Path(workspace_root).resolve()
        self._workspace_root.mkdir(parents=True, exist_ok=True)
        self._session_dir_resolver = session_dir_resolver
        self._workspace_display_resolver = workspace_display_resolver
        self._runtime_state_dir_resolver = runtime_state_dir_resolver
        self._sandbox_provider_factory = sandbox_provider_factory
        self._sandbox_provider_overrides: dict[str, SandboxProvider] = {}
        self._bg_root_resolver = bg_root_resolver
        self._background_control_factory = background_control_factory
        self._sandbox_max_pipe_capture_bytes = max(1, sandbox_max_pipe_capture_bytes)
        self._runtimes: dict[str, LocalExecutionRuntime] = {}
        self._session_locks: dict[str, threading.Lock] = {}
        self._locks_guard = threading.Lock()
        self._sandbox_agents_md_cache: dict[str, str] = {}
        self._sandbox_agents_md_inflight: dict[str, asyncio.Task[str | None]] = {}
        self._sandbox_agents_md_inflight_lock = asyncio.Lock()

    @property
    def workspace_root(self) -> Path:
        return self._workspace_root

    def _lock_for(self, session_id: str) -> threading.Lock:
        lock = self._session_locks.get(session_id)
        if lock is not None:
            return lock
        with self._locks_guard:
            lock = self._session_locks.get(session_id)
            if lock is None:
                lock = threading.Lock()
                self._session_locks[session_id] = lock
            return lock

    def runtime_for_session(self, session_id: str) -> LocalExecutionRuntime:
        runtime = self._runtimes.get(session_id)
        if runtime is not None:
            is_current = getattr(runtime.sandbox.provider, "binding_is_current", None)
            if callable(is_current) and not is_current():
                stale = runtime
                with self._lock_for(session_id):
                    if self._runtimes.get(session_id) is stale:
                        self._runtimes.pop(session_id)
                    runtime = self._runtimes.get(session_id)
                self._schedule_sandbox_disconnect(stale)
        if runtime is not None:
            return runtime

        with self._lock_for(session_id):
            runtime = self._runtimes.get(session_id)
            if runtime is not None:
                return runtime

            session_dir = self._session_dir_resolver(session_id).resolve()
            sandbox_provider = self._sandbox_provider_overrides.pop(session_id, None)
            if sandbox_provider is None and self._sandbox_provider_factory is not None:
                sandbox_provider = self._sandbox_provider_factory(session_dir, session_id)
            if sandbox_provider is None:
                raise RuntimeError(
                    "Docker sandbox provider is required for production execution; "
                    "sandbox_provider_factory returned None."
                )
            runtime = LocalExecutionRuntime(
                session_dir,
                provider=sandbox_provider,
                background_control=(self._background_control_factory(session_id) if self._background_control_factory else None),
                runtime_state_root=(
                    self._runtime_state_dir_resolver(session_id)
                    if self._runtime_state_dir_resolver is not None
                    else None
                ),
                max_pipe_capture_bytes=self._sandbox_max_pipe_capture_bytes,
            )
            self._runtimes[session_id] = runtime
            return runtime

    def register_sandbox_provider(self, session_id: str, provider: SandboxProvider) -> None:
        """Use an explicitly-created provider for the next runtime of a session."""
        with self._lock_for(session_id):
            if session_id in self._runtimes:
                raise RuntimeError(f"session runtime already exists: {session_id}")
            self._sandbox_provider_overrides[session_id] = provider

    def clear_sandbox_provider(self, session_id: str) -> None:
        with self._lock_for(session_id):
            self._sandbox_provider_overrides.pop(session_id, None)

    def drop_cached_runtime(self, session_id: str) -> None:
        with self._lock_for(session_id):
            runtime = self._runtimes.pop(session_id, None)
        if runtime is not None:
            self._schedule_sandbox_disconnect(runtime)

    def rebind_cached_runtime(self, session_id: str) -> bool:
        """Refresh a cached runtime's cwd without losing background state."""
        with self._lock_for(session_id):
            runtime = self._runtimes.get(session_id)
            if runtime is None:
                return False
            root = self._session_dir_resolver(session_id).resolve()
            workspace_path = (
                self._workspace_display_resolver(session_id)
                if self._workspace_display_resolver is not None
                else str(root)
            )
            runtime.rebind_workspace(root, workspace_path)
        return True

    def runtime_path_for_session(self, session_id: str, host_path: Path) -> str:
        """Map a host Session-state path to the command runtime."""
        return self.runtime_for_session(session_id).runtime_path(host_path)

    async def cleanup_runtime_state_async(
        self,
        session_id: str,
        *,
        ensure_runtime: bool = False,
    ) -> None:
        """Remove provider-owned Session state before its runtime binding is lost."""
        runtime = self._runtimes.get(session_id)
        if runtime is None and ensure_runtime:
            runtime = await asyncio.to_thread(self.runtime_for_session, session_id)
        if runtime is None:
            return
        cleanup = getattr(runtime.sandbox.provider, "remove_runtime_state", None)
        if callable(cleanup):
            await cleanup()

    async def release_idle_runtime_async(self, session_id: str) -> bool:
        """Release a cached runtime after chat when no background state must be retained."""
        with self._lock_for(session_id):
            runtime = self._runtimes.get(session_id)
        if runtime is None:
            return True
        if await self._has_background_state(runtime):
            return False
        with self._lock_for(session_id):
            if self._runtimes.get(session_id) is not runtime:
                return False
            self._runtimes.pop(session_id, None)
        await self._disconnect_sandbox_safe(runtime)
        return True

    def scan_background_tasks(self, session_id: str) -> list[dict[str, Any]]:
        """Read background tasks straight off disk, with no runtime assembled.

        Runtimes are created lazily, so after a restart a session nobody has
        touched has none. Returning an empty list there is what made a
        restarted server claim it had no background tasks at all.
        """
        if self._bg_root_resolver is None:
            return []
        try:
            store = BgStore(Path(self._bg_root_resolver(session_id)))
        except Exception:
            return []
        now = time.time()
        tasks: list[dict[str, Any]] = []
        for task_id, _meta in store.iter_meta():
            snapshot = store.snapshot(task_id, Probe.UNKNOWN, now=now)
            if snapshot is None:
                continue
            tasks.append(
                {
                    "id": snapshot.meta.id,
                    "task_id": snapshot.meta.id,
                    "command": snapshot.meta.command,
                    "description": snapshot.meta.description,
                    "status": str(snapshot.status),
                    "failure_reason": (
                        str(snapshot.failure_reason)
                        if snapshot.failure_reason is not None
                        else None
                    ),
                    "exit_code": snapshot.exit_code,
                    "started_at": snapshot.meta.created_at or None,
                    "finished_at": (
                        snapshot.result.ended_at if snapshot.result is not None else None
                    ),
                }
            )
        return tasks

    def background_manager_for_session(self, session_id: str):
        return self.runtime_for_session(session_id).background_manager

    async def has_running_backgrounds(self, session_id: str) -> bool:
        runtime = self._runtimes.get(session_id)
        if runtime is None:
            return False
        try:
            return await runtime.background_manager.has_running()
        except Exception:
            logger.warning(
                "background running check failed for session %s",
                session_id,
                exc_info=True,
            )
            return True

    async def browser_capability_for_session(self, session_id: str) -> dict[str, object] | None:
        runtime = await asyncio.to_thread(self.runtime_for_session, session_id)
        reader = getattr(runtime.sandbox.provider, "browser_capability", None)
        return await reader() if reader is not None else None

    async def sandbox_agents_md_for_session(self, session_id: str) -> str | None:
        started = time.monotonic()
        runtime_started = time.monotonic()
        runtime = await asyncio.to_thread(self.runtime_for_session, session_id)
        runtime_ms = (time.monotonic() - runtime_started) * 1000.0
        provider = runtime.sandbox.provider
        cold_manifest = getattr(provider, "cold_agents_md", None)
        if callable(cold_manifest):
            return cold_manifest()
        cache_key = self._sandbox_agents_md_process_cache_key(provider)
        if cache_key is not None and cache_key in self._sandbox_agents_md_cache:
            logger.info(
                "sandbox_agents_md timing session=%s runtime_ms=%.3f read_ms=0.000 "
                "total_ms=%.3f cached=true cache_scope=process",
                session_id,
                runtime_ms,
                (time.monotonic() - started) * 1000.0,
            )
            return self._sandbox_agents_md_cache[cache_key]

        if cache_key is None:
            return await self._read_and_cache_sandbox_agents_md(
                session_id,
                started,
                runtime_ms,
                provider,
                cache_key,
            )

        async with self._sandbox_agents_md_inflight_lock:
            cache_key = self._sandbox_agents_md_process_cache_key(provider)
            if cache_key is None:
                task = None
                owner = True
            elif cache_key in self._sandbox_agents_md_cache:
                logger.info(
                    "sandbox_agents_md timing session=%s runtime_ms=%.3f read_ms=0.000 "
                    "total_ms=%.3f cached=true cache_scope=process",
                    session_id,
                    runtime_ms,
                    (time.monotonic() - started) * 1000.0,
                )
                return self._sandbox_agents_md_cache[cache_key]
            else:
                task = self._sandbox_agents_md_inflight.get(cache_key)
                if task is None:
                    task = asyncio.create_task(
                        self._read_and_cache_sandbox_agents_md(
                            session_id,
                            started,
                            runtime_ms,
                            provider,
                            cache_key,
                        )
                    )
                    self._sandbox_agents_md_inflight[cache_key] = task
                    task.add_done_callback(
                        lambda completed, key=cache_key: (
                            self._cleanup_sandbox_agents_md_inflight(key, completed)
                        )
                    )
                    owner = True
                else:
                    owner = False

        if task is None:
            return await self._read_and_cache_sandbox_agents_md(
                session_id,
                started,
                runtime_ms,
                provider,
                cache_key,
            )

        result = await asyncio.shield(task)
        if owner:
            return result
        if result is not None:
            logger.info(
                "sandbox_agents_md timing session=%s runtime_ms=%.3f read_ms=0.000 "
                "total_ms=%.3f cached=true cache_scope=process_inflight",
                session_id,
                runtime_ms,
                (time.monotonic() - started) * 1000.0,
            )
        return result

    def _cleanup_sandbox_agents_md_inflight(
        self,
        cache_key: str,
        task: asyncio.Task[str | None],
    ) -> None:
        async def _remove() -> None:
            async with self._sandbox_agents_md_inflight_lock:
                if self._sandbox_agents_md_inflight.get(cache_key) is task:
                    self._sandbox_agents_md_inflight.pop(cache_key, None)

        try:
            asyncio.get_running_loop().create_task(_remove())
        except RuntimeError:
            pass

    def _sandbox_agents_md_process_cache_key(self, provider) -> str | None:
        cache_key = getattr(provider, "baked_agents_md_cache_key", None)
        if not callable(cache_key):
            return None
        try:
            value = cache_key()
        except Exception:
            logger.debug("failed to compute sandbox AGENTS.md cache key", exc_info=True)
            return None
        return str(value) if value else None

    async def _read_and_cache_sandbox_agents_md(
        self,
        session_id: str,
        started: float,
        runtime_ms: float,
        provider,
        cache_key: str | None,
    ) -> str | None:
        cached = provider.cached_agents_md()
        if cached is not None:
            logger.info(
                "sandbox_agents_md timing session=%s runtime_ms=%.3f read_ms=0.000 "
                "total_ms=%.3f cached=true cache_scope=provider",
                session_id,
                runtime_ms,
                (time.monotonic() - started) * 1000.0,
            )
            store_key = cache_key or self._sandbox_agents_md_process_cache_key(provider)
            if store_key is not None:
                self._sandbox_agents_md_cache[store_key] = cached
            return cached
        read_started = time.monotonic()
        result = await provider.read_baked_agents_md()
        read_ms = (time.monotonic() - read_started) * 1000.0
        if result is not None:
            store_key = cache_key or self._sandbox_agents_md_process_cache_key(provider)
            if store_key is not None:
                self._sandbox_agents_md_cache[store_key] = result
        logger.info(
            "sandbox_agents_md timing session=%s runtime_ms=%.3f read_ms=%.3f total_ms=%.3f cached=false",
            session_id,
            runtime_ms,
            read_ms,
            (time.monotonic() - started) * 1000.0,
        )
        return result

    def _remove_session_lock(self, session_id: str) -> None:
        with self._locks_guard:
            self._session_locks.pop(session_id, None)

    def drop_session(self, session_id: str) -> None:
        with self._lock_for(session_id):
            runtime = self._runtimes.pop(session_id, None)
        self._remove_session_lock(session_id)
        if runtime is None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            asyncio.run(self._stop_sandbox_safe(runtime))
            return
        loop.create_task(self._stop_sandbox_safe(runtime))

    async def drop_session_async(self, session_id: str) -> None:
        with self._lock_for(session_id):
            runtime = self._runtimes.pop(session_id, None)
        self._remove_session_lock(session_id)
        if runtime is None:
            return
        await runtime.stop_all_backgrounds()
        await self._stop_sandbox_safe(runtime)

    @staticmethod
    async def _stop_sandbox_safe(runtime: LocalExecutionRuntime) -> None:
        try:
            await runtime._restore_host_workspace_ownership()
        except Exception:
            logger.warning("恢复宿主工作区所有权失败 (non-fatal)", exc_info=True)
        try:
            await runtime.sandbox.stop()
        except Exception:
            logger.warning("sandbox stop 失败 (non-fatal)", exc_info=True)

    @staticmethod
    async def _has_background_state(runtime: LocalExecutionRuntime) -> bool:
        manager = runtime.background_manager
        try:
            if await manager.has_running():
                return True
        except Exception:
            logger.warning("background has_running check failed", exc_info=True)
            return True
        try:
            return any(task.get("status") in WAKE_STATUSES for task in manager.take_agent_notifications())
        except Exception:
            logger.warning("background notification check failed", exc_info=True)
            return True

    @staticmethod
    async def _disconnect_sandbox_safe(runtime: LocalExecutionRuntime) -> None:
        disconnect = getattr(runtime.sandbox.provider, "disconnect", None)
        if not callable(disconnect):
            return
        try:
            result = disconnect()
            if hasattr(result, "__await__"):
                await result
        except Exception:
            logger.warning(
                "sandbox Docker client disconnect 失败 (non-fatal)", exc_info=True
            )

    def _schedule_sandbox_disconnect(self, runtime: LocalExecutionRuntime) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            asyncio.run(self._disconnect_sandbox_safe(runtime))
            return
        loop.create_task(self._disconnect_sandbox_safe(runtime))

    def _session_id_from_path(self, path: str) -> str:
        candidate = Path(path)
        resolved = (
            candidate.resolve()
            if candidate.is_absolute()
            else (self._workspace_root / candidate).resolve()
        )
        try:
            relative = resolved.relative_to(self._workspace_root)
        except ValueError as exc:
            raise ValueError(
                f"path '{path}' (resolved: {resolved}) must stay within workspace_root: {self._workspace_root}"
            ) from exc
        if not relative.parts:
            raise ValueError(
                f"path '{path}' must resolve inside a session directory under workspace_root"
            )
        session_id = relative.parts[0]
        if not session_id:
            raise ValueError("failed to resolve session_id from path")
        if session_id == "users" or session_id.startswith("persistent-"):
            raise ValueError(
                "cannot resolve session_id from a persistent workspace path "
                f"'{path}'; the caller must use activate_session() to provide "
                "the real session_id"
            )
        return session_id

    def _runtime_for_path(self, path: str) -> LocalExecutionRuntime:
        active = self._active_session.get()
        if active is not None:
            return self.runtime_for_session(active)
        return self.runtime_for_session(self._session_id_from_path(path))

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ) -> ExecuteResult:
        runtime = await asyncio.to_thread(self._runtime_for_path, cwd)
        return await runtime.run_command(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
        )

    async def run_command_stream(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ):
        runtime = await asyncio.to_thread(self._runtime_for_path, cwd)
        async for chunk in runtime.run_command_stream(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
        ):
            yield chunk

    async def run_background(
        self,
        command: str,
        *,
        cwd: str = ".",
        task_id: str | None = None,
        description: str = "",
        env: Mapping[str, str] | None = None,
        on_complete: Callable[[dict[str, object]], None] | None = None,
    ) -> str:
        runtime = await asyncio.to_thread(self._runtime_for_path, cwd)
        return await runtime.run_background(
            command,
            cwd=cwd,
            task_id=task_id,
            description=description,
            env=env,
            on_complete=on_complete,
        )

    async def get_background_status(self, task_id: str) -> dict[str, Any] | None:
        active = self._active_session.get()
        if active is not None:
            runtime = await asyncio.to_thread(self.runtime_for_session, active)
            return await runtime.get_background_status(task_id)
        for runtime in self._runtimes.values():
            status = await runtime.get_background_status(task_id)
            if status is not None:
                return status
        return None

    async def stop_background(self, task_id: str) -> str:
        active = self._active_session.get()
        if active is not None:
            runtime = await asyncio.to_thread(self.runtime_for_session, active)
            return await runtime.stop_background(task_id)
        for runtime in self._runtimes.values():
            status = await runtime.get_background_status(task_id)
            if status is None:
                continue
            return await runtime.stop_background(task_id)
        return f"Task '{task_id}' not found"

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        runtime = await asyncio.to_thread(self._runtime_for_path, path)
        return await runtime.read_file(
            path, offset=offset, limit=limit
        )

    async def read_file_bytes(self, path: str, *, max_bytes: int | None = None) -> bytes:
        runtime = await asyncio.to_thread(self._runtime_for_path, path)
        return await runtime.read_file_bytes(path, max_bytes=max_bytes)

    async def write_file(self, path: str, content: str) -> WriteResult:
        runtime = await asyncio.to_thread(self._runtime_for_path, path)
        return await runtime.write_file(path, content)

    async def write_file_confined(
        self,
        path: str,
        content: str,
        *,
        root: str,
    ) -> WriteResult:
        runtime = await asyncio.to_thread(self._runtime_for_path, path)
        return await runtime.write_file_confined(
            path,
            content,
            root=root,
        )

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        runtime = await asyncio.to_thread(self._runtime_for_path, path)
        return await runtime.edit_file(path, old, new)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        runtime = await asyncio.to_thread(self._runtime_for_path, path)
        return await runtime.list_directory(path)

    async def grep(
        self,
        pattern: str,
        *,
        path: str = ".",
        include: str | None = None,
    ) -> list[GrepMatch]:
        runtime = await asyncio.to_thread(self._runtime_for_path, path)
        return await runtime.grep(
            pattern, path=path, include=include
        )

    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
        env: Mapping[str, str] | None = None,
    ) -> ToolResult:
        active = self._active_session.get()
        if active is not None:
            runtime = await asyncio.to_thread(self.runtime_for_session, active)
            return await runtime.run_skill_tool(
                skill_dir,
                tool_name,
                arguments,
                injections=injections,
                env=env,
            )
        session_dir = (
            injections.get("session_dir") if isinstance(injections, dict) else None
        )
        if not isinstance(session_dir, str) or not session_dir:
            raise ValueError(
                "run_skill_tool requires injections.session_dir or active session"
            )
        runtime = await asyncio.to_thread(self._runtime_for_path, session_dir)
        return await runtime.run_skill_tool(
            skill_dir,
            tool_name,
            arguments,
            injections=injections,
            env=env,
        )
