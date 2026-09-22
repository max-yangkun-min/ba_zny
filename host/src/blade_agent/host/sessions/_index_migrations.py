"""Startup migrations for the session index."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from collections.abc import Callable
from typing import Any

import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError

from ..container_paths import WORKSPACE_PARENT_PATH
from ..db_models import SessionIndexMigrationRow, SessionRow
from ..solutions import (
    SessionSolutionIdentity,
    session_solution_identity_to_json,
)
from ..solutions.constants import GENERAL_CHAT_SOLUTION_ID
from .templates import TemplateId

logger = logging.getLogger(__name__)

_TOP_LEVEL_NORMALIZATION_MIGRATION = "normalize_legacy_session_top_level"
_TOP_LEVEL_NORMALIZATION_VERSION = 1
_RETIRED_SOLUTION_IDS = ("software_factory", "vibe-coding-v2")
_SOLUTION_IDENTITY_MIGRATION = "migrate_session_solution_identity"
_SOLUTION_IDENTITY_MIGRATION_VERSION = 1


def _sqlite_schema_objects(conn: sa.Connection) -> dict[str, str]:
    return {
        str(row[0]): str(row[1])
        for row in conn.exec_driver_sql(
            "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')"
        )
    }


def _ensure_sqlite_chat_groups(
    conn: sa.Connection, columns: set[str]
) -> tuple[set[str], bool]:
    """把旧 SQLite 库的 ``chat_projects``/``chat_project_id`` 改成分组命名。

    分组和分组指令是用户数据，这里只改名或搬行，不重建、不丢弃：

    - 只有旧表时整表改名；``create_all`` 已经先建出新空表时把旧表的行搬过来再删旧表。
    - 旧列只在没有新列时改名（SQLite 3.25+ 支持 ``RENAME COLUMN``）。
    - 旧表名的只读视图不再保留：它保护不到旧镜像（列名已经变了，旧查询照样报错），
      所以这里幂等清掉，不再新建。
    """
    objects = _sqlite_schema_objects(conn)
    if objects.get("chat_projects") == "table":
        if "chat_groups" in objects:
            conn.exec_driver_sql(
                "INSERT OR IGNORE INTO chat_groups "
                "(id, user_id, name, instructions, created_at, updated_at) "
                "SELECT id, user_id, name, instructions, created_at, updated_at "
                "FROM chat_projects"
            )
            conn.exec_driver_sql("DROP TABLE chat_projects")
        else:
            conn.exec_driver_sql("ALTER TABLE chat_projects RENAME TO chat_groups")
    elif objects.get("chat_projects") == "view":
        conn.exec_driver_sql("DROP VIEW IF EXISTS chat_projects")
    conn.exec_driver_sql(
        "CREATE TABLE IF NOT EXISTS chat_groups ("
        "id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, "
        "instructions TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )
    conn.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS idx_chat_groups_user_updated "
        "ON chat_groups (user_id, updated_at)"
    )
    conn.exec_driver_sql("DROP INDEX IF EXISTS idx_chat_projects_user_updated")
    if "chat_group_id" not in columns and "chat_project_id" in columns:
        conn.exec_driver_sql(
            "ALTER TABLE sessions RENAME COLUMN chat_project_id TO chat_group_id"
        )
        columns = (columns - {"chat_project_id"}) | {"chat_group_id"}
    return columns, objects.get("chat_projects") == "table"


def ensure_sqlite_legacy_columns(conn: sa.Connection) -> None:
    """Add columns missing from old SQLite databases without deleting data."""
    columns = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(sessions)")}
    columns, migrated_legacy_groups = _ensure_sqlite_chat_groups(conn, columns)
    needs_workspace_path_backfill = "workspace_path" not in columns
    for name, declaration in (
        ("user_id", "TEXT"),
        ("solution_id", "TEXT"),
        ("solution_identity_json", "TEXT"),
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
        ("plugin_selection", "TEXT"),
        ("compaction_ratio", "REAL"),
        ("workspace_id", "TEXT"),
        ("workspace_path", "TEXT"),
        ("disable_tools_json", "TEXT NOT NULL DEFAULT '[]'"),
        ("feedback_eligible_entry_id", "TEXT"),
        ("ba_version", "TEXT"),
        ("sandbox_version", "TEXT"),
        ("chat_group_id", "TEXT"),
        ("initiator", "TEXT"),
    ):
        if name not in columns:
            conn.exec_driver_sql(
                f"ALTER TABLE sessions ADD COLUMN {name} {declaration}"
            )
    if "initiator" not in columns and sa.inspect(conn).has_table("llm_call_metrics"):
        conn.exec_driver_sql("""
            UPDATE sessions SET initiator = COALESCE((
                SELECT source FROM llm_call_metrics
                WHERE session_id = sessions.id AND loop_name = 'root'
                  AND source IN ('ui', 'sdk')
                ORDER BY finished_at, id LIMIT 1
            ), 'unknown') WHERE initiator IS NULL
        """)
    elif "initiator" not in columns:
        conn.exec_driver_sql("UPDATE sessions SET initiator = 'unknown' WHERE initiator IS NULL")
    # 索引必须在补列之后建：老库的 sessions 表可能连 chat_project_id 都没有。
    conn.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS idx_sessions_chat_group ON sessions (chat_group_id)"
    )
    conn.exec_driver_sql("DROP INDEX IF EXISTS idx_sessions_chat_project")

    # Infer existing groups only when adding the column, after session sources
    # have been recovered. Later membership changes must not reclassify groups.
    group_columns = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(chat_groups)")}
    if "initiator" not in group_columns:
        conn.exec_driver_sql("ALTER TABLE chat_groups ADD COLUMN initiator TEXT")
    # create_all may have already created the destination with the new column
    # before legacy chat_projects rows were copied into it.
    if "initiator" not in group_columns or migrated_legacy_groups:
        conn.exec_driver_sql("""
        UPDATE chat_groups SET initiator = 'sdk'
        WHERE initiator IS NULL
          AND EXISTS (
              SELECT 1 FROM sessions WHERE chat_group_id = chat_groups.id
          )
          AND NOT EXISTS (
              SELECT 1 FROM sessions WHERE chat_group_id = chat_groups.id
                AND (initiator IS NULL OR initiator <> 'sdk')
          )
        """)

    if needs_workspace_path_backfill:
        conn.exec_driver_sql(
            "UPDATE sessions SET workspace_path = ? || id "
            "WHERE user_id IS NOT NULL AND TRIM(user_id) != ''",
            (f"{WORKSPACE_PARENT_PATH}/",),
        )


def migrate_session_solution_identities(
    *,
    lock: Any,
    sessionmaker: Any,
    resolver: Callable[[str, str | None], SessionSolutionIdentity | None],
) -> None:
    """Resolve legacy string identities once and persist atomic identities.

    ``None`` means the row had no legacy Solution association (for example, a
    retained SessionTemplate). A non-empty legacy ID must never be discarded.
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
    needs_normalization = sa.or_(
        unsupported_template,
        retired_or_default_solution,
        conflicting_top_levels,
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
                solution_id=GENERAL_CHAT_SOLUTION_ID,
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
