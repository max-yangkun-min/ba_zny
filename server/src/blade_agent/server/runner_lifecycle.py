"""Single-daemon startup recovery and cancellable runner service units."""
from __future__ import annotations

import asyncio
import json
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any
import uuid

import sqlalchemy as sa

from blade_agent.host._async_io import run_sync_cancellation_safe
from blade_agent.host.worker_roles import is_daemon_worker, is_multi_worker, prepare_once

from .runner_dispatch import ChatInput, RunTicket, stop_run, submit_run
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
) -> RunTicket:
    """Register process-local settlement before delivery, including non-headless board.

    owner identifies the existing business record; it is not a start_reason.
    The waiter stays durable until the caller commits its normal settlement.
    """
    if not owner:
        raise ValueError("business record owner is required")
    ticket = RunTicket(session_id, run_id if run_id is not None else uuid.uuid4().hex)
    if not ticket.run_id:
        raise ValueError("run ID is required")
    def register() -> None:
        # Reuse the server's ownership check before writing a classification row.
        from .routes.internal_runner import RunLookup, _owned_session
        _owned_session(engine, RunLookup(session_id=session_id, user_id=user_id))
        with db.begin() as conn:
            conn.execute(sa.text(
                "INSERT INTO session_run_waiters(session_id,run_id,owner) "
                "VALUES(:sid,:rid,:owner) ON CONFLICT(session_id,run_id) DO NOTHING"
            ), {"sid": session_id, "rid": ticket.run_id, "owner": owner})
    await run_sync_cancellation_safe(register)
    return await submit_run(engine, transport, session_id=session_id, user_id=user_id,
                            input=input, runtime_env=runtime_env, run_id=ticket.run_id, registry_token=registry_token,
                            expected_admission_log_seq=expected_admission_log_seq)


async def interrupt_waited_runs(
    db: sa.Engine, transport: Any, history_path: Callable[[str], Path],
    interrupt_business: Callable[[sa.Connection, str, RunTicket], None],
) -> int:
    """Interrupt all unsettled business rows, even if run_end exists after downtime.

    Callback uses this SQL transaction; it must never perform successful
    settlement. Stop requests can be retried independently of the DB commit.
    """
    require_daemon()
    def interrupt() -> tuple[int, list[RunTicket]]:
        active: list[RunTicket] = []
        count = 0
        with db.begin() as conn:
            if db.dialect.name == "sqlite":
                conn.exec_driver_sql("BEGIN IMMEDIATE")
            query = "SELECT session_id,run_id,owner,state FROM session_run_waiters WHERE state!='settled'"
            if db.dialect.name == "postgresql":
                query += " FOR UPDATE"
            rows = conn.execute(sa.text(query)).all()
            for sid, rid, owner, state in rows:
                ticket = RunTicket(sid, rid)
                if state == "waiting":
                    count += 1
                    interrupt_business(conn, owner, ticket)
                    conn.execute(sa.text(
                        "UPDATE session_run_waiters SET state='interrupted' "
                        "WHERE session_id=:sid AND run_id=:rid"
                    ), {"sid": sid, "rid": rid})
                # Latest matching control, not the session's status projection.
                running = True
                try:
                    with history_path(sid).open("rb") as stream:
                        for line in stream:
                            if not line.endswith(b"\n"):
                                break
                            try:
                                entry = json.loads(line)
                            except (ValueError, UnicodeDecodeError):
                                continue
                            if not isinstance(entry, dict) or entry.get("run_id") != rid:
                                continue
                            if entry.get("kind") == "run_start":
                                running = True
                            elif entry.get("kind") in {"run_end", "run_rejected"}:
                                running = False
                except FileNotFoundError:
                    # An unclaimed delivery may still be pending in Redis.
                    running = True
                if running:
                    active.append(ticket)
        return count, active
    # Return the number of business rows newly interrupted, not stop requests.
    count, targets = await run_sync_cancellation_safe(interrupt)
    for ticket in targets:
        await stop_run(transport, ticket)
    return count


async def settle_waited_run(
    db: sa.Engine, ticket: RunTicket,
    settle_business: Callable[[sa.Connection, str, RunTicket], None],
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
            if row is None or row.state != "waiting":
                return False
            settle_business(conn, row.owner, ticket)
            conn.execute(sa.text(
                "UPDATE session_run_waiters SET state='settled' WHERE session_id=:sid AND run_id=:rid"
            ), params)
            return True
    return await run_sync_cancellation_safe(settle)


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
            async with asyncio.timeout(60):
                while not (await client.request("maintenance/status")).get("ready"):
                    await asyncio.sleep(0.1)
            return
        from .runner_business import interrupt_business
        await interrupt_waited_runs(
            self.adapter.db, self.adapter.redis, self.adapter.history_path, interrupt_business,
        )
        await client.request("maintenance/reconcile", timeout=None)
        await client.request("maintenance/recover-answers", timeout=None)
        await client.request("maintenance/activate")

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
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        self.tasks.clear()
