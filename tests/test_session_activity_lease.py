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


@pytest.mark.asyncio
async def test_sandbox_observer_tracks_short_completed_chat_off_event_loop(user_db, monkeypatch):
    import asyncio
    import threading
    from blade_agent.host.db_models import SessionRuntimeRow
    from blade_agent.host.sessions.activity_lease import observe_sandbox_activity

    _seed_session(user_db, "short", status="completed")
    with user_db._sessionmaker() as session:
        session.add(SessionRuntimeRow(session_id="short", runtime_type="sandbox", bound_at="now"))
        session.commit()
    event_loop_thread = threading.get_ident()
    original = SessionActivityLeaseStore.acquire
    threads = []

    def acquire(self, *args, **kwargs):
        threads.append(threading.get_ident())
        return original(self, *args, **kwargs)

    monkeypatch.setattr(SessionActivityLeaseStore, "acquire", acquire)
    finished = asyncio.Event()
    finished.set()  # A fast chat can finish before the observer gets a thread.
    await observe_sandbox_activity(user_db._db_path, "short", finished)
    assert threads and event_loop_thread not in threads
    with user_db._sessionmaker() as session:
        row = session.get(SessionActivityLeaseRow, "short")
        assert row is not None and row.status == "released"
        assert row.owner_id.startswith(SessionActivityLeaseStore(user_db._db_path).owner_id)


@pytest.mark.asyncio
async def test_observer_ignores_daemon_and_preserves_chat_on_storage_failure(user_db, monkeypatch):
    import asyncio
    from blade_agent.host.db_models import SessionRuntimeRow
    from blade_agent.host.sessions.activity_lease import observe_sandbox_activity

    _seed_session(user_db, "daemon")
    with user_db._sessionmaker() as session:
        session.add(SessionRuntimeRow(session_id="daemon", runtime_type="daemon", bound_at="now"))
        session.commit()
    finished = asyncio.Event()
    finished.set()
    await observe_sandbox_activity(user_db._db_path, "daemon", finished)
    with user_db._sessionmaker() as session:
        assert session.get(SessionActivityLeaseRow, "daemon") is None

    def fail(*args, **kwargs):
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(SessionActivityLeaseStore, "__init__", fail)
    await observe_sandbox_activity(user_db._db_path, "daemon", finished)


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True], ids=["complete", "cancel"])
async def test_chat_lifecycle_records_and_releases_real_sandbox_lease(tmp_path, monkeypatch, cancel):
    import asyncio
    import threading
    from types import SimpleNamespace
    from blade_agent.host.db_models import SessionRuntimeRow
    from contextlib import nullcontext
    from blade_agent.host.fork_resume import _reserve_chat_operation
    from blade_agent.host.sessions.activity_lease import _ACTIVITY_TASKS

    from blade_agent.server.auth import UserDB
    user_db = UserDB(tmp_path / ".sessions.db")
    _seed_session(user_db, "s1")
    with user_db._sessionmaker() as session:
        session.add(SessionRuntimeRow(session_id="s1", runtime_type="sandbox", bound_at="now"))
        session.commit()
    acquired = asyncio.Event()
    running = asyncio.Event()
    finish = asyncio.Event()
    loop = asyncio.get_running_loop()
    original = SessionActivityLeaseStore.acquire
    database_started = asyncio.Event()
    database_continue = threading.Event()

    def acquire(self, *args, **kwargs):
        loop.call_soon_threadsafe(database_started.set)
        assert database_continue.wait(2)
        token = original(self, *args, **kwargs)
        loop.call_soon_threadsafe(acquired.set)
        return token

    monkeypatch.setattr(SessionActivityLeaseStore, "acquire", acquire)
    original_release = SessionActivityLeaseStore.release
    release_continue = threading.Event()

    def release(self, *args, **kwargs):
        assert release_continue.wait(2)
        return original_release(self, *args, **kwargs)

    monkeypatch.setattr(SessionActivityLeaseStore, "release", release)
    engine = SimpleNamespace(
        _session_manager=SimpleNamespace(workspace=user_db._db_path.parent),
        _chat_operation=lambda _: nullcontext(),
    )

    @_reserve_chat_operation
    async def run(self, session_id):
        running.set()
        # Direct child resumes are covered even without invoking ChatOrchestrator.
        await database_started.wait()
        database_continue.set()
        await finish.wait()
        return "done"

    task = asyncio.create_task(run(engine, "s1", _operation_reserved=cancel))
    await asyncio.wait_for(running.wait(), 2)
    await asyncio.wait_for(acquired.wait(), 2)
    with user_db._sessionmaker() as session:
        assert session.get(SessionActivityLeaseRow, "s1").status == "running"
    if cancel:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        finish.set()
        assert await task == "done"
    # Chat returns (or propagates cancellation) before telemetry cleanup can finish.
    release_continue.set()
    await asyncio.wait_for(asyncio.gather(*_ACTIVITY_TASKS), 2)
    with user_db._sessionmaker() as session:
        assert session.get(SessionActivityLeaseRow, "s1").status == "released"


@pytest.mark.asyncio
async def test_observer_retries_competing_lease_until_new_worker_can_acquire(user_db, monkeypatch):
    import asyncio
    from blade_agent.host.db_models import SessionRuntimeRow
    from blade_agent.host.sessions import activity_lease

    _seed_session(user_db, "replacement")
    with user_db._sessionmaker() as session:
        session.add(SessionRuntimeRow(session_id="replacement", runtime_type="sandbox", bound_at="now"))
        session.commit()
    previous = SessionActivityLeaseStore(user_db._db_path, owner_id="previous-worker")
    assert previous.acquire("replacement")
    finished = asyncio.Event()
    original = SessionActivityLeaseStore.acquire
    attempts = []

    def acquire(self, *args, **kwargs):
        token = original(self, *args, **kwargs)
        attempts.append(token)
        if token:
            asyncio_loop.call_soon_threadsafe(finished.set)
        return token

    async def expire_previous(_finished):
        with user_db._sessionmaker() as session:
            session.get(SessionActivityLeaseRow, "replacement").expires_at = "2000-01-01T00:00:00+00:00"
            session.commit()

    asyncio_loop = asyncio.get_running_loop()
    monkeypatch.setattr(SessionActivityLeaseStore, "acquire", acquire)
    monkeypatch.setattr(activity_lease, "_wait_activity_interval", expire_previous)
    await asyncio.wait_for(activity_lease.observe_sandbox_activity(user_db._db_path, "replacement", finished), 2)
    assert len(attempts) == 2 and attempts[0] is None and attempts[1]
    with user_db._sessionmaker() as session:
        row = session.get(SessionActivityLeaseRow, "replacement")
        assert row.owner_id != "previous-worker" and row.status == "released"
