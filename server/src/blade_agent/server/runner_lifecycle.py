"""Single-daemon startup recovery and cancellable runner service units."""
from __future__ import annotations

import asyncio
import logging
import os
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

import sqlalchemy as sa

from blade_agent.host._async_io import run_async_cancellation_safe, run_sync_cancellation_safe
from blade_agent.host.worker_roles import is_daemon_worker, is_multi_worker, prepare_once

from .runner_dispatch import ChatInput, RunTicket, _LogTail, deliver_run, prepare_run_delivery, stop_run
from blade_agent.host.runner_port import RunDeliveryRejected, RunRejectedError
from .internal_http import internal_async_client


def require_daemon() -> None:
    if is_multi_worker() and not is_daemon_worker():
        raise RuntimeError("runner global maintenance belongs to the daemon worker")


async def prepare_runner_schema(workspace: Path, prepare: Callable[[], None]) -> None:
    """Prepare through Go, retaining prepare_once's bounded local fallback."""
    def single_point() -> None:
        prepare_once(workspace_root=workspace, key="runner-event-schema-v1", prepare=prepare)
    await run_sync_cancellation_safe(single_point)


async def run_daemon_unit(work: Callable[[], Any]) -> Any:
    """For explicit startup/periodic reconcile, idle drain, finalization and orphans."""
    require_daemon()
    return await run_sync_cancellation_safe(work)


async def submit_waited_run(
    db: sa.Engine, engine: Any, transport: Any, *, session_id: str, user_id: str,
    owner: str, input: ChatInput, runtime_env: dict[str, str] | None = None,
    run_id: str | None = None, registry_token: str | None = None,
    expected_admission_log_seq: int | None = None,
    not_delivered: Callable[[RunTicket], None] | None = None,
    delivery_started: Callable[[RunTicket], None] | None = None,
) -> RunTicket:
    """Register process-local settlement before delivery, including non-headless board.

    owner identifies the existing business record; it is not a start_reason.
    The waiter stays durable until the caller commits its normal settlement.
    """
    if not owner:
        raise ValueError("business record owner is required")
    ticket, payload = await prepare_run_delivery(
        engine, transport, session_id=session_id, user_id=user_id, input=input,
        runtime_env=runtime_env, run_id=run_id, registry_token=registry_token,
        expected_admission_log_seq=expected_admission_log_seq,
    )
    created = False
    def register() -> None:
        nonlocal created
        # Reuse the server's ownership check before writing a classification row.
        from .routes.internal_runner import RunLookup, _owned_session
        _owned_session(engine, RunLookup(session_id=session_id, user_id=user_id))
        with db.begin() as conn:
            result = conn.execute(sa.text(
                "INSERT INTO session_run_waiters(session_id,run_id,owner) "
                "VALUES(:sid,:rid,:owner) ON CONFLICT(session_id,run_id) DO NOTHING"
            ), {"sid": session_id, "rid": ticket.run_id, "owner": owner})
            created = bool(result.rowcount)
    try:
        await run_sync_cancellation_safe(register)
    except BaseException:
        # The registration worker has finished; delivery has not begun. Keep
        # its marker for the same settlement CAS if it committed before cancel.
        if created and not_delivered is not None:
            not_delivered(ticket)
        raise
    try:
        if delivery_started is not None:
            delivery_started(ticket)
        return await deliver_run(transport, ticket, payload)
    except RunDeliveryRejected:
        # A rejected retry does not disprove an earlier delivery of this ticket.
        if created and not_delivered is not None:
            not_delivered(ticket)
        raise


async def interrupt_waited_runs(
    db: sa.Engine, transport: Any, history_path: Callable[[str], Path],
    interrupt_business: Callable[[sa.Connection, str, RunTicket], None],
    *, settlements: OwnedRunSettlements | None = None,
    after_settle: Callable[[str, RunTicket], Callable[[], Awaitable[None]] | None] | None = None,
) -> int:
    """Fence abandoned owners now; defer business interruption until terminal.

    Startup must not wait for the runner it has not activated yet. The existing
    interrupted marker fences stale successful owners while retaining recovery
    responsibility. No completed result is reconstructed after restart.
    """
    require_daemon()

    def recover() -> tuple[int, list[tuple[RunTicket, str]]]:
        with db.begin() as conn:
            if db.dialect.name == "sqlite":
                conn.exec_driver_sql("BEGIN IMMEDIATE")
            query = "SELECT session_id,run_id,owner,state FROM session_run_waiters WHERE state!='settled'"
            if db.dialect.name == "postgresql":
                query += " FOR UPDATE"
            rows = conn.execute(sa.text(query)).all()
            count = 0
            for sid, rid, _owner, state in rows:
                if state == "waiting":
                    count += 1
                    conn.execute(sa.text(
                        "UPDATE session_run_waiters SET state='interrupted' "
                        "WHERE session_id=:sid AND run_id=:rid"
                    ), {"sid": sid, "rid": rid})
            return count, [(RunTicket(sid, rid), owner) for sid, rid, owner, _state in rows]

    count, rows = await run_sync_cancellation_safe(recover)
    if settlements is None:
        from types import SimpleNamespace
        async def stop(ticket: RunTicket) -> None:
            await stop_run(transport, ticket)
        settlements = OwnedRunSettlements(SimpleNamespace(db=db, history_path=history_path, stop=stop))
    for ticket, owner in rows:
        cleanup = after_settle(owner, ticket) if after_settle is not None else None
        settlements.register(ticket, owner, interrupt_business, after_settle=cleanup, recovery=True)
    return count


