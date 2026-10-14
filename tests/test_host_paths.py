from __future__ import annotations

from pathlib import Path

import pytest

import blade_agent.host.paths as paths_module
from blade_agent.host.paths import (
    ResolvedWorkspacePath,
    register_user_home_path,
    resolve_tool_path,
    to_display_cwd,
)


def _user_workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "session-1" / "workspace"
    workspace.mkdir(parents=True)
    return workspace


DISPLAY_ROOT = "/root/智能助手工作空间/session-1"


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        pytest.param(
            "docs/note.md",
            ("docs/note.md", f"{DISPLAY_ROOT}/docs/note.md"),
            id="relative",
        ),
    ],
)
def test_resolve_tool_path_accepts_supported_input_forms(
    tmp_path: Path,
    raw: str,
    expected: tuple[str, str],
) -> None:
    workspace = _user_workspace(tmp_path)
    (workspace / "docs").mkdir()
    (workspace / "docs" / "note.md").write_text("ok", encoding="utf-8")

    resolved = resolve_tool_path(
        raw,
        user_workspace=workspace,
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
    assert resolved.as_sandbox_path() == f"{DISPLAY_ROOT}/reports/q1.txt"


def test_resolve_tool_path_preserves_workspace_under_registered_user_home(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "home"
    workspace = user_home / "文档" / "paseo"
    workspace.mkdir(parents=True)
    register_user_home_path(user_home)

    resolved = resolve_tool_path(str(workspace), user_workspace=workspace)

    assert resolved.as_host_path() == workspace.resolve()
    assert resolved.as_sandbox_path() == "/root/文档/paseo"
    assert to_display_cwd(workspace, home_alias=True) == "$HOME/文档/paseo"


def test_resolve_tool_path_handles_chinese_and_spaces(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    target = workspace / "法务 文档" / "合同 版本一.txt"
    target.parent.mkdir()
    target.write_text("ok", encoding="utf-8")

    resolved = resolve_tool_path("法务 文档/合同 版本一.txt", user_workspace=workspace)

    assert resolved.as_host_path() == target.resolve()
    assert resolved.as_sandbox_path() == f"{DISPLAY_ROOT}/法务 文档/合同 版本一.txt"


def test_resolve_tool_path_preserves_windows_daemon_native_path() -> None:
    resolved = resolve_tool_path(
        r"src\main.ts",
        user_workspace=r"C:\Users\ly\projects\blade-agent",
    )

    assert (
        str(resolved.as_host_path()) == r"C:\Users\ly\projects\blade-agent\src\main.ts"
    )
    assert resolved.as_display() == r"C:\Users\ly\projects\blade-agent\src\main.ts"


def test_resolve_tool_path_expands_windows_daemon_home_path() -> None:
    resolved = resolve_tool_path(
        r"$HOME\Documents\report.md",
        user_workspace=r"C:\Users\ly\projects\blade-agent",
        runtime_home=r"C:\Users\ly",
        path_namespace="native",
    )

    assert resolved.as_display() == r"C:\Users\ly\Documents\report.md"


def test_resolve_tool_path_preserves_linux_daemon_native_path() -> None:
    resolved = resolve_tool_path(
        "src/main.py",
        user_workspace="/opt/blade-workspace/llm2-proxy",
        runtime_home="/opt/blade-workspace",
        path_namespace="native",
    )

    assert resolved.as_host_path() == Path(
        "/opt/blade-workspace/llm2-proxy/src/main.py"
    )
    assert (
        resolved.as_display()
        == "/opt/blade-workspace/llm2-proxy/src/main.py"
    )


def test_resolve_tool_path_allows_linux_daemon_home_path() -> None:
    resolved = resolve_tool_path(
        "$HOME/共享/report.md",
        user_workspace="/opt/blade-workspace/llm2-proxy",
        runtime_home="/opt/blade-workspace",
        path_namespace="native",
    )

    assert resolved.as_display() == "/opt/blade-workspace/共享/report.md"


def test_resolve_tool_path_allows_linux_daemon_path_outside_home() -> None:
    resolved = resolve_tool_path(
        "/root/智能助手工作空间/llm2-proxy",
        user_workspace="/opt/blade-workspace/llm2-proxy",
        runtime_home="/opt/blade-workspace",
        path_namespace="native",
    )

    assert resolved.as_display() == "/root/智能助手工作空间/llm2-proxy"


def test_resolve_tool_path_allows_dot_dot_escape(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)

    resolved = resolve_tool_path("../outside.txt", user_workspace=workspace)

    assert resolved.as_display() == "/root/智能助手工作空间/outside.txt"


def test_resolve_tool_path_allows_host_absolute_path_outside_workspace(
    tmp_path: Path,
) -> None:
    workspace = _user_workspace(tmp_path)
    outside = tmp_path / "outside.txt"
    outside.write_text("nope", encoding="utf-8")

    resolved = resolve_tool_path(str(outside), user_workspace=workspace)

    assert resolved.as_host_path() == outside.resolve()
    assert resolved.as_display() == str(outside)


def test_resolve_tool_path_allows_root_absolute_path_under_user_home(
    tmp_path: Path,
) -> None:
    workspace = _user_workspace(tmp_path)
    target = workspace / ".root" / "文档" / "合同.txt"
    target.parent.mkdir(parents=True)
    target.write_text("ok", encoding="utf-8")

    resolved = resolve_tool_path("/root/文档/合同.txt", user_workspace=workspace)

    assert resolved.as_host_path() == target.resolve()
    assert resolved.as_sandbox_path() == "/root/文档/合同.txt"


def test_resolve_tool_path_accepts_home_workspace_absolute_path(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    target = workspace / "reports" / "q1.txt"
    target.parent.mkdir()
    target.write_text("ok", encoding="utf-8")

    resolved = resolve_tool_path(
        "$HOME/智能助手工作空间/session-1/reports/q1.txt", user_workspace=workspace
    )

    assert resolved.as_host_path() == target.resolve()
    assert resolved.as_sandbox_path() == f"{DISPLAY_ROOT}/reports/q1.txt"


@pytest.mark.parametrize(
    "raw",
    ["${HOME}/reports/q1.txt", "~/reports/q1.txt", "$PROJECT_DIR/q1.txt", "${PWD}/q1.txt"],
)
def test_resolve_tool_path_expands_runtime_aliases(tmp_path: Path, raw: str) -> None:
    user_home = tmp_path / "home"
    workspace = user_home / "reports"
    workspace.mkdir(parents=True)
    register_user_home_path(user_home)
    resolved = resolve_tool_path(
        raw,
        user_workspace=workspace,
        path_env={"PROJECT_DIR": "/root/reports"},
    )
    assert resolved.as_host_path() == (workspace / "q1.txt").resolve()
    assert resolved.as_sandbox_path() == "/root/reports/q1.txt"


def test_resolve_tool_path_allows_arbitrary_container_absolute_path(
    tmp_path: Path,
) -> None:
    workspace = _user_workspace(tmp_path)

    resolved = resolve_tool_path("/workspace/docs/note.md", user_workspace=workspace)

    assert resolved.as_host_path() == Path("/workspace/docs/note.md")
    assert resolved.as_display() == "/workspace/docs/note.md"


def test_resolve_tool_path_allows_symlink_pointing_inside_workspace(
    tmp_path: Path,
) -> None:
    workspace = _user_workspace(tmp_path)
    docs = workspace / "docs"
    docs.mkdir()
    target = docs / "inside.txt"
    target.write_text("ok", encoding="utf-8")
    link = workspace / "inside-link.txt"
    link.symlink_to(target)

    resolved = resolve_tool_path("inside-link.txt", user_workspace=workspace)

    assert resolved.as_host_path() == target.resolve()
    assert resolved.as_sandbox_path() == f"{DISPLAY_ROOT}/docs/inside.txt"


def test_resolve_tool_path_allows_symlink_pointing_outside_workspace(
    tmp_path: Path,
) -> None:
    workspace = _user_workspace(tmp_path)
    outside = tmp_path / "outside-target.txt"
    outside.write_text("nope", encoding="utf-8")
    link = workspace / "outside-link.txt"
    link.symlink_to(outside)

    resolved = resolve_tool_path("outside-link.txt", user_workspace=workspace)

    assert resolved.as_host_path() == outside.resolve()


def test_resolved_workspace_path_display_helpers(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    target = workspace / "nested" / "file.txt"
    target.parent.mkdir()
    target.write_text("ok", encoding="utf-8")
    resolved = resolve_tool_path("nested/file.txt", user_workspace=workspace)

    assert resolved.as_display() == f"{DISPLAY_ROOT}/nested/file.txt"


def test_resolved_workspace_path_differs_from_uses_host_location(
    tmp_path: Path,
) -> None:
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

    assert to_display_cwd(workspace) == DISPLAY_ROOT


def test_to_display_cwd_supports_relative_subdirectory(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)
    subdir = workspace / "subdir"
    subdir.mkdir()

    assert to_display_cwd(workspace, rel="subdir") == f"{DISPLAY_ROOT}/subdir"


def test_to_display_cwd_can_use_home_alias(tmp_path: Path) -> None:
    workspace = _user_workspace(tmp_path)

    assert (
        to_display_cwd(workspace, home_alias=True) == "$HOME/智能助手工作空间/session-1"
    )


def test_to_display_cwd_is_a_display_only_helper(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    workspace = _user_workspace(tmp_path)

    def _fail(*args: object, **kwargs: object) -> object:
        raise AssertionError("resolve_tool_path should not be used")

    monkeypatch.setattr(paths_module, "resolve_tool_path", _fail)

    assert to_display_cwd(workspace) == DISPLAY_ROOT
    assert to_display_cwd(workspace, rel="subdir") == f"{DISPLAY_ROOT}/subdir"


def test_registered_home_lookup_uses_nearest_parent_without_enumerating_users(tmp_path, monkeypatch):
    from blade_agent.host import paths

    class GrowingHomes(set):
        def __iter__(self):
            iterator = super().__iter__()
            yield next(iterator)
            # Deterministically reproduce another request registering a home
            # between two iterations, as observed in the 300-user load.
            self.add(tmp_path / "concurrently-added")
            yield from iterator

    outer = tmp_path / "users"
    home = outer / "alice"
    # A parent may itself be registered; the closest home must own the path.
    monkeypatch.setattr(paths, "_registered_user_homes", GrowingHomes([outer, home]))
    assert paths._registered_user_home_for(home / "documents" / "nested") == home
    paths.register_user_home_path(outer / "bob")
    assert paths._registered_user_home_for(outer / "bob" / "documents") == outer / "bob"
    assert paths._registered_user_home_for(tmp_path / "unregistered") is None
