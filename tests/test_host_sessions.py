from __future__ import annotations

import json
import sqlite3
from dataclasses import replace
from pathlib import Path

import pytest

import blade_agent.host.engine as engine_module
from blade_agent.host import Engine, EngineConfig
from blade_agent.host.sessions import SessionIndex, TemplateId
from blade_agent.host.sessions.templates import coerce_template_id, template_prefix_from_legacy


def _write_skill_doc(skills_dir: Path, dir_name: str, title: str, description: str) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {title}\ndescription: {description}\n---\nbody\n",
        encoding="utf-8",
    )


def _make_engine(tmp_path: Path) -> Engine:
    skills_path = tmp_path / "skills"
    skills_path.mkdir()
    workspace = tmp_path / "workspace"
    return Engine(
        skill_source_paths=[skills_path],
        workspace_path=workspace,
        config=EngineConfig(
            model="test-model",
            api_key="test-key",
            base_url="http://example.com",
        ),
        download_cache_path=skills_path,
    )


def test_engine_create_session_syncs_registered_skill_sources_and_manifest(tmp_path: Path) -> None:
    source_a = tmp_path / "skills-a"
    source_b = tmp_path / "skills-b"
    source_a.mkdir()
    source_b.mkdir()
    _write_skill_doc(source_a, "finance____close-books", "finance/close-books", "关账流程")
    _write_skill_doc(source_b, "legal____review", "legal/review", "法务审阅")
    (source_b / "ignored").mkdir(parents=True, exist_ok=True)
    (source_b / "ignored" / "README.md").write_text("no frontmatter", encoding="utf-8")

    engine = Engine(
        skill_source_paths=[source_a, source_b],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(
            model="test-model",
            api_key="test-key",
            base_url="http://example.com",
        ),
        download_cache_path=source_a,
    )

    session_id = engine.create_session("demo")
    skill_root = engine.session_manager.skill_root(session_id)

    assert (skill_root / "finance____close-books" / "SKILL.md").is_file()
    assert (skill_root / "legal____review" / "SKILL.md").is_file()
    assert not (skill_root / "ignored").exists()

    manifest = json.loads((skill_root / ".sources.json").read_text(encoding="utf-8"))
    assert manifest["version"] == 1
    assert manifest["synced_from_sources"] == [
        "finance____close-books",
        "legal____review",
    ]
    assert manifest["last_sync"].endswith("Z")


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

    assert created.template_id == TemplateId.SKILL_EDITOR.value
    assert fetched is not None
    assert fetched.user_id == "user-1"
    assert fetched.template_id == TemplateId.SKILL_EDITOR.value


