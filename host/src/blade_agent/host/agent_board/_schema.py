"""Local SQLite schema repairs for Agent Board development databases."""

from __future__ import annotations

from pathlib import Path

from .. import db


def ensure_sqlite_legacy_columns(db_path: Path) -> None:
    engine = db.get_engine(db_path)
    with engine.begin() as conn:
        task_event_columns = {
            row[1]
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(agent_board_task_event)"
            )
        }
        if "actor" not in task_event_columns:
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_task_event "
                "ADD COLUMN actor TEXT NOT NULL DEFAULT 'agent'"
            )
        conn.exec_driver_sql(
            "UPDATE agent_board_task_event "
            "SET actor='user' WHERE kind='user_comment'"
        )

        task_columns = {
            row[1]
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(agent_board_task)"
            )
        }
        additions = (
            ("description", "TEXT NOT NULL DEFAULT ''"),
            ("origin_session_id", "TEXT DEFAULT NULL"),
            ("execution_json", "TEXT NOT NULL DEFAULT '{}'"),
            ("active_run_id", "INTEGER DEFAULT NULL"),
            ("assignee_user_id", "TEXT DEFAULT NULL"),
        )
        for name, definition in additions:
            if name not in task_columns:
                conn.exec_driver_sql(
                    f"ALTER TABLE agent_board_task "
                    f"ADD COLUMN {name} {definition}"
                )
        if "run_id" not in task_event_columns:
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_task_event "
                "ADD COLUMN run_id INTEGER DEFAULT NULL"
            )

        project_columns = {
            row[1]
            for row in conn.exec_driver_sql(
                "PRAGMA table_info(agent_board_project)"
            )
        }
        if (
            "workspace_path" not in project_columns
            and "dir_path" in project_columns
        ):
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_project "
                "RENAME COLUMN dir_path TO workspace_path"
            )
            project_columns.remove("dir_path")
            project_columns.add("workspace_path")
        if "is_favorite" not in project_columns:
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_project "
                "ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0"
            )
        if "workspace_key" not in project_columns:
            conn.exec_driver_sql(
                "ALTER TABLE agent_board_project "
                "ADD COLUMN workspace_key TEXT NOT NULL DEFAULT ''"
            )
