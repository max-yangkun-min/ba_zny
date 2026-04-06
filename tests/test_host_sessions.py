from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

import blade_agent.host.engine as engine_module
from blade_agent.host import Engine, EngineConfig
from blade_agent.host.sessions import SessionIndex


def _make_engine(tmp_path: Path) -> Engine:
    skills_path = tmp_path / "skills"
    skills_path.mkdir()
    workspace = tmp_path / "workspace"
    return Engine(
        skills_path=skills_path,
        workspace_path=workspace,
        config=EngineConfig(
            model="test-model",
            api_key="test-key",
            base_url="http://example.com",
        ),
    )


def test_session_index_migrates_entry_type_column(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    db_path = workspace / ".sessions.db"

    conn = sqlite3.connect(str(db_path))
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
            "2026-04-05T00:00:00+00:00",
            "2026-04-05T00:00:00+00:00",
            None,
        ),
    )
    conn.commit()
    conn.close()

    index = SessionIndex(workspace)
    cols = {
        row[1]
        for row in index._conn.execute("PRAGMA table_info(sessions)").fetchall()
    }

    assert "user_id" in cols
    assert "entry_type" in cols

    legacy = index.get("legacy-session")
    assert legacy is not None
    assert legacy.entry_type is None

    created = index.create(
        "new-session",
        "new intent",
        user_id="user-1",
        entry_type="skill_editor:create_from_scratch",
    )
    fetched = index.get("new-session")

    assert created.entry_type == "skill_editor:create_from_scratch"
    assert fetched is not None
    assert fetched.user_id == "user-1"
    assert fetched.entry_type == "skill_editor:create_from_scratch"


def test_session_index_list_filters_by_user_and_entry_type_prefix(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create(
        "skill-1",
        "skill intent 1",
        user_id="user-1",
        entry_type="skill_editor:create_from_scratch",
    )
    index.create(
        "skill-2",
        "skill intent 2",
        user_id="user-1",
        entry_type="skill_editor:extract_from_history",
    )
    index.create(
        "chat-1",
        "chat intent",
        user_id="user-1",
        entry_type="chat:default",
    )
    index.create(
        "skill-3",
        "other user skill",
        user_id="user-2",
        entry_type="skill_editor:import_document",
    )

    sessions = index.list_all(user_id="user-1", entry_type_prefix="skill_editor:")

    assert [session.id for session in sessions] == ["skill-2", "skill-1"]


def test_session_index_list_supports_pagination_and_count(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create("session-1", "intent 1", user_id="user-1", entry_type="chat:default")
    index.create("session-2", "intent 2", user_id="user-1", entry_type="chat:default")
    index.create("session-3", "intent 3", user_id="user-1", entry_type="chat:default")
    index.create("session-4", "intent 4", user_id="user-2", entry_type="chat:default")

    sessions = index.list(user_id="user-1", limit=2, offset=1)

    assert index.count(user_id="user-1") == 3
    assert [session.id for session in sessions] == ["session-2", "session-1"]


def test_engine_create_session_initializes_skill_data_for_skill_editor_entry_type(
    tmp_path: Path,
):
    engine = _make_engine(tmp_path)

    session_id = engine.create_session(
        "skill editor",
        entry_type="skill_editor:create_from_scratch",
    )

    session = engine.get_session(session_id)
    skill_data = engine.get_session_sandbox(session_id) / "skill_data"

    assert session is not None
    assert session.entry_type == "skill_editor:create_from_scratch"
    assert (skill_data / "SKILL.md").is_file()
    assert (skill_data / ".skill_id").read_text(encoding="utf-8") == "skill_data"
    assert (skill_data / "tools.py").read_text(encoding="utf-8") == "__all__ = []\n"
    assert (skill_data / "resource" / "agent").is_dir()
    assert (skill_data / "resource" / "datasource").is_dir()
    assert (skill_data / "resource" / "knowledge").is_dir()
    assert (skill_data / "resource" / "tool").is_dir()
    assert (skill_data / "scripts").is_dir()


def test_engine_create_session_ignores_unknown_skill_editor_entry_type(tmp_path: Path):
    engine = _make_engine(tmp_path)

    session_id = engine.create_session(
        "unknown skill editor",
        entry_type="skill_editor:unknown",
    )

    session = engine.get_session(session_id)

    assert session is not None
    assert session.entry_type == "skill_editor:unknown"
    assert not (engine.get_session_sandbox(session_id) / "skill_data").exists()


def test_engine_create_session_rolls_back_when_skill_editor_init_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    engine = _make_engine(tmp_path)
    session_id = "skill-editor-fail"

    monkeypatch.setattr(engine_module, "short_session_id", lambda: session_id)

    def _raise_on_init(_session_id: str) -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr(engine, "_initialize_skill_editor_session", _raise_on_init)

    with pytest.raises(RuntimeError, match="boom"):
        engine.create_session(
            "skill editor",
            entry_type="skill_editor:create_from_scratch",
        )

    assert engine.get_session(session_id) is None
    assert not (engine.get_session_sandbox(session_id)).exists()
