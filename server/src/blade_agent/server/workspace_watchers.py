"""Socket.IO workspace watcher registry."""

from __future__ import annotations

import logging
import asyncio
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path

from .socketio_bridge import BusinessSocket

from blade_agent.host.workspace import FileWatcher
from blade_agent.server.bridge import shared_viewer_room

logger = logging.getLogger(__name__)
_active_registry: WorkspaceWatcherRegistry | None = None


class WorkspaceWatcherRegistry:
    """Start one polling watcher per subscribed session."""

    def __init__(
        self,
        sio: BusinessSocket,
        *,
        is_session_shared: Callable[[str], bool] | None = None,
    ) -> None:
        self._sio = sio
        self._is_session_shared = is_session_shared or (lambda _session_id: False)
        self._watchers: dict[str, FileWatcher] = {}
        self._watcher_paths: dict[str, Path] = {}
        self._session_sids: dict[str, set[str]] = defaultdict(set)
        self._sid_sessions: dict[str, set[str]] = defaultdict(set)
        self._lock = asyncio.Lock()

    async def subscribe(self, sid: str, session_id: str, workspace_path: Path) -> None:
        async with self._lock:
            self._session_sids[session_id].add(sid)
            self._sid_sessions[sid].add(session_id)
            existing = self._watchers.get(session_id)
            if existing is not None:
                if self._watcher_paths.get(session_id) == workspace_path.resolve():
                    return
                await existing.stop()

            watcher = FileWatcher(
                session_id=session_id,
                workspace_path=workspace_path,
                on_change=self._emit_workspace_files_changed,
            )
            await watcher.start()
            self._watchers[session_id] = watcher
            self._watcher_paths[session_id] = workspace_path.resolve()

    async def rebind(self, session_id: str, workspace_path: Path) -> None:
        """Move an active session watcher to its new authoritative workspace."""
        async with self._lock:
            if not self._session_sids.get(session_id):
                return
            existing = self._watchers.get(session_id)
            if existing is not None:
                if self._watcher_paths.get(session_id) == workspace_path.resolve():
                    return
                await existing.stop()
            watcher = FileWatcher(
                session_id=session_id,
                workspace_path=workspace_path,
                on_change=self._emit_workspace_files_changed,
            )
            await watcher.start()
            self._watchers[session_id] = watcher
            self._watcher_paths[session_id] = workspace_path.resolve()

    async def unsubscribe(self, sid: str, session_id: str) -> None:
        async with self._lock:
            sid_sessions = self._sid_sessions.get(sid)
            if sid_sessions is not None:
                sid_sessions.discard(session_id)
                if not sid_sessions:
                    self._sid_sessions.pop(sid, None)
            sessions = self._session_sids.get(session_id)
            if sessions is None:
                return
            sessions.discard(sid)
            if sessions:
                return
            self._session_sids.pop(session_id, None)
            watcher = self._watchers.pop(session_id, None)
            self._watcher_paths.pop(session_id, None)
        if watcher is not None:
            await watcher.stop()

    async def disconnect(self, sid: str) -> None:
        async with self._lock:
            session_ids = list(self._sid_sessions.get(sid, set()))
        for session_id in session_ids:
            await self.unsubscribe(sid, session_id)

    async def _emit_workspace_files_changed(
        self,
        session_id: str,
        file_paths: list[str] | None = None,
    ) -> None:
        payload: dict[str, object] = {"session_id": session_id}
        if file_paths:
            # Changed paths relative to the workspace (directories end with
            # "/"). Absent when unknown or too many: listeners refresh all.
            payload["file_paths"] = file_paths
        try:
            from .deps import get_search_index_runtime

            # Persist the invalidation before notifying clients.  The Go search
            # route can otherwise observe the old completion marker during the
            # small window between this callback and the background worker.
            await get_search_index_runtime().request_async(session_id, files=True)
        except Exception:
            logger.debug(
                "failed to enqueue workspace search index rebuild", exc_info=True
            )
        await self._sio.emit("workspace:files_changed", payload, room=session_id)
        if self._is_session_shared(session_id):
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
