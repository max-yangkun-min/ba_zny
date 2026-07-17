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

    assert info.solution_id == "general_chat"
    assert info.biz_role_id == "default"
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


@pytest.mark.parametrize(
    ("solution_id", "template_id"),
    [(None, None), ("default", None), (None, "default"), (None, "vibe_coding")],
)
def test_startup_migrates_plain_chat_rows_to_general_chat(
    tmp_path: Path,
    solution_id: str | None,
    template_id: str | None,
) -> None:
    SessionIndex(tmp_path)
    now = "2026-07-15T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id, template_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("legacy", "intent", "created", now, now, solution_id, template_id),
    )
    # 模拟升级前数据库：表结构已经存在，但一次性迁移尚未执行。
    raw.execute("DELETE FROM session_index_migrations")
    raw.commit()
    raw.close()

    index = SessionIndex(tmp_path)
    info = index.get("legacy")
    assert info is not None
    assert info.solution_id == "general_chat"
    assert info.biz_role_id == "default"
    assert info.template_id is None

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    row = raw.execute(
        "SELECT solution_id, biz_role_id, template_id FROM sessions WHERE id='legacy'"
    ).fetchone()
    raw.close()
    assert row == ("general_chat", "default", None)

    SessionIndex(tmp_path)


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


def test_startup_preserves_and_normalizes_retired_solutions(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    index.create(
        "old-vibe",
        "intent",
        solution_id="vibe-coding-v2",
        biz_role_id="frontend",
    )
    index.create("old-factory", "intent", solution_id="software_factory")
    index.create("active", "intent", solution_id="app-dev")

    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute("DELETE FROM session_index_migrations")
    raw.commit()
    raw.close()

    reopened = SessionIndex(tmp_path)

    old_vibe = reopened.get("old-vibe")
    old_factory = reopened.get("old-factory")
    active = reopened.get("active")
    assert old_vibe is not None
    assert old_vibe.solution_id == "general_chat"
    assert old_vibe.biz_role_id == "default"
    assert old_factory is not None
    assert old_factory.solution_id == "general_chat"
    assert active is not None
    assert active.solution_id == "app-dev"


def test_startup_preserves_real_solution_with_default_compatibility_template(
    tmp_path: Path,
) -> None:
    SessionIndex(tmp_path)
    now = "2026-07-15T00:00:00+00:00"
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    raw.execute(
        "INSERT INTO sessions "
        "(id, intent, status, created_at, updated_at, solution_id, biz_role_id, template_id) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (
            "legacy-solution",
            "intent",
            "created",
            now,
            now,
            "app-dev",
            "default",
            "default",
        ),
    )
    raw.execute("DELETE FROM session_index_migrations")
    raw.commit()
    raw.close()

    info = SessionIndex(tmp_path).get("legacy-solution")

    assert info is not None
    assert info.solution_id == "app-dev"
    assert info.biz_role_id == "default"
    assert info.template_id is None
