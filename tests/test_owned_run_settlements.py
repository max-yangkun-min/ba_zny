"""Real SQL and JSONL prove cancellation cannot outrun owned-run settlement."""
from __future__ import annotations

import asyncio
import json
import os
import threading
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
import sqlalchemy as sa

from blade_agent.host.runner_port import RunDeliveryError, RunDeliveryRejected, RunTicket
from blade_agent.server import runner_lifecycle as lifecycle, service_auth
from blade_agent.server.runner_business import settle_owned_run


@pytest_asyncio.fixture(params=["sqlite", "postgres"], ids=["sqlite", "pg"])
async def owned(request, tmp_path):
    url = os.environ.get("BLADE_AGENT_TEST_PG_URL", "")
    if request.param == "postgres" and not url:
        pytest.skip("BLADE_AGENT_TEST_PG_URL is not set")
    admin, db, manager = None, None, None
    schema = "owned_" + uuid.uuid4().hex
    schema_created = False
    try:
        if request.param == "postgres":
            admin = sa.create_engine(url)
            with admin.begin() as conn:
                conn.execute(sa.text(f"CREATE SCHEMA {schema}"))
            schema_created = True
            db = sa.create_engine(url, connect_args={"options": f"-csearch_path={schema}"})
        else:
            db = sa.create_engine(f"sqlite:///{tmp_path / 'owned.db'}")
        with db.begin() as conn:
            conn.execute(sa.text("CREATE TABLE session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT DEFAULT 'waiting',PRIMARY KEY(session_id,run_id))"))
            conn.execute(sa.text("CREATE TABLE business(id TEXT PRIMARY KEY,state TEXT)"))
            conn.execute(sa.text("INSERT INTO business VALUES('board:1','running')"))
        stopped = asyncio.Event()
        stops = []
        async def stop(ticket):
            stops.append(ticket)
            stopped.set()
        adapter = SimpleNamespace(db=db, history_path=lambda sid: tmp_path / (sid + '.jsonl'), stop=stop)
        manager = lifecycle.get_owned_run_settlements(adapter)
        manager.grace_seconds = 0.01
        manager.retry_seconds = 0
        manager.shutdown_seconds = 0
        ticket = RunTicket("session", "run")
        value = SimpleNamespace(db=db, adapter=adapter, manager=manager, ticket=ticket,
                                owner="board:1", path=adapter.history_path(ticket.session_id),
                                stopped=stopped, stops=stops, callbacks=[], cleanups=[])
        event_thread = threading.get_ident()
        def callback(conn, owner, actual):
            assert threading.get_ident() != event_thread
            assert owner == value.owner and actual == ticket
            value.callbacks.append(actual)
            conn.execute(sa.text("UPDATE business SET state='interrupted' WHERE id=:owner"), {"owner": owner})
        async def cleanup():
            assert states(value)[1] == "interrupted"
            value.cleanups.append(ticket)
        value.callback, value.cleanup = callback, cleanup
        yield value
    finally:
        try:
            if manager is not None:
                pending = list(manager.tasks.values())
                await manager.close()
                if pending:
                    await asyncio.gather(*pending, return_exceptions=True)
        finally:
            if db is not None:
                db.dispose()
            if admin is not None:
                try:
                    if schema_created:
                        with admin.begin() as conn:
                            conn.execute(sa.text(f"DROP SCHEMA {schema} CASCADE"))
                finally:
                    admin.dispose()


def register(owned, state="waiting"):
    with owned.db.begin() as conn:
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,:state)"),
                     dict(sid=owned.ticket.session_id, rid=owned.ticket.run_id, owner=owned.owner, state=state))


def states(owned):
    with owned.db.connect() as conn:
        marker = conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar()
        business = conn.execute(sa.text("SELECT state FROM business")).scalar_one()
    return marker, business


def terminal(owned, kind="run_end", run_id=None):
    with owned.path.open("a") as stream:
        stream.write(json.dumps(dict(kind=kind, run_id=run_id or owned.ticket.run_id, status="completed", finish_reason="stop")) + "\n")


async def finish(owned):
    task = owned.manager.tasks[owned.ticket]
    terminal(owned)
    assert await asyncio.wait_for(asyncio.shield(task), 2)
    assert states(owned) == ("settled", "interrupted")
    assert owned.callbacks == owned.cleanups == [owned.ticket]


