from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.solutions import CorruptedSessionError


def test_add_solution_id_migration_is_idempotent(tmp_path: Path) -> None:
    # 补列逻辑现在挂在构造期（_ensure_sqlite_legacy_columns），"幂等"改成
    # 验证反复打开同一个库不报错、solution_id 列始终都在。
    SessionIndex(tmp_path)
    SessionIndex(tmp_path)

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    columns = {row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()}
    raw.close()

    assert "solution_id" in columns


def test_create_table_contains_solution_id(tmp_path: Path) -> None:
    SessionIndex(tmp_path)

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    columns = {row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()}
    raw.close()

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
            template_id="ship_attack",
        )


def test_row_with_both_ids_is_corrupted(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    now = "2026-05-06T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id, template_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("bad", "intent", "created", now, now, "default", "ship_attack"),
    )
    raw.commit()
    raw.close()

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

    SessionIndex(tmp_path)
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    columns = {row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()}
    raw.close()

    assert "solution_id" in columns


def test_startup_removes_sessions_for_retired_solutions(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    index.create("old-vibe", "intent", solution_id="vibe-coding-v2")
    index.create("old-factory", "intent", solution_id="software_factory")
    index.create("active", "intent", solution_id="app-dev")

    reopened = SessionIndex(tmp_path)

    assert reopened.get("old-vibe") is None
    assert reopened.get("old-factory") is None
    assert reopened.get("active") is not None
