from __future__ import annotations

from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor

import pytest

from blade_agent.host.db_models import SessionActivityLeaseRow, SessionRow
from blade_agent.host.sessions.activity_lease import SessionActivityLeaseStore


def _seed_session(user_db, session_id: str, status: str = "running", user_id: str = "u1") -> None:
    with user_db._sessionmaker() as session:
        session.add(
            SessionRow(
                id=session_id,
                intent=session_id,
                status=status,
                created_at="2026-09-03T00:00:00+00:00",
                updated_at="2026-09-03T00:00:00+00:00",
                user_id=user_id,
            )
        )
        session.commit()


def test_lease_refresh_release_and_expiry(user_db) -> None:
    _seed_session(user_db, "s1")
    store = SessionActivityLeaseStore(user_db._db_path, owner_id="worker-a", lease_seconds=10)
    now = datetime(2026, 9, 3, tzinfo=timezone.utc)
    token = store.acquire("s1", now=now)
    assert token
    replacement = store.acquire("s1", now=now + timedelta(seconds=1))
    assert replacement and replacement != token
    assert not store.heartbeat("s1", token, now=now + timedelta(seconds=2))
    token = replacement
    assert store.list_active_session_ids(now=now) == {"s1"}
    assert store.heartbeat("s1", token, now=now + timedelta(seconds=5))
    assert store.list_active_session_ids(now=now + timedelta(seconds=14)) == {"s1"}
    assert not store.list_active_session_ids(now=now + timedelta(seconds=16))
    assert not store.heartbeat("s1", token, now=now + timedelta(seconds=16))
    assert store.release("s1", token, now=now + timedelta(seconds=16))


def test_owner_competition_and_stale_token_are_fenced(user_db) -> None:
    _seed_session(user_db, "s1")
    now = datetime(2026, 9, 3, tzinfo=timezone.utc)
    first = SessionActivityLeaseStore(user_db._db_path, owner_id="worker-a", lease_seconds=10)
    second = SessionActivityLeaseStore(user_db._db_path, owner_id="worker-b", lease_seconds=10)
    token_a = first.acquire("s1", now=now)
    assert token_a
    assert second.acquire("s1", now=now + timedelta(seconds=1)) is None
    token_b = second.acquire("s1", now=now + timedelta(seconds=11))
    assert token_b and token_b != token_a
    assert not first.heartbeat("s1", token_a, now=now + timedelta(seconds=12))
    assert not first.release("s1", token_a, now=now + timedelta(seconds=12))
    assert second.heartbeat("s1", token_b, now=now + timedelta(seconds=12))


def test_initial_acquire_competition_is_atomic(user_db) -> None:
    _seed_session(user_db, "s1")
    now = datetime(2026, 9, 3, tzinfo=timezone.utc)
    stores = [
        SessionActivityLeaseStore(user_db._db_path, owner_id=f"worker-{i}")
        for i in range(2)
    ]
    with ThreadPoolExecutor(max_workers=2) as pool:
        tokens = list(pool.map(lambda store: store.acquire("s1", now=now), stores))
    assert sum(token is not None for token in tokens) == 1


def test_only_live_persisted_states_are_active(user_db) -> None:
    _seed_session(user_db, "running")
    _seed_session(user_db, "completed", status="completed")
    _seed_session(user_db, "waiting", status="waiting_for_input")
    store = SessionActivityLeaseStore(user_db._db_path, owner_id="worker-a")
    now = datetime(2026, 9, 3, tzinfo=timezone.utc)
    assert store.acquire("running", now=now)
    assert store.acquire("completed", now=now) is None
    assert store.acquire("waiting", now=now) is None
    assert store.list_active_session_ids(now=now) == {"running"}


def test_session_delete_cascades_activity_lease(user_db) -> None:
    _seed_session(user_db, "s1")
    store = SessionActivityLeaseStore(user_db._db_path, owner_id="worker-a")
    assert store.acquire("s1", now=datetime(2026, 9, 3, tzinfo=timezone.utc))
    with user_db._sessionmaker() as session:
        session.delete(session.get(SessionRow, "s1"))
        session.commit()
        assert session.get(SessionActivityLeaseRow, "s1") is None


