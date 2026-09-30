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
async def test_noninteractive_downtime_completion_is_interrupted_not_settled(lifecycle_db, tmp_path, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        for rid in ("ended", "active"):
            conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:rid,'waiting')"), {"sid": rid, "rid": rid})
            conn.execute(sa.text("INSERT INTO business VALUES(:rid,'running')"), {"rid": rid})
    for rid in ("ended", "active"):
        records = [{"kind": "run_start", "run_id": rid}]
        if rid == "ended":
            records.append({"kind": "run_end", "run_id": rid, "status": "completed"})
        (tmp_path / rid).write_text("".join(json.dumps(record) + "\n" for record in records))
    stops = []
    async def stop(transport, ticket):
        stops.append(ticket.run_id)
    monkeypatch.setattr(lifecycle, "stop_run", stop)
    event_thread = threading.get_ident()
    def interrupt(conn, owner, ticket):
        assert threading.get_ident() != event_thread
        conn.execute(sa.text("UPDATE business SET state='interrupted' WHERE id=:id"), {"id": owner})
    assert await lifecycle.interrupt_waited_runs(lifecycle_db, None, lambda sid: tmp_path / sid, interrupt) == 2
    assert stops == ["active"]
    assert await lifecycle.interrupt_waited_runs(lifecycle_db, None, lambda sid: tmp_path / sid, interrupt) == 0
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM business")).scalars().all() == ["interrupted", "interrupted"]


@pytest.mark.asyncio
async def test_business_and_interrupt_marker_rollback_together(lifecycle_db, tmp_path, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES('s','r','board','waiting')"))
        conn.execute(sa.text("INSERT INTO business VALUES('board','running')"))
    def failing(conn, owner, ticket):
        conn.execute(sa.text("UPDATE business SET state='interrupted'"))
        raise RuntimeError("crash")
    with pytest.raises(RuntimeError, match="crash"):
        await lifecycle.interrupt_waited_runs(lifecycle_db, None, lambda sid: tmp_path / sid, failing)
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == "waiting"
        assert conn.execute(sa.text("SELECT state FROM business")).scalar_one() == "running"


@pytest.mark.asyncio
@pytest.mark.parametrize("lifecycle_db", ["sqlite"], indirect=True)
@pytest.mark.parametrize("first", ["settle", "interrupt"])
async def test_sqlite_settlement_and_restart_interruption_share_write_lock(
    lifecycle_db, tmp_path, monkeypatch, first,
):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES('s','r','board','waiting')"))
        conn.execute(sa.text("INSERT INTO business VALUES('board','running')"))
    history = tmp_path / "history"
    history.write_text('{"kind":"run_end","run_id":"r","status":"completed"}\n')
    entered, release = asyncio.Event(), threading.Event()
    loop = asyncio.get_running_loop()
    state = "completed" if first == "settle" else "interrupted"

    def claim_business(conn, owner, ticket):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(5)
        conn.execute(sa.text("UPDATE business SET state=:state"), {"state": state})

    async def run(action, db, callback):
        if action == "settle":
            return await lifecycle.settle_waited_run(db, lifecycle.RunTicket("s", "r"), callback)
        return await lifecycle.interrupt_waited_runs(db, None, lambda sid: history, callback)

    # A second connection must fail at lock acquisition before reading waiting.
    # This exercises the real SQLite busy timeout without scheduling sleeps.
    competing = sa.create_engine(str(lifecycle_db.url), connect_args={"timeout": 0.05})
    pending = asyncio.create_task(run(first, lifecycle_db, claim_business))
    other = "interrupt" if first == "settle" else "settle"
    unexpected = []
    try:
        await asyncio.wait_for(entered.wait(), 2)
        with pytest.raises(sa.exc.OperationalError, match="locked"):
            await run(other, competing, lambda *args: unexpected.append(True))
    finally:
        release.set()
        await pending
        competing.dispose()
    assert not unexpected
    assert not await run(other, lifecycle_db, lambda *args: unexpected.append(True))
    assert not unexpected
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM business")).scalar_one() == state
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == (
            "settled" if first == "settle" else "interrupted"
        )


@pytest.mark.asyncio
async def test_daemon_preparation_and_io_leave_event_loop(tmp_path, monkeypatch):
    event_thread = threading.get_ident()
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: True)
    monkeypatch.setattr(lifecycle, "is_daemon_worker", lambda: False)
    with pytest.raises(RuntimeError, match="daemon"):
        await lifecycle.run_daemon_unit(lambda: None)
    monkeypatch.setattr(lifecycle, "is_daemon_worker", lambda: True)
    calls = []
    def prepare():
        assert threading.get_ident() != event_thread
        calls.append("schema")
    monkeypatch.setattr(lifecycle, "prepare_once", lambda **kwargs: kwargs["prepare"]())
    await lifecycle.prepare_runner_schema(tmp_path, prepare)
    assert calls == ["schema"]


