"""Explicit non-interactive owners and their atomic runner settlements.

Only business entrypoints opt in. Observing a chat, running in the background,
or passing an event callback never classifies an interactive run as a waiter.
"""
from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import datetime, timezone
import json
from typing import Any
import uuid

import sqlalchemy as sa

from blade_agent.host.agent_board._task_run_store import TaskRunStoreMixin
from blade_agent.host.agent_board.models import AgentBoardTaskRunState
from blade_agent.host.db_models import AgentBoardTaskEvent, AgentBoardTaskRun
from blade_agent.host.operations_analytics.store import OperationsAnalyticsStore
from blade_agent.host.runner_port import RunTicket

from .db_models import ScheduledTaskRunRow as ScheduledTaskRun
from .runner_lifecycle import settle_waited_run
from .scheduled_tasks import ScheduledTaskStore

Settlement = Callable[[sa.Connection, str, RunTicket], None]


def new_ticket(session_id: str) -> RunTicket:
    return RunTicket(session_id, uuid.uuid4().hex)


def settle_board_run(
    conn: sa.Connection, run_id: int, *, state: AgentBoardTaskRunState,
    description: str, error: str = "",
) -> Any:
    current = conn.execute(sa.select(AgentBoardTaskRun.state).where(
        AgentBoardTaskRun.id == run_id,
    ).with_for_update()).scalar_one_or_none()
    if current == AgentBoardTaskRunState.STOPPING:
        # An explicit stop can win after the observer read the business row.
        # Close that same fenced run instead of settling its waiter while
        # leaving the task stuck in stopping.
        state = AgentBoardTaskRunState.STOPPED
        description = "智能体任务已停止，可能保留部分修改"
    run = TaskRunStoreMixin.finish_task_run_in_transaction(
        conn, run_id, state=state, error=error,
    )
    if run is None:
        return None
    kind = {
        AgentBoardTaskRunState.SUCCEEDED: "run_succeeded",
        AgentBoardTaskRunState.FAILED: "run_failed",
        AgentBoardTaskRunState.STOPPED: "stopped",
    }[state]
    conn.execute(sa.insert(AgentBoardTaskEvent).values(
        project_id=run.project_id, task_id=run.task_id, run_id=run.id,
        session_id=run.session_id or "board", source_id=f"{kind}:{run.id}",
        kind=kind, description=description, err_msg=error, actor="platform",
        payload_json=json.dumps({"run_id": run.id, "generation": run.generation}),
        created_at=datetime.now(timezone.utc).isoformat(),
    ))
    return run


def interrupt_business(conn: sa.Connection, owner: str, ticket: RunTicket) -> None:
    """Startup callback; never reconstruct success from a late run_end."""
    kind, separator, record_id = owner.partition(":")
    if not separator or not record_id:
        raise ValueError(f"invalid runner business owner: {owner!r}")
    if kind == "board":
        state = conn.execute(sa.select(AgentBoardTaskRun.state).where(
            AgentBoardTaskRun.id == int(record_id),
            AgentBoardTaskRun.session_id == ticket.session_id,
        )).scalar_one_or_none()
        if state is not None:
            settle_board_run(
                conn, int(record_id),
                state=(AgentBoardTaskRunState.STOPPED if state == AgentBoardTaskRunState.STOPPING
                       else AgentBoardTaskRunState.FAILED),
                description="服务重启，智能体任务已中断", error="服务重启，智能体任务已中断",
            )
    elif kind == "scheduler":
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
    elif kind != "headless":
        raise ValueError(f"unknown runner business owner: {owner!r}")


async def settle_owned_run(
    engine: Any, ticket: RunTicket, owner: str, callback: Settlement,
) -> bool:
    """Settle or fail a pre-admission business row, without overriding interruption.

    A failure before waiter registration still owns the existing business row.
    Once any waiter marker exists, only R4 may decide whether it can settle.
    """
    db = engine.runner.db

    def owned_callback(conn, actual_owner, actual_ticket):
        if actual_owner != owner:
            raise ValueError("runner waiter belongs to a different business owner")
        callback(conn, actual_owner, actual_ticket)

    if await settle_waited_run(db, ticket, owned_callback):
        return True

    def finish_unsubmitted() -> bool:
        with db.begin() as conn:
            marker = conn.execute(sa.text(
                "SELECT state FROM session_run_waiters WHERE session_id=:sid AND run_id=:rid"
            ), {"sid": ticket.session_id, "rid": ticket.run_id}).first()
            if marker is not None:
                return False
            callback(conn, owner, ticket)
            return True

    return await asyncio.to_thread(finish_unsubmitted)
