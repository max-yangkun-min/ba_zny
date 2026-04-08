from __future__ import annotations

import sqlite3
from dataclasses import replace
from pathlib import Path

import pytest

import blade_agent.host.engine as engine_module
from blade_agent.host import Engine, EngineConfig
from blade_agent.host.sessions import SessionIndex, TemplateId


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
    assert "template_id" in cols

    legacy = index.get("legacy-session")
    assert legacy is not None
    assert legacy.template_id == TemplateId.DEFAULT.value

    created = index.create(
        "new-session",
        "new intent",
        user_id="user-1",
        template_id=TemplateId.SKILL_EDITOR_CREATE_SCRATCH,
    )
    fetched = index.get("new-session")

    assert created.template_id == TemplateId.SKILL_EDITOR_CREATE_SCRATCH.value
    assert fetched is not None
    assert fetched.user_id == "user-1"
    assert fetched.template_id == TemplateId.SKILL_EDITOR_CREATE_SCRATCH.value


def test_session_index_list_filters_by_user_and_template_id_prefix(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create(
        "skill-1",
        "skill intent 1",
        user_id="user-1",
        template_id=TemplateId.SKILL_EDITOR_CREATE_SCRATCH,
    )
    index.create(
        "skill-2",
        "skill intent 2",
        user_id="user-1",
        template_id=TemplateId.SKILL_EDITOR_EXTRACT_HISTORY,
    )
    index.create(
        "chat-1",
        "chat intent",
        user_id="user-1",
        template_id=TemplateId.DEFAULT,
    )
    index.create(
        "skill-3",
        "other user skill",
        user_id="user-2",
        template_id=TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT,
    )

    sessions = index.list_all(user_id="user-1", template_id_prefix="skill_editor_")

    assert [session.id for session in sessions] == ["skill-2", "skill-1"]


def test_session_index_list_supports_pagination_and_count(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create("session-1", "intent 1", user_id="user-1", template_id=TemplateId.DEFAULT)
    index.create("session-2", "intent 2", user_id="user-1", template_id=TemplateId.DEFAULT)
    index.create("session-3", "intent 3", user_id="user-1", template_id=TemplateId.DEFAULT)
    index.create("session-4", "intent 4", user_id="user-2", template_id=TemplateId.DEFAULT)

    sessions = index.list(user_id="user-1", limit=2, offset=1)

    assert index.count(user_id="user-1") == 3
    assert [session.id for session in sessions] == ["session-2", "session-1"]


def test_engine_create_session_initializes_skill_data_for_skill_editor_template(
    tmp_path: Path,
):
    engine = _make_engine(tmp_path)

    session_id = engine.create_session(
        "skill editor",
        template_id=TemplateId.SKILL_EDITOR_CREATE_SCRATCH,
    )

    session = engine.get_session(session_id)
    skill_data = engine.get_session_sandbox(session_id) / "skill_data"

    assert session is not None
    assert session.template_id == TemplateId.SKILL_EDITOR_CREATE_SCRATCH.value
    assert (skill_data / "SKILL.md").is_file()
    assert (skill_data / ".skill_id").read_text(encoding="utf-8") == "skill_data"
    assert (skill_data / "tools.py").read_text(encoding="utf-8") == "__all__ = []\n"
    assert (skill_data / "resource").is_dir()
    assert (skill_data / "scripts").is_dir()


def test_session_index_backfills_legacy_entry_type_for_new_template_sessions(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create(
        "skill-1",
        "skill intent",
        user_id="user-1",
        template_id=TemplateId.SKILL_EDITOR_EXTRACT_HISTORY,
    )

    row = index._conn.execute(
        "SELECT template_id, entry_type FROM sessions WHERE id=?",
        ("skill-1",),
    ).fetchone()

    assert row == (
        TemplateId.SKILL_EDITOR_EXTRACT_HISTORY.value,
        "skill_editor:extract_from_history",
    )


def test_engine_create_session_rejects_unknown_template_id(tmp_path: Path):
    engine = _make_engine(tmp_path)

    with pytest.raises(ValueError, match="skill_editor_unknown"):
        engine.create_session("unknown skill editor", template_id="skill_editor_unknown")


def test_engine_create_session_rolls_back_when_template_init_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    engine = _make_engine(tmp_path)
    session_id = "skill-editor-fail"

    monkeypatch.setattr(engine_module, "short_session_id", lambda: session_id)

    def _raise_on_init(_session_dir: Path) -> None:
        raise RuntimeError("boom")

    template = replace(
        engine_module.TEMPLATES[TemplateId.SKILL_EDITOR_CREATE_SCRATCH],
        init_session=_raise_on_init,
    )
    monkeypatch.setitem(
        engine_module.TEMPLATES,
        TemplateId.SKILL_EDITOR_CREATE_SCRATCH,
        template,
    )

    with pytest.raises(RuntimeError, match="boom"):
        engine.create_session(
            "skill editor",
            template_id=TemplateId.SKILL_EDITOR_CREATE_SCRATCH,
        )

    assert engine.get_session(session_id) is None
    assert not (engine.get_session_sandbox(session_id)).exists()
