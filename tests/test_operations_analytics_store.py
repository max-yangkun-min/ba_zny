from datetime import datetime, timedelta, timezone

from blade_agent.host.db_models import OpsSessionAnalysis, OpsTag
from blade_agent.host.operations_analytics import OperationsAnalyticsStore, parse_analysis_yaml
from blade_agent.server.operations_analytics_scheduler import OperationsAnalyticsScheduler


def test_lease_is_atomic_and_expired_lease_can_be_taken_over(tmp_path):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db", lease_seconds=10)
    now = datetime(2026, 9, 1, tzinfo=timezone.utc)
    first = store.acquire_batch("manual", "one", now=now)
    assert first is not None
    assert store.acquire_batch("manual", "two", now=now) is None
    recovered = store.acquire_batch("manual", "two", now=now + timedelta(seconds=11))
    assert recovered is not None
    assert store.release_lease(recovered.id, "one") is False
    assert store.release_lease(recovered.id, "two") is True


def test_results_are_keyed_by_batch_and_session_and_tags_reused(tmp_path):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    first = store.acquire_batch("manual", "owner")
    assert first is not None
    store.ingest_yaml(first.id, "会话:\n- id: s1\n  任务标签: [报表]\n")
    store.release_lease(first.id, "owner")
    second = store.acquire_batch("manual", "owner")
    assert second is not None
    store.ingest_yaml(second.id, "会话:\n- id: s1\n  任务标签: [报表]\n")
    with store._sessionmaker() as session:
        assert session.query(OpsSessionAnalysis).count() == 2
        assert session.query(OpsTag).filter(OpsTag.name == "报表").count() == 1


def test_yaml_parser_keeps_usable_fields_and_raw_on_fatal_error(tmp_path):
    parsed = parse_analysis_yaml("会话:\n- id: s1\n  任务标签: wrong\n  绕弯: maybe\n")
    assert parsed.sessions[0]["id"] == "s1"
    assert parsed.sessions[0]["task_labels"] == ["wrong"]
    assert parsed.errors

    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    batch = store.acquire_batch("manual", "owner")
    assert batch is not None
    broken = "会话: ["
    result = store.ingest_yaml(batch.id, broken)
    assert result.fatal_error
    with store._sessionmaker() as session:
        row = session.get(type(batch), batch.id)
        assert row.result_yaml == broken
        assert row.parse_error


def test_scheduler_uses_same_trigger_and_finishes_owned_batch(tmp_path):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    seen: list[str] = []

    async def runner(batch_id: str, owner: str) -> None:
        seen.append(batch_id)
        assert owner == "instance-a"

    import asyncio

    async def scenario() -> None:
        scheduler = OperationsAnalyticsScheduler(store, owner="instance-a", runner=runner)
        batch_id = await scheduler.trigger("manual")
        assert batch_id is not None
        await asyncio.gather(*scheduler._tasks)
        await scheduler.shutdown()

    asyncio.run(scenario())
    assert seen
    assert store.latest_successful_batch() is not None


def _add_waiter(store, batch, *, state="waiting"):
    import sqlalchemy as sa
    engine = store._sessionmaker.kw["bind"]
    with engine.begin() as conn:
        conn.execute(sa.text("CREATE TABLE IF NOT EXISTS session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT,PRIMARY KEY(session_id,run_id))"))
        conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,'run',:owner,:state)"),
                     {"sid": f"ops-analytics-{batch.id}", "owner": f"analytics:{batch.id}", "state": state})
    return engine


def test_pending_waiter_preserves_business_and_exclusive_lease_on_expiry_and_recovery(tmp_path):
    import sqlalchemy as sa
    from blade_agent.host.db_models import OpsBatch
    from blade_agent.host.operations_analytics.store import LEASE_KEY

    store = OperationsAnalyticsStore(tmp_path / "sessions.db", lease_seconds=10)
    now = datetime.now(timezone.utc)
    batch = store.acquire_batch("manual", "one", now=now)
    database = _add_waiter(store, batch)
    expired = now + timedelta(seconds=11)
    assert not store.heartbeat(batch.id, "one", now=expired)
    assert not store.release_lease(batch.id, "one", status="interrupted")
    assert store.acquire_batch("manual", "two", now=expired) is None
    assert store.recover_owner("one", now=expired) == 0
    current = store.get_batch(batch.id)
    assert current.status == "running" and current.finished_at is None
    assert current.lease_key == LEASE_KEY
    assert not store.heartbeat(batch.id, "one", now=expired)
    with database.begin() as conn:
        store.finish_batch_in_transaction(conn, batch.id, status="interrupted")
        conn.execute(sa.text("UPDATE session_run_waiters SET state='settled'"))
    assert store.get_batch(batch.id).lease_key is None
    assert store.acquire_batch("manual", "two", now=expired) is not None
    with database.connect() as conn:
        assert conn.execute(sa.select(OpsBatch.status).where(OpsBatch.id == batch.id)).scalar_one() == "interrupted"


