"""Explicit non-interactive owners and their atomic runner settlements.

Only business entrypoints opt in. Observing a chat, running in the background,
or passing an event callback never classifies an interactive run as a waiter.
"""
from __future__ import annotations

from collections.abc import Awaitable, Callable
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
from .runner_lifecycle import get_owned_run_settlements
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
    # Release the runner waiter this run registered at delivery. The board no
    # longer waits on it, but leaving it at 'waiting' means startup recovery sees
    # an interrupted owner for a run that already settled, and schedules a second
    # settlement for it. Marking it settled here keeps the two mechanisms from
    # disagreeing about the same run.
    if run.session_id:
        conn.execute(sa.text(
            "UPDATE session_run_waiters SET state='settled' "
            "WHERE session_id=:sid AND owner=:owner AND state='waiting'"
        ), {"sid": run.session_id, "owner": f"board:{run.id}"})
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
    *, after_settle: Callable[[], Awaitable[None]] | None = None,
) -> bool:
    """Transfer settlement/cleanup to the ticket's terminal-gated owner.

    False means pending or lost ownership, never permission for caller cleanup.
    Preparation failures without a waiter can still finish immediately.
    """
    return await get_owned_run_settlements(engine.runner).settle(
        ticket, owner, callback, after_settle=after_settle,
    )
