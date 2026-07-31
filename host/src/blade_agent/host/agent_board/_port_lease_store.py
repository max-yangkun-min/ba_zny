"""Stable App Dev service port leases."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import sqlalchemy as sa

from .. import db
from ..db_models import AppDevPortLeaseRow
from .models import AppDevPortLease

_LEASE_COLUMNS = (
    AppDevPortLeaseRow.id,
    AppDevPortLeaseRow.host_id,
    AppDevPortLeaseRow.scope_kind,
    AppDevPortLeaseRow.scope_id,
    AppDevPortLeaseRow.runtime_user_id,
    AppDevPortLeaseRow.service_name,
    AppDevPortLeaseRow.host_port,
    AppDevPortLeaseRow.preview_path,
    AppDevPortLeaseRow.acquired_at,
    AppDevPortLeaseRow.created_at,
    AppDevPortLeaseRow.updated_at,
)
PORT_LEASE_RECLAIM_GRACE_SECONDS = 60


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _lease_is_old_enough_to_reclaim(acquired_at: str, now: datetime) -> bool:
    try:
        acquired = datetime.fromisoformat(acquired_at)
    except ValueError:
        return False
    if acquired.tzinfo is None:
        acquired = acquired.replace(tzinfo=timezone.utc)
    return acquired <= now - timedelta(seconds=PORT_LEASE_RECLAIM_GRACE_SECONDS)


def _row_to_lease(row) -> AppDevPortLease:  # noqa: ANN001
    return AppDevPortLease(
        id=int(row[0]),
        host_id=str(row[1]),
        scope_kind=str(row[2]),
        scope_id=str(row[3]),
        runtime_user_id=str(row[4]),
        service_name=str(row[5]),
        host_port=int(row[6]),
        preview_path=str(row[7]) if row[7] is not None else None,
        acquired_at=str(row[8]),
        created_at=str(row[9]),
        updated_at=str(row[10]),
    )


def _lock_port_allocation(session) -> None:  # noqa: ANN001
    if db.is_postgresql(session):
        session.execute(
            sa.text("SELECT pg_advisory_xact_lock(:key)"),
            {"key": db.PG_VIBE_PORT_LOCK_KEY},
        )


class PortLeaseExhaustedError(RuntimeError):
    """No safe port remains in the user's assigned block."""