async def settle_waited_run(
    db: sa.Engine, ticket: RunTicket,
    settle_business: Callable[[sa.Connection, str, RunTicket], None],
    *, expected_state: str = "waiting",
) -> bool:
    """Commit live settlement and retain a marker for delayed event consumption.

    Startup-interrupted results can never settle successfully after restart.
    Caller closes over the R3 RunResult and keeps its existing business rules.
    """
    def settle() -> bool:
        with db.begin() as conn:
            if db.dialect.name == "sqlite":
                conn.exec_driver_sql("BEGIN IMMEDIATE")
            query = "SELECT owner,state FROM session_run_waiters WHERE session_id=:sid AND run_id=:rid"
            if db.dialect.name == "postgresql":
                query += " FOR UPDATE"
            params = {"sid": ticket.session_id, "rid": ticket.run_id}
            row = conn.execute(sa.text(query), params).first()
            if row is None or row.state != expected_state:
                return False
            settle_business(conn, row.owner, ticket)
            conn.execute(sa.text(
                "UPDATE session_run_waiters SET state='settled' WHERE session_id=:sid AND run_id=:rid"
            ), params)
            return True
    return await run_sync_cancellation_safe(settle)


logger = logging.getLogger(__name__)
Settlement = Callable[[sa.Connection, str, RunTicket], None]
AfterSettlement = Callable[[], Awaitable[None]]