def test_session_index_list_filters_by_user_and_template_id_prefix(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create(
        "skill-1",
        "skill intent 1",
        user_id="user-1",
        template_id=TemplateId.SKILL_EDITOR,
    )
    index.create(
        "chat-1",
        "chat intent",
        user_id="user-1",
        template_id=TemplateId.DEFAULT,
    )
    now = "2099-04-08T00:00:00+00:00"
    index._conn.execute(
        """
        INSERT INTO sessions (id, intent, status, created_at, updated_at, user_id, template_id, entry_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            "skill-2",
            "legacy skill intent",
            "created",
            now,
            now,
            "user-1",
            TemplateId.SKILL_EDITOR_EXTRACT_HISTORY.value,
            "skill_editor:extract_from_history",
        ),
    )
    index._conn.execute(
        """
        INSERT INTO sessions (id, intent, status, created_at, updated_at, user_id, template_id, entry_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            "skill-3",
            "other user skill",
            "created",
            now,
            now,
            "user-2",
            TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT.value,
            "skill_editor:import_document",
        ),
    )
    index._conn.commit()

    sessions = index.list_all(user_id="user-1", template_id_prefix="skill_editor")

    assert [session.id for session in sessions] == ["skill-2", "skill-1"]
    assert [session.template_id for session in sessions] == [
        TemplateId.SKILL_EDITOR.value,
        TemplateId.SKILL_EDITOR.value,
    ]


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


def test_session_index_persists_shared_flag(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    created = index.create("session-1", "intent 1", user_id="user-1", template_id=TemplateId.DEFAULT)
    assert created.shared is False

    stored = index.get("session-1")
    assert stored is not None
    assert stored.shared is False

    index.update_shared("session-1", True)
    shared = index.get("session-1")
    assert shared is not None
    assert shared.shared is True

    row = index._conn.execute("SELECT shared FROM sessions WHERE id=?", ("session-1",)).fetchone()
    assert row == (1,)

    index.update_shared("session-1", False)
    unshared = index.get("session-1")
    assert unshared is not None
    assert unshared.shared is False


def test_engine_create_session_initializes_skill_data_for_skill_editor_template(
    tmp_path: Path,
):
    engine = _make_engine(tmp_path)

    session_id = engine.create_session(
        "skill editor",
        template_id=TemplateId.SKILL_EDITOR,
    )

    session = engine.get_session(session_id)
    skill_data = engine.get_session_sandbox(session_id) / "skill_data"
    guide_dir = engine.get_session_sandbox(session_id) / ".agent" / "skills" / "builtin__skill_editor_guide"
    guide_content = (guide_dir / "SKILL.md").read_text(encoding="utf-8")

    assert session is not None
    assert session.template_id == TemplateId.SKILL_EDITOR.value
    assert (skill_data / "SKILL.md").is_file()
    assert (
        skill_data / "SKILL.md"
    ).read_text(encoding="utf-8").startswith('---\nname: skill_data\ndescription: "待完善"\n---\n')
    assert (skill_data / ".skill_id").read_text(encoding="utf-8") == "skill_data"
    assert (skill_data / "tools.py").read_text(encoding="utf-8") == "__all__ = []\n"
    assert (skill_data / "resource").is_dir()
    assert (skill_data / "scripts").is_dir()
    assert (guide_dir / "SKILL.md").is_file()
    assert "## SKILL.md 模板示例" in guide_content
    assert "## 工具说明" in guide_content


def test_session_index_does_not_persist_legacy_entry_type_for_unified_template_sessions(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create(
        "skill-1",
        "skill intent",
        user_id="user-1",
        template_id=TemplateId.SKILL_EDITOR,
    )

    row = index._conn.execute(
        "SELECT template_id, entry_type FROM sessions WHERE id=?",
        ("skill-1",),
    ).fetchone()

    assert row == (
        TemplateId.SKILL_EDITOR.value,
        None,
    )


def test_session_index_backfills_legacy_entry_type_from_deprecated_template_ids(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    now = "2099-04-08T00:00:00+00:00"
    index._conn.execute(
        """
        INSERT INTO sessions (id, intent, status, created_at, updated_at, user_id, template_id, entry_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            "skill-legacy",
            "legacy skill intent",
            "created",
            now,
            now,
            "user-1",
            TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT.value,
            None,
        ),
    )
    index._conn.commit()

    index._backfill_entry_type_from_template_id()

    row = index._conn.execute(
        "SELECT template_id, entry_type FROM sessions WHERE id=?",
        ("skill-legacy",),
    ).fetchone()

    assert row == (
        TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT.value,
        "skill_editor:import_document",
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
        engine_module.TEMPLATES[TemplateId.SKILL_EDITOR],
        init_session=_raise_on_init,
    )
    monkeypatch.setitem(
        engine_module.TEMPLATES,
        TemplateId.SKILL_EDITOR,
        template,
    )

    with pytest.raises(RuntimeError, match="boom"):
        engine.create_session(
            "skill editor",
            template_id=TemplateId.SKILL_EDITOR,
        )

    assert engine.get_session(session_id) is None
    assert not (engine.get_session_sandbox(session_id)).exists()


@pytest.mark.parametrize(
    "value",
    [
        TemplateId.SKILL_EDITOR_IMPORT_DELIVERABLES,
        TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT,
        TemplateId.SKILL_EDITOR_EXTRACT_HISTORY,
        TemplateId.SKILL_EDITOR_CREATE_SCRATCH,
        TemplateId.SKILL_EDITOR_IMPORT_DELIVERABLES.value,
        TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT.value,
        TemplateId.SKILL_EDITOR_EXTRACT_HISTORY.value,
        TemplateId.SKILL_EDITOR_CREATE_SCRATCH.value,
        "skill_editor:import_deliverables",
        "skill_editor:import_document",
        "skill_editor:extract_from_history",
        "skill_editor:create_from_scratch",
    ],
)
def test_coerce_template_id_normalizes_legacy_skill_editor_values(value: TemplateId | str) -> None:
    assert coerce_template_id(value) == TemplateId.SKILL_EDITOR


def test_template_prefix_from_legacy_skill_editor_prefixes_use_unified_value() -> None:
    assert template_prefix_from_legacy("skill_editor:") == "skill_editor"
    assert template_prefix_from_legacy("skill_editor_") == "skill_editor"
    assert template_prefix_from_legacy("skill_editor:create_from_scratch") == "skill_editor"
    assert template_prefix_from_legacy(TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT.value) == "skill_editor"


def test_session_index_normalizes_and_escapes_template_id_prefix(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    index = SessionIndex(workspace)

    index.create(
        "skill-1",
        "skill intent",
        user_id="user-1",
        template_id=TemplateId.SKILL_EDITOR,
    )
    index._conn.execute(
        """
        INSERT INTO sessions (id, intent, status, created_at, updated_at, user_id, template_id, entry_type)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            "skill-2",
            "legacy skill intent",
            "created",
            "2099-04-08T00:00:00+00:00",
            "2099-04-08T00:00:00+00:00",
            "user-1",
            TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT.value,
            "skill_editor:import_document",
        ),
    )
    index._conn.commit()

    assert [session.id for session in index.list_all(user_id="user-1", template_id_prefix="skill_editor:")] == [
        "skill-2",
        "skill-1",
    ]
    assert [session.id for session in index.list_all(user_id="user-1", template_id_prefix="skill_editor_")] == [
        "skill-2",
        "skill-1",
    ]
