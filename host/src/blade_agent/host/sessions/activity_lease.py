"""Database-backed leases for cross-instance session activity."""

from __future__ import annotations

import asyncio
import logging
import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from functools import partial
from pathlib import Path

import sqlalchemy as sa

from .. import db
from ..db_models import SessionActivityLeaseRow, SessionRow, SessionRuntimeRow

_ACTIVITY_IO = ThreadPoolExecutor(max_workers=2, thread_name_prefix="session-activity")


async def _activity_io(func, *args):
    # Optional telemetry cannot exhaust the default executor used by chat IO.
    return await asyncio.get_running_loop().run_in_executor(_ACTIVITY_IO, partial(func, *args))


_LIVE_SESSION_STATES = ("created", "running")
_PROCESS_OWNER_ID = f"{db.get_host_id()}:{os.getpid()}:{uuid.uuid4().hex}"


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def _db_now(session: sa.orm.Session, supplied: datetime | None) -> datetime:
    if supplied is not None:
        return supplied
    value = session.scalar(sa.select(sa.func.current_timestamp()))
    if isinstance(value, datetime):
        return value.replace(tzinfo=value.tzinfo or timezone.utc)
    return datetime.fromisoformat(str(value).replace(" ", "T")).replace(tzinfo=timezone.utc)


class SessionActivityLeaseStore:
    """Conditionally acquire, refresh and release one lease per session."""

    def __init__(self, db_path: Path, *, owner_id: str | None = None, lease_seconds: int = 30) -> None:
        if lease_seconds <= 0:
            raise ValueError("lease_seconds must be positive")
        self._sessionmaker = db.get_sessionmaker(db_path)
        self.owner_id = owner_id or _PROCESS_OWNER_ID
        self.lease_seconds = lease_seconds

    def acquire(
        self, session_id: str, *, now: datetime | None = None,
        require_live_status: bool = True,
    ) -> str | None:
        token = uuid.uuid4().hex
        with self._sessionmaker() as session:
            current = _db_now(session, now)
            heartbeat = _iso(current)
            expiry = _iso(current + timedelta(seconds=self.lease_seconds))
            persisted_status = session.scalar(
                sa.select(SessionRow.status).where(SessionRow.id == session_id)
            )
            if persisted_status is None or (require_live_status and persisted_status not in _LIVE_SESSION_STATES):
                return None
            table = SessionActivityLeaseRow.__table__
            insert = db.dialect_insert(session)
            statement = insert(table).values(
                session_id=session_id,
                owner_id=self.owner_id,
                lease_token=token,
                generation=1,
                status="running",
                heartbeat_at=heartbeat,
                expires_at=expiry,
                started_at=heartbeat,
                updated_at=heartbeat,
            )
            statement = statement.on_conflict_do_update(
                index_elements=[table.c.session_id],
                set_={
                    "owner_id": self.owner_id,
                    "lease_token": token,
                    "generation": table.c.generation + 1,
                    "status": "running",
                    "heartbeat_at": heartbeat,
                    "expires_at": expiry,
                    "started_at": heartbeat,
                    "updated_at": heartbeat,
                },
                where=sa.or_(
                    table.c.expires_at <= heartbeat,
                    table.c.owner_id == self.owner_id,
                ),
            )
            session.execute(statement)
            session.commit()
            acquired = session.scalar(
                sa.select(SessionActivityLeaseRow.lease_token).where(
                    SessionActivityLeaseRow.session_id == session_id,
                    SessionActivityLeaseRow.owner_id == self.owner_id,
                    SessionActivityLeaseRow.lease_token == token,
                    SessionActivityLeaseRow.status == "running",
                )
            )
        return token if acquired == token else None

    def heartbeat(self, session_id: str, lease_token: str, *, now: datetime | None = None) -> bool:
        with self._sessionmaker() as session:
            current = _db_now(session, now)
            heartbeat = _iso(current)
            expiry = _iso(current + timedelta(seconds=self.lease_seconds))
            result = session.execute(
                sa.update(SessionActivityLeaseRow)
                .where(
                    SessionActivityLeaseRow.session_id == session_id,
                    SessionActivityLeaseRow.owner_id == self.owner_id,
                    SessionActivityLeaseRow.lease_token == lease_token,
                    SessionActivityLeaseRow.status == "running",
                    SessionActivityLeaseRow.expires_at > heartbeat,
                )
                .values(heartbeat_at=heartbeat, expires_at=expiry, updated_at=heartbeat)
            )
            session.commit()
        return db.rowcount(result) == 1

    def release(self, session_id: str, lease_token: str, *, now: datetime | None = None) -> bool:
        with self._sessionmaker() as session:
            timestamp = _iso(_db_now(session, now))
            result = session.execute(
                sa.update(SessionActivityLeaseRow)
                .where(
                    SessionActivityLeaseRow.session_id == session_id,
                    SessionActivityLeaseRow.owner_id == self.owner_id,
                    SessionActivityLeaseRow.lease_token == lease_token,
                )
                .values(status="released", heartbeat_at=timestamp, expires_at=timestamp, updated_at=timestamp)
            )
            session.commit()
        return db.rowcount(result) == 1

    def list_active_session_ids(self, *, now: datetime | None = None) -> set[str]:
        with self._sessionmaker() as session:
            timestamp = _iso(_db_now(session, now))
            rows = session.execute(
                sa.select(SessionActivityLeaseRow.session_id)
                .join(SessionRow, SessionRow.id == SessionActivityLeaseRow.session_id)
                .where(
                    SessionActivityLeaseRow.status == "running",
                    SessionActivityLeaseRow.expires_at > timestamp,
                    SessionRow.status.in_(_LIVE_SESSION_STATES),
                )
            ).scalars()
            return set(rows)