class OwnedRunSettlements:
    """Process-local continuations backed by the existing durable waiter.

    A cancelled request can stop waiting after a bounded join. This task keeps
    the business callback and cleanup until durable terminal proof. On shutdown
    unproved work remains in SQL for the next daemon's interruption-only recovery.
    """

    def __init__(self, adapter: Any) -> None:
        self.adapter = adapter
        self.tasks: dict[RunTicket, asyncio.Task[bool]] = {}
        self.not_delivered: set[RunTicket] = set()
        self.grace_seconds = 5.0
        self.retry_seconds = 1.0
        self.shutdown_seconds = 5.0
        self.closing = False

    def confirm_not_delivered(self, ticket: RunTicket) -> None:
        self.not_delivered.add(ticket)

    def delivery_started(self, ticket: RunTicket) -> None:
        self.not_delivered.discard(ticket)

    def register(
        self, ticket: RunTicket, owner: str, callback: Settlement,
        *, after_settle: AfterSettlement | None = None, recovery: bool = False,
    ) -> asyncio.Task[bool]:
        existing = self.tasks.get(ticket)
        if existing is not None:
            return existing
        # No await before registration: cancellation cannot lose the transfer.
        task = asyncio.create_task(
            self._finish(ticket, owner, callback, after_settle, recovery),
            name=f"owned-run-settlement:{ticket.session_id}:{ticket.run_id}",
        )
        self.tasks[ticket] = task

        def finished(done: asyncio.Task[bool]) -> None:
            if self.tasks.get(ticket) is done:
                self.tasks.pop(ticket, None)
            self.not_delivered.discard(ticket)
            if not done.cancelled() and done.exception() is not None:
                logger.error("owned run settlement failed: session=%s run=%s", ticket.session_id, ticket.run_id,
                             exc_info=done.exception())
        task.add_done_callback(finished)
        if self.closing:
            # Shutdown has already handed all unproved markers to recovery.
            task.cancel()
        return task

    async def settle(
        self, ticket: RunTicket, owner: str, callback: Settlement,
        *, after_settle: AfterSettlement | None = None,
    ) -> bool:
        task = self.register(ticket, owner, callback, after_settle=after_settle)

        async def join() -> bool:
            done, _ = await asyncio.wait({task}, timeout=self.grace_seconds)
            if task not in done or task.cancelled():
                return False
            return task.result()
        return await run_async_cancellation_safe(join())

    async def _marker(self, ticket: RunTicket):
        def read():
            with self.adapter.db.connect() as conn:
                return conn.execute(sa.text(
                    "SELECT owner,state FROM session_run_waiters WHERE session_id=:sid AND run_id=:rid"
                ), {"sid": ticket.session_id, "rid": ticket.run_id}).first()
        return await asyncio.to_thread(read)

    async def _terminal(self, ticket: RunTicket) -> None:
        tail = _LogTail(self.adapter.history_path(ticket.session_id), ticket.run_id)
        stop_sent = False
        while True:
            try:
                if await asyncio.to_thread(tail.terminal) is not None:
                    return
            except RunRejectedError:
                return
            except Exception:
                logger.exception("owned run terminal observation failed; retaining waiter: session=%s run=%s",
                                 ticket.session_id, ticket.run_id)
            if not stop_sent:
                try:
                    # One accepted command is sufficient. Retrying it forever
                    # would fill the queue for an admission that never existed.
                    async with asyncio.timeout(5):
                        await self.adapter.stop(ticket)
                    stop_sent = True
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.exception("owned run StopRun failed; retaining waiter: session=%s run=%s",
                                     ticket.session_id, ticket.run_id)
            await asyncio.sleep(self.retry_seconds)

    async def _finish(
        self, ticket: RunTicket, owner: str, callback: Settlement,
        after_settle: AfterSettlement | None, recovery: bool,
    ) -> bool:
        expected_state = "interrupted" if recovery else "waiting"
        while True:
            try:
                marker = await self._marker(ticket)
                break
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("owned run marker read failed; retaining continuation: session=%s run=%s",
                                 ticket.session_id, ticket.run_id)
                await asyncio.sleep(self.retry_seconds)
        if marker is not None:
            if marker.owner != owner:
                raise ValueError("runner waiter belongs to a different business owner")
            if marker.state != expected_state:
                return False
            if ticket not in self.not_delivered:
                await self._terminal(ticket)

        def checked_callback(conn, actual_owner, actual_ticket):
            if actual_owner != owner:
                raise ValueError("runner waiter belongs to a different business owner")
            callback(conn, actual_owner, actual_ticket)

        async def commit() -> bool:
            if marker is not None:
                return await settle_waited_run(self.adapter.db, ticket, checked_callback, expected_state=expected_state)
            # Only preparation failures have no marker. Recheck inside the same
            # transaction; a newly registered owner must not be bypassed.
            def unsubmitted():
                with self.adapter.db.begin() as conn:
                    if self.adapter.db.dialect.name == "sqlite":
                        conn.exec_driver_sql("BEGIN IMMEDIATE")
                    found = conn.execute(sa.text(
                        "SELECT state FROM session_run_waiters WHERE session_id=:sid AND run_id=:rid"
                    ), {"sid": ticket.session_id, "rid": ticket.run_id}).first()
                    if found is not None:
                        return False
                    checked_callback(conn, owner, ticket)
                    return True
            return await run_sync_cancellation_safe(unsubmitted)

        while True:
            try:
                won = await commit()
                break
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("owned run settlement failed; retrying: session=%s run=%s",
                                 ticket.session_id, ticket.run_id)
                await asyncio.sleep(self.retry_seconds)
        if not won:
            return False
        if after_settle is not None:
            # SQL is already committed. Only this winner retries cleanup, never
            # the business callback. Surviving session metadata covers restart.
            while True:
                try:
                    await after_settle()
                    break
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.exception("owned run cleanup failed; retrying: session=%s run=%s",
                                     ticket.session_id, ticket.run_id)
                    await asyncio.sleep(self.retry_seconds)
        return True

    async def close(self) -> None:
        self.closing = True
        tasks = set(self.tasks.values())
        if not tasks:
            return
        _, pending = await asyncio.wait(tasks, timeout=self.shutdown_seconds)
        for task in pending:
            task.cancel()
        # Never turn a failed terminal observation into an unbounded shutdown
        # gather. Cancellation-safe SQL may finish its already-started unit.
        if pending:
            await asyncio.wait(pending, timeout=0)
            logger.warning("owned run shutdown left %d continuations for recovery", len(pending))


def get_owned_run_settlements(adapter: Any) -> OwnedRunSettlements:
    manager = getattr(adapter, "_owned_run_settlements", None)
    if manager is None:
        manager = OwnedRunSettlements(adapter)
        adapter._owned_run_settlements = manager
    return manager