def test_owner_recovery_expires_waiter_lease_without_releasing_it(tmp_path):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db", lease_seconds=30)
    now = datetime.now(timezone.utc)
    batch = store.acquire_batch("manual", "one", now=now)
    _add_waiter(store, batch, state="interrupted")
    assert store.heartbeat(batch.id, "one", now=now)
    store.recover_owner("one", now=now)
    assert not store.heartbeat(batch.id, "one", now=now)
    assert store.acquire_batch("manual", "two", now=now) is None
    assert store.get_batch(batch.id).status == "running"


def test_unsubmitted_owner_recovery_keeps_existing_behavior(tmp_path):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    batch = store.acquire_batch("manual", "one")
    assert store.recover_owner("two") == 0
    assert store.recover_owner("one") == 1
    current = store.get_batch(batch.id)
    assert current.status == "interrupted" and current.lease_key is None


def test_scheduler_does_not_finish_waiter_backed_runner_return_or_failure(tmp_path):
    import asyncio

    async def scenario(fail):
        store = OperationsAnalyticsStore(tmp_path / f"sessions-{fail}.db")
        async def runner(batch_id, _owner):
            _add_waiter(store, store.get_batch(batch_id))
            if fail:
                raise RuntimeError("runner stopped before terminal")
        scheduler = OperationsAnalyticsScheduler(store, owner="one", runner=runner)
        batch_id = await scheduler.trigger()
        await asyncio.gather(*scheduler._tasks)
        assert store.get_batch(batch_id).status == "running"
        assert store.get_batch(batch_id).lease_key is not None
    asyncio.run(scenario(False))
    asyncio.run(scenario(True))


def test_lease_loss_cancels_original_scheduler_task(tmp_path):
    import asyncio
    from unittest.mock import patch
    from blade_agent.server import operations_analytics_scheduler as module

    async def scenario():
        store = OperationsAnalyticsStore(tmp_path / "sessions.db", lease_seconds=10)
        started, cancelled, heartbeat = asyncio.Event(), asyncio.Event(), asyncio.Event()
        real_sleep = asyncio.sleep
        async def runner(batch_id, _owner):
            _add_waiter(store, store.get_batch(batch_id))
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
        async def next_heartbeat(_delay):
            await heartbeat.wait()
        scheduler = OperationsAnalyticsScheduler(store, owner="one", runner=runner)
        with patch.object(module.asyncio, "sleep", next_heartbeat):
            batch_id = await scheduler.trigger()
            await asyncio.wait_for(started.wait(), 2)
            store.recover_owner("one")
            heartbeat.set()
            await asyncio.wait_for(cancelled.wait(), 2)
            await asyncio.gather(*scheduler._tasks, return_exceptions=True)
        await real_sleep(0)
        assert store.get_batch(batch_id).status == "running"
        assert store.get_batch(batch_id).lease_key is not None
    asyncio.run(scenario())


def test_heartbeat_is_one_update_and_waiter_schema_presence_is_cached(tmp_path, monkeypatch):
    import sqlalchemy as sa
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    batch = store.acquire_batch("manual", "one")
    engine = _add_waiter(store, batch)
    assert not store.release_lease(batch.id, "one")
    monkeypatch.setattr(sa, "inspect", lambda *_: (_ for _ in ()).throw(AssertionError("repeated schema inspection")))
    assert not store.release_lease(batch.id, "one")
    statements = []
    def record(_conn, _cursor, statement, _parameters, _context, _many):
        statements.append(statement)
    sa.event.listen(engine, "before_cursor_execute", record)
    try:
        for _ in range(3):
            assert store.heartbeat(batch.id, "one")
    finally:
        sa.event.remove(engine, "before_cursor_execute", record)
    assert len(statements) == 3 and all(statement.startswith("UPDATE ") for statement in statements)


def test_cancelled_trigger_waits_for_acquisition_and_releases_never_started_batch(tmp_path, monkeypatch):
    import asyncio
    import threading
    import sqlalchemy as sa
    from blade_agent.host.db_models import OpsBatch

    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    entered, release = threading.Event(), threading.Event()
    original = store.acquire_batch
    def acquire(*args, **kwargs):
        entered.set()
        assert release.wait(3)
        return original(*args, **kwargs)
    monkeypatch.setattr(store, "acquire_batch", acquire)
    async def scenario():
        scheduler = OperationsAnalyticsScheduler(store, owner="one")
        task = asyncio.create_task(scheduler.trigger())
        assert await asyncio.to_thread(entered.wait, 3)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        release.set()
        import pytest
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not scheduler._tasks
    asyncio.run(scenario())
    with store._sessionmaker() as session:
        batch = session.scalar(sa.select(OpsBatch))
        assert batch.status == "interrupted" and batch.lease_key is None


