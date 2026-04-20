from __future__ import annotations

from pathlib import Path

import pytest

import blade_agent.host.paths as paths_module
from blade_agent.host.paths import (
    PathOutsideWorkspaceError,
    ResolvedWorkspacePath,
    resolve_tool_path,
    to_display_cwd,
)


def _user_workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "session-1" / "workspace"
    workspace.mkdir(parents=True)
    return workspace


@pytest.mark.parametrize(
    ("raw", "sandbox_enabled", "expected"),
    [
        pytest.param(
            "docs/note.md",
            False,
            ("docs/note.md", "/workspace/docs/note.md"),
            id="relative",
        ),
        pytest.param(
            "../workspace/docs/note.md",
            False,
            ("docs/note.md", "/workspace/docs/note.md"),
            id="dot-dot-inside-workspace",
        ),
        pytest.param(
            "/workspace/docs/note.md",
            True,
            ("docs/note.md", "/workspace/docs/note.md"),
            id="sandbox-absolute",
        ),
        pytest.param(
            "/workspace",
            True,
            (".", "/workspace"),
            id="sandbox-root",
        ),
    ],
)
def test_resolve_tool_path_accepts_supported_input_forms(
    tmp_path: Path,
    raw: str,
    sandbox_enabled: bool,
    expected: tuple[str, str],
) -> None:
    workspace = _user_workspace(tmp_path)
    (workspace / "docs").mkdir()
    (workspace / "docs" / "note.md").write_text("ok", encoding="utf-8")

    resolved = resolve_tool_path(
        raw,
        user_workspace=workspace,
        sandbox_enabled=sandbox_enabled,
    )

    expected_host = (workspace / expected[0]).resolve()
    assert isinstance(resolved, ResolvedWorkspacePath)
    assert resolved.as_host_path() == expected_host
    assert resolved.as_sandbox_path() == expected[1]


def test_resolve_tool_path_accepts_host_absolute_path(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    target = workspace / "reports" / "q1.txt"
    target.parent.mkdir()
    target.write_text("ok", encoding="utf-8")

    resolved = resolve_tool_path(str(target), user_workspace=workspace)

    assert resolved.as_host_path() == target.resolve()
    assert resolved.as_sandbox_path() == "/workspace/reports/q1.txt"


def test_resolve_tool_path_handles_chinese_and_spaces(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    target = workspace / "法务 文档" / "合同 版本一.txt"
    target.parent.mkdir()
    target.write_text("ok", encoding="utf-8")

    resolved = resolve_tool_path("法务 文档/合同 版本一.txt", user_workspace=workspace)

    assert resolved.as_host_path() == target.resolve()
    assert resolved.as_sandbox_path() == "/workspace/法务 文档/合同 版本一.txt"


def test_resolve_tool_path_rejects_dot_dot_escape(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)

    with pytest.raises(PathOutsideWorkspaceError, match="must stay within user_workspace"):
        resolve_tool_path("../outside.txt", user_workspace=workspace)


def test_resolve_tool_path_rejects_host_absolute_path_outside_workspace(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    outside = tmp_path / "outside.txt"
    outside.write_text("nope", encoding="utf-8")

    with pytest.raises(PathOutsideWorkspaceError, match="must stay within user_workspace"):
        resolve_tool_path(str(outside), user_workspace=workspace)


def test_resolve_tool_path_allows_symlink_pointing_inside_workspace(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    docs = workspace / "docs"
    docs.mkdir()
    target = docs / "inside.txt"
    target.write_text("ok", encoding="utf-8")
    link = workspace / "inside-link.txt"
    link.symlink_to(target)

    resolved = resolve_tool_path("inside-link.txt", user_workspace=workspace)

    assert resolved.as_host_path() == target.resolve()
    assert resolved.as_sandbox_path() == "/workspace/docs/inside.txt"


def test_resolve_tool_path_rejects_symlink_pointing_outside_workspace(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    outside = tmp_path / "outside-target.txt"
    outside.write_text("nope", encoding="utf-8")
    link = workspace / "outside-link.txt"
    link.symlink_to(outside)

    with pytest.raises(PathOutsideWorkspaceError, match="must stay within user_workspace"):
        resolve_tool_path("outside-link.txt", user_workspace=workspace)


def test_resolved_workspace_path_display_helpers(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    target = workspace / "nested" / "file.txt"
    target.parent.mkdir()
    target.write_text("ok", encoding="utf-8")
    resolved = resolve_tool_path("nested/file.txt", user_workspace=workspace)

    assert resolved.as_display(sandbox=False) == str(target.resolve())
    assert resolved.as_display(sandbox=True) == "/workspace/nested/file.txt"


def test_resolved_workspace_path_differs_from_uses_host_location(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    (workspace / "a").mkdir()
    (workspace / "b").mkdir()
    left_target = workspace / "a" / "same.txt"
    right_target = workspace / "b" / "other.txt"
    left_target.write_text("same", encoding="utf-8")
    right_target.write_text("other", encoding="utf-8")
    left_alias = workspace / "left-alias.txt"
    left_alias.symlink_to(left_target)

    resolved_target = resolve_tool_path("a/same.txt", user_workspace=workspace)
    resolved_alias = resolve_tool_path("left-alias.txt", user_workspace=workspace)
    resolved_other = resolve_tool_path("b/other.txt", user_workspace=workspace)

    assert resolved_target.differs_from(resolved_alias) is False
    assert resolved_target.differs_from(resolved_other) is True


def test_resolved_workspace_path_is_not_hashable(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    target = workspace / "file.txt"
    target.write_text("ok", encoding="utf-8")
    resolved = resolve_tool_path("file.txt", user_workspace=workspace)

    with pytest.raises(TypeError, match="unhashable type"):
        hash(resolved)


def test_to_display_cwd_returns_workspace_root(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)

    assert to_display_cwd(workspace) == str(workspace)
    assert to_display_cwd(workspace, sandbox_enabled=True) == "/workspace"


def test_to_display_cwd_supports_relative_subdirectory(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    subdir = workspace / "subdir"
    subdir.mkdir()

    assert to_display_cwd(workspace, rel="subdir") == str(subdir.resolve())
    assert to_display_cwd(workspace, sandbox_enabled=True, rel="subdir") == "/workspace/subdir"


def test_to_display_cwd_is_a_display_only_helper(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    workspace = _user_workspace(tmp_path)

    def _fail(*args: object, **kwargs: object) -> object:
        raise AssertionError("resolve_tool_path should not be used")

    monkeypatch.setattr(paths_module, "resolve_tool_path", _fail)

    assert to_display_cwd(workspace) == str(workspace)
    assert to_display_cwd(workspace, sandbox_enabled=True, rel="subdir") == "/workspace/subdir"
