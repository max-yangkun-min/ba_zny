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