def assert_concurrent_settings_creation(path):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    import sqlalchemy as sa
    from blade_agent.host.db_models import OpsSettings

    stores = [OperationsAnalyticsStore(path), OperationsAnalyticsStore(path)]
    engine = stores[0]._sessionmaker.kw['bind']
    with engine.begin() as conn:
        conn.execute(sa.delete(OpsSettings))
    barrier = Barrier(2)

    def pause_insert(_conn, _cursor, statement, _parameters, _context, _many):
        if statement.lstrip().upper().startswith('INSERT INTO OPS_SETTINGS'):
            barrier.wait(timeout=5)

    sa.event.listen(engine, 'before_cursor_execute', pause_insert)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            rows = list(pool.map(lambda store: store.load_settings(), stores))
        assert [(row.id, row.auto_enabled, row.run_at_utc) for row in rows] == [(1, False, '19:00')] * 2
    finally:
        sa.event.remove(engine, 'before_cursor_execute', pause_insert)
    stores[0].save_settings(auto_enabled=True, run_at_utc='07:23')
    statements = []
    def record(_conn, _cursor, statement, _parameters, _context, _many):
        statements.append(statement)
    sa.event.listen(engine, 'before_cursor_execute', record)
    try:
        row = stores[1].load_settings()
        assert row.auto_enabled and row.run_at_utc == '07:23'
        assert all(statement.lstrip().upper().startswith('SELECT') for statement in statements)
    finally:
        sa.event.remove(engine, 'before_cursor_execute', record)


def test_default_settings_creation_is_atomic_and_existing_settings_are_read_only(tmp_path):
    assert_concurrent_settings_creation(tmp_path / 'sessions.db')


def test_scheduler_database_work_stays_off_event_loop(tmp_path):
    import asyncio
    import threading
    import sqlalchemy as sa

    store = OperationsAnalyticsStore(tmp_path / 'sessions.db')
    store.save_settings(auto_enabled=True, run_at_utc='19:00')
    main_thread = threading.get_ident()
    threads = []
    def check(_conn, _cursor, _statement, _parameters, _context, _many):
        threads.append(threading.get_ident())
        assert threads[-1] != main_thread
    engine = store._sessionmaker.kw['bind']
    sa.event.listen(engine, 'before_cursor_execute', check)
    async def scenario():
        scheduler = OperationsAnalyticsScheduler(store, runner=lambda *_: None)
        await scheduler.tick(datetime(2026, 10, 30, 19, 0, tzinfo=timezone.utc))
        await asyncio.gather(*scheduler._tasks)
        await scheduler.shutdown()
    try:
        asyncio.run(scenario())
        assert threads
    finally:
        sa.event.remove(engine, 'before_cursor_execute', check)


def test_startup_cleanup_selects_only_unowned_analytics_sessions(tmp_path):
    import sqlalchemy as sa

    from blade_agent.host.sessions.index import SessionIndex

    index = SessionIndex(tmp_path)
    store = OperationsAnalyticsStore(tmp_path / ".sessions.db")
    batch = store.acquire_batch("manual", "owner")
    assert batch is not None
    active_id = f"ops-analytics-{batch.id}"
    for sid in (active_id, "ops-analytics-orphan", "ops-analytics-settled",
                "ops-analytics-waiting", "ops-analytics-interrupted", "other"):
        index.create(sid, sid, is_headless=True)
    index.create("ops-analytics-visible", "visible")
    index.create("ops-analytics-scheduled", "scheduled", is_headless=True,
                 scheduled_task={"task_id": "task"})
    with index._sessionmaker() as session:
        session.execute(sa.text(
            "CREATE TABLE IF NOT EXISTS session_run_waiters "
            "(session_id TEXT, run_id TEXT, owner TEXT, state TEXT, PRIMARY KEY(session_id, run_id))"
        ))
        session.execute(sa.text(
            "INSERT INTO session_run_waiters(session_id,run_id,owner,state) "
            "VALUES (:sid,'run','test',:state)"
        ), [{"sid": f"ops-analytics-{state}", "state": state}
            for state in ("waiting", "interrupted", "settled")])
        session.commit()

    assert set(index.find_stale_operations_analytics_sessions()) == {
        "ops-analytics-orphan", "ops-analytics-settled",
    }
    assert store.release_lease(batch.id, "owner")
    assert active_id in index.find_stale_operations_analytics_sessions()
