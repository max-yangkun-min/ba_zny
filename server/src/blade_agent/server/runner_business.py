"""Explicit non-interactive owners and their atomic runner settlements.

Only business entrypoints opt in. Observing a chat, running in the background,
or passing an event callback never classifies an interactive run as a waiter.
"""
from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any
import uuid

import sqlalchemy as sa

from blade_agent.host.operations_analytics.store import OperationsAnalyticsStore
from blade_agent.host.runner_port import RunTicket

from .db_models import ScheduledTaskRunRow as ScheduledTaskRun
from .runner_lifecycle import get_owned_run_settlements
from .scheduled_tasks import ScheduledTaskStore

Settlement = Callable[[sa.Connection, str, RunTicket], None]


def new_ticket(session_id: str) -> RunTicket:
    return RunTicket(session_id, uuid.uuid4().hex)


def interrupt_business(conn: sa.Connection, owner: str, ticket: RunTicket) -> None:
    """Startup callback; never reconstruct success from a late run_end."""
    kind, separator, record_id = owner.partition(":")
    if not separator or not record_id:
        raise ValueError(f"invalid runner business owner: {owner!r}")
    if kind == "scheduler":
        user_id = conn.execute(sa.select(ScheduledTaskRun.user_id).where(
            ScheduledTaskRun.id == record_id, ScheduledTaskRun.session_id == ticket.session_id,
        )).scalar_one_or_none()
        if user_id is not None:
            ScheduledTaskStore.finish_run_in_transaction(
                conn, user_id, record_id, status="interrupted", error="scheduler stopped",
            )
    elif kind == "analytics":
        OperationsAnalyticsStore.finish_batch_in_transaction(
            conn, record_id, status="interrupted", error="服务重启恢复",
        )
    elif kind not in {"headless", "board"}:
        raise ValueError(f"unknown runner business owner: {owner!r}")


async def settle_owned_run(
    engine: Any, ticket: RunTicket, owner: str, callback: Settlement,
    *, after_settle: Callable[[], Awaitable[None]] | None = None,
) -> bool:
    """Transfer settlement/cleanup to the ticket's terminal-gated owner.

    False means pending or lost ownership, never permission for caller cleanup.
    Preparation failures without a waiter can still finish immediately.
    """
    return await get_owned_run_settlements(engine.runner).settle(
        ticket, owner, callback, after_settle=after_settle,
    )
