from __future__ import annotations

import sqlite3
from pathlib import Path

from blade_agent.host.agent_board import AgentBoardStore


def test_agent_board_schema_does_not_rename_legacy_tables(tmp_path: Path) -> None:
    """旧表 software_factory_v2_* 保持不动，新表 agent_board_* 独立创建。"""
    db_path = tmp_path / "sessions.db"
    legacy_prefix = "software_" + "factory_v2"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            f"""
            CREATE TABLE {legacy_prefix}_project (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id       TEXT NOT NULL,
                name          TEXT NOT NULL,
                description   TEXT NOT NULL DEFAULT '',
                dir_path      TEXT NOT NULL DEFAULT '',
                create_mode   TEXT NOT NULL DEFAULT 'blank',
                source_repo   TEXT NOT NULL DEFAULT '',
                status        TEXT NOT NULL DEFAULT 'pending',
                created_at    TEXT NOT NULL,
                updated_at    TEXT NOT NULL
            )
            """
        )
        conn.execute(
            f"""
            INSERT INTO {legacy_prefix}_project
                (user_id, name, description, dir_path, create_mode, source_repo, status, created_at, updated_at)
            VALUES ('u1', 'Legacy board', '', '', 'blank', '', 'pending', '2026-01-01', '2026-01-01')
            """
        )
        conn.commit()
    finally:
        conn.close()

    AgentBoardStore(db_path)

    conn = sqlite3.connect(db_path)
    try:
        table_names = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        }
    finally:
        conn.close()
    assert "agent_board_project" in table_names
    assert f"{legacy_prefix}_project" in table_names
