"""Only isolated DB/workspace; new lifecycle units are never started by app."""
from __future__ import annotations

import asyncio
import json
import os
import threading
import uuid
from types import SimpleNamespace

import pytest
import sqlalchemy as sa

from blade_agent.server import runner_lifecycle as lifecycle


@pytest.fixture(params=["sqlite", "postgres"], ids=["sqlite", "pg"])
def lifecycle_db(request, tmp_path):
    if request.param == "postgres":
        url = os.environ.get("BLADE_AGENT_TEST_PG_URL", "")
        if not url:
            pytest.skip("BLADE_AGENT_TEST_PG_URL is not set")
        schema = "p9r4_" + uuid.uuid4().hex
        admin = sa.create_engine(url)
        with admin.begin() as conn:
            conn.execute(sa.text(f"CREATE SCHEMA {schema}"))
        db = sa.create_engine(url, connect_args={"options": f"-csearch_path={schema}"})
    else:
        db = sa.create_engine(f"sqlite:///{tmp_path / 'lifecycle.db'}")
    with db.begin() as conn:
        conn.execute(sa.text("CREATE TABLE session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT DEFAULT 'waiting',PRIMARY KEY(session_id,run_id))"))
        conn.execute(sa.text("CREATE TABLE business(id TEXT PRIMARY KEY,state TEXT)"))
    yield db
    db.dispose()
    if request.param == "postgres":
        with admin.begin() as conn:
            conn.execute(sa.text(f"DROP SCHEMA {schema} CASCADE"))
        admin.dispose()


@pytest.mark.asyncio
async def test_noninteractive_downtime_completion_is_interrupted_not_successful(lifecycle_db, tmp_path, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_primary_worker", lambda: True)
    with lifecycle_db.begin() as conn:
        for rid in ("ended", "active", "rejected"):
            conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:rid,'waiting')"), {"sid": rid, "rid": rid})
            conn.execute(sa.text("INSERT INTO business VALUES(:rid,'running')"), {"rid": rid})
    for rid in ("ended", "active", "rejected"):
        records = [{"kind": "run_start", "run_id": rid}]
        if rid == "ended":
            records.append({"kind": "run_end", "run_id": rid, "status": "completed", "finish_reason": "stop"})
        if rid == "rejected":
            records = [{"kind": "run_rejected", "run_id": rid, "reason": "busy"}]
        (tmp_path / rid).write_text("".join(json.dumps(record) + "\n" for record in records))
    stops, stopped = [], asyncio.Event()
    async def stop(ticket):
        stops.append(ticket.run_id)
        stopped.set()
    adapter = SimpleNamespace(db=lifecycle_db, history_path=lambda sid: tmp_path / sid, stop=stop)
    manager = lifecycle.get_owned_run_settlements(adapter)
    manager.retry_seconds = 0
    manager.shutdown_seconds = 0
    event_thread = threading.get_ident()
    def interrupt(conn, owner, ticket):
        assert threading.get_ident() != event_thread
        conn.execute(sa.text("UPDATE business SET state='interrupted' WHERE id=:id"), {"id": owner})
    try:
        assert await lifecycle.interrupt_waited_runs(lifecycle_db, None, adapter.history_path, interrupt, settlements=manager) == 3
        tasks = dict(manager.tasks)
        await asyncio.wait_for(stopped.wait(), 2)
        assert await asyncio.wait_for(tasks[lifecycle.RunTicket("ended", "ended")], 2)
        assert await asyncio.wait_for(tasks[lifecycle.RunTicket("rejected", "rejected")], 2)
        assert stops == ["active"]
        with lifecycle_db.connect() as conn:
            assert conn.execute(sa.text("SELECT state FROM business WHERE id='active'")).scalar_one() == "running"
            assert conn.execute(sa.text("SELECT state FROM session_run_waiters WHERE run_id='active'")).scalar_one() == "interrupted"
        assert not await lifecycle.settle_waited_run(lifecycle_db, lifecycle.RunTicket("active", "active"),
                                                    lambda *args: pytest.fail("stale owner settled"))
        assert await lifecycle.interrupt_waited_runs(lifecycle_db, None, adapter.history_path, interrupt, settlements=manager) == 0
        with (tmp_path / "active").open("a") as stream:
            stream.write('{"kind":"run_end","run_id":"active","status":"completed","finish_reason":"stop"}\n')
        assert await asyncio.wait_for(tasks[lifecycle.RunTicket("active", "active")], 2)
        with lifecycle_db.connect() as conn:
            assert conn.execute(sa.text("SELECT state FROM business")).scalars().all() == ["interrupted"] * 3
            assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalars().all() == ["settled"] * 3
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_business_and_recovery_marker_rollback_together(lifecycle_db, tmp_path, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_primary_worker", lambda: True)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES('s','r','board','waiting')"))
        conn.execute(sa.text("INSERT INTO business VALUES('board','running')"))
    (tmp_path / "s").write_text('{"kind":"run_end","run_id":"r","status":"completed","finish_reason":"stop"}\n')
    attempted = asyncio.Event()
    loop = asyncio.get_running_loop()
    def failing(conn, owner, ticket):
        conn.execute(sa.text("UPDATE business SET state='interrupted'"))
        loop.call_soon_threadsafe(attempted.set)
        raise RuntimeError("crash")
    async def stop(ticket):
        pytest.fail("already terminal")
    manager = lifecycle.OwnedRunSettlements(SimpleNamespace(db=lifecycle_db, history_path=lambda sid: tmp_path / sid, stop=stop))
    manager.retry_seconds = 3600
    manager.shutdown_seconds = 0
    try:
        assert await lifecycle.interrupt_waited_runs(lifecycle_db, None, manager.adapter.history_path, failing, settlements=manager) == 1
        await asyncio.wait_for(attempted.wait(), 2)
        def inspect():
            with lifecycle_db.begin() as conn:
                if lifecycle_db.dialect.name == "sqlite":
                    conn.exec_driver_sql("BEGIN IMMEDIATE")
                return (conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one(),
                        conn.execute(sa.text("SELECT state FROM business")).scalar_one())
        assert await asyncio.to_thread(inspect) == ("interrupted", "running")
    finally:
        await manager.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("lifecycle_db", ["sqlite"], indirect=True)
