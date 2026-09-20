"""Database-backed leases for cross-instance session activity."""

from __future__ import annotations

import asyncio
import logging
import os
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from functools import partial
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from .. import db
from .._async_io import run_async_cancellation_safe
from ..db_models import SessionActivityLeaseRow, SessionRow, SessionRuntimeRow

_ACTIVITY_IO = ThreadPoolExecutor(max_workers=2, thread_name_prefix="session-activity")


async def _activity_io(func, *args):
    # Activity IO has its own bounded executor, separate from chat file IO.
    return await asyncio.get_running_loop().run_in_executor(_ACTIVITY_IO, partial(func, *args))


_LIVE_SESSION_STATES = ("created", "running")
_PROCESS_OWNER_ID = f"{db.get_host_id()}:{os.getpid()}:{uuid.uuid4().hex}"


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def _db_now(session: Session, supplied: datetime | None) -> datetime:
    if supplied is not None:
        return supplied
    value = session.scalar(sa.select(sa.func.current_timestamp()))
    if isinstance(value, datetime):
        return value.replace(tzinfo=value.tzinfo or timezone.utc)
    return datetime.fromisoformat(str(value).replace(" ", "T")).replace(tzinfo=timezone.utc)


class SessionCapacityError(RuntimeError):
    """The user's parallel session capacity is already occupied."""

    def __init__(self, limit: int) -> None:
        super().__init__(
            f"当前同时执行的会话已达到上限（每用户 {limit} 个），"
            "请等待任务结束，或停止其他正在执行的会话后重试"
        )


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
        max_active_sessions: int | None = None,
    ) -> str | None:
        token = uuid.uuid4().hex
        with self._sessionmaker() as session:
            if max_active_sessions is not None:
                # Acquire the write transaction before reading in SQLite. PG
                # serializes admissions for one user across workers/instances.
                if not db.is_postgresql(session):
                    session.execute(sa.text("BEGIN IMMEDIATE"))
                user_id = session.scalar(sa.select(SessionRow.user_id).where(SessionRow.id == session_id))
                if db.is_postgresql(session):
                    db.lock_session_transaction(session, f"session-capacity:{user_id}")
            current = _db_now(session, now)
            heartbeat = _iso(current)
            expiry = _iso(current + timedelta(seconds=self.lease_seconds))
            persisted_status = session.scalar(
                sa.select(SessionRow.status).where(SessionRow.id == session_id)
            )
            if persisted_status is None or (require_live_status and persisted_status not in _LIVE_SESSION_STATES):
                return None
            if max_active_sessions is not None:
                active = sa.select(SessionActivityLeaseRow.session_id).join(
                    SessionRow, SessionRow.id == SessionActivityLeaseRow.session_id
                ).where(
                    SessionRow.user_id == user_id,
                    SessionActivityLeaseRow.status == "running",
                    SessionActivityLeaseRow.expires_at > heartbeat,
                )
                active_ids = set(session.scalars(active))
                if session_id in active_ids:
                    raise RuntimeError("该会话正在执行，请等待当前任务结束")
                if len(active_ids) >= max_active_sessions:
                    raise SessionCapacityError(max_active_sessions)
            table = SessionActivityLeaseRow.__table__
            insert = db.dialect_insert(session)
            statement = insert(SessionActivityLeaseRow).values(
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


async def _wait_activity_interval(finished: asyncio.Event) -> None:
    try:
        await asyncio.wait_for(finished.wait(), timeout=10)
    except TimeoutError:
        pass


@asynccontextmanager
async def sandbox_activity(db_path: Path, session_id: str, limit_reader: Callable[[], int]):
    """Reserve capacity for a whole chat operation; pauses return and release it."""
    store = None
    token = None
    finished = asyncio.Event()
    owner_task = asyncio.current_task()

    def acquire():
        nonlocal store, token
        store = SessionActivityLeaseStore(db_path)
        with store._sessionmaker() as session:
            runtime_type = session.scalar(
                sa.select(SessionRuntimeRow.runtime_type).where(SessionRuntimeRow.session_id == session_id)
            )
            if runtime_type is not None and runtime_type != "sandbox":
                store = None
                return
        token = store.acquire(
            session_id, require_live_status=False, max_active_sessions=limit_reader(),
        )
        if token is None:
            raise ValueError(f"Session '{session_id}' not found")

    async def heartbeat(store: SessionActivityLeaseStore, token: str):
        while not finished.is_set():
            await _wait_activity_interval(finished)
            if finished.is_set():
                break
            try:
                if not await _activity_io(store.heartbeat, session_id, token):
                    # An expired slot may already belong to another run. Never
                    # revive it or let its old execution continue uncounted.
                    logging.getLogger(__name__).warning("Stopping chat after activity lease loss: %s", session_id)
                    if owner_task is not None and not finished.is_set():
                        owner_task.cancel("会话运行状态已失联，请重新启动任务")
                    return
            except Exception:
                logging.getLogger(__name__).warning("Session activity update failed", exc_info=True)

    task = None

    async def release():
        nonlocal token
        finished.set()
        try:
            if task is not None:
                await run_async_cancellation_safe(task)
        finally:
            if store is not None and token is not None:
                try:
                    await run_async_cancellation_safe(_activity_io(store.release, session_id, token))
                except SQLAlchemyError:
                    # An ended turn must not become failed because cleanup is
                    # unavailable. Its lease expires without further heartbeats.
                    logging.getLogger(__name__).warning("Session activity release failed", exc_info=True)
                token = None

    try:
        # Shield acquisition through cancellation so its late result cannot
        # leave an occupied slot without the matching finally cleanup.
        try:
            await run_async_cancellation_safe(_activity_io(acquire))
        except SQLAlchemyError as exc:
            logging.getLogger(__name__).warning("Session capacity check failed", exc_info=True)
            raise RuntimeError("暂时无法读取会话运行状态，请稍后重试") from exc
        if store is not None and token is not None:
            task = asyncio.create_task(heartbeat(store, token))
        yield release
    finally:
        await release()
