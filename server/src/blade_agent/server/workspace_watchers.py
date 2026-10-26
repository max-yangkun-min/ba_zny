"""Socket.IO workspace watcher registry."""

from __future__ import annotations

import logging
import asyncio
from collections import defaultdict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path

from .socketio_bridge import BusinessSocket

from blade_agent.host.workspace import FileWatcher
from blade_agent.server.bridge import shared_viewer_room

logger = logging.getLogger(__name__)
_active_registry: WorkspaceWatcherRegistry | None = None


@dataclass
class _Preparation:
    resolve: Callable[[], Awaitable[Path | None]]
    path_hint: Path | None = None
    notify_ready: bool = False
    generation: object = field(default_factory=object)
    task: asyncio.Task[None] | None = None


class WorkspaceWatcherRegistry:
    """Coalesce initialization per session without blocking other subscriptions.

    Membership and generation changes run on the Socket.IO event loop. Each
    session has at most one preparation; filesystem work never holds a global
    lock. Removed preparations own only their local candidate, not a new watch.
    """

    def __init__(
        self,
        sio: BusinessSocket,
        *,
        is_session_shared: Callable[[str], bool] | None = None,
        max_preparations: int = 4,
    ) -> None:
        if max_preparations < 1:
            raise ValueError("max_preparations must be positive")
        self._sio = sio
        self._is_session_shared = is_session_shared or (lambda _session_id: False)
        self._watchers: dict[str, FileWatcher] = {}
        self._watcher_paths: dict[str, Path] = {}
        self._session_sids: dict[str, set[str]] = defaultdict(set)
        self._sid_sessions: dict[str, set[str]] = defaultdict(set)
        self._preparations: dict[str, _Preparation] = {}
        # Leave default-executor capacity for authentication and message routes.
        self._preparation_slots = asyncio.Semaphore(max_preparations)

    def _track(self, sid: str, session_id: str) -> None:
        self._session_sids[session_id].add(sid)
        self._sid_sessions[sid].add(session_id)

    def subscribe_deferred(
        self,
        sid: str,
        session_id: str,
        resolve: Callable[[], Awaitable[Path | None]],
    ) -> None:
        """Attach optional file notifications after the message stream is ready."""
        self._track(sid, session_id)
        # Another worker may have moved the workspace since this watch started.
        self._prepare(session_id, resolve, notify_ready=True)

    async def subscribe(self, sid: str, session_id: str, workspace_path: Path) -> None:
        self._track(sid, session_id)
        await self.rebind(session_id, workspace_path)

    async def rebind(self, session_id: str, workspace_path: Path) -> None:
        """Wait for the new authoritative baseline without stopping other sessions."""
        if not self._session_sids.get(session_id):
            return

        async def resolve() -> Path:
            return workspace_path

        task = self._prepare(session_id, resolve, path_hint=workspace_path, replace=True)
        # A canceled waiter must not cancel a baseline shared by another socket.
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            caller = asyncio.current_task()
            if task.cancelled() and not (caller and caller.cancelling()):
                # The last viewer left. Optional watch teardown must not abort
                # a workspace move whose authoritative mutation already ran.
                return
            raise

    def _prepare(
        self,
        session_id: str,
        resolve: Callable[[], Awaitable[Path | None]],
        *,
        path_hint: Path | None = None,
        replace: bool = False,
        notify_ready: bool = False,
    ) -> asyncio.Task[None]:
        pending = self._preparations.get(session_id)
        if pending is not None:
            pending.notify_ready |= notify_ready
            if replace and pending.path_hint != path_hint:
                pending.resolve, pending.path_hint = resolve, path_hint
                pending.generation = object()
            assert pending.task is not None
            return pending.task
        pending = _Preparation(resolve, path_hint, notify_ready)
        self._preparations[session_id] = pending
        task = asyncio.create_task(self._initialize(session_id, pending))
        pending.task = task

        def completed(done: asyncio.Task[None]) -> None:
            if not done.cancelled() and (error := done.exception()) is not None:
                logger.warning(
                    "Workspace watcher preparation failed session=%s error_type=%s",
                    session_id, type(error).__name__,
                )

        task.add_done_callback(completed)
        return task

    def _new_watcher(self, session_id: str, path: Path) -> FileWatcher:
        async def changed(sid: str, paths: list[str] | None = None) -> None:
            if self._watchers.get(sid) is watcher:
                await self._emit_workspace_files_changed(sid, paths)

        watcher = FileWatcher(
            session_id=session_id, workspace_path=path, on_change=changed,
            offload_root_probe=True,
        )
        return watcher

    async def _initialize(self, session_id: str, pending: _Preparation) -> None:
        candidate: FileWatcher | None = None

        def current() -> bool:
            return (self._preparations.get(session_id) is pending
                    and bool(self._session_sids.get(session_id)))

        try:
            async with self._preparation_slots:
                while current():
                    generation = pending.generation
                    try:
                        path = await pending.resolve()
                        resolved = (await asyncio.to_thread(path.resolve)
                                    if isinstance(path, Path) else None)
                    except Exception:
                        if current() and pending.generation is not generation:
                            continue
                        raise
                    if not current():
                        return
                    if pending.generation is not generation:
                        continue
                    if resolved is None or not isinstance(path, Path):
                        return
                    if self._watcher_paths.get(session_id) == resolved:
                        if pending.notify_ready:
                            await self._emit_workspace_files_changed(session_id)
                        if pending.generation is not generation:
                            continue
                        return
                    candidate = self._new_watcher(session_id, path)
                    await candidate.start()
                    if not current() or pending.generation is not generation:
                        await candidate.stop()
                        candidate = None
                        continue
                    previous = self._watchers.get(session_id)
                    self._watchers[session_id] = candidate
                    self._watcher_paths[session_id] = resolved
                    candidate = None
                    if previous is not None:
                        await previous.stop()
                    if not current():
                        return
                    if pending.generation is not generation:
                        continue
                    if pending.notify_ready:
                        # Writes can happen after the stream ACK but before the first
                        # baseline. Refresh once so they are not silently absorbed.
                        await self._emit_workspace_files_changed(session_id)
                    if pending.generation is not generation:
                        continue
                    return
        finally:
            if candidate is not None:
                await candidate.stop()
            if self._preparations.get(session_id) is pending:
                self._preparations.pop(session_id, None)

    async def unsubscribe(self, sid: str, session_id: str) -> None:
        sid_sessions = self._sid_sessions.get(sid)
        if sid_sessions is not None:
            sid_sessions.discard(session_id)
            if not sid_sessions:
                self._sid_sessions.pop(sid, None)
        members = self._session_sids.get(session_id)
        if members is None:
            return
        members.discard(sid)
        if members:
            return
        # Detach all old state before awaiting: a new subscriber gets its own
        # preparation and cannot be removed by this one's delayed cleanup.
        self._session_sids.pop(session_id, None)
        pending = self._preparations.pop(session_id, None)
        watcher = self._watchers.pop(session_id, None)
        self._watcher_paths.pop(session_id, None)
        try:
            if pending is not None and pending.task is not None:
                pending.task.cancel()
                await asyncio.gather(pending.task, return_exceptions=True)
        finally:
            if watcher is not None:
                await watcher.stop()

    async def disconnect(self, sid: str) -> None:
        for session_id in tuple(self._sid_sessions.get(sid, ())):
            await self.unsubscribe(sid, session_id)

    async def _emit_workspace_files_changed(
        self,
        session_id: str,
        file_paths: list[str] | None = None,
    ) -> None:
        payload: dict[str, object] = {"session_id": session_id}
        if file_paths:
            payload["file_paths"] = file_paths
        try:
            from .deps import get_search_index_runtime

            await get_search_index_runtime().request_async(session_id, files=True)
        except Exception:
            logger.debug(
                "failed to enqueue workspace search index rebuild", exc_info=True
            )
        await self._sio.emit("workspace:files_changed", payload, room=session_id)
        if await asyncio.to_thread(self._is_session_shared, session_id):
            await self._sio.emit(
                "workspace:files_changed",
                payload,
                room=shared_viewer_room(session_id),
            )
        logger.debug("Emitted workspace:files_changed for session %s", session_id)


def set_active_workspace_watcher_registry(
    registry: WorkspaceWatcherRegistry | None,
) -> None:
    global _active_registry
    _active_registry = registry


async def rebind_active_workspace_watcher(
    session_id: str, workspace_path: Path
) -> None:
    if _active_registry is not None:
        await _active_registry.rebind(session_id, workspace_path)
