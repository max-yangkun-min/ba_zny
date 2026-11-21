"""Business owners use the same SQL connection as their durable runner marker."""
from __future__ import annotations

from types import SimpleNamespace

import pytest
import sqlalchemy as sa

from blade_agent.host import db
from blade_agent.host.operations_analytics import OperationsAnalyticsStore
from blade_agent.host.runner_port import RunTicket
from blade_agent.server.runner_business import settle_owned_run
from blade_agent.server.runner_lifecycle import settle_waited_run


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
