from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.sessions import (
    CURRENT_WORKSPACE_VERSION,
    SessionManager,
    WorkspaceVersionTooNewError,
)


def test_new_session_writes_version_1(tmp_path: Path) -> None:
    from tests._helpers.history import bind_offline_history

    manager = SessionManager(tmp_path / "workspace", default_model="demo-model")
    bind_offline_history(manager)

    manager.create_session("session-1", "intent")

    assert manager.workspace_version_file("session-1").read_text(encoding="utf-8") == "1\n"
    assert manager.read_workspace_version("session-1") == CURRENT_WORKSPACE_VERSION


def test_read_returns_zero_when_missing(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path / "workspace", default_model="demo-model")

    assert manager.read_workspace_version("missing-session") == 0


def test_heal_does_not_overwrite_existing(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path / "workspace", default_model="demo-model")
    version_file = manager.workspace_version_file("session-1")
    version_file.parent.mkdir(parents=True)
    manager.blade_meta_dir("session-1").mkdir(parents=True)
    version_file.write_text("0\n", encoding="utf-8")

    manager.heal_session_layout("session-1")

    assert version_file.read_text(encoding="utf-8") == "0\n"
    assert manager.read_workspace_version("session-1") == 0


def test_assert_modern_layout_reads_version_before_healing(tmp_path: Path) -> None:
    """Legacy sessions (no .agent/version) must be observable as v0 inside
    assert_modern_layout before heal backfills the file, so future migration
    branches can run exactly once on first load."""
    manager = SessionManager(tmp_path / "workspace", default_model="demo-model")
    sid = "legacy"
    manager.user_workspace(sid).mkdir(parents=True)
    manager.blade_meta_dir(sid).mkdir(parents=True)
    seen: list[int] = []

    original_heal = manager.heal_session_layout

    def heal_spy(session_id: str) -> None:
        seen.append(manager.read_workspace_version(session_id))
        original_heal(session_id)

    manager.heal_session_layout = heal_spy  # type: ignore[method-assign]
    manager.assert_modern_layout(sid)

    assert seen == [0]
    assert manager.read_workspace_version(sid) == CURRENT_WORKSPACE_VERSION


def test_too_new_version_raises(tmp_path: Path) -> None:
    manager = SessionManager(tmp_path / "workspace", default_model="demo-model")
    manager.heal_session_layout("session-1")
    manager.workspace_version_file("session-1").write_text(
        f"{CURRENT_WORKSPACE_VERSION + 1}\n",
        encoding="utf-8",
    )

    with pytest.raises(WorkspaceVersionTooNewError, match="newer than supported"):
        manager.assert_modern_layout("session-1")