def test_parallel_capacity_is_atomic_and_scoped_to_user(user_db):
    from blade_agent.host.sessions.activity_lease import SessionCapacityError

    for name in ("a", "b", "other"):
        _seed_session(user_db, name, status="completed", user_id="u2" if name == "other" else "u1")
    stores = [SessionActivityLeaseStore(user_db._db_path, owner_id=f"worker-{i}") for i in range(2)]
    now = datetime(2026, 9, 3, tzinfo=timezone.utc)

    def acquire(item):
        i, name = item
        try:
            return stores[i].acquire(name, now=now, require_live_status=False, max_active_sessions=1)
        except SessionCapacityError as error:
            assert "每用户 1 个" in str(error)
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(acquire, enumerate(("a", "b"))))
    assert sum(bool(token) for token in results) == 1
    assert stores[0].acquire("other", now=now, require_live_status=False, max_active_sessions=1)
    winner = next(i for i, token in enumerate(results) if token)
    loser = 1 - winner
    with pytest.raises(RuntimeError, match="正在执行"):
        stores[winner].acquire(("a", "b")[winner], now=now, require_live_status=False, max_active_sessions=1)
    assert stores[winner].release(("a", "b")[winner], results[winner], now=now)
    assert stores[loser].acquire(("a", "b")[loser], now=now, require_live_status=False, max_active_sessions=1)
    assert stores[winner].acquire(("a", "b")[winner], now=now + timedelta(seconds=31), require_live_status=False, max_active_sessions=1)


@pytest.mark.asyncio
async def test_capacity_waits_off_event_loop_and_cleans_cancelled_acquire(user_db, monkeypatch):
    import asyncio
    import threading
    from blade_agent.host.sessions.activity_lease import sandbox_activity

    _seed_session(user_db, "s1")
    original = SessionActivityLeaseStore.acquire
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    unblock = threading.Event()
    threads = []

    def acquire(self, *args, **kwargs):
        threads.append(threading.get_ident())
        loop.call_soon_threadsafe(entered.set)
        assert unblock.wait(2)
        return original(self, *args, **kwargs)

    monkeypatch.setattr(SessionActivityLeaseStore, "acquire", acquire)

    async def run():
        async with sandbox_activity(user_db._db_path, "s1", lambda: 1):
            pytest.fail("cancelled acquisition must not start chat")

    task = asyncio.create_task(run())
    await asyncio.wait_for(entered.wait(), 2)
    task.cancel()
    unblock.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert threading.get_ident() not in threads
    with user_db._sessionmaker() as session:
        assert session.get(SessionActivityLeaseRow, "s1").status == "released"


@pytest.mark.asyncio
async def test_capacity_reads_saved_limit_each_time(user_db):
    from blade_agent.host.sandbox import SessionConcurrencyLimits
    from blade_agent.host.sessions.activity_lease import sandbox_activity, SessionCapacityError
    from blade_agent.server.runtime_sandbox_limits import RuntimeSandboxLimitsStore

    for name in ("a", "b"):
        _seed_session(user_db, name)
    store = RuntimeSandboxLimitsStore(user_db)
    store.save_limits(SessionConcurrencyLimits(max_active_sessions_per_user=1))
    def reader():
        return store.load_limits().max_active_sessions_per_user
    async with sandbox_activity(user_db._db_path, "a", reader):
        with pytest.raises(SessionCapacityError):
            async with sandbox_activity(user_db._db_path, "b", reader):
                pass
        store.save_limits(SessionConcurrencyLimits(max_active_sessions_per_user=2))
        async with sandbox_activity(user_db._db_path, "b", reader):
            store.save_limits(SessionConcurrencyLimits(max_active_sessions_per_user=1))
        with pytest.raises(SessionCapacityError):
            async with sandbox_activity(user_db._db_path, "b", reader):
                pass


@pytest.mark.asyncio
async def test_recent_creation_history_does_not_reject_or_stop_sessions():
    from types import SimpleNamespace
    from blade_agent.server.session_guards import validate_creation_limits, reap_runaway_sessions

    now = datetime.now(timezone.utc)
    items = [SimpleNamespace(id=str(i), user_id="u1", status="running" if i == 0 else "completed", created_at=now, updated_at=now) for i in range(40)]
    index = SimpleNamespace(
        list=lambda **_: items,
        get_extra_info=lambda _: SimpleNamespace(extra={"created_by": "sandbox"}),
    )
    engine = SimpleNamespace(session_manager=SimpleNamespace(index=index))
    assert validate_creation_limits(engine, "u1", parent_session_id=None) == 0
    assert await reap_runaway_sessions(engine, now=now) == 0


