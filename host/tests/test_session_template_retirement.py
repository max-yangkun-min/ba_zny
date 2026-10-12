"""Upgrade old session schemas without losing Solution identity or history."""

import json
import sqlite3

import pytest

from blade_agent.host import db
from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.solutions import BuiltinSolutionRef, HubSolutionRef

OLD_COLUMNS = {"template_id", "primary_skill_id", "bound_skill_id", "entry_type"}
PREVIOUS_REVISION = "5c8d1e4f7091"


def _old_database(tmp_path, *, versioned):
    index = SessionIndex(tmp_path)
    index.create(
        "hub",
        "Hub",
        solution_ref=HubSolutionRef(org="acme", name="review"),
        biz_role_id="reviewer",
    )
    index.create("snapshot", "Snapshot")
    index.create("legacy-solution", "Legacy")
    index.create("retired", "Retired")
    index.create("plain", "Plain")
    index.create("editor", "Editor")
    history = tmp_path / "retired" / "history.jsonl"
    history.parent.mkdir(parents=True)
    history.write_text('{"message":"preserved history"}\n')
    db.dispose_all()
    with sqlite3.connect(tmp_path / ".sessions.db") as conn:
        for column in OLD_COLUMNS:
            conn.execute(f"ALTER TABLE sessions ADD COLUMN {column} TEXT")
        conn.execute(
            "UPDATE sessions SET template_id='obsolete-template', primary_skill_id='old-skill', bound_skill_id='old-skill' WHERE id='retired'"
        )
        conn.execute(
            "UPDATE sessions SET solution_identity_json=NULL, solution_id=NULL WHERE id IN ('retired','plain','editor')"
        )
        conn.execute(
            "UPDATE sessions SET template_id='skill_editor', biz_role_id='author' WHERE id='editor'"
        )
        conn.execute(
            "UPDATE sessions SET solution_id='private-draft', solution_identity_json=NULL, biz_role_id='author', template_id='default' WHERE id='legacy-solution'"
        )
        conn.execute(
            "UPDATE sessions SET solution_identity_json=?, biz_role_id='editor' WHERE id='snapshot'",
            (json.dumps({"solution_id": "local-draft", "source_ref": None}),),
        )
        conn.execute(
            "INSERT INTO session_index_migrations VALUES ('normalize_legacy_session_top_level', 2, 'old')"
        )
        conn.execute(
            "INSERT INTO session_index_migrations VALUES ('migrate_session_solution_identity', 1, 'old')"
        )
        if versioned:
            conn.execute(
                "UPDATE alembic_version SET version_num=?", (PREVIOUS_REVISION,)
            )
        else:
            conn.execute("DROP TABLE alembic_version")
    return history


@pytest.mark.parametrize("versioned", [False, True], ids=["unversioned", "alembic"])
def test_upgrade_removes_old_columns_and_preserves_solution_data(tmp_path, versioned):
    history = _old_database(tmp_path, versioned=versioned)
    index = SessionIndex(tmp_path)
    for sid in ("retired", "plain"):
        info = index.get(sid)
        assert info.solution_ref == BuiltinSolutionRef(name="general_chat")
        assert info.biz_role_id == "default"
    assert index.get("editor").solution_ref == BuiltinSolutionRef(name="skill_editor")
    assert index.get("editor").biz_role_id == "author"
    assert index.get("hub").solution_ref == HubSolutionRef(org="acme", name="review")
    assert index.get("hub").biz_role_id == "reviewer"
    assert index.get("snapshot").solution_id == "local-draft"
    assert index.get("snapshot").solution_ref is None
    assert index.get("snapshot").biz_role_id == "editor"
    assert index.get("legacy-solution").solution_id == "private-draft"
    assert index.get("legacy-solution").biz_role_id == "author"
    assert history.read_text() == '{"message":"preserved history"}\n'
    with sqlite3.connect(tmp_path / ".sessions.db") as conn:
        assert not OLD_COLUMNS.intersection(
            row[1] for row in conn.execute("PRAGMA table_info(sessions)")
        )
        before = conn.execute("SELECT * FROM sessions ORDER BY id").fetchall()
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    db.dispose_all()
    SessionIndex(tmp_path)
    with sqlite3.connect(tmp_path / ".sessions.db") as conn:
        assert conn.execute("SELECT * FROM sessions ORDER BY id").fetchall() == before


def test_new_database_never_creates_retired_columns(tmp_path):
    index = SessionIndex(tmp_path)
    info = index.create("new", "New")
    assert info.solution_ref == BuiltinSolutionRef(name="general_chat")
    with sqlite3.connect(tmp_path / ".sessions.db") as conn:
        assert not OLD_COLUMNS.intersection(
            row[1] for row in conn.execute("PRAGMA table_info(sessions)")
        )


def test_failed_upgrade_rolls_back_identity_columns_and_marker(tmp_path, monkeypatch):
    import alembic.operations

    _old_database(tmp_path, versioned=True)
    drop = alembic.operations.Operations.drop_column
    calls = []

    def fail_after_one_drop(self, table_name, column_name, **kw):
        calls.append(column_name)
        if len(calls) == 2:
            raise RuntimeError("injected DDL failure")
        return drop(self, table_name, column_name, **kw)

    monkeypatch.setattr(
        alembic.operations.Operations, "drop_column", fail_after_one_drop
    )
    with pytest.raises(RuntimeError, match="injected DDL failure"):
        SessionIndex(tmp_path)
    with sqlite3.connect(tmp_path / ".sessions.db") as conn:
        assert OLD_COLUMNS <= {
            row[1] for row in conn.execute("PRAGMA table_info(sessions)")
        }
        assert conn.execute(
            "SELECT solution_identity_json FROM sessions WHERE id='retired'"
        ).fetchone() == (None,)
        assert conn.execute("SELECT version_num FROM alembic_version").fetchone() == (
            PREVIOUS_REVISION,
        )