class PortLeaseStoreMixin:
    """Methods mixed into :class:`AgentBoardStore`."""

    def list_port_leases(
        self,
        *,
        host_id: str,
        runtime_user_id: str,
    ) -> list[AppDevPortLease]:
        with self._sessionmaker() as session:
            rows = session.execute(
                sa.select(*_LEASE_COLUMNS)
                .where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
                .order_by(AppDevPortLeaseRow.host_port)
            ).all()
        return [_row_to_lease(row) for row in rows]

    def list_scope_port_leases(
        self,
        *,
        host_id: str,
        scope_kind: str,
        scope_id: str,
        runtime_user_id: str,
    ) -> list[AppDevPortLease]:
        with self._sessionmaker() as session:
            rows = session.execute(
                sa.select(*_LEASE_COLUMNS)
                .where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == scope_kind,
                    AppDevPortLeaseRow.scope_id == scope_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
                .order_by(AppDevPortLeaseRow.host_port)
            ).all()
        return [_row_to_lease(row) for row in rows]

    def acquire_port_lease(
        self,
        *,
        host_id: str,
        scope_kind: str,
        scope_id: str,
        runtime_user_id: str,
        service_name: str,
        candidate_ports: list[int],
        listening_ports: set[int],
    ) -> tuple[AppDevPortLease, bool]:
        """Idempotently allocate a port and reclaim only proven-stale leases."""
        now_time = datetime.now(timezone.utc)
        now = now_time.isoformat()
        with self._lock, self._sessionmaker() as session:
            _lock_port_allocation(session)
            existing = session.execute(
                sa.select(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == scope_kind,
                    AppDevPortLeaseRow.scope_id == scope_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                    AppDevPortLeaseRow.service_name == service_name,
                )
            ).scalar_one_or_none()
            if existing is not None:
                existing.acquired_at = now
                session.flush()
                result = session.execute(
                    sa.select(*_LEASE_COLUMNS).where(
                        AppDevPortLeaseRow.id == existing.id
                    )
                ).one()
                session.commit()
                return _row_to_lease(result), True

            rows = session.execute(
                sa.select(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
            ).scalars()
            by_port = {int(row.host_port): row for row in rows}

            ordered_ports = sorted(set(candidate_ports))
            selected_port = next(
                (
                    port
                    for port in ordered_ports
                    if port not in by_port and port not in listening_ports
                ),
                None,
            )
            if selected_port is None:
                # Preserve stopped projects while any never-leased port remains.
                # Reclaim an inactive lease only when the user's block would
                # otherwise be exhausted.
                for port in ordered_ports:
                    lease = by_port.get(port)
                    if lease is None:
                        continue
                    if port in listening_ports or not _lease_is_old_enough_to_reclaim(
                        str(lease.acquired_at), now_time
                    ):
                        continue
                    session.delete(lease)
                    session.flush()
                    selected_port = port
                    break

            if selected_port is None:
                raise PortLeaseExhaustedError("no available port in the assigned block")

            row = AppDevPortLeaseRow(
                host_id=host_id,
                scope_kind=scope_kind,
                scope_id=scope_id,
                runtime_user_id=runtime_user_id,
                service_name=service_name,
                host_port=selected_port,
                preview_path=None,
                acquired_at=now,
                created_at=now,
                updated_at=now,
            )
            session.add(row)
            session.flush()
            result = session.execute(
                sa.select(*_LEASE_COLUMNS).where(AppDevPortLeaseRow.id == row.id)
            ).one()
            session.commit()
        return _row_to_lease(result), False

    def register_port_preview(
        self,
        *,
        host_id: str,
        scope_kind: str,
        scope_id: str,
        runtime_user_id: str,
        host_port: int,
        preview_path: str,
    ) -> AppDevPortLease | None:
        now = _now_iso()
        with self._lock, self._sessionmaker() as session:
            row = session.execute(
                sa.select(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == scope_kind,
                    AppDevPortLeaseRow.scope_id == scope_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                    AppDevPortLeaseRow.host_port == host_port,
                )
            ).scalar_one_or_none()
            if row is None:
                return None
            row.preview_path = preview_path
            row.updated_at = now
            session.flush()
            result = session.execute(
                sa.select(*_LEASE_COLUMNS).where(AppDevPortLeaseRow.id == row.id)
            ).one()
            session.commit()
        return _row_to_lease(result)

    def get_registered_preview_lease(
        self,
        *,
        host_id: str,
        scope_kind: str,
        scope_id: str,
        runtime_user_id: str,
    ) -> AppDevPortLease | None:
        with self._sessionmaker() as session:
            row = session.execute(
                sa.select(*_LEASE_COLUMNS)
                .where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == scope_kind,
                    AppDevPortLeaseRow.scope_id == scope_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                    AppDevPortLeaseRow.preview_path.is_not(None),
                )
                .order_by(AppDevPortLeaseRow.updated_at.desc())
                .limit(1)
            ).first()
        return _row_to_lease(row) if row else None

    def transfer_session_port_leases_to_project(
        self,
        *,
        host_id: str,
        session_id: str,
        project_id: int,
        runtime_user_id: str,
    ) -> None:
        with self._lock, self._sessionmaker() as session:
            _lock_port_allocation(session)
            session.execute(
                sa.update(AppDevPortLeaseRow)
                .where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == "session",
                    AppDevPortLeaseRow.scope_id == session_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
                .values(
                    scope_kind="project",
                    scope_id=str(project_id),
                    updated_at=_now_iso(),
                )
            )
            session.commit()

    def delete_session_port_leases(
        self,
        *,
        host_id: str,
        session_id: str,
        runtime_user_id: str,
    ) -> None:
        with self._lock, self._sessionmaker() as session:
            session.execute(
                sa.delete(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.scope_kind == "session",
                    AppDevPortLeaseRow.scope_id == session_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
            )
            session.commit()

    def delete_port_lease(
        self,
        *,
        host_id: str,
        lease_id: int,
        runtime_user_id: str,
    ) -> None:
        with self._lock, self._sessionmaker() as session:
            session.execute(
                sa.delete(AppDevPortLeaseRow).where(
                    AppDevPortLeaseRow.id == lease_id,
                    AppDevPortLeaseRow.host_id == host_id,
                    AppDevPortLeaseRow.runtime_user_id == runtime_user_id,
                )
            )
            session.commit()
