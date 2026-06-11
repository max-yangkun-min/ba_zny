"""Schema migration for software_factory_v2 tables."""

from __future__ import annotations

import sqlite3


def ensure_v2_schema(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS software_factory_v2_project (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id       TEXT NOT NULL,
            name          TEXT NOT NULL,
            description   TEXT NOT NULL DEFAULT '',
            dir_path      TEXT NOT NULL DEFAULT '',
            create_mode   TEXT NOT NULL DEFAULT 'blank',
            gitea_repo    TEXT NOT NULL DEFAULT '',
            status        TEXT NOT NULL DEFAULT 'pending',
            created_at    TEXT NOT NULL,
            updated_at    TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_sfv2_project_user_created "
        "ON software_factory_v2_project (user_id, created_at DESC)"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS software_factory_v2_session (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id    INTEGER NOT NULL REFERENCES software_factory_v2_project(id) ON DELETE CASCADE,
            session_id    TEXT NOT NULL,
            session_type  TEXT NOT NULL DEFAULT '',
            label         TEXT NOT NULL DEFAULT '',
            solution_id   TEXT NOT NULL DEFAULT '',
            biz_role_id   TEXT NOT NULL DEFAULT '',
            created_at    TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_sfv2_session_project "
        "ON software_factory_v2_session (project_id, created_at ASC)"
    )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_sfv2_session_sid "
        "ON software_factory_v2_session (session_id)"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS software_factory_v2_agent_config (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id    INTEGER NOT NULL REFERENCES software_factory_v2_project(id) ON DELETE CASCADE,
            agent_key     TEXT NOT NULL,
            alias         TEXT NOT NULL DEFAULT '',
            solution_id   TEXT NOT NULL DEFAULT '',
            biz_role_id   TEXT NOT NULL DEFAULT '',
            sort_order    INTEGER NOT NULL DEFAULT 0,
            created_at    TEXT NOT NULL,
            updated_at    TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_sfv2_agent_config_project_key "
        "ON software_factory_v2_agent_config (project_id, agent_key)"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS software_factory_v2_task (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id      INTEGER NOT NULL REFERENCES software_factory_v2_project(id) ON DELETE CASCADE,
            title           TEXT NOT NULL DEFAULT '',
            description     TEXT NOT NULL DEFAULT '',
            status          TEXT NOT NULL DEFAULT 'unassigned',
            assignee_type   TEXT NOT NULL DEFAULT 'user',
            assignee_name   TEXT NOT NULL DEFAULT '',
            agent_config_id INTEGER REFERENCES software_factory_v2_agent_config(id) ON DELETE SET NULL,
            session_id      TEXT DEFAULT NULL,
            solution_id     TEXT DEFAULT NULL,
            biz_role_id     TEXT DEFAULT NULL,
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_sfv2_task_project_status "
        "ON software_factory_v2_task (project_id, status, created_at ASC)"
    )
    columns = {row[1] for row in conn.execute("PRAGMA table_info(software_factory_v2_task)").fetchall()}
    if "description" not in columns:
        conn.execute("ALTER TABLE software_factory_v2_task ADD COLUMN description TEXT NOT NULL DEFAULT ''")