@pytest.mark.asyncio
async def test_unrelated_and_partial_terminal_cannot_release_owned_resources(owned):
    register(owned)
    terminal(owned, run_id="other")
    terminal(owned, kind="run_rejected", run_id="another")
    with owned.path.open("a") as stream:
        stream.write('{"kind":"run_end","run_id":"run",')
    assert not await settle_owned_run(SimpleNamespace(runner=owned.adapter), owned.ticket, owned.owner,
                                      owned.callback, after_settle=owned.cleanup)
    await asyncio.wait_for(owned.stopped.wait(), 2)
    assert states(owned) == ("waiting", "running")
    assert owned.callbacks == owned.cleanups == []
    assert owned.stops == [owned.ticket]
    task = owned.manager.tasks[owned.ticket]
    with owned.path.open("a") as stream:
        stream.write('"status":"cancelled","finish_reason":"stop"}\n')
    assert await asyncio.wait_for(asyncio.shield(task), 2)
    assert states(owned) == ("settled", "interrupted")
    assert owned.callbacks == owned.cleanups == [owned.ticket]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["run_end", "run_rejected"])
async def test_exact_durable_terminal_settles_without_stop(owned, kind):
    register(owned)
    terminal(owned, kind)
    owned.manager.grace_seconds = 2
    assert await owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup)
    assert states(owned) == ("settled", "interrupted")
    assert owned.callbacks == owned.cleanups == [owned.ticket]
    assert not owned.stops


@pytest.mark.asyncio
@pytest.mark.parametrize("shared_manager", [True, False])
async def test_racing_finalizers_only_sql_winner_cleans_up(owned, shared_manager):
    register(owned)
    terminal(owned)
    peer = owned.manager if shared_manager else lifecycle.OwnedRunSettlements(owned.adapter)
    peer.grace_seconds = owned.manager.grace_seconds = 2
    try:
        results = await asyncio.gather(
            owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup),
            peer.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup),
        )
        assert sum(results) == (2 if shared_manager else 1)
        assert states(owned) == ("settled", "interrupted")
        assert owned.callbacks == owned.cleanups == [owned.ticket]
    finally:
        await peer.close()


@pytest.mark.asyncio
async def test_cleanup_retry_never_replays_committed_business_sql(owned):
    register(owned)
    terminal(owned)
    retrying, allow_cleanup = asyncio.Event(), asyncio.Event()
    attempts = []
    async def cleanup():
        attempts.append(True)
        if len(attempts) == 1:
            raise OSError("temporary cleanup failure")
        retrying.set()
        await allow_cleanup.wait()
        await owned.cleanup()
    task = owned.manager.register(owned.ticket, owned.owner, owned.callback, after_settle=cleanup)
    await asyncio.wait_for(retrying.wait(), 2)
    assert states(owned) == ("settled", "interrupted")
    assert owned.callbacks == [owned.ticket]
    assert not owned.cleanups
    allow_cleanup.set()
    assert await asyncio.wait_for(asyncio.shield(task), 2)
    assert len(attempts) == 2
    assert owned.callbacks == owned.cleanups == [owned.ticket]


@pytest.mark.asyncio
async def test_repeated_caller_cancellation_leaves_terminal_drain_owned(owned):
    register(owned)
    owned.manager.grace_seconds = 0.05
    caller = asyncio.create_task(owned.manager.settle(owned.ticket, owned.owner, owned.callback,
                                                    after_settle=owned.cleanup))
    await asyncio.wait_for(owned.stopped.wait(), 2)
    drain = owned.manager.tasks[owned.ticket]
    for _ in range(3):
        caller.cancel()
        await asyncio.sleep(0)
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(caller, 1)
    assert not drain.done()
    assert states(owned) == ("waiting", "running")
    assert owned.callbacks == owned.cleanups == []
    await finish(owned)


@pytest.mark.asyncio
async def test_stop_failure_without_terminal_retains_waiter_and_resources(owned):
    register(owned)
    async def failing_stop(ticket):
        owned.stopped.set()
        raise OSError("stop response lost")
    owned.adapter.stop = failing_stop
    assert not await owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup)
    await asyncio.wait_for(owned.stopped.wait(), 2)
    assert states(owned) == ("waiting", "running")
    assert not owned.manager.tasks[owned.ticket].done()
    assert owned.callbacks == owned.cleanups == []
    await finish(owned)


