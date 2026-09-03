"""Database-backed leases for cross-instance session activity."""

from __future__ import annotations

import os
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sqlalchemy as sa

from .. import db
from ..db_models import SessionActivityLeaseRow, SessionRow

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

    def acquire(self, session_id: str, *, now: datetime | None = None) -> str | None:
        token = uuid.uuid4().hex
        with self._sessionmaker() as session:
            current = _db_now(session, now)
            heartbeat = _iso(current)
            expiry = _iso(current + timedelta(seconds=self.lease_seconds))
            persisted_status = session.scalar(
                sa.select(SessionRow.status).where(SessionRow.id == session_id)
            )
            if persisted_status not in _LIVE_SESSION_STATES:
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
