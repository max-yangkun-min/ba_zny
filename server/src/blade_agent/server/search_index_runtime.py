"""Best-effort asynchronous rebuild queue for the session search projections."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import logging
from pathlib import Path
from typing import Any

from blade_agent.host.sessions.search_index import SessionSearchIndex

from .session_service_routes import current_service_url_from_env

logger = logging.getLogger(__name__)


@dataclass
class _Request:
    conversation: bool = False
    files: bool = False


class SearchIndexRuntime:
    """One in-process, per-session coalescing search index worker."""

    def __init__(self, index: SessionSearchIndex) -> None:
        self.index = index
        self._queue: asyncio.Queue[str] = asyncio.Queue()
        self._pending: dict[str, _Request] = {}
        self._worker: asyncio.Task[None] | None = None
        self._active = False
        self._active_user_id: str | None = None
        self._stopping = False

    async def start(self) -> None:
        if self._worker is None:
            self._stopping = False
            self._worker = asyncio.create_task(self._run(), name="search-index-worker")

    async def stop(self) -> None:
        worker = self._worker
        self._worker = None
        self._stopping = True
        if worker is None:
            return
        worker.cancel()
        try:
            await worker
        except asyncio.CancelledError:
            pass
        self._pending.clear()

    async def reconcile_startup(self) -> None:
        """Collect startup reconciliation candidates without blocking readiness."""

        async def collect_stale_sessions() -> list[str]:
            try:
                return await asyncio.to_thread(self.index.stale_session_ids)
            except Exception:
                logger.warning(
                    "search index startup stale-session scan failed (non-fatal)",
                    exc_info=True,
                )
                return []

        async def collect_accessible_sessions() -> list[str]:
            try:
                return await asyncio.to_thread(
                    self.index.session_ids_with_accessible_workspaces
                )
            except Exception:
                logger.warning(
                    "search index startup file reconciliation scan failed (non-fatal)",
                    exc_info=True,
                )
                return []

        try:
            stale_session_ids, accessible_session_ids = await asyncio.gather(
                collect_stale_sessions(),
                collect_accessible_sessions(),
            )
            self.enqueue_stale_sessions(stale_session_ids)
            self.enqueue_sessions(accessible_session_ids)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning(
                "search index startup reconciliation failed (non-fatal)",
                exc_info=True,
            )

    def _session_allowed_here(self, session_id: str) -> bool:
        current = current_service_url_from_env()
        if current is None:
            return True
        try:
            from .deps import get_session_service_route_store

            route_store = get_session_service_route_store()
        except Exception:
            return False
        target = route_store.target_for_session(session_id) if route_store else None
        return target is None or target.service_url.rstrip("/") == current.rstrip("/")

    def request(
        self,
        session_id: str,
        *,
        conversation: bool = False,
        files: bool = False,
    ) -> None:
        if (
            self._stopping
            or not session_id
            or not (conversation or files)
            or not self._session_allowed_here(session_id)
        ):
            return
        request = self._pending.get(session_id)
        if request is None:
            self._pending[session_id] = _Request(conversation=conversation, files=files)
            self._queue.put_nowait(session_id)
        else:
            request.conversation |= conversation
            request.files |= files

    def request_session(self, session_id: str) -> None:
        self.request(session_id, conversation=True, files=True)

    def indexing_for_user(self, user_id: str) -> bool:
        if self._active_user_id == user_id:
            return True
        if any(
            (session := self.index.index.get(session_id)) is not None
            and session.user_id == user_id
            for session_id in self._pending
        ):
            return True
        return self.index.has_stale_session_for_user(user_id)

    async def _run(self) -> None:
        while True:
            session_id = await self._queue.get()
            request = self._pending.pop(session_id, None)
            if request is None:
                continue
            try:
                self._active = True
                session = self.index.index.get(session_id)
                self._active_user_id = session.user_id if session is not None else None
                if request.conversation:
                    await asyncio.to_thread(self.index.rebuild_conversation, session_id)
                if request.files:
                    await asyncio.to_thread(self.index.rebuild_files, session_id)
            except Exception:
                logger.warning(
                    "search index rebuild failed for session %s",
                    session_id,
                    exc_info=True,
                )
            finally:
                self._active = False
                self._active_user_id = None
                self._queue.task_done()

    def enqueue_stale_sessions(self, session_ids: list[str]) -> None:
        for session_id in session_ids:
            self.request_session(session_id)

    def enqueue_sessions(self, session_ids: list[str]) -> None:
        """Queue file reconciliation for sessions without a file projection."""
        for session_id in session_ids:
            self.request(session_id, files=True)


def schedule_search_index_rebuild(session_id: str) -> None:
    """Best-effort request for rebuilding one session's search projections."""
    try:
        from .deps import get_search_index_runtime

        get_search_index_runtime().request_session(session_id)
    except Exception:
        logger.debug(
            "failed to enqueue search index rebuild for session %s",
            session_id,
            exc_info=True,
        )


def build_search_index(
    workspace: Path,
    *,
    engine: Any,
    session_allowed,
) -> SessionSearchIndex:
    manager = engine.session_manager
    return SessionSearchIndex(
        workspace,
        session_index=manager.index,
        session_manager=manager,
        session_workspace=manager.existing_sandbox_workspace_for_session,
        session_allowed=session_allowed,
    )
