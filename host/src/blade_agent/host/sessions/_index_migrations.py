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
    BuiltinSolutionRef,
    SessionSolutionIdentity,
    session_solution_identity_to_json,
)
from ..solutions.constants import GENERAL_CHAT_SOLUTION_ID
from .templates import TemplateId

logger = logging.getLogger(__name__)

_TOP_LEVEL_NORMALIZATION_MIGRATION = "normalize_legacy_session_top_level"
_TOP_LEVEL_NORMALIZATION_VERSION = 2
_RETIRED_SOLUTION_IDS = ("software_factory", "vibe-coding-v2")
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


def migrate_legacy_session_top_levels(*, lock: Any, sessionmaker: Any) -> None:
    """Normalize retired top-level identifiers once without deleting sessions.

    Historical sessions are user data. Retired templates/solutions fall back to
    general_chat so their history remains readable and the conversation can be
    continued. The durable marker prevents writes on every SessionIndex startup.
    """
    fallback_identity = session_solution_identity_to_json(
        SessionSolutionIdentity.from_source_ref(
            BuiltinSolutionRef(name=GENERAL_CHAT_SOLUTION_ID)
        )
    )
    empty_solution = sa.or_(
        SessionRow.solution_id.is_(None),
        SessionRow.solution_id == "",
    )
    non_empty_solution = sa.and_(
        SessionRow.solution_id.is_not(None), SessionRow.solution_id != ""
    )
    non_empty_template = sa.and_(
        SessionRow.template_id.is_not(None), SessionRow.template_id != ""
    )
    unsupported_template = empty_solution
    retired_or_default_solution = SessionRow.solution_id.in_(
        (*_RETIRED_SOLUTION_IDS, TemplateId.DEFAULT.value)
    )
    real_solution_with_default_template = sa.and_(
        non_empty_solution,
        SessionRow.solution_id.not_in(
            (*_RETIRED_SOLUTION_IDS, TemplateId.DEFAULT.value)
        ),
        SessionRow.template_id == TemplateId.DEFAULT.value,
    )
    conflicting_top_levels = sa.and_(
        non_empty_solution,
        non_empty_template,
        SessionRow.template_id != TemplateId.DEFAULT.value,
    )
    needs_normalization = sa.and_(
        SessionRow.solution_identity_json.is_(None),
        sa.or_(
            unsupported_template,
            retired_or_default_solution,
            conflicting_top_levels,
        ),
    )

    with lock, sessionmaker.begin() as session:
        now = datetime.now(UTC).isoformat()
        try:
            # The savepoint keeps a duplicate-key race from aborting the outer
            # PostgreSQL transaction. A concurrent insert waits for the owner
            # transaction, then rolls back only this nested transaction.
            with session.begin_nested():
                session.add(
                    SessionIndexMigrationRow(
                        name=_TOP_LEVEL_NORMALIZATION_MIGRATION,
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
                SessionIndexMigrationRow.name == _TOP_LEVEL_NORMALIZATION_MIGRATION,
                SessionIndexMigrationRow.version >= 0,
                SessionIndexMigrationRow.version < _TOP_LEVEL_NORMALIZATION_VERSION,
            )
            .values(
                version=-_TOP_LEVEL_NORMALIZATION_VERSION,
                applied_at=now,
            )
        )
        if claim.rowcount != 1:
            return

        compatibility_result = session.execute(
            sa.update(SessionRow)
            .where(real_solution_with_default_template)
            .values(template_id=None)
        )
        normalization_result = session.execute(
            sa.update(SessionRow)
            .where(needs_normalization)
            .values(
                solution_id=None,
                solution_identity_json=fallback_identity,
                biz_role_id="default",
                template_id=None,
            )
        )
        session.execute(
            sa.update(SessionIndexMigrationRow)
            .where(
                SessionIndexMigrationRow.name == _TOP_LEVEL_NORMALIZATION_MIGRATION,
                SessionIndexMigrationRow.version == -_TOP_LEVEL_NORMALIZATION_VERSION,
            )
            .values(
                version=_TOP_LEVEL_NORMALIZATION_VERSION,
                applied_at=datetime.now(UTC).isoformat(),
            )
        )

        logger.info(
            "session top-level migration v%d cleared %d compatibility values and "
            "normalized %d rows without deletion",
            _TOP_LEVEL_NORMALIZATION_VERSION,
            compatibility_result.rowcount or 0,
            normalization_result.rowcount or 0,
        )
