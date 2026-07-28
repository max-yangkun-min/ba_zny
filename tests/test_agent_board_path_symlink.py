"""项目文件路径解析必须挡住指向项目外的 symlink。

覆盖 issue #1006：/git/diff 与文件读写路由都用这两个解析函数拿到最终路径，
项目里若存在 `leak -> /etc/passwd` 这样的 symlink，路由不得读到宿主机文件。
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.server.routes import agent_board


@pytest.fixture
def project_with_symlink(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    user_home = tmp_path / "home"
    project_root = user_home / "proj"
    project_root.mkdir(parents=True)
    (project_root / "safe.txt").write_text("safe\n", encoding="utf-8")

    outside = tmp_path / "outside" / "secret.txt"
    outside.parent.mkdir(parents=True)
    outside.write_text("host-secret\n", encoding="utf-8")
    (project_root / "leak").symlink_to(outside)
    (project_root / "leak_dir").symlink_to(outside.parent, target_is_directory=True)

    monkeypatch.setattr(
        agent_board,
        "_get_project_or_404",
        lambda project_id, user_id: SimpleNamespace(id=project_id, workspace_path="/root/proj"),
    )
    monkeypatch.setattr(agent_board, "_get_user_home_or_raise", lambda user_id: user_home)
    return project_root


def test_relative_path_resolution_rejects_symlink_escape(project_with_symlink: Path) -> None:
    with pytest.raises(HTTPException) as excinfo:
        agent_board._resolve_project_relative_path(1, "leak", "user-1")

    assert excinfo.value.status_code == 403


def test_relative_path_resolution_rejects_symlinked_directory_escape(
    project_with_symlink: Path,
) -> None:
    with pytest.raises(HTTPException) as excinfo:
        agent_board._resolve_project_relative_path(1, "leak_dir/secret.txt", "user-1")

    assert excinfo.value.status_code == 403


def test_file_path_resolution_rejects_symlink_escape(project_with_symlink: Path) -> None:
    with pytest.raises(HTTPException) as excinfo:
        agent_board._resolve_project_file_path(1, "/root/proj/leak", "user-1")

    assert excinfo.value.status_code == 403


def test_relative_path_resolution_allows_regular_project_file(
    project_with_symlink: Path,
) -> None:
    _, _, resolved = agent_board._resolve_project_relative_path(1, "safe.txt", "user-1")

    assert resolved == (project_with_symlink / "safe.txt").resolve()
