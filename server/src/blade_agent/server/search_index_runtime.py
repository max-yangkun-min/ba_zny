"""Best-effort asynchronous rebuild queue for the session search projections."""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
import tempfile
import uuid
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from blade_agent.host.sessions.search_index import SessionSearchIndex

from .session_service_routes import current_service_url_from_env

logger = logging.getLogger(__name__)

# Small cross-process contract shared with the Go search reader. Keeping this
# beside ``.sessions.db`` avoids adding a second migration/schema owner during
# the cutover. Writers replace the file atomically, so readers observe a
# complete state document or the previous complete document.
STARTUP_RECONCILIATION_STATE_FILE = ".search-index-startup.json"
_STARTUP_PENDING = "pending"
_STARTUP_READY = "ready"
_STARTUP_ERROR = "error"
# A failed marker write is retried once after a short delay.  If the retry
# also fails, the in-memory fail-closed set remains until a later watcher or
# startup request retries it again.  Keeping this bounded avoids an unbounded
# timer/task per broken database while still covering transient outages.
_FILE_MARKER_RETRY_DELAY_SECONDS = 0.25


@dataclass
class _Request:
    conversation: bool = False
    files: bool = False
    file_token: str | None = None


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
        self._loop: asyncio.AbstractEventLoop | None = None
        self._request_lock = asyncio.Lock()
        self._request_tasks: set[asyncio.Task[None]] = set()
        # ``asyncio.to_thread`` cannot be cancelled once its worker has
        # started.  Keep detached request tasks strongly referenced so a
        # caller cancellation cannot strand a marker between the DB commit and
        # queue insertion.
        self._durable_tasks: set[asyncio.Task[None]] = set()
        # Startup reconciliation runs after readiness and can overlap search
        # requests.  Keep a short-lived process-local barrier so readers do
        # not infer "complete" from the first durable marker while the rest of
        # the startup candidate set is still being fenced.
        self._startup_reconciliation_active = False
        self._startup_reconciliation_generation: str | None = None
        # A marker write can fail before the database has a chance to record a
        # durable ``pending:`` generation.  Keep that request fail-closed in
        # memory and make one bounded retry on the owning loop; subsequent
        # watcher/startup requests may retry again without an unbounded timer
        # or per-session retry counter.
        self._failed_file_requests: set[str] = set()
        self._file_retry_tasks: dict[str, asyncio.Task[None]] = {}

    def _startup_state_path(self) -> Path | None:
        """Return the durable state path when the index exposes a workspace."""
        workspace = getattr(self.index, "workspace", None)
        if workspace is None:
            return None
        try:
            return Path(workspace).resolve() / STARTUP_RECONCILIATION_STATE_FILE
        except (TypeError, ValueError, OSError, RuntimeError):
            return None

    def _write_startup_state(self, state: str) -> bool:
        """Atomically publish a startup state, failing closed on I/O errors.

        The Go reader treats a missing, malformed, pending, or error state as
        ``indexing=true``. If publishing fails, remove a stale ``ready`` file
        where possible so a failed restart cannot advertise a complete index.
        """
        path = self._startup_state_path()
        if path is None:
            return True
        if state not in {_STARTUP_PENDING, _STARTUP_READY, _STARTUP_ERROR}:
            raise ValueError(f"unknown startup reconciliation state: {state}")
        generation = self._startup_reconciliation_generation
        if state == _STARTUP_PENDING or not generation:
            generation = uuid.uuid4().hex
            self._startup_reconciliation_generation = generation
        payload = json.dumps(
            {"state": state, "generation": generation},
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
        temporary: str | None = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            # Do not follow a malformed state symlink. Removing it is safe:
            # this filename is owned exclusively by the search runtime.
            if path.is_symlink():
                path.unlink()
            fd, temporary = tempfile.mkstemp(
                prefix=f".{path.name}.",
                suffix=".tmp",
                dir=path.parent,
            )
            with os.fdopen(fd, "wb") as stream:
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            os.chmod(temporary, 0o600)
            os.replace(temporary, path)
            temporary = None
            try:
                directory_fd = os.open(path.parent, os.O_RDONLY)
            except OSError:
                directory_fd = None
            if directory_fd is not None:
                try:
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
            return True
        except OSError:
            logger.warning(
                "failed to publish search startup reconciliation state: %s",
                path,
                exc_info=True,
            )
            try:
                path.unlink()
            except OSError:
                pass
            return False
        finally:
            if temporary is not None:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass

    async def start(self) -> None:
        if self._worker is None:
            self._stopping = False
            self._loop = asyncio.get_running_loop()
            # Publish the pending state before the Python app yields
            # readiness. Go may already be listening on the public port while
            # this worker is being created, so an old ``ready`` marker must be
            # invalidated first.
            await asyncio.to_thread(self._write_startup_state, _STARTUP_PENDING)
            self._worker = asyncio.create_task(self._run(), name="search-index-worker")
            # A synchronous integration callback can record a failed marker
            # before the worker has an owning loop.  Once started, give those
            # requests the same bounded retry as live watcher callbacks.
            for session_id in tuple(self._failed_file_requests):
                self._remember_failed_file_request(session_id)

    async def stop(self) -> None:
        worker = self._worker
        self._worker = None
        self._stopping = True
        self._startup_reconciliation_active = False
        request_tasks = tuple(self._request_tasks)
        for task in request_tasks:
            task.cancel()
        if request_tasks:
            await asyncio.gather(*request_tasks, return_exceptions=True)
        while self._durable_tasks:
            durable_tasks = tuple(self._durable_tasks)
            # Let an in-flight marker write finish and pair itself with a queue
            # entry before shutting down.  Cancelling it here would recreate
            # the orphan-marker race that this task set prevents.
            await asyncio.gather(*durable_tasks, return_exceptions=True)
        if worker is None:
            self._pending.clear()
            self._failed_file_requests.clear()
            self._file_retry_tasks.clear()
            self._loop = None
            return
        worker.cancel()
        try:
            await worker
        except asyncio.CancelledError:
            pass
        self._pending.clear()
        # Durable marker writes and one-shot retries have been drained above;
        # no retry task can publish work after this point.
        self._failed_file_requests.clear()
        self._file_retry_tasks.clear()
        self._loop = None

    async def reconcile_startup(self) -> None:
        """Collect startup reconciliation candidates without blocking readiness."""

        self._startup_reconciliation_active = True
        completed = False
        cancelled = False
        pending_published = False
        try:
            # ``start`` normally publishes this already. Direct in-process
            # callers may invoke reconciliation without starting the worker,
            # so publish it again before any candidate scan can yield.
            pending_published = await asyncio.to_thread(
                self._write_startup_state, _STARTUP_PENDING
            )
            if pending_published:
                completed = await self._reconcile_startup_impl()
            else:
                logger.warning(
                    "search index startup barrier could not publish pending state"
                )
        except asyncio.CancelledError:
            cancelled = True
            raise
        except Exception:
            logger.warning(
                "search index startup reconciliation failed (non-fatal)",
                exc_info=True,
            )
        finally:
            self._startup_reconciliation_active = False
            # A cancelled/stopping process leaves ``pending`` durable so the
            # next process remains fail-closed until it fences its candidates.
            if not cancelled and not self._stopping:
                await asyncio.to_thread(
                    self._write_startup_state,
                    _STARTUP_READY
                    if pending_published and completed
                    else _STARTUP_ERROR,
                )

    async def _reconcile_startup_impl(self) -> bool:
        """Collect and queue startup reconciliation candidates."""

        async def collect_stale_sessions() -> list[str] | None:
            try:
                return await asyncio.to_thread(self.index.stale_session_ids)
            except Exception:
                logger.warning(
                    "search index startup stale-session scan failed (non-fatal)",
                    exc_info=True,
                )
                return None

        async def collect_accessible_sessions() -> list[str] | None:
            try:
                return await asyncio.to_thread(
                    self.index.session_ids_with_accessible_workspaces
                )
            except Exception:
                logger.warning(
                    "search index startup file reconciliation scan failed (non-fatal)",
                    exc_info=True,
                )
                return None

        async def collect_file_projection_sessions() -> list[str] | None:
            # A retained file projection is itself a startup reconciliation
            # candidate even when its source workspace has disappeared.  Keep
            # the method lookup defensive for lightweight index doubles used
            # by embedders/tests predating this startup fence.
            collector = getattr(self.index, "session_ids_with_file_projections", None)
            if not callable(collector):
                return []
            try:
                typed_collector = cast(Callable[[], list[str] | None], collector)
                return await asyncio.to_thread(typed_collector)
            except Exception:
                logger.warning(
                    "search index startup file-projection scan failed (non-fatal)",
                    exc_info=True,
                )
                return None

        stale_session_ids, accessible_session_ids, projected_session_ids = await asyncio.gather(
            collect_stale_sessions(),
            collect_accessible_sessions(),
            collect_file_projection_sessions(),
        )
        if (
            stale_session_ids is None
            or accessible_session_ids is None
            or projected_session_ids is None
        ):
            return False
        return await self._enqueue_startup_reconciliation(
            stale_session_ids,
            accessible_session_ids,
            projected_session_ids,
        )

    def _mark_files_stale_batch(self, session_ids: list[str]) -> dict[str, str] | None:
        """Persist every startup file-generation marker before queueing work.

        This function runs in one worker thread.  The index commits the
        complete set in one database transaction, so a reader cannot observe
        a partially fenced startup set.  A failed batch is deliberately
        fail-closed: startup does not enqueue an unfenced file rebuild.
        """
        try:
            result = self.index.mark_files_stale_many(session_ids)
            if not isinstance(result, Mapping):
                return None
            normalized: dict[str, str] = {}
            for session_id, token in result.items():
                # Invalid entries are a broken writer response, not an
                # intentionally omitted (deleted/moved) candidate.  Treat
                # them as a failed batch instead of silently publishing ready.
                if (
                    not isinstance(session_id, str)
                    or not isinstance(token, str)
                    or not token.strip()
                ):
                    return None
                normalized[session_id] = token.strip()
        except Exception:
            logger.warning(
                "failed to persist startup file search markers",
                exc_info=True,
            )
            return None
        # ``mark_files_stale_many`` intentionally skips sessions which
        # disappeared or moved away between candidate collection and this
        # call.  Those sessions are already reconciled by the writer (their
        # derived rows are removed), so a returned set may be a subset of the
        # candidates.  Returning an unknown/extra ID is still a broken writer
        # contract and must fail closed rather than queueing an unfenced row.
        expected = set(session_ids)
        if not set(normalized).issubset(expected):
            logger.warning(
                "startup file marker batch returned unexpected sessions: expected=%d got=%d",
                len(expected),
                len(normalized),
            )
            return None
        return normalized

    async def _enqueue_startup_reconciliation(
        self,
        stale_session_ids: list[str],
        accessible_session_ids: list[str],
        projected_session_ids: list[str],
    ) -> bool:
        """Fence the complete startup candidate set, then enqueue it.

        ``request_async`` intentionally awaits each marker write.  Calling it
        once per startup candidate therefore exposes a partially reconciled
        set to search readers.  The candidate set includes sessions with
        retained file projections even when their source workspace is gone.
        Startup uses a two-phase barrier instead:
        persist all file markers first, then perform all in-memory queue
        insertion without another await.  The request lock also keeps a live
        watcher event from interleaving with this barrier.
        """
        stale_ids = [
            session_id
            for session_id in dict.fromkeys(stale_session_ids)
            if self._request_is_valid(session_id, True, True)
        ]
        accessible_ids = [
            session_id
            for session_id in dict.fromkeys(accessible_session_ids)
            if self._request_is_valid(session_id, False, True)
        ]
        projected_ids = [
            session_id
            for session_id in dict.fromkeys(projected_session_ids)
            if self._request_is_valid(session_id, False, True)
        ]
        file_candidates = list(
            dict.fromkeys([*stale_ids, *accessible_ids, *projected_ids])
        )

        async with self._request_lock:
            if self._stopping:
                return False
            file_tokens = await asyncio.to_thread(
                self._mark_files_stale_batch,
                file_candidates,
            )
            if self._stopping:
                # Keep any committed markers pending for the next startup;
                # enqueueing onto a worker that is being shut down is unsafe.
                return False

            if file_tokens is None:
                # No queue entry may be exposed until the complete candidate
                # set has a durable fence. Leave the state non-ready so Go
                # continues to fail closed and the next restart retries it.
                return False

            # A successful batch either fenced a candidate or intentionally
            # removed it (the concrete writer returns no token for a session
            # that disappeared or moved away).  Any transient in-memory
            # failure for those candidates is no longer authoritative.
            self._failed_file_requests.difference_update(file_candidates)

            for session_id in stale_ids:
                file_token = file_tokens.get(session_id)
                if file_token is None:
                    # The concrete writer removed a session which disappeared
                    # during collection.  Do not enqueue even a conversation
                    # rebuild for that invalid candidate.
                    continue
                self._enqueue(
                    session_id,
                    conversation=True,
                    files=True,
                    file_token=file_token,
                )
            for session_id in accessible_ids:
                if session_id in stale_ids:
                    continue
                file_token = file_tokens.get(session_id)
                if file_token is None:
                    continue
                self._enqueue(
                    session_id,
                    files=True,
                    conversation=False,
                    file_token=file_token,
                )
            for session_id in projected_ids:
                if session_id in stale_ids or session_id in accessible_ids:
                    continue
                file_token = file_tokens.get(session_id)
                if file_token is None:
                    continue
                self._enqueue(
                    session_id,
                    files=True,
                    conversation=False,
                    file_token=file_token,
                )

            return True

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

    def _remember_failed_file_request(self, session_id: str) -> None:
        """Keep a marker failure visible and schedule one bounded retry.

        The marker is the fencing boundary for a file rebuild.  Until it is
        written, retaining the session in this set makes ``indexing_for_user``
        fail closed instead of serving an old completed projection.  A later
        watcher/startup request can call this method again after the one retry
        below has finished.
        """
        if not session_id:
            return
        self._failed_file_requests.add(session_id)
        if self._stopping:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = self._loop
        if loop is None or not loop.is_running():
            return
        existing = self._file_retry_tasks.get(session_id)
        if existing is not None and not existing.done():
            return
        task = loop.create_task(
            self._retry_failed_file_request(session_id),
            name="search-index-marker-retry",
        )
        self._file_retry_tasks[session_id] = task
        # A retry may already be inside ``to_thread`` when shutdown begins.
        # Track it as durable work (rather than cancelling it with ordinary
        # request wrappers) so stop() waits for the marker write before the
        # database/runtime is closed.
        self._track_durable_task(task)

        def discard(done: asyncio.Task[None]) -> None:
            if self._file_retry_tasks.get(session_id) is done:
                self._file_retry_tasks.pop(session_id, None)
            if done.cancelled():
                return
            try:
                done.result()
            except Exception:
                logger.warning(
                    "search index marker retry failed for %s",
                    session_id,
                    exc_info=True,
                )

        task.add_done_callback(discard)

    async def _retry_failed_file_request(self, session_id: str) -> None:
        """Retry one failed durable marker without ever rebuilding unfenced files."""
        await asyncio.sleep(_FILE_MARKER_RETRY_DELAY_SECONDS)
        if self._stopping or session_id not in self._failed_file_requests:
            return
        async with self._request_lock:
            if self._stopping or session_id not in self._failed_file_requests:
                return
            if not self._request_is_valid(session_id, False, True):
                self._failed_file_requests.discard(session_id)
                return
            marker_writer = getattr(self.index, "mark_files_stale", None)
            if not callable(marker_writer):
                # Production indexes always expose the writer.  Keep the
                # fail-closed state when a partial embedder does not, so a
                # later startup/request can retry after it is upgraded.
                return
            try:
                candidate_token = await asyncio.to_thread(
                    marker_writer,
                    session_id,
                )
            except Exception:
                logger.warning(
                    "retry failed to mark file search projection stale for %s",
                    session_id,
                    exc_info=True,
                )
                return
            file_token = (
                candidate_token.strip()
                if isinstance(candidate_token, str) and candidate_token.strip()
                else None
            )
            if file_token is None:
                # ``None`` is the writer's explicit invalid/disallowed-session
                # result; its implementation removes any retained rows.
                self._failed_file_requests.discard(session_id)
                return
            self._failed_file_requests.discard(session_id)
            if not self._stopping:
                self._enqueue(
                    session_id,
                    conversation=False,
                    files=True,
                    file_token=file_token,
                )

    def _request_is_valid(
        self,
        session_id: str,
        conversation: bool,
        files: bool,
    ) -> bool:
        return not (
            self._stopping
            or not session_id
            or not (conversation or files)
            or not self._session_allowed_here(session_id)
        )

    def _enqueue(
        self,
        session_id: str,
        *,
        conversation: bool,
        files: bool,
        file_token: str | None = None,
    ) -> None:
        # A file request is only safe when its durable generation marker was
        # committed first. Keep this guard at the queue boundary as well as at
        # the request entry points so a future caller cannot accidentally
        # reintroduce an unfenced rebuild.
        if files and not file_token:
            files = False
        if not (conversation or files):
            return
        request = self._pending.get(session_id)
        if request is None:
            self._pending[session_id] = _Request(
                conversation=conversation,
                files=files,
                file_token=file_token,
            )
            self._queue.put_nowait(session_id)
            return
        request.conversation |= conversation
        request.files |= files
        if files:
            # Keep the newest durable generation.  A conversation-only request
            # must not discard a file generation already waiting in the queue.
            request.file_token = file_token or request.file_token

    async def _request_async_impl(
        self,
        session_id: str,
        *,
        conversation: bool = False,
        files: bool = False,
    ) -> None:
        """Persist file invalidation off-loop, then enqueue the rebuild."""
        if not self._request_is_valid(session_id, conversation, files):
            return
        async with self._request_lock:
            if not self._request_is_valid(session_id, conversation, files):
                return
            file_token: str | None = None
            files_queued = files
            marker_failed = False
            if files:
                marker_writer = getattr(self.index, "mark_files_stale", None)
                if callable(marker_writer):
                    try:
                        candidate_token = await asyncio.to_thread(
                            marker_writer,
                            session_id,
                        )
                        file_token = (
                            candidate_token.strip()
                            if isinstance(candidate_token, str)
                            and candidate_token.strip()
                            else None
                        )
                    except Exception:
                        # Keep the request visible as incomplete and make one
                        # bounded retry.  A later watcher/startup request can
                        # retry again if the database remains unavailable.
                        logger.warning(
                            "failed to mark file search projection stale for %s",
                            session_id,
                            exc_info=True,
                        )
                        # Never fall back to an unfenced file rebuild after a
                        # durable marker write fails. Such a rebuild could
                        # overwrite a newer generation's rows and completion
                        # marker. A later watcher event or startup
                        # reconciliation can safely retry it.
                        self._remember_failed_file_request(session_id)
                        marker_failed = True
                        files_queued = False
                else:
                    logger.debug(
                        "search index does not expose durable file invalidation"
                    )
                    self._remember_failed_file_request(session_id)
                    marker_failed = True
                    files_queued = False
                if file_token is None:
                    # A writer may reject a session (for example, after it was
                    # deleted or moved to another service) by returning no
                    # token. Treat that like a failed durable write.
                    files_queued = False
                    if not marker_failed:
                        self._failed_file_requests.discard(session_id)
                else:
                    # A later successful marker supersedes any earlier failed
                    # attempt and makes its one-shot retry obsolete.
                    self._failed_file_requests.discard(session_id)
            if self._stopping:
                # A shutdown may race the blocking marker write.  Do not put
                # work on a worker that is being drained. Keep a committed
                # pending marker so the next process startup reconciles the
                # source instead of advertising stale rows as complete.
                return
            if not (conversation or files_queued):
                return
            self._enqueue(
                session_id,
                conversation=conversation,
                files=files_queued,
                file_token=file_token,
            )

    def _track_durable_task(self, task: asyncio.Task[None]) -> None:
        self._durable_tasks.add(task)

        def discard(done: asyncio.Task[None]) -> None:
            self._durable_tasks.discard(done)
            if done.cancelled():
                return
            try:
                done.result()
            except Exception:
                logger.warning(
                    "search index durable request scheduling failed",
                    exc_info=True,
                )

        task.add_done_callback(discard)

    async def request_async(
        self,
        session_id: str,
        *,
        conversation: bool = False,
        files: bool = False,
    ) -> None:
        """Persist file invalidation off-loop, then enqueue the rebuild.

        The actual operation is shielded from caller cancellation.  A watcher
        may be torn down while ``mark_files_stale`` is still running in a
        thread; waiting for the shielded task to finish guarantees that a
        committed marker is followed by an enqueue.
        """
        if not self._request_is_valid(session_id, conversation, files):
            return
        task = asyncio.create_task(
            self._request_async_impl(
                session_id,
                conversation=conversation,
                files=files,
            ),
            name="search-index-request",
        )
        self._track_durable_task(task)
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            # ``shield`` keeps the child alive; wait for the enqueue side of
            # the pair before propagating cancellation to the caller.
            try:
                await asyncio.shield(task)
            except BaseException:
                # Preserve the caller's cancellation even if the durable
                # operation itself failed while finishing its best-effort
                # scheduling work.
                pass
            raise

    def _track_request_task(self, task: asyncio.Task[None]) -> None:
        self._request_tasks.add(task)

        def discard(done: asyncio.Task[None]) -> None:
            self._request_tasks.discard(done)
            if not done.cancelled():
                try:
                    done.result()
                except Exception:
                    logger.warning(
                        "search index request scheduling failed",
                        exc_info=True,
                    )

        task.add_done_callback(discard)

    def _schedule_request_task(
        self,
        session_id: str,
        conversation: bool,
        files: bool,
    ) -> asyncio.Task[None]:
        """Schedule a request on the event loop that owns the worker."""
        task = asyncio.create_task(
            self.request_async(
                session_id,
                conversation=conversation,
                files=files,
            )
        )
        self._track_request_task(task)
        return task

    def request(
        self,
        session_id: str,
        *,
        conversation: bool = False,
        files: bool = False,
    ) -> Awaitable[None] | None:
        """Compatibility entry point for synchronous event callbacks.

        It never performs database I/O on an active event-loop thread.  Async
        callers that need the marker before returning should await
        :meth:`request_async`.
        """
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            running_loop = None

        owner_loop = self._loop
        if (
            running_loop is None
            and owner_loop is not None
            and owner_loop.is_running()
        ):
            # Synchronous FastAPI routes execute in an AnyIO worker thread.
            # asyncio.Queue and the pending map belong to the server loop and
            # must only be touched through call_soon_threadsafe.
            owner_loop.call_soon_threadsafe(
                self._schedule_request_task,
                session_id,
                conversation,
                files,
            )
            return

        if running_loop is not None:
            return self._schedule_request_task(session_id, conversation, files)

        # Synchronous startup/test callers have no event loop to block.  This
        # path is only available before the worker has an owner loop.
        if not self._request_is_valid(session_id, conversation, files):
            return
        if running_loop is None:
            file_token: str | None = None
            files_queued = files
            marker_failed = False
            if files:
                marker_writer = getattr(self.index, "mark_files_stale", None)
                if callable(marker_writer):
                    try:
                        candidate_token = marker_writer(session_id)
                        file_token = (
                            candidate_token.strip()
                            if isinstance(candidate_token, str)
                            and candidate_token.strip()
                            else None
                        )
                    except Exception:
                        logger.warning(
                            "failed to mark file search projection stale for %s",
                            session_id,
                            exc_info=True,
                        )
                        self._remember_failed_file_request(session_id)
                        marker_failed = True
                        files_queued = False
                else:
                    self._remember_failed_file_request(session_id)
                    marker_failed = True
                    files_queued = False
                if file_token is None:
                    files_queued = False
                    if not marker_failed:
                        self._failed_file_requests.discard(session_id)
                else:
                    self._failed_file_requests.discard(session_id)
            if not (conversation or files_queued):
                return
            self._enqueue(
                session_id,
                conversation=conversation,
                files=files_queued,
                file_token=file_token,
            )
            return

    def request_session(self, session_id: str) -> Awaitable[None] | None:
        return self.request(session_id, conversation=True, files=True)

    async def request_session_async(self, session_id: str) -> None:
        await self.request_async(session_id, conversation=True, files=True)

    def indexing_for_user(self, user_id: str) -> bool:
        if self._startup_reconciliation_active and user_id:
            return True
        if self._active_user_id == user_id:
            return True
        # A marker write can fail before a durable ``pending:`` row exists.
        # Keep the owning user's status fail-closed until a later marker write
        # succeeds (or the session is removed).  Do this before the durable
        # lookup so the transient failure is visible immediately.
        if user_id and self._failed_file_requests:
            try:
                for session_id in tuple(self._failed_file_requests):
                    session = self.index.index.get(session_id)
                    if session is None:
                        self._failed_file_requests.discard(session_id)
                        continue
                    if session.user_id == user_id:
                        return True
            except Exception:
                logger.warning(
                    "failed to inspect failed file-search requests for user %s",
                    user_id,
                    exc_info=True,
                )
                return True
        if any(
            (session := self.index.index.get(session_id)) is not None
            and session.user_id == user_id
            for session_id in self._pending
        ):
            return True
        pending_marker_checker = getattr(
            self.index, "has_pending_file_index_for_user", None
        )
        if callable(pending_marker_checker):
            try:
                if pending_marker_checker(user_id):
                    return True
            except Exception:
                # A status read must fail closed when the durable marker table
                # cannot be inspected; serving stale rows as complete is worse
                # than temporarily showing the indexing indicator.
                logger.warning(
                    "failed to inspect pending file-search markers for user %s",
                    user_id,
                    exc_info=True,
                )
                return True
        return self.index.has_stale_session_for_user(user_id)

    async def _run(self) -> None:
        while True:
            session_id = await self._queue.get()
            request = self._pending.pop(session_id, None)
            if request is None:
                self._queue.task_done()
                continue
            try:
                self._active = True
                session = self.index.index.get(session_id)
                self._active_user_id = session.user_id if session is not None else None
                if request.conversation:
                    await asyncio.to_thread(self.index.rebuild_conversation, session_id)
                if request.files:
                    if request.file_token is None:
                        # This should be unreachable because _enqueue fences
                        # file requests, but keep the worker fail-closed if a
                        # malformed request is ever injected directly.
                        logger.warning(
                            "skipping unfenced file search rebuild for session %s",
                            session_id,
                        )
                        rebuild_committed = False
                    else:
                        rebuild_committed = await asyncio.to_thread(
                            self.index.rebuild_files,
                            session_id,
                            pending_token=request.file_token,
                        )
                    if not rebuild_committed and request.file_token is not None:
                        # Keep the generation pending when no replacement was
                        # committed (for example, a temporarily inaccessible
                        # workspace). Go must continue reporting incomplete
                        # results until a later retry succeeds.
                        logger.warning(
                            "file search rebuild did not commit for session %s; "
                            "leaving generation pending",
                            session_id,
                        )
            except asyncio.CancelledError:
                # ``stop`` may cancel the worker while the blocking rebuild
                # thread is still running. Leave the durable generation
                # pending; a restart will reconcile it.
                raise
            except Exception:
                logger.warning(
                    "search index rebuild failed for session %s",
                    session_id,
                    exc_info=True,
                )
                if request.file_token is not None:
                    # Do not turn a failed projection into a normal timestamp:
                    # old rows are still stale, so Go must keep reporting
                    # indexing until a later rebuild commits.
                    logger.warning(
                        "leaving failed file search generation pending for session %s",
                        session_id,
                    )
            finally:
                self._active = False
                self._active_user_id = None
                self._queue.task_done()

    def enqueue_stale_sessions(self, session_ids: list[str]) -> None:
        for session_id in session_ids:
            self.request_session(session_id)

    async def enqueue_stale_sessions_async(self, session_ids: list[str]) -> None:
        for session_id in session_ids:
            await self.request_session_async(session_id)

    def enqueue_sessions(self, session_ids: list[str]) -> None:
        """Queue file reconciliation for sessions without a file projection."""
        for session_id in session_ids:
            self.request(session_id, files=True)

    async def enqueue_sessions_async(self, session_ids: list[str]) -> None:
        for session_id in session_ids:
            await self.request_async(session_id, files=True)


def schedule_search_index_rebuild(session_id: str) -> Awaitable[None] | None:
    """Best-effort request, returning a task when the caller can await it.

    Most event handlers are synchronous callbacks, so they can only enqueue a
    request and continue.  Returning the task lets an async delivery boundary
    (notably ``chat:end``) wait until the durable file invalidation marker has
    been committed before notifying clients.
    """
    try:
        from .deps import get_search_index_runtime

        return get_search_index_runtime().request_session(session_id)
    except Exception:
        logger.debug(
            "failed to enqueue search index rebuild for session %s",
            session_id,
            exc_info=True,
        )
        return None


async def schedule_search_index_rebuild_async(session_id: str) -> None:
    """Await durable invalidation for an async completion path.

    The rebuild itself remains in the background worker; this only waits for
    the marker write and queue insertion.  Exceptions are intentionally
    best-effort, while caller cancellation is preserved by ``request_async``.
    """
    try:
        from .deps import get_search_index_runtime

        runtime = get_search_index_runtime()
        request_session_async = getattr(runtime, "request_session_async", None)
        if callable(request_session_async):
            await cast(Callable[[str], Awaitable[None]], request_session_async)(
                session_id
            )
            return
        task = runtime.request_session(session_id)
        if task is not None and inspect.isawaitable(task):
            await task
    except asyncio.CancelledError:
        raise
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