@pytest.mark.parametrize("expected_state", ["waiting", "interrupted"])
async def test_sqlite_live_and_recovery_settlements_share_write_lock(lifecycle_db, monkeypatch, expected_state):
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES('s','r','board',:state)"), {"state": expected_state})
        conn.execute(sa.text("INSERT INTO business VALUES('board','running')"))
    entered, release = asyncio.Event(), threading.Event()
    loop = asyncio.get_running_loop()
    def claim_business(conn, owner, ticket):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(5)
        conn.execute(sa.text("UPDATE business SET state='completed'"))
    ticket = lifecycle.RunTicket("s", "r")
    competing = sa.create_engine(str(lifecycle_db.url), connect_args={"timeout": 0.05})
    pending = asyncio.create_task(lifecycle.settle_waited_run(lifecycle_db, ticket, claim_business, expected_state=expected_state))
    unexpected = []
    try:
        await asyncio.wait_for(entered.wait(), 2)
        with pytest.raises(sa.exc.OperationalError, match="locked"):
            await lifecycle.settle_waited_run(competing, ticket, lambda *args: unexpected.append(True), expected_state=expected_state)
    finally:
        release.set()
        assert await pending
        competing.dispose()
    assert not await lifecycle.settle_waited_run(lifecycle_db, ticket, lambda *args: unexpected.append(True), expected_state=expected_state)
    assert not unexpected
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM business")).scalar_one() == "completed"
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == "settled"


@pytest.mark.asyncio
@pytest.mark.parametrize("primary", [True, False], ids=["primary-restart", "peer"])
async def test_lifecycle_keeps_recovery_owned_by_primary(monkeypatch, primary):
    monkeypatch.setenv("BLADE_AGENT_WORKER_ID", "0" if primary else "1")
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    calls, ready_polls = [], []
    ready = primary

    async def request(operation, **kwargs):
        nonlocal ready
        calls.append(operation)
        if operation == "maintenance/prepare":
            ready = False
        elif operation == "maintenance/recover-replays":
            assert not ready
        elif operation == "maintenance/activate":
            ready = True
        return {"ready": ready}

    async def sleep(seconds):
        nonlocal ready
        ready_polls.append(seconds)
        ready = True

    async def interrupt(*args, **kwargs):
        assert not ready
        calls.append("interrupt")

    monkeypatch.setattr(lifecycle.asyncio, "sleep", sleep)
    monkeypatch.setattr(lifecycle, "interrupt_waited_runs", interrupt)
    owner = lifecycle.RunnerLifecycle(SimpleNamespace(
        client=SimpleNamespace(request=request), db=None, redis=None, history_path=None,
    ))
    await owner.prepare()
    if primary:
        assert calls == ["maintenance/status", "maintenance/prepare", "interrupt",
                         "maintenance/recover-replays", "maintenance/activate"]
        assert ready_polls == []
    else:
        assert calls == ["maintenance/status"] * 3
        assert ready_polls == [0.1]
    assert ready


@pytest.mark.asyncio
async def test_waiter_registered_before_r3_delivery(lifecycle_db, tmp_path):
    from blade_agent.server import service_auth
    service_auth.configure(tmp_path)
    async def deliver(*args):
        def check():
            with lifecycle_db.connect() as conn:
                assert conn.execute(sa.text("SELECT owner FROM session_run_waiters")).scalar_one() == "board"
        await asyncio.to_thread(check)
        return "1-0"
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="u", status="created"))
    ticket = await lifecycle.submit_waited_run(lifecycle_db, engine, SimpleNamespace(eval=deliver), session_id="s", user_id="u",
        owner="board", input=lifecycle.ChatInput(headless=False), run_id="r")
    assert ticket.run_id == "r"


@pytest.mark.asyncio
async def test_settled_marker_survives_late_consumption_and_late_result_is_rejected(lifecycle_db, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_primary_worker", lambda: True)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES('s','live','board','waiting'),('s','dead','board','interrupted')"))
    calls = []
    def settle(conn, owner, ticket):
        calls.append(ticket.run_id)
    assert await lifecycle.settle_waited_run(lifecycle_db, lifecycle.RunTicket("s", "live"), settle)
    assert not await lifecycle.settle_waited_run(lifecycle_db, lifecycle.RunTicket("s", "live"), settle)
    assert not await lifecycle.settle_waited_run(lifecycle_db, lifecycle.RunTicket("s", "dead"), settle)
    assert calls == ["live"]
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters WHERE run_id='live'")).scalar_one() == "settled"