@pytest.mark.asyncio
async def test_no_marker_preparation_failure_settles_promptly(owned, tmp_path):
    service_auth.configure(tmp_path)
    engine = SimpleNamespace(get_session=lambda sid: None)
    transport = SimpleNamespace(eval=AsyncMock())
    from fastapi import HTTPException
    with pytest.raises(HTTPException):
        await lifecycle.submit_waited_run(owned.db, engine, transport, session_id=owned.ticket.session_id,
            user_id="u", owner=owned.owner, input=lifecycle.ChatInput(), run_id=owned.ticket.run_id,
            not_delivered=owned.manager.confirm_not_delivered, delivery_started=owned.manager.delivery_started)
    owned.manager.grace_seconds = 2
    assert await owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup)
    assert states(owned) == (None, "interrupted")
    assert owned.callbacks == owned.cleanups == [owned.ticket]
    assert not owned.stops
    transport.eval.assert_not_called()


@pytest.mark.asyncio
async def test_definitive_queue_rejection_settles_without_terminal(owned, tmp_path):
    service_auth.configure(tmp_path)
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="u"))
    transport = SimpleNamespace(eval=AsyncMock(return_value=None))
    with pytest.raises(RunDeliveryRejected):
        await lifecycle.submit_waited_run(owned.db, engine, transport, session_id=owned.ticket.session_id,
            user_id="u", owner=owned.owner, input=lifecycle.ChatInput(), run_id=owned.ticket.run_id,
            not_delivered=owned.manager.confirm_not_delivered, delivery_started=owned.manager.delivery_started)
    assert owned.ticket in owned.manager.not_delivered
    owned.manager.grace_seconds = 2
    assert await owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup)
    assert states(owned) == ("settled", "interrupted")
    assert not owned.stops
    assert owned.callbacks == owned.cleanups == [owned.ticket]


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_delivery", [True, False])
async def test_uncertain_delivery_never_becomes_local_rejection(owned, tmp_path, cancel_delivery):
    service_auth.configure(tmp_path)
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="u"))
    delivered = asyncio.Event()
    async def deliver(*args):
        delivered.set()
        if cancel_delivery:
            await asyncio.Future()
        raise OSError("Redis acknowledgement lost")
    owned.manager.confirm_not_delivered(owned.ticket)
    caller = asyncio.create_task(lifecycle.submit_waited_run(owned.db, engine, SimpleNamespace(eval=deliver),
        session_id=owned.ticket.session_id, user_id="u", owner=owned.owner, input=lifecycle.ChatInput(),
        run_id=owned.ticket.run_id, not_delivered=owned.manager.confirm_not_delivered, delivery_started=owned.manager.delivery_started))
    await asyncio.wait_for(delivered.wait(), 2)
    if cancel_delivery:
        caller.cancel()
    with pytest.raises(asyncio.CancelledError if cancel_delivery else RunDeliveryError):
        await caller
    assert owned.ticket not in owned.manager.not_delivered
    assert not await owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup)
    assert states(owned) == ("waiting", "running")
    assert owned.callbacks == owned.cleanups == []
    await finish(owned)


@pytest.mark.asyncio
@pytest.mark.parametrize("preexisting", [False, True])
async def test_cancelled_registration_proves_not_delivered_only_for_new_row(owned, tmp_path, preexisting):
    service_auth.configure(tmp_path)
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="u"))
    transport = SimpleNamespace(eval=AsyncMock(return_value="1-0"))
    loop = asyncio.get_running_loop()
    entered, release = asyncio.Event(), threading.Event()
    def pause_insert(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith("INSERT INTO session_run_waiters"):
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(3)
    if preexisting:
        register(owned)
    sa.event.listen(owned.db, "after_cursor_execute", pause_insert)
    caller = asyncio.create_task(lifecycle.submit_waited_run(owned.db, engine, transport,
        session_id=owned.ticket.session_id, user_id="u", owner=owned.owner, input=lifecycle.ChatInput(),
        run_id=owned.ticket.run_id, not_delivered=owned.manager.confirm_not_delivered, delivery_started=owned.manager.delivery_started))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        caller.cancel()
        await asyncio.sleep(0)
        caller.cancel()
        assert not caller.done()
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(caller, 2)
    sa.event.remove(owned.db, "after_cursor_execute", pause_insert)
    assert states(owned) == ("waiting", "running")
    assert (owned.ticket in owned.manager.not_delivered) is not preexisting
    transport.eval.assert_not_called()
    if preexisting:
        assert not await owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup)
        assert states(owned) == ("waiting", "running")
        assert owned.callbacks == owned.cleanups == []
        await finish(owned)
    else:
        owned.manager.grace_seconds = 2
        assert await owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup)
        assert states(owned) == ("settled", "interrupted")
        assert not owned.stops


