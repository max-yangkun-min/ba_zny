from __future__ import annotations

from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor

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