class RunnerLifecycle:
    """One daemon owns recovery and independently cancellable service units."""

    def __init__(self, adapter: Any) -> None:
        self.adapter = adapter
        self.tasks: list[asyncio.Task[Any]] = []

    async def prepare(self) -> None:
        client = self.adapter.client
        await self._wait_go_available()
        owns_recovery = not is_multi_worker() or is_daemon_worker()
        prepare_operation = "prepare" if owns_recovery else "prepare-schema"
        await prepare_runner_schema(
            self.adapter.engine.session_manager.workspace,
            lambda: client.request_sync("maintenance/" + prepare_operation),
        )
        if not owns_recovery:
            async with asyncio.timeout(300):
                while not (await client.request("maintenance/status")).get("ready"):
                    await asyncio.sleep(0.1)
            return
        from .runner_business import interrupt_business
        await interrupt_waited_runs(
            self.adapter.db, self.adapter.redis, self.adapter.history_path, interrupt_business,
            settlements=get_owned_run_settlements(self.adapter), after_settle=self._recovered_owner_cleanup,
        )
        for operation in ("reconcile", "recover-answers", "activate"):
            started = time.monotonic()
            logger.info("runner startup %s begin", operation)
            await client.request("maintenance/" + operation, timeout=None)
            logger.info("runner startup %s finished in %.1f seconds", operation, time.monotonic() - started)

    def _recovered_owner_cleanup(self, owner: str, ticket: RunTicket) -> AfterSettlement | None:
        if owner.startswith("analytics:"):
            from .operations_analytics_runner import cleanup_analytics_session
            async def cleanup():
                await self._wait_python_ready()
                await cleanup_analytics_session(self.adapter.engine, ticket.session_id)
            return cleanup
        if owner.startswith("board:"):
            from .routes._agent_board_task_runs import board_run_after_settle
            callback = board_run_after_settle(int(owner.removeprefix("board:")), ticket=ticket)
            async def cleanup_board():
                await self._wait_python_ready()
                await callback()
            return cleanup_board
        return None

    async def _wait_go_available(self) -> None:
        # Fresh workspaces need Python's existing DB bootstrap before Go opens
        # its stores. Both processes launch first; only recovery waits here.
        import httpx
        async with asyncio.timeout(60):
            while True:
                try:
                    await self.adapter.client.request("maintenance/status", timeout=2)
                    return
                except httpx.HTTPStatusError as error:
                    if not 500 <= error.response.status_code < 600:
                        raise  # Authentication/configuration failures are not readiness.
                except httpx.TransportError:
                    pass
                await asyncio.sleep(0.1)

    def start(self) -> None:
        if self.tasks:
            return
        if is_multi_worker() and not is_daemon_worker():
            return
        # Called immediately before lifespan yields; generation may call back
        # into Python only after the HTTP application has finished startup.
        self.tasks = [
            asyncio.create_task(self._repeat("consume", None), name="runner-consumer"),
            asyncio.create_task(self._repeat("tick", 5), name="runner-maintenance"),
            asyncio.create_task(self._finalize_when_ready(), name="runner-finalizer"),
            asyncio.create_task(self._memory_indexes(), name="runner-memory-index"),
        ]

    async def _repeat(self, operation: str, interval: float | None) -> None:
        import logging
        logger = logging.getLogger(__name__)
        while True:
            try:
                await self.adapter.client.request("maintenance/" + operation, timeout=None)
                if operation == "tick":
                    await self._dispatch_waiting_messages()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("runner %s failed; retrying", operation)
            await asyncio.sleep(interval if interval is not None else 5)

    async def _wait_python_ready(self) -> None:
        # Match the existing Go auth/query target: actual Python worker, never
        # the public nginx address (which deliberately rejects /internal/*).
        import httpx
        port = int(os.environ.get("BLADE_AGENT_INTERNAL_PORT", "18020"))
        if not 1 <= port <= 65535:
            raise ValueError("invalid internal Python port")
        async with internal_async_client() as client:
            while True:
                try:
                    response = await client.get(f"http://127.0.0.1:{port}/healthz", timeout=2)
                    if response.status_code == 200:
                        return
                except httpx.HTTPError:
                    pass
                await asyncio.sleep(0.1)

    async def _finalize_when_ready(self) -> None:
        await self._wait_python_ready()
        await self._repeat("finalize", 2)

    async def _dispatch_waiting_messages(self) -> None:
        from .deps import get_session_message_queue
        from .session_service_routes import current_service_url_from_env
        queue = get_session_message_queue()
        sessions = await asyncio.to_thread(
            queue._store.recoverable_session_ids, service_url=current_service_url_from_env(),
        )
        for session_id in sessions:
            queue.request_dispatch(session_id)

    async def _memory_indexes(self) -> None:
        import logging
        from .runner_finalization import drain_memory_indexes
        while True:
            try:
                service = self.adapter.engine.memory_service
                if service is not None:
                    await drain_memory_indexes(self.adapter.db, service)
            except asyncio.CancelledError:
                raise
            except Exception:
                logging.getLogger(__name__).exception("runner memory indexing failed; retrying")
            await asyncio.sleep(10)

    async def close(self) -> None:
        await get_owned_run_settlements(self.adapter).close()
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        self.tasks.clear()