@pytest.mark.asyncio
async def test_bounded_close_restart_waits_for_terminal_and_fences_stale_success(owned, monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    register(owned)
    assert not await owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup)
    await asyncio.wait_for(owned.stopped.wait(), 2)
    old_task = owned.manager.tasks[owned.ticket]
    await asyncio.wait_for(owned.manager.close(), 0.5)
    await asyncio.gather(old_task, return_exceptions=True)
    assert states(owned) == ("waiting", "running")
    assert not owned.callbacks and not owned.cleanups
    restarted = lifecycle.OwnedRunSettlements(owned.adapter)
    restarted.retry_seconds = 0
    restarted.shutdown_seconds = 0
    def cleanup(owner, ticket):
        assert owner == owned.owner and ticket == owned.ticket
        return owned.cleanup
    try:
        assert await lifecycle.interrupt_waited_runs(owned.db, None, owned.adapter.history_path, owned.callback,
                                                    settlements=restarted, after_settle=cleanup) == 1
        recovered = restarted.tasks[owned.ticket]
        assert states(owned) == ("interrupted", "running")
        assert not await lifecycle.settle_waited_run(owned.db, owned.ticket, lambda *args: pytest.fail("stale success"))
        terminal(owned)
        assert await asyncio.wait_for(asyncio.shield(recovered), 2)
        assert states(owned) == ("settled", "interrupted")
        assert owned.callbacks == owned.cleanups == [owned.ticket]
        assert await lifecycle.interrupt_waited_runs(owned.db, None, owned.adapter.history_path, owned.callback,
                                                    settlements=restarted, after_settle=cleanup) == 0
    finally:
        await restarted.close()


@pytest.mark.asyncio
async def test_transient_initial_marker_read_keeps_only_continuation_alive(owned):
    register(owned)
    reads = []
    def fail_first_read(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith("SELECT owner,state FROM session_run_waiters"):
            reads.append(statement)
            if len(reads) == 1:
                raise sa.exc.OperationalError(statement, parameters, OSError("database briefly unavailable"))
    sa.event.listen(owned.db, "before_cursor_execute", fail_first_read)
    try:
        assert not await owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup)
        await asyncio.wait_for(owned.stopped.wait(), 2)
        assert len(reads) == 2  # Failed first read, then the retained task retried.
        assert not owned.manager.tasks[owned.ticket].done()
        assert states(owned) == ("waiting", "running")
        assert owned.callbacks == owned.cleanups == []
        await finish(owned)
        assert len(reads) == 3  # The only additional read belongs to the SQL CAS.
    finally:
        sa.event.remove(owned.db, "before_cursor_execute", fail_first_read)


@pytest.mark.asyncio
async def test_rejected_same_ticket_retry_does_not_disprove_earlier_delivery(owned, tmp_path):
    service_auth.configure(tmp_path)
    engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="u"))
    transport = SimpleNamespace(eval=AsyncMock(side_effect=["1-0", None]))
    request = dict(session_id=owned.ticket.session_id, user_id="u", owner=owned.owner,
                   input=lifecycle.ChatInput(), run_id=owned.ticket.run_id,
                   not_delivered=owned.manager.confirm_not_delivered,
                   delivery_started=owned.manager.delivery_started)
    assert await lifecycle.submit_waited_run(owned.db, engine, transport, **request) == owned.ticket
    assert owned.ticket not in owned.manager.not_delivered
    with pytest.raises(RunDeliveryRejected):
        await lifecycle.submit_waited_run(owned.db, engine, transport, **request)
    assert transport.eval.await_count == 2
    assert owned.ticket not in owned.manager.not_delivered
    assert not await owned.manager.settle(owned.ticket, owned.owner, owned.callback, after_settle=owned.cleanup)
    assert states(owned) == ("waiting", "running")
    assert owned.callbacks == owned.cleanups == []
    await finish(owned)