_ACTIVITY_TASKS: set[asyncio.Task[None]] = set()


@contextmanager
def sandbox_activity(db_path: Path, session_id: str):
    """Cover one whole Engine operation, including direct child-fork resumes."""
    finished = asyncio.Event()
    task = asyncio.create_task(observe_sandbox_activity(db_path, session_id, finished))
    _ACTIVITY_TASKS.add(task)
    task.add_done_callback(_ACTIVITY_TASKS.discard)
    try:
        yield task
    finally:
        finished.set()  # Never await optional telemetry on the response path.


async def _wait_activity_interval(finished: asyncio.Event) -> None:
    try:
        await asyncio.wait_for(finished.wait(), timeout=10)
    except TimeoutError:
        pass


async def observe_sandbox_activity(
    db_path: Path, session_id: str, finished: asyncio.Event,
) -> None:
    """Observe sandbox activity without controlling whether execution is allowed."""
    store = None
    token = None

    def sandbox_store():
        candidate = SessionActivityLeaseStore(db_path)
        with candidate._sessionmaker() as session:
            runtime = session.get(SessionRuntimeRow, session_id)
            if runtime is None or runtime.runtime_type != "sandbox":
                return None
        return candidate

    try:
        store = await _activity_io(sandbox_store)
        if store is None:
            return
        while True:
            try:
                if token is None:
                    # Short chats may already be complete when the IO thread runs.
                    token = await _activity_io(partial(store.acquire, require_live_status=False), session_id)
                elif not await _activity_io(store.heartbeat, session_id, token):
                    token = None
            except Exception:
                logging.getLogger(__name__).warning("Session activity update failed", exc_info=True)
            if finished.is_set():
                break
            # Another worker may still own a lease until its 30-second expiry.
            # Continue observing so a live replacement run can acquire it later.
            await _wait_activity_interval(finished)
    except Exception:
        logging.getLogger(__name__).warning("Session activity observation failed", exc_info=True)
    finally:
        if store is not None and token is not None:
            try:
                await _activity_io(store.release, session_id, token)
            except Exception:
                logging.getLogger(__name__).warning("Session activity release failed", exc_info=True)
