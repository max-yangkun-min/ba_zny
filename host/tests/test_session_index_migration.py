from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.solutions import CorruptedSessionError


def test_add_solution_id_migration_is_idempotent(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    index._migrate_add_solution_id()
    index._migrate_add_solution_id()

    columns = {
        row[1]
        for row in index._conn.execute("PRAGMA table_info(sessions)").fetchall()
    }

    assert "solution_id" in columns


def test_create_table_contains_solution_id(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)

    columns = {
        row[1]
        for row in index._conn.execute("PRAGMA table_info(sessions)").fetchall()
    }

    assert {"solution_id", "template_id"} <= columns


def test_create_writes_solution_id_and_rejects_mutual_ids(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)

    info = index.create("sess-1", "intent", solution_id="default")

    assert info.solution_id == "default"
    assert info.template_id is None
    with pytest.raises(ValueError, match="mutually exclusive"):
        index.create(
            "sess-2",
            "intent",
            solution_id="default",
            template_id="vibe_coding",
        )


def test_row_with_both_ids_is_corrupted(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    now = "2026-05-06T00:00:00+00:00"
    index._conn.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id, template_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("bad", "intent", "created", now, now, "default", "vibe_coding"),
    )
    index._conn.commit()

    with pytest.raises(CorruptedSessionError):
        index.get("bad")


def test_existing_table_is_altered_with_solution_id(tmp_path: Path) -> None:
    conn = sqlite3.connect(tmp_path / ".sessions.db")
    conn.execute(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            intent TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'created',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """
    )
    conn.commit()
    conn.close()

    index = SessionIndex(tmp_path)
    columns = {
        row[1]
        for row in index._conn.execute("PRAGMA table_info(sessions)").fetchall()
    }

    assert "solution_id" in columns
