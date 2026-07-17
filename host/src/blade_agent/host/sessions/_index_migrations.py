"""Startup migrations for the session index."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Any

import sqlalchemy as sa

from ..db_models import SessionIndexMigrationRow, SessionRow
from ..solutions.constants import GENERAL_CHAT_SOLUTION_ID
from .templates import TemplateId

logger = logging.getLogger(__name__)

_TOP_LEVEL_NORMALIZATION_MIGRATION = "normalize_legacy_session_top_level"
_TOP_LEVEL_NORMALIZATION_VERSION = 1
_RETIRED_SOLUTION_IDS = ("software_factory", "vibe-coding-v2")


def ensure_sqlite_legacy_columns(conn: sa.Connection) -> None:
    """Add columns missing from old SQLite databases without deleting data."""
    columns = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(sessions)")}
    for name, declaration in (
        ("user_id", "TEXT"),
        ("solution_id", "TEXT"),
        ("biz_role_id", "TEXT"),
        ("template_id", "TEXT"),
        ("model", "TEXT"),
        ("entry_type", "TEXT"),
        ("shared", "INTEGER NOT NULL DEFAULT 0"),
        ("primary_skill_id", "TEXT"),
        ("bound_skill_id", "TEXT"),
        ("replay_state", "TEXT"),
        ("last_sequence", "INTEGER NOT NULL DEFAULT 0"),
        ("is_pinned", "INTEGER NOT NULL DEFAULT 0"),
        ("pinned_at", "TEXT"),
        ("is_example", "INTEGER NOT NULL DEFAULT 0"),
        ("memory_enabled", "INTEGER NOT NULL DEFAULT 1"),
        ("is_persistent", "INTEGER DEFAULT 0"),
        ("is_headless", "INTEGER NOT NULL DEFAULT 0"),
        ("session_env", "TEXT"),
        ("compaction_ratio", "REAL"),
        ("workspace_id", "TEXT"),
        ("disable_tools_json", "TEXT NOT NULL DEFAULT '[]'"),
    ):
        if name not in columns:
            conn.exec_driver_sql(
                f"ALTER TABLE sessions ADD COLUMN {name} {declaration}"
            )

def migrate_legacy_session_top_levels(*, lock: Any, sessionmaker: Any) -> None:
    """Normalize retired top-level identifiers once without deleting sessions.

    Historical sessions are user data. Retired templates/solutions fall back to
    general_chat so their history remains readable and the conversation can be
    continued. The durable marker prevents writes on every SessionIndex startup.
    """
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
    unsupported_template = sa.and_(
        empty_solution,
        sa.or_(
            SessionRow.template_id.is_(None),
            SessionRow.template_id == "",
            SessionRow.template_id != TemplateId.SHIP_ATTACK.value,
        ),
    )
    retired_or_default_solution = SessionRow.solution_id.in_(
        (*_RETIRED_SOLUTION_IDS, TemplateId.DEFAULT.value)
    )
    conflicting_top_levels = sa.and_(non_empty_solution, non_empty_template)
    needs_normalization = sa.or_(
        unsupported_template,
        retired_or_default_solution,
        conflicting_top_levels,
    )

    with lock, sessionmaker.begin() as session:
        marker = session.get(
            SessionIndexMigrationRow, _TOP_LEVEL_NORMALIZATION_MIGRATION
        )
        if marker is not None and marker.version >= _TOP_LEVEL_NORMALIZATION_VERSION:
            return

        result = session.execute(
            sa.update(SessionRow)
            .where(needs_normalization)
            .values(
                solution_id=GENERAL_CHAT_SOLUTION_ID,
                biz_role_id=sa.case(
                    (
                        sa.or_(
                            SessionRow.biz_role_id.is_(None),
                            SessionRow.biz_role_id == "",
                        ),
                        "default",
                    ),
                    else_=SessionRow.biz_role_id,
                ),
                template_id=None,
            )
        )
        if marker is None:
            session.add(
                SessionIndexMigrationRow(
                    name=_TOP_LEVEL_NORMALIZATION_MIGRATION,
                    version=_TOP_LEVEL_NORMALIZATION_VERSION,
                    applied_at=datetime.now(UTC).isoformat(),
                )
            )
        else:
            marker.version = _TOP_LEVEL_NORMALIZATION_VERSION
            marker.applied_at = datetime.now(UTC).isoformat()

        logger.info(
            "session top-level migration v%d normalized %d rows without deletion",
            _TOP_LEVEL_NORMALIZATION_VERSION,
            result.rowcount or 0,
        )