@pytest.mark.asyncio
async def test_schema_timeout_does_not_prepare_on_http_worker(tmp_path, monkeypatch):
    from functools import partial
    from blade_agent.host.worker_roles import prepare_once
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "0")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://daemon")
    # Exercise the real timeout callback without sleeping or changing the
    # general prepare_once fallback used for other shared resources.
    monkeypatch.setattr(lifecycle, "prepare_once", partial(prepare_once, wait_seconds=0))
    calls = []
    with pytest.raises(RuntimeError, match="daemon"):
        await lifecycle.prepare_runner_schema(tmp_path, lambda: calls.append("schema"))
    assert calls == []
    assert not (tmp_path / ".blade" / "ready-runner-event-schema-v1.json").exists()


@pytest.mark.asyncio
async def test_waiter_registered_before_r3_delivery(lifecycle_db, monkeypatch):
    async def submit(engine, transport, **kwargs):
        def check():
            with lifecycle_db.connect() as conn:
                assert conn.execute(sa.text("SELECT owner FROM session_run_waiters")).scalar_one() == "board"
        await asyncio.to_thread(check)
        return lifecycle.RunTicket(kwargs["session_id"], kwargs["run_id"])
    monkeypatch.setattr(lifecycle, "submit_run", submit)
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="u"))
    ticket = await lifecycle.submit_waited_run(lifecycle_db, engine, None, session_id="s", user_id="u",
        owner="board", input=lifecycle.ChatInput(headless=False), run_id="r")
    assert ticket.run_id == "r"


@pytest.mark.asyncio
async def test_settled_marker_survives_late_consumption_and_late_result_is_rejected(lifecycle_db, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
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


@pytest.mark.asyncio
async def test_vector_progress_survives_failure_and_repeated_drain(lifecycle_db, monkeypatch):
    from blade_agent.server.runner_finalization import drain_memory_indexes
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    with lifecycle_db.begin() as conn:
        conn.execute(sa.text("CREATE TABLE session_memory_index_pending(memory_id BIGINT PRIMARY KEY,payload TEXT)"))
        conn.execute(sa.text("CREATE TABLE memories(id BIGINT PRIMARY KEY,mem0_id TEXT,disabled BOOLEAN)"))
        conn.execute(sa.text("INSERT INTO memories VALUES(1,NULL,FALSE)"))
        conn.execute(sa.text("INSERT INTO session_memory_index_pending VALUES(1,:payload)"), {"payload": json.dumps({"type": "experience", "content": "经验", "source_session": "s", "user_id": "u", "scope": "user", "owner": "u"})})
    calls = []
    event_thread = threading.get_ident()
    class Service:
        def _add_to_mem0(self, **kwargs):
            assert threading.get_ident() != event_thread
            calls.append(kwargs["content"])
            if len(calls) == 1:
                raise RuntimeError("index unavailable")
            return "vector-1"
    with pytest.raises(RuntimeError, match="unavailable"):
        await drain_memory_indexes(lifecycle_db, Service())
    assert await drain_memory_indexes(lifecycle_db, Service()) == 1
    assert await drain_memory_indexes(lifecycle_db, Service()) == 0
    with lifecycle_db.connect() as conn:
        assert conn.execute(sa.text("SELECT mem0_id FROM memories")).scalar_one() == "vector-1"
        assert conn.execute(sa.text("SELECT COUNT(*) FROM memories")).scalar_one() == 1


@pytest.mark.process
def test_prepare_once_across_daemon_and_http_processes(tmp_path):
    import subprocess
    import sys
    script = """
import asyncio
from pathlib import Path
import sys
from blade_agent.server.runner_lifecycle import prepare_runner_schema
root = Path(sys.argv[1])
def prepare():
    with (root / 'schema-calls').open('a') as stream:
        stream.write('prepared\\n')
asyncio.run(prepare_runner_schema(root, prepare))
"""
    env = dict(os.environ, BLADE_AGENT_IS_DAEMON_WORKER="1", BLADE_AGENT_DAEMON_WORKER_URL="http://daemon")
    subprocess.run([sys.executable, "-c", script, str(tmp_path)], env=env, check=True, timeout=15)
    env["BLADE_AGENT_IS_DAEMON_WORKER"] = "0"
    subprocess.run([sys.executable, "-c", script, str(tmp_path)], env=env, check=True, timeout=15)
    assert (tmp_path / "schema-calls").read_text().splitlines() == ["prepared"]
