"""Business owners use the same SQL connection as their durable runner marker."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
import sqlalchemy as sa

from blade_agent.host import db
from blade_agent.host.agent_board.models import AgentBoardTaskRunState, AgentBoardTaskStatus
from blade_agent.host.agent_board.store import AgentBoardStore
from blade_agent.host.operations_analytics import OperationsAnalyticsStore
from blade_agent.host.runner_port import RunRejectedError, RunResult, RunTicket
from blade_agent.server.runner_business import interrupt_business, settle_board_run, settle_owned_run
from blade_agent.server.runner_lifecycle import settle_waited_run
from blade_agent.server.scheduled_tasks import ScheduledTaskStore
from blade_agent.server.scheduler import SchedulerService


@pytest.fixture
def business_db(tmp_path):
    path = tmp_path / "business.db"
    engine = db.get_engine(path)
    with engine.begin() as conn:
        conn.execute(sa.text("CREATE TABLE IF NOT EXISTS session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT DEFAULT 'waiting',PRIMARY KEY(session_id,run_id))"))
    return path, engine


def waiter(engine, ticket, owner, state="waiting"):
    with engine.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,:state)"),
                     dict(sid=ticket.session_id, rid=ticket.run_id, owner=owner, state=state))


def state(engine, ticket):
    with engine.connect() as conn:
        return conn.execute(sa.text("SELECT state FROM session_run_waiters WHERE run_id=:rid"),
                            dict(rid=ticket.run_id)).scalar_one()


@pytest.mark.asyncio
async def test_board_result_event_and_marker_rollback_together(business_db):
    path, engine = business_db
    store = AgentBoardStore(path)
    project = store.create(user_id="u", name="Board", description="", workspace_path="/root/board", create_mode="blank")
    task = store.create_task(project.id, title="Task", status=AgentBoardTaskStatus.TODO,
                             assignee_type="agent", assignee_name="agent", solution_id="app-dev")
    run = store.create_task_run(task.id, project.id)
    store.claim_task_run(run.id)
    store.bind_task_run_session(run.id, session_id="s")
    store.mark_task_run_running(run.id)
    ticket = RunTicket("s", "r")
    waiter(engine, ticket, f"board:{run.id}")

    def settle(conn, owner, actual):
        assert conn.in_transaction()
        settle_board_run(conn, run.id, state=AgentBoardTaskRunState.SUCCEEDED, description="Done")
        raise RuntimeError("crash after business write")

    with pytest.raises(RuntimeError, match="crash"):
        await settle_waited_run(engine, ticket, settle)
    assert store.get_task_run(run.id).state == AgentBoardTaskRunState.RUNNING
    assert state(engine, ticket) == "waiting"
    with engine.connect() as conn:
        assert conn.execute(sa.text("SELECT count(*) FROM agent_board_task_event WHERE kind='run_succeeded'")).scalar_one() == 0
    assert await settle_waited_run(engine, ticket, lambda conn, owner, ticket: interrupt_business(conn, owner, ticket))
    assert store.get_task_run(run.id).state == AgentBoardTaskRunState.FAILED


@pytest.mark.asyncio
async def test_analytics_result_rows_and_terminal_state_share_waiter_transaction(business_db):
    path, engine = business_db
    store = OperationsAnalyticsStore(path)
    batch = store.acquire_batch("manual", "service")
    ticket = RunTicket("s", "r")
    waiter(engine, ticket, f"analytics:{batch.id}")
    raw = "会话:\n- id: s1\n  任务标签: [报表]\n"

    def settle(conn, owner, actual):
        store.ingest_yaml(batch.id, raw, connection=conn)
        store.finish_batch_in_transaction(conn, batch.id, status="completed")
        raise RuntimeError("rollback")

    with pytest.raises(RuntimeError, match="rollback"):
        await settle_waited_run(engine, ticket, settle)
    assert store.get_batch(batch.id).status == "running"
    assert store.get_batch(batch.id).result_yaml is None
    with engine.connect() as conn:
        assert conn.execute(sa.text("SELECT count(*) FROM ops_session_analysis")).scalar_one() == 0
    assert state(engine, ticket) == "waiting"


@pytest.mark.asyncio
async def test_interrupted_owner_cannot_late_settle_or_run_business_callback(business_db):
    _, engine = business_db
    ticket = RunTicket("s", "r")
    waiter(engine, ticket, "headless:request", "interrupted")
    called = []
    facade = SimpleNamespace(runner=SimpleNamespace(db=engine))
    assert not await settle_owned_run(facade, ticket, "headless:request", lambda *args: called.append(args))
    assert called == []
    assert state(engine, ticket) == "interrupted"


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["completed", "paused", "failed", "cancelled", "submit_failed", "rejected"])
async def test_scheduler_explicit_owner_atomic_outcomes(business_db, tmp_path, outcome):
    path, engine = business_db
    store = ScheduledTaskStore(path)
    task = store.create("u", title="Report", prompt="Make report", cron="* * * * *", skip_confirmations=True)
    run = store.create_run(task.id, "u", session_id="s")
    submitted = []

    async def chat(sid, prompt, **kwargs):
        ticket = RunTicket(sid, kwargs["run_id"])
        assert kwargs["run_owner"] == f"scheduler:{run.id}"
        assert kwargs["event_handler"] is None
        assert kwargs["tool_approval_override"] is not None
        if outcome == "submit_failed":
            raise RuntimeError("pre-registration preparation failed")
        waiter(engine, ticket, kwargs["run_owner"])
        submitted.append(ticket)
        record = ({"kind": "run_rejected", "run_id": ticket.run_id} if outcome == "rejected"
                  else {"kind": "run_end", "run_id": ticket.run_id, "status": outcome, "finish_reason": "stop"})
        (tmp_path / sid).write_text(json.dumps(record) + "\n")
        if outcome == "rejected":
            raise RunRejectedError(ticket)
        if outcome == "cancelled":
            raise asyncio.CancelledError
        return RunResult(status=outcome, finish_reason="stop", output="explanation")

    async def stop(ticket):
        pytest.fail("terminal fixture must not send StopRun")
    facade = SimpleNamespace(chat=chat, runner=SimpleNamespace(db=engine, history_path=lambda sid: tmp_path / sid, stop=stop))
    service = SchedulerService(store=store, engine=facade)
    if outcome == "cancelled":
        with pytest.raises(asyncio.CancelledError):
            await service._run_chat(task, run)
    else:
        await service._run_chat(task, run)
    expected = "completed" if outcome == "completed" else "interrupted" if outcome == "cancelled" else "failed"
    assert store.get_run("u", run.id).status == expected
    if submitted:
        assert state(engine, submitted[0]) == "settled"
    if outcome == "paused":
        assert "paused: stop" in store.get_run("u", run.id).error


@pytest.mark.asyncio
async def test_stop_fence_wins_before_atomic_success_settlement(business_db):
    path, engine = business_db
    store = AgentBoardStore(path)
    project = store.create(user_id="u", name="Board", description="", workspace_path="/root/board", create_mode="blank")
    task = store.create_task(project.id, title="Task", status=AgentBoardTaskStatus.TODO,
                            assignee_type="agent", assignee_name="agent", solution_id="app-dev")
    run = store.create_task_run(task.id, project.id)
    store.claim_task_run(run.id)
    store.bind_task_run_session(run.id, session_id="s")
    store.mark_task_run_running(run.id)
    ticket = RunTicket("s", "r")
    waiter(engine, ticket, f"board:{run.id}")
    store.fence_task_run_stop(run.id)
    assert await settle_waited_run(engine, ticket, lambda conn, owner, ticket: settle_board_run(
        conn, run.id, state=AgentBoardTaskRunState.SUCCEEDED, description="Done",
    ))
    assert state(engine, ticket) == "settled"
    assert store.get_task_run(run.id).state == AgentBoardTaskRunState.STOPPED
