"""Startup migrations for the session index."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from collections.abc import Callable
from typing import Any

import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError

from ..db_models import SessionIndexMigrationRow, SessionRow
from ..solutions import (
    SessionSolutionIdentity,
    session_solution_identity_to_json,
)

logger = logging.getLogger(__name__)

_SOLUTION_IDENTITY_MIGRATION = "migrate_session_solution_identity"
_SOLUTION_IDENTITY_MIGRATION_VERSION = 1


def migrate_session_solution_identities(
    *,
    lock: Any,
    sessionmaker: Any,
    resolver: Callable[[str, str | None], SessionSolutionIdentity | None],
) -> None:
    """Resolve legacy string identities once and persist atomic identities.

    ``None`` means the row had no legacy Solution association. A non-empty legacy ID must never be discarded.
    """
    with lock, sessionmaker.begin() as session:
        now = datetime.now(UTC).isoformat()
        try:
            with session.begin_nested():
                session.add(
                    SessionIndexMigrationRow(
                        name=_SOLUTION_IDENTITY_MIGRATION,
                        version=0,
                        applied_at=now,
                    )
                )
                session.flush()
        except IntegrityError:
            pass

        claim = session.execute(
            sa.update(SessionIndexMigrationRow)
            .where(
                SessionIndexMigrationRow.name == _SOLUTION_IDENTITY_MIGRATION,
                SessionIndexMigrationRow.version >= 0,
                SessionIndexMigrationRow.version < _SOLUTION_IDENTITY_MIGRATION_VERSION,
            )
            .values(version=-_SOLUTION_IDENTITY_MIGRATION_VERSION, applied_at=now)
        )
        if claim.rowcount != 1:
            return

        rows = session.execute(
            sa.select(
                SessionRow.id,
                SessionRow.solution_id,
            ).where(SessionRow.solution_identity_json.is_(None))
        ).all()
        migrated = 0
        snapshot_only = 0
        for session_id, legacy_solution_id in rows:
            identity = resolver(
                str(session_id),
                None if legacy_solution_id is None else str(legacy_solution_id),
            )
            session.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == str(session_id))
                .values(
                    solution_id=(None if identity is not None else legacy_solution_id),
                    solution_identity_json=(
                        session_solution_identity_to_json(identity)
                        if identity is not None
                        else None
                    ),
                )
            )
            if identity is None:
                continue
            if identity.source_ref is None:
                snapshot_only += 1
            else:
                migrated += 1

        session.execute(
            sa.update(SessionIndexMigrationRow)
            .where(
                SessionIndexMigrationRow.name == _SOLUTION_IDENTITY_MIGRATION,
                SessionIndexMigrationRow.version
                == -_SOLUTION_IDENTITY_MIGRATION_VERSION,
            )
            .values(
                version=_SOLUTION_IDENTITY_MIGRATION_VERSION,
                applied_at=datetime.now(UTC).isoformat(),
            )
        )
        logger.info(
            "session SolutionRef migration v%d resolved %d refs and preserved %d "
            "snapshot-only sessions",
            _SOLUTION_IDENTITY_MIGRATION_VERSION,
            migrated,
            snapshot_only,
        )
