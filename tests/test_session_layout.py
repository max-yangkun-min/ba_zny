from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host import Engine, EngineConfig
from blade_agent.host.sessions import LegacySessionLayoutError, SessionManager, TemplateId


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


def test_session_manager_creates_modern_layout_and_history_under_blade(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path / "workspace", default_model="demo-model")

    info, history = manager.create_session("session-1", "intent")

    assert info.legacy is False
    assert manager.session_root("session-1") == tmp_path / "workspace" / "session-1"
    assert manager.user_workspace("session-1") == manager.session_root("session-1") / "workspace"
    assert manager.agent_meta_dir("session-1") == manager.user_workspace("session-1") / ".agent"
    assert manager.blade_meta_dir("session-1") == manager.session_root("session-1") / ".blade"
    assert manager.skill_root("session-1") == manager.user_workspace("session-1") / ".agents" / "skills"
    assert manager.artifacts_dir("session-1") == manager.agent_meta_dir("session-1") / "artifacts"
    assert manager.bg_logs_dir("session-1") == manager.agent_meta_dir("session-1") / "bg_logs"
    assert manager.bg_tasks_dir("session-1") == manager.agent_meta_dir("session-1") / "bg_tasks"
    assert manager.history_dir("session-1") == manager.blade_meta_dir("session-1") / "history"

    assert manager.user_workspace("session-1").is_dir()
    assert manager.skill_root("session-1").is_dir()
    assert manager.artifacts_dir("session-1").is_dir()
    assert manager.bg_logs_dir("session-1").is_dir()
    assert manager.bg_tasks_dir("session-1").is_dir()
    assert (manager.blade_meta_dir("session-1") / "forks").is_dir()
    assert (manager.blade_meta_dir("session-1") / "trace").is_dir()
    assert (manager.history_dir("session-1") / "session.jsonl").is_file()
    assert not (manager.agent_meta_dir("session-1") / "session.jsonl").exists()
    assert history.history_dir == manager.history_dir("session-1")
    assert manager.is_legacy_layout("session-1") is False


@pytest.mark.docker
def test_engine_create_session_initializes_template_files_inside_user_workspace(tmp_path: Path) -> None:
    engine = _make_engine(tmp_path)

    session_id = engine.create_session("skill editor", solution_id=TemplateId.SKILL_EDITOR.value)
    user_workspace = engine.session_manager.user_workspace(session_id)
    session_root = engine.session_manager.session_root(session_id)

    assert (user_workspace / "skill_data" / "SKILL.md").is_file()
    assert (
        user_workspace / ".agents" / "skills" / "builtin" / "skill_editor_guide" / "SKILL.md"
    ).is_file()
    assert not (session_root / "skill_data").exists()
    assert not (session_root / ".agent").exists()
    assert (session_root / ".blade" / "history" / "session.jsonl").is_file()


def test_session_index_list_marks_legacy_layout(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path / "workspace", default_model="demo-model")
    manager.create_session("modern-session", "modern intent")
    manager.index.create("legacy-session", "legacy intent")

    sessions = {session.id: session for session in manager.index.list_all()}

    assert sessions["modern-session"].legacy is False
    assert sessions["legacy-session"].legacy is True
    assert manager.is_legacy_layout("legacy-session") is True


def test_session_manager_missing_agent_subdir_is_not_legacy_and_assert_heals(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path / "workspace", default_model="demo-model")
    manager.create_session("session-1", "intent")

    skill_root = manager.skill_root("session-1")
    assert skill_root.is_dir()
    skill_root.rmdir()

    assert manager.is_legacy_layout("session-1") is False

    manager.assert_modern_layout("session-1")

    assert skill_root.is_dir()
    assert manager.artifacts_dir("session-1").is_dir()
    assert manager.history_dir("session-1").is_dir()
    assert (manager.blade_meta_dir("session-1") / "forks").is_dir()
    assert (manager.blade_meta_dir("session-1") / "trace").is_dir()


@pytest.mark.parametrize("missing_dir_getter", ["user_workspace", "blade_meta_dir"])
def test_session_manager_missing_top_level_dir_is_legacy(
    tmp_path: Path,
    missing_dir_getter: str,
) -> None:
    manager = SessionManager(tmp_path / "workspace", default_model="demo-model")
    manager.create_session("session-1", "intent")

    missing_dir = getattr(manager, missing_dir_getter)("session-1")
    assert missing_dir.is_dir()
    if missing_dir_getter == "user_workspace":
        manager.skill_root("session-1").rmdir()
        manager.skill_root("session-1").parent.rmdir()  # 移除 .agents/ 顶层目录
        manager.artifacts_dir("session-1").rmdir()
        manager.bg_logs_dir("session-1").rmdir()
        manager.bg_tasks_dir("session-1").rmdir()
        manager.workspace_version_file("session-1").unlink()
        manager.agent_meta_dir("session-1").rmdir()
    else:
        history_file = manager.history_dir("session-1") / "session.jsonl"
        history_file.unlink()
        for path in (
            manager.history_dir("session-1"),
            manager.blade_meta_dir("session-1") / "forks",
            manager.blade_meta_dir("session-1") / "trace",
        ):
            path.rmdir()
    missing_dir.rmdir()

    assert manager.is_legacy_layout("session-1") is True


@pytest.mark.asyncio
async def test_engine_rejects_legacy_sessions_on_chat_related_entrypoints(tmp_path: Path) -> None:
    engine = _make_engine(tmp_path)
    engine.session_manager.index.create("legacy-session", "legacy intent")

    with pytest.raises(LegacySessionLayoutError, match="legacy-session"):
        await engine.chat("legacy-session", "hello")

    with pytest.raises(LegacySessionLayoutError, match="legacy-session"):
        engine.answer_agent_question("legacy-session", "agent-1", "answer")

    with pytest.raises(LegacySessionLayoutError, match="legacy-session"):
        engine.get_messages("legacy-session")


@pytest.mark.asyncio
async def test_engine_chat_related_entrypoints_raise_not_found_before_layout_check(
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)

    with pytest.raises(ValueError, match="missing-session"):
        await engine.chat("missing-session", "hello")

    with pytest.raises(ValueError, match="missing-session"):
        engine.answer_agent_question("missing-session", "agent-1", "answer")

    with pytest.raises(ValueError, match="missing-session"):
        engine.get_messages("missing-session")
