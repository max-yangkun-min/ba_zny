"""Schema migration for agent board tables."""

from __future__ import annotations

import sqlite3

PROJECT_TABLE = "agent_board_project"
SESSION_TABLE = "agent_board_session"
AGENT_CONFIG_TABLE = "agent_board_agent_config"
TASK_TABLE = "agent_board_task"
TASK_EVENT_TABLE = "agent_board_task_event"


def _table_exists(conn: sqlite3.Connection, table_name: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (table_name,),
        ).fetchone()
        is not None
    )


def ensure_agent_board_schema(conn: sqlite3.Connection) -> None:
    conn.execute(
        f"""
        CREATE TABLE IF NOT EXISTS {PROJECT_TABLE} (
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
        f"CREATE INDEX IF NOT EXISTS idx_agent_board_project_user_created "
        f"ON {PROJECT_TABLE} (user_id, created_at DESC)"
    )
    conn.execute(
        f"""
        CREATE TABLE IF NOT EXISTS {SESSION_TABLE} (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id    INTEGER NOT NULL REFERENCES {PROJECT_TABLE}(id) ON DELETE CASCADE,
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
        f"CREATE INDEX IF NOT EXISTS idx_agent_board_session_project "
        f"ON {SESSION_TABLE} (project_id, created_at ASC)"
    )
    conn.execute(
        f"CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_board_session_sid "
        f"ON {SESSION_TABLE} (session_id)"
    )
    conn.execute(
        f"""
        CREATE TABLE IF NOT EXISTS {AGENT_CONFIG_TABLE} (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id    INTEGER NOT NULL REFERENCES {PROJECT_TABLE}(id) ON DELETE CASCADE,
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
        f"CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_board_agent_config_project_key "
        f"ON {AGENT_CONFIG_TABLE} (project_id, agent_key)"
    )
    conn.execute(
        f"""
        CREATE TABLE IF NOT EXISTS {TASK_TABLE} (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id      INTEGER NOT NULL REFERENCES {PROJECT_TABLE}(id) ON DELETE CASCADE,
            title           TEXT NOT NULL DEFAULT '',
            description     TEXT NOT NULL DEFAULT '',
            status          TEXT NOT NULL DEFAULT 'unassigned',
            assignee_type   TEXT NOT NULL DEFAULT 'user',
            assignee_name   TEXT NOT NULL DEFAULT '',
            agent_config_id INTEGER REFERENCES {AGENT_CONFIG_TABLE}(id) ON DELETE SET NULL,
            session_id      TEXT DEFAULT NULL,
            solution_id     TEXT DEFAULT NULL,
            biz_role_id     TEXT DEFAULT NULL,
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        )
        """
    )
    conn.execute(
        f"CREATE INDEX IF NOT EXISTS idx_agent_board_task_project_status "
        f"ON {TASK_TABLE} (project_id, status, created_at ASC)"
    )
    conn.execute(
        f"""
        CREATE TABLE IF NOT EXISTS {TASK_EVENT_TABLE} (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id    INTEGER NOT NULL REFERENCES {PROJECT_TABLE}(id) ON DELETE CASCADE,
            task_id       INTEGER NOT NULL REFERENCES {TASK_TABLE}(id) ON DELETE CASCADE,
            session_id    TEXT NOT NULL DEFAULT '',
            source_id     TEXT NOT NULL DEFAULT '',
            kind          TEXT NOT NULL DEFAULT '',
            description   TEXT NOT NULL DEFAULT '',
            err_msg       TEXT NOT NULL DEFAULT '',
            actor        TEXT NOT NULL DEFAULT 'agent',
            payload_json  TEXT NOT NULL DEFAULT '',
            created_at    TEXT NOT NULL
        )
        """
    )
    conn.execute(
        f"CREATE INDEX IF NOT EXISTS idx_agent_board_task_event_task_created "
        f"ON {TASK_EVENT_TABLE} (project_id, task_id, created_at ASC)"
    )
    conn.execute(
        f"CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_board_task_event_source "
        f"ON {TASK_EVENT_TABLE} (task_id, session_id, source_id)"
    )
    task_event_columns = {
        row[1]
        for row in conn.execute(
            f"PRAGMA table_info({TASK_EVENT_TABLE})"
        ).fetchall()
    }
    if "actor" not in task_event_columns:
        conn.execute(
            f"ALTER TABLE {TASK_EVENT_TABLE} ADD COLUMN actor TEXT NOT NULL DEFAULT 'agent'"
        )
    conn.execute(
        f"UPDATE {TASK_EVENT_TABLE} SET actor = 'user' WHERE kind = 'user_comment'"
    )
    task_columns = {
        row[1]
        for row in conn.execute(
            f"PRAGMA table_info({TASK_TABLE})"
        ).fetchall()
    }
    if "description" not in task_columns:
        conn.execute(
            f"ALTER TABLE {TASK_TABLE} ADD COLUMN description TEXT NOT NULL DEFAULT ''"
        )
    if "origin_session_id" not in task_columns:
        conn.execute(
            f"ALTER TABLE {TASK_TABLE} ADD COLUMN origin_session_id TEXT DEFAULT NULL"
        )

    project_columns = {
        row[1]
        for row in conn.execute(
            f"PRAGMA table_info({PROJECT_TABLE})"
        ).fetchall()
    }
    if "gitea_host" not in project_columns:
        conn.execute(
            f"ALTER TABLE {PROJECT_TABLE} ADD COLUMN gitea_host TEXT NOT NULL DEFAULT ''"
        )
    if "gitea_pat" not in project_columns:
        conn.execute(
            f"ALTER TABLE {PROJECT_TABLE} ADD COLUMN gitea_pat TEXT NOT NULL DEFAULT ''"
        )
