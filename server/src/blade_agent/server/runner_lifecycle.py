"""P9 lifecycle units. Nothing in this module is registered at startup yet."""
from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any
import uuid

import sqlalchemy as sa

from blade_agent.host.worker_roles import is_daemon_worker, is_multi_worker, prepare_once

from .runner_dispatch import ChatInput, RunTicket, stop_run, submit_run


def require_daemon() -> None:
    if is_multi_worker() and not is_daemon_worker():
        raise RuntimeError("runner global maintenance belongs to the daemon worker")


async def prepare_runner_schema(workspace: Path, prepare: Callable[[], None]) -> None:
    """S1 supplies Go EnsureSchema through the internal service. No peer fallback."""
    def single_point() -> None:
        def owned() -> None:
            require_daemon()
            prepare()
        prepare_once(workspace_root=workspace, key="runner-event-schema-v1", prepare=owned)
    await asyncio.to_thread(single_point)


async def run_daemon_unit(work: Callable[[], Any]) -> Any:
    """For explicit startup/periodic reconcile, idle drain, finalization and orphans."""
    require_daemon()
    return await asyncio.to_thread(work)


async def submit_waited_run(
    db: sa.Engine, engine: Any, transport: Any, *, session_id: str, user_id: str,
    owner: str, input: ChatInput, runtime_env: dict[str, str] | None = None,
    run_id: str | None = None,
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
    await asyncio.to_thread(register)
    return await submit_run(engine, transport, session_id=session_id, user_id=user_id,
                            input=input, runtime_env=runtime_env, run_id=ticket.run_id)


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
                            elif entry.get("kind") == "run_end":
                                running = False
                except FileNotFoundError:
                    # An unclaimed delivery may still be pending in Redis.
                    running = True
                if running:
                    active.append(ticket)
        return count, active
    # Return the number of business rows newly interrupted, not stop requests.
    count, targets = await asyncio.to_thread(interrupt)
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
    return await asyncio.to_thread(settle)
