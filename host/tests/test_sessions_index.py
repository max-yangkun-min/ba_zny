from __future__ import annotations

import sqlite3
from pathlib import Path

from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.sessions.chat_groups import ChatGroupStore


def test_create_and_read_is_persistent(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)

    temporary = index.create("temp-session", "temporary")
    persistent = index.create("persistent-session", "persistent", is_persistent=True)

    assert temporary.is_persistent is False
    assert persistent.is_persistent is True
    assert index.get("temp-session").is_persistent is False  # type: ignore[union-attr]
    assert index.get("persistent-session").is_persistent is True  # type: ignore[union-attr]
    assert [session.is_persistent for session in index.list()] == [True, False]


def test_update_chat_group_id_round_trip(tmp_path: Path) -> None:
    index = SessionIndex(tmp_path)
    index.create("session", "chat", user_id="user")

    group = ChatGroupStore(tmp_path).create("user", "group")
    moved = index.update_chat_group_id("session", group.id)
    assert moved is not None and moved.chat_group_id == group.id
    removed = index.update_chat_group_id("session", None)
    assert removed is not None and removed.chat_group_id is None
    assert index.update_chat_group_id("missing", group.id) is None


def test_existing_table_is_altered_with_is_persistent(tmp_path: Path) -> None:
    conn = sqlite3.connect(tmp_path / ".sessions.db")
    conn.execute(
        """
        CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            intent TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'created',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            plan_summary TEXT
        )
        """
    )
    conn.execute(
        """
        INSERT INTO sessions (id, intent, status, created_at, updated_at, plan_summary)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            "legacy-session",
            "legacy intent",
            "created",
            "2026-05-27T00:00:00+00:00",
            "2026-05-27T00:00:00+00:00",
            None,
        ),
    )
    conn.commit()
    conn.close()

    index = SessionIndex(tmp_path)
    raw = sqlite3.connect(tmp_path / ".sessions.db")
    columns = {row[1] for row in raw.execute("PRAGMA table_info(sessions)").fetchall()}
    raw.close()

    assert "is_persistent" in columns
    legacy = index.get("legacy-session")
    assert legacy is not None
    assert legacy.is_persistent is False