def test_reaper_query_includes_only_running_writable_sessions(tmp_path):
    from sqlalchemy import update

    from blade_agent.host.db_models import ScheduledSessionRow
    from blade_agent.host.sessions.index import SessionIndex

    index = SessionIndex(tmp_path)
    for session_id in ("ordinary", "scheduled", "child", "readonly", "completed"):
        index.create(session_id, session_id)
    updated_at = datetime(2026, 9, 3, tzinfo=timezone.utc)
    with index._sessionmaker.begin() as session:
        session.execute(update(SessionRow).where(SessionRow.id != "completed").values(
            status="running", updated_at=updated_at.isoformat(),
        ))
        session.execute(update(SessionRow).where(SessionRow.id == "completed").values(status="completed"))
        session.add(ScheduledSessionRow(session_id="scheduled", task_id="task", context_json="{}"))
        session.execute(update(SessionRow).where(SessionRow.id == "child").values(
            parent_session_id="ordinary", subagent_name="child",
        ))
        session.execute(update(SessionRow).where(SessionRow.id == "readonly").values(
            parent_session_id="ordinary", subagent_name="readonly",
            subagent_create_request_id="request", subagent_readonly=True,
        ))

    def check_legacy_layout(_):
        pytest.fail("reaper must not check the session directory layout")

    index.set_legacy_checker(check_legacy_layout)
    assert dict(index.list_running_for_reaper()) == dict.fromkeys(
        ("ordinary", "scheduled", "child"), updated_at,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(("worker_count", "worker_id"), [("1", "0"), ("2", "0"), ("2", "1")])
async def test_reaper_loop_runs_only_in_the_owning_worker(monkeypatch, worker_count, worker_id):
    import asyncio
    from unittest.mock import AsyncMock

    from blade_agent.server import session_guards

    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", worker_count)
    monkeypatch.setenv("BLADE_AGENT_WORKER_ID", worker_id)
    reap = AsyncMock(side_effect=asyncio.CancelledError)
    monkeypatch.setattr(session_guards, "reap_runaway_sessions", reap)

    async def sleep(seconds):
        assert seconds == 75
        reap.assert_not_awaited()

    monkeypatch.setattr(session_guards.asyncio, "sleep", sleep)

    engine = object()
    if worker_id == "0":
        with pytest.raises(asyncio.CancelledError):
            await session_guards.reap_runaway_sessions_loop(engine)
        reap.assert_awaited_once_with(engine)
    else:
        await session_guards.reap_runaway_sessions_loop(engine)
        reap.assert_not_awaited()


@pytest.mark.asyncio
async def test_capacity_storage_errors_are_friendly_and_cleanup_does_not_fail_completed_turn(user_db, monkeypatch):
    from sqlalchemy.exc import OperationalError
    from blade_agent.host.sessions.activity_lease import sandbox_activity

    _seed_session(user_db, "s1")

    def unavailable(*_args, **_kwargs):
        raise OperationalError("query", {}, RuntimeError("database unavailable"))

    with monkeypatch.context() as patch:
        patch.setattr(SessionActivityLeaseStore, "acquire", unavailable)
        with pytest.raises(RuntimeError, match="暂时无法读取会话运行状态"):
            async with sandbox_activity(user_db._db_path, "s1", lambda: 1):
                pytest.fail("must not start without capacity check")
    with monkeypatch.context() as patch:
        patch.setattr(SessionActivityLeaseStore, "release", unavailable)
        async with sandbox_activity(user_db._db_path, "s1", lambda: 1):
            pass


@pytest.mark.asyncio
async def test_lost_capacity_lease_stops_execution_instead_of_reviving_slot(user_db, monkeypatch):
    import asyncio
    from blade_agent.host.sessions import activity_lease

    _seed_session(user_db, "s1")

    async def tick(_):
        await asyncio.sleep(0)

    monkeypatch.setattr(activity_lease, "_wait_activity_interval", tick)
    monkeypatch.setattr(SessionActivityLeaseStore, "heartbeat", lambda *_: False)

    async def run():
        async with activity_lease.sandbox_activity(user_db._db_path, "s1", lambda: 1):
            await asyncio.Event().wait()

    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(asyncio.create_task(run()), timeout=2)
    with user_db._sessionmaker() as session:
        assert session.get(SessionActivityLeaseRow, "s1").status == "released"


def test_expired_lease_cannot_reclaim_a_slot_admitted_to_another_session(user_db):
    _seed_session(user_db, "a")
    _seed_session(user_db, "b")
    now = datetime(2026, 9, 3, tzinfo=timezone.utc)
    first = SessionActivityLeaseStore(user_db._db_path, owner_id="worker-a")
    second = SessionActivityLeaseStore(user_db._db_path, owner_id="worker-b")
    token_a = first.acquire("a", now=now, max_active_sessions=1)
    later = now + timedelta(seconds=31)
    assert second.acquire("b", now=later, max_active_sessions=1)
    assert not first.heartbeat("a", token_a, now=later)
    assert second.list_active_session_ids(now=later) == {"b"}
