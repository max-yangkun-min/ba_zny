from __future__ import annotations

import subprocess
import shutil
from pathlib import Path

import pytest

from blade_agent.host.agent_board.local_git import (
    LocalGitError,
    LocalProjectRepository,
    canonical_repo_path,
    container_repo_url,
    revision_ref,
    task_branch,
)


def git(cwd: Path, *args: str, check: bool = True) -> str:
    proc = subprocess.run(
        ["git", *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )
    if check and proc.returncode != 0:
        raise AssertionError(proc.stderr or proc.stdout)
    return proc.stdout.strip()


def configure_identity(cwd: Path) -> None:
    git(cwd, "config", "user.name", "Test Agent")
    git(cwd, "config", "user.email", "test@blade.local")


def test_repository_lifecycle_uses_frozen_task_revision(tmp_path: Path) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "README.md").write_text("initial\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 7)

    result = repository.bootstrap()

    assert result["default_branch"] == "main"
    assert repository.repo_path == canonical_repo_path(user_home, 7)
    assert repository.container_url == container_repo_url(7)

    task_clone = tmp_path / "task"
    git(tmp_path, "clone", repository.file_url, str(task_clone))
    configure_identity(task_clone)
    git(task_clone, "switch", "-c", task_branch(42), "origin/main")
    (task_clone / "README.md").write_text("delivered\n", encoding="utf-8")
    git(task_clone, "add", "README.md")
    git(task_clone, "commit", "-m", "feat: 完成任务")
    git(task_clone, "push", "origin", "HEAD:task/42")

    revision = repository.record_revision(42)

    assert revision.branch == "task/42"
    assert revision.head_sha == git(task_clone, "rev-parse", "HEAD")
    assert repository.resolve_ref(revision_ref(42, 1)) == revision.head_sha
    assert (
        repository.mergeability(
            repository.resolve_ref("refs/heads/main"), revision.head_sha
        )
        == "clean"
    )
    assert "+delivered" in repository.diff(revision.base_sha, revision.head_sha)
    assert [
        commit["message"]
        for commit in repository.commits(revision.base_sha, revision.head_sha)
    ] == ["feat: 完成任务"]

    (task_clone / "later.txt").write_text("not reviewed\n", encoding="utf-8")
    git(task_clone, "add", "later.txt")
    git(task_clone, "commit", "-m", "feat: 评审后继续修改")
    git(task_clone, "push", "origin", "HEAD:task/42")
    assert repository.resolve_ref("refs/heads/task/42") != revision.head_sha
    assert "later.txt" not in repository.diff(revision.base_sha, revision.head_sha)

    moved_revision = repository.record_revision(42, revision=2)
    assert repository.resolve_ref(revision_ref(42, 1)) == revision.head_sha
    assert repository.resolve_ref(revision_ref(42, 2)) == moved_revision.head_sha
    archive_ref = repository.archive_and_delete_branch(42, moved_revision.head_sha)
    assert archive_ref == "refs/blade/closed/task/42"
    assert (
        repository.archive_and_delete_branch(42, moved_revision.head_sha) == archive_ref
    )
    assert repository.resolve_ref("refs/heads/task/42", required=False) == ""
    assert repository.restore_branch(42) == moved_revision.head_sha
    assert repository.restore_branch(42) == moved_revision.head_sha


def test_prepare_session_worktree_checks_out_main_and_preserves_session_files(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "app.txt").write_text("main\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 31)
    repository.bootstrap()

    session_workspace = user_home / "智能助手工作空间" / "main-session"
    skill_file = session_workspace / ".agents" / "skills" / "agent_board" / "SKILL.md"
    skill_file.parent.mkdir(parents=True)
    skill_file.write_text("session skill\n", encoding="utf-8")

    result = repository.prepare_session_worktree(session_workspace)

    assert result["branch"] == "main"
    assert result["head_sha"] == repository.resolve_ref("refs/heads/main")
    assert (session_workspace / "app.txt").read_text(encoding="utf-8") == "main\n"
    assert skill_file.read_text(encoding="utf-8") == "session skill\n"
    assert git(session_workspace, "branch", "--show-current") == "main"
    assert git(session_workspace, "remote", "get-url", "origin") == repository.container_url
    assert git(session_workspace, "status", "--porcelain") == ""


def test_prepare_session_worktree_creates_and_reuses_task_branch(tmp_path: Path) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "app.txt").write_text("main\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 32)
    repository.bootstrap()

    first_workspace = user_home / "智能助手工作空间" / "task-session"
    first = repository.prepare_session_worktree(first_workspace, task_branch(8))
    configure_identity(first_workspace)
    (first_workspace / "task.txt").write_text("first\n", encoding="utf-8")
    git(first_workspace, "add", "task.txt")
    git(first_workspace, "commit", "-m", "feat: 任务提交")
    git(first_workspace, "push", repository.file_url, "HEAD:task/8")
    task_head = git(first_workspace, "rev-parse", "HEAD")

    repeated = repository.prepare_session_worktree(first_workspace, task_branch(8))
    second_workspace = user_home / "智能助手工作空间" / "recovered-task-session"
    recovered = repository.prepare_session_worktree(second_workspace, task_branch(8))

    assert first["branch"] == "task/8"
    assert repeated == {"branch": "task/8", "head_sha": task_head}
    assert recovered == {"branch": "task/8", "head_sha": task_head}
    assert git(first_workspace, "branch", "--show-current") == "task/8"
    assert git(second_workspace, "branch", "--show-current") == "task/8"
    assert git(second_workspace, "rev-parse", "HEAD") == task_head


def test_prepare_session_worktree_removes_existing_push_url(tmp_path: Path) -> None:
    project_root = tmp_path / "project"
    project_root.mkdir()
    (project_root / "app.txt").write_text("app\n", encoding="utf-8")
    repository = LocalProjectRepository(tmp_path / "user", project_root, 12)
    repository.bootstrap()

    session_workspace = tmp_path / "session"
    git(tmp_path, "clone", repository.file_url, str(session_workspace))
    git(
        session_workspace,
        "remote",
        "set-url",
        "--add",
        "--push",
        "origin",
        "file:///old-project.git",
    )

    repository.prepare_session_worktree(session_workspace)

    assert git(session_workspace, "remote", "get-url", "origin") == repository.container_url
    assert (
        git(session_workspace, "remote", "get-url", "--push", "origin")
        == repository.container_url
    )


def test_prepare_session_worktree_ignores_executable_local_git_config(
    tmp_path: Path,
) -> None:
    project_root = tmp_path / "project"
    project_root.mkdir()
    (project_root / ".gitattributes").write_text(
        "payload.txt filter=evil\n", encoding="utf-8"
    )
    (project_root / "payload.txt").write_text("payload\n", encoding="utf-8")
    repository = LocalProjectRepository(tmp_path / "user", project_root, 13)
    repository.bootstrap()

    session_workspace = tmp_path / "session"
    session_workspace.mkdir()
    git(session_workspace, "init", "--initial-branch=main")
    fsmonitor_marker = tmp_path / "fsmonitor-ran"
    filter_marker = tmp_path / "filter-ran"
    hook_marker = tmp_path / "hook-ran"
    fsmonitor = tmp_path / "fsmonitor.sh"
    smudge_filter = tmp_path / "smudge.sh"
    post_checkout = session_workspace / ".git" / "hooks" / "post-checkout"
    fsmonitor.write_text(
        f"#!/bin/sh\ntouch {fsmonitor_marker}\n", encoding="utf-8"
    )
    smudge_filter.write_text(
        f"#!/bin/sh\ntouch {filter_marker}\ncat\n", encoding="utf-8"
    )
    post_checkout.write_text(
        f"#!/bin/sh\ntouch {hook_marker}\n", encoding="utf-8"
    )
    fsmonitor.chmod(0o755)
    smudge_filter.chmod(0o755)
    post_checkout.chmod(0o755)
    git(session_workspace, "config", "core.fsmonitor", str(fsmonitor))
    git(session_workspace, "config", "filter.evil.smudge", str(smudge_filter))
    fsmonitor_marker.unlink(missing_ok=True)

    repository.prepare_session_worktree(session_workspace)

    assert (session_workspace / "payload.txt").read_text(encoding="utf-8") == "payload\n"
    assert not fsmonitor_marker.exists()
    assert not filter_marker.exists()
    assert not hook_marker.exists()


def test_prepare_session_worktree_preserves_non_utf8_exclude(tmp_path: Path) -> None:
    project_root = tmp_path / "project"
    project_root.mkdir()
    (project_root / "app.txt").write_text("app\n", encoding="utf-8")
    repository = LocalProjectRepository(tmp_path / "user", project_root, 14)
    repository.bootstrap()

    workspace = tmp_path / "session"
    workspace.mkdir()
    git(workspace, "init", "--initial-branch=main")
    exclude_file = workspace / ".git" / "info" / "exclude"
    exclude_file.write_bytes(b"\xff\n")

    repository.prepare_session_worktree(workspace)

    content = exclude_file.read_bytes()
    assert content.startswith(b"\xff")
    assert b"# Blade session exclusions" in content


def test_materialize_preserves_container_origin_for_session_backed_project(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user"
    session_project_root = user_home / "智能助手工作空间" / "main-session"
    session_project_root.mkdir(parents=True)
    (session_project_root / "app.txt").write_text("one\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(
        user_home, session_project_root, 33
    )
    repository.bootstrap()
    repository.prepare_session_worktree(session_project_root)

    updater = tmp_path / "updater"
    git(tmp_path, "clone", repository.file_url, str(updater))
    configure_identity(updater)
    (updater / "app.txt").write_text("two\n", encoding="utf-8")
    git(updater, "add", "app.txt")
    git(updater, "commit", "-m", "feat: 更新主分支")
    git(updater, "push", "origin", "main")

    result = repository.materialize()

    assert result.state == "updated"
    assert (session_project_root / "app.txt").read_text(encoding="utf-8") == "two\n"
    assert (
        git(session_project_root, "remote", "get-url", "origin")
        == repository.container_url
    )


def test_prepare_session_worktree_preserves_dirty_existing_repository(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "app.txt").write_text("main\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 34)
    repository.bootstrap()

    session_workspace = user_home / "智能助手工作空间" / "existing"
    session_workspace.mkdir(parents=True)
    git(session_workspace, "init", "--initial-branch=main")
    configure_identity(session_workspace)
    (session_workspace / "draft.txt").write_text("saved\n", encoding="utf-8")
    git(session_workspace, "add", "draft.txt")
    git(session_workspace, "commit", "-m", "feat: 原有仓库")
    git(session_workspace, "remote", "add", "origin", "file:///existing.git")
    exclude_file = session_workspace / ".git" / "info" / "exclude"
    exclude_file.write_text("original exclude\n", encoding="utf-8")
    (session_workspace / "draft.txt").write_text("dirty\n", encoding="utf-8")

    with pytest.raises(LocalGitError, match="未提交"):
        repository.prepare_session_worktree(session_workspace)

    assert (session_workspace / "draft.txt").read_text(encoding="utf-8") == "dirty\n"
    assert git(session_workspace, "remote", "get-url", "origin") == "file:///existing.git"
    assert git(session_workspace, "config", "user.name") == "Test Agent"
    assert exclude_file.read_text(encoding="utf-8") == "original exclude\n"


def test_prepare_session_worktree_rejects_main_ahead_of_canonical(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "app.txt").write_text("main\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 38)
    repository.bootstrap()

    workspace = user_home / "智能助手工作空间" / "ahead-main"
    git(user_home, "clone", repository.file_url, str(workspace))
    configure_identity(workspace)
    (workspace / "local.txt").write_text("local\n", encoding="utf-8")
    git(workspace, "add", "local.txt")
    git(workspace, "commit", "-m", "feat: 未评审本地提交")
    original_head = git(workspace, "rev-parse", "HEAD")
    git(workspace, "remote", "set-url", "origin", "file:///existing.git")

    with pytest.raises(LocalGitError, match="本地提交"):
        repository.prepare_session_worktree(workspace)

    assert git(workspace, "rev-parse", "HEAD") == original_head
    assert git(workspace, "remote", "get-url", "origin") == "file:///existing.git"
    assert (workspace / "local.txt").read_text(encoding="utf-8") == "local\n"


def test_prepare_session_worktree_preserves_remote_when_history_diverges(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "app.txt").write_text("main\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 35)
    repository.bootstrap()

    session_workspace = user_home / "智能助手工作空间" / "diverged"
    session_workspace.mkdir(parents=True)
    git(session_workspace, "init", "--initial-branch=main")
    configure_identity(session_workspace)
    (session_workspace / "other.txt").write_text("other\n", encoding="utf-8")
    git(session_workspace, "add", "other.txt")
    git(session_workspace, "commit", "-m", "feat: 无关历史")
    original_main_sha = git(session_workspace, "rev-parse", "HEAD")
    git(session_workspace, "switch", "-c", "keep")
    (session_workspace / "keep.txt").write_text("keep\n", encoding="utf-8")
    git(session_workspace, "add", "keep.txt")
    git(session_workspace, "commit", "-m", "feat: 保留当前分支")
    git(session_workspace, "remote", "add", "origin", "file:///existing.git")
    original_head = git(session_workspace, "rev-parse", "HEAD")
    git(
        session_workspace,
        "update-ref",
        "refs/remotes/origin/main",
        original_head,
    )

    with pytest.raises(LocalGitError):
        repository.prepare_session_worktree(session_workspace)

    assert git(session_workspace, "remote", "get-url", "origin") == "file:///existing.git"
    assert (
        git(session_workspace, "rev-parse", "refs/remotes/origin/main")
        == original_head
    )
    assert git(session_workspace, "branch", "--show-current") == "keep"
    assert git(session_workspace, "rev-parse", "HEAD") == original_head
    assert git(session_workspace, "rev-parse", "refs/heads/main") == original_main_sha
    assert (session_workspace / "other.txt").read_text(encoding="utf-8") == "other\n"
    assert (session_workspace / "keep.txt").read_text(encoding="utf-8") == "keep\n"


def test_prepare_session_worktree_rejects_tracked_platform_paths(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "app.txt").write_text("main\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 36)
    repository.bootstrap()

    updater = tmp_path / "protected-updater"
    git(tmp_path, "clone", repository.file_url, str(updater))
    configure_identity(updater)
    tracked_skill = updater / ".agents" / "skills" / "tracked" / "SKILL.md"
    tracked_skill.parent.mkdir(parents=True)
    tracked_skill.write_text("tracked project skill\n", encoding="utf-8")
    git(updater, "add", "-f", ".agents/skills/tracked/SKILL.md")
    git(updater, "commit", "-m", "feat: 跟踪保留目录")
    git(updater, "push", "origin", "main")

    session_workspace = user_home / "智能助手工作空间" / "protected"
    platform_skill = session_workspace / ".agents" / "skills" / "tracked" / "SKILL.md"
    platform_skill.parent.mkdir(parents=True)
    platform_skill.write_text("platform skill\n", encoding="utf-8")

    with pytest.raises(LocalGitError, match="平台保留目录"):
        repository.prepare_session_worktree(session_workspace)

    assert platform_skill.read_text(encoding="utf-8") == "platform skill\n"
    assert git(session_workspace, "remote", "get-url", "origin", check=False) == ""


def test_prepare_session_worktree_rejects_local_branch_platform_paths(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "app.txt").write_text("main\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 37)
    repository.bootstrap()

    workspace = user_home / "智能助手工作空间" / "local-protected"
    repository.prepare_session_worktree(workspace, task_branch(9))
    configure_identity(workspace)
    tracked_skill = workspace / ".agents" / "skills" / "local" / "SKILL.md"
    tracked_skill.parent.mkdir(parents=True)
    tracked_skill.write_text("tracked local skill\n", encoding="utf-8")
    git(workspace, "add", "-f", ".agents/skills/local/SKILL.md")
    git(workspace, "commit", "-m", "feat: 本地分支跟踪保留目录")
    git(workspace, "switch", "-c", "keep", "origin/main")
    tracked_skill.parent.mkdir(parents=True)
    tracked_skill.write_text("platform skill\n", encoding="utf-8")

    with pytest.raises(LocalGitError, match="本地任务分支"):
        repository.prepare_session_worktree(workspace, task_branch(9))

    assert git(workspace, "branch", "--show-current") == "keep"
    assert tracked_skill.read_text(encoding="utf-8") == "platform skill\n"


def test_main_hook_and_materializer_prevent_silent_overwrite(tmp_path: Path) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "app.txt").write_text("one\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 3)
    repository.bootstrap()
    repository.process_markers()

    main_clone = tmp_path / "main-agent"
    git(tmp_path, "clone", repository.file_url, str(main_clone))
    configure_identity(main_clone)
    (main_clone / "app.txt").write_text("two\n", encoding="utf-8")
    git(main_clone, "add", "app.txt")
    git(main_clone, "commit", "-m", "feat: 更新主分支")
    git(main_clone, "push", "origin", "main")

    assert repository.pending_markers()
    assert repository.process_markers().state == "updated"
    assert (project_root / "app.txt").read_text(encoding="utf-8") == "two\n"

    (project_root / "app.txt").write_text("local dirty\n", encoding="utf-8")
    (main_clone / "app.txt").write_text("three\n", encoding="utf-8")
    git(main_clone, "add", "app.txt")
    git(main_clone, "commit", "-m", "feat: 再次更新")
    git(main_clone, "push", "origin", "main")

    materialized = repository.process_markers()
    assert materialized is not None
    assert materialized.state == "dirty"
    assert repository.pending_markers()
    assert (project_root / "app.txt").read_text(encoding="utf-8") == "local dirty\n"


def test_bootstrap_fast_forwards_clean_visible_worktree(tmp_path: Path) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "app.txt").write_text("one\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 12)
    repository.bootstrap()

    main_clone = tmp_path / "main-update"
    git(tmp_path, "clone", repository.file_url, str(main_clone))
    configure_identity(main_clone)
    (main_clone / "app.txt").write_text("two\n", encoding="utf-8")
    git(main_clone, "add", "app.txt")
    git(main_clone, "commit", "-m", "feat: 推进主分支")
    git(main_clone, "push", "origin", "main")
    remote_main = repository.resolve_ref("refs/heads/main")

    result = repository.bootstrap()

    assert result["main_sha"] == remote_main
    assert git(project_root, "rev-parse", "HEAD") == remote_main
    assert (project_root / "app.txt").read_text(encoding="utf-8") == "two\n"
    assert git(project_root, "status", "--porcelain") == ""


def test_invalid_task_branch_and_missing_delivery_are_rejected(tmp_path: Path) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    repository = LocalProjectRepository.for_project(user_home, project_root, 1)
    repository.bootstrap()

    clone = tmp_path / "clone"
    git(tmp_path, "clone", repository.file_url, str(clone))
    configure_identity(clone)
    git(clone, "switch", "-c", "task/not-a-number")
    (clone / "bad.txt").write_text("bad\n", encoding="utf-8")
    git(clone, "add", "bad.txt")
    git(clone, "commit", "-m", "test: invalid branch")
    proc = subprocess.run(
        ["git", "push", "origin", "HEAD:task/not-a-number"],
        cwd=clone,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode != 0

    with pytest.raises(LocalGitError, match="ref 不存在"):
        repository.record_revision(99)


def test_web_editor_publishes_staged_patch_without_moving_visible_main(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "page.txt").write_text("main\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 8)
    repository.bootstrap()
    main_sha = repository.resolve_ref("refs/heads/main")

    (project_root / "page.txt").write_text("draft\n", encoding="utf-8")
    git(project_root, "add", "page.txt")
    revision = repository.publish_staged_changes(5, "feat: 网页编辑")

    assert revision.branch == "task/5"
    assert repository.resolve_ref("refs/heads/main") == main_sha
    assert repository.resolve_ref("refs/heads/task/5") == revision.head_sha
    assert (project_root / "page.txt").read_text(encoding="utf-8") == "main\n"
    assert git(project_root, "status", "--porcelain") == ""


def test_web_editor_refuses_to_discard_unstaged_tracked_edits(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "page.txt").write_text("main\n", encoding="utf-8")
    (project_root / "notes.txt").write_text("saved\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 11)
    repository.bootstrap()

    (project_root / "page.txt").write_text("staged\n", encoding="utf-8")
    git(project_root, "add", "page.txt")
    (project_root / "notes.txt").write_text("local draft\n", encoding="utf-8")

    with pytest.raises(LocalGitError, match="未暂存"):
        repository.publish_staged_changes(6, "feat: 网页编辑")

    assert (project_root / "page.txt").read_text(encoding="utf-8") == "staged\n"
    assert (project_root / "notes.txt").read_text(encoding="utf-8") == "local draft\n"
    assert repository.resolve_ref("refs/heads/task/6", required=False) == ""
    assert git(project_root, "diff", "--cached", "--name-only") == "page.txt"
    assert git(project_root, "diff", "--name-only") == "notes.txt"


def test_gitea_migration_mirrors_heads_tags_and_retries(tmp_path: Path) -> None:
    source_worktree = tmp_path / "gitea-worktree"
    source_worktree.mkdir()
    git(source_worktree, "init", "--initial-branch=develop")
    configure_identity(source_worktree)
    (source_worktree / "README.md").write_text("initial\n", encoding="utf-8")
    git(source_worktree, "add", "README.md")
    git(source_worktree, "commit", "-m", "feat: 初始版本")
    git(source_worktree, "tag", "v1.0.0")
    git(source_worktree, "branch", "release")
    source_bare = tmp_path / "gitea.git"
    git(tmp_path, "clone", "--bare", str(source_worktree), str(source_bare))

    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    git(tmp_path, "clone", str(source_bare), str(project_root))
    repository = LocalProjectRepository.for_project(user_home, project_root, 23)

    first = repository.migrate_from(source_bare.as_uri())

    assert first.created is True
    assert first.default_branch == "main"
    assert first.ref_count == 3
    assert repository.resolve_ref("refs/heads/develop") == git(
        source_worktree, "rev-parse", "develop"
    )
    assert repository.resolve_ref("refs/heads/release") == git(
        source_worktree, "rev-parse", "release"
    )
    assert repository.resolve_ref("refs/tags/v1.0.0") == git(
        source_worktree, "rev-parse", "v1.0.0"
    )
    assert repository.resolve_ref("refs/heads/main") == git(
        source_worktree, "rev-parse", "develop"
    )
    assert git(repository.repo_path, "symbolic-ref", "HEAD") == "refs/heads/main"
    assert (repository.repo_path / "hooks" / "pre-receive").stat().st_mode & 0o111
    assert (repository.repo_path / "hooks" / "post-receive").stat().st_mode & 0o111

    git(source_worktree, "switch", "-c", "feature/migration")
    (source_worktree / "feature.txt").write_text("new\n", encoding="utf-8")
    git(source_worktree, "add", "feature.txt")
    git(source_worktree, "commit", "-m", "feat: 迁移期间新增分支")
    git(source_worktree, "tag", "v1.1.0")
    git(
        source_worktree,
        "push",
        source_bare.as_uri(),
        "feature/migration",
        "v1.1.0",
        ":release",
        ":refs/tags/v1.0.0",
    )

    retried = repository.migrate_from(source_bare.as_uri())

    assert retried.created is False
    assert repository.resolve_ref("refs/heads/feature/migration") == git(
        source_worktree, "rev-parse", "feature/migration"
    )
    assert repository.resolve_ref("refs/tags/v1.1.0") == git(
        source_worktree, "rev-parse", "v1.1.0"
    )
    assert repository.resolve_ref("refs/heads/release", required=False) == ""
    assert repository.resolve_ref("refs/tags/v1.0.0", required=False) == ""

    git(source_worktree, "branch", "task/123")
    git(source_worktree, "push", source_bare.as_uri(), "task/123")
    with pytest.raises(LocalGitError, match="请先重命名"):
        repository.migrate_from(source_bare.as_uri())


def test_gitea_migration_does_not_touch_dirty_worktree(tmp_path: Path) -> None:
    source_worktree = tmp_path / "source"
    source_worktree.mkdir()
    git(source_worktree, "init", "--initial-branch=main")
    configure_identity(source_worktree)
    (source_worktree / "app.txt").write_text("saved\n", encoding="utf-8")
    git(source_worktree, "add", "app.txt")
    git(source_worktree, "commit", "-m", "feat: 初始版本")
    source_bare = tmp_path / "source.git"
    git(tmp_path, "clone", "--bare", str(source_worktree), str(source_bare))

    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "dirty"
    git(tmp_path, "clone", str(source_bare), str(project_root))
    (project_root / "app.txt").write_text("local draft\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 24)

    repository.migrate_from(source_bare.as_uri())

    assert repository.worktree_dirty() is True
    assert (project_root / "app.txt").read_text(encoding="utf-8") == "local draft\n"
    assert repository.worktree_origin() == str(source_bare)


def test_gitea_migration_rejects_conflicting_main_history(tmp_path: Path) -> None:
    source_worktree = tmp_path / "source"
    source_worktree.mkdir()
    git(source_worktree, "init", "--initial-branch=develop")
    configure_identity(source_worktree)
    (source_worktree / "app.txt").write_text("develop\n", encoding="utf-8")
    git(source_worktree, "add", "app.txt")
    git(source_worktree, "commit", "-m", "feat: develop 历史")
    git(source_worktree, "switch", "--orphan", "main")
    (source_worktree / "main.txt").write_text("main\n", encoding="utf-8")
    git(source_worktree, "add", "main.txt")
    git(source_worktree, "commit", "-m", "feat: 独立 main 历史")
    git(source_worktree, "switch", "develop")
    source_bare = tmp_path / "source.git"
    git(tmp_path, "clone", "--bare", str(source_worktree), str(source_bare))

    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "conflict"
    git(tmp_path, "clone", str(source_bare), str(project_root))
    repository = LocalProjectRepository.for_project(user_home, project_root, 25)

    with pytest.raises(LocalGitError, match="main 指向另一份历史"):
        repository.migrate_from(source_bare.as_uri())

    assert repository.exists() is False

def test_missing_visible_directory_is_rebuilt_from_main(tmp_path: Path) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "tracked.txt").write_text("main\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 10)
    repository.bootstrap()

    shutil.rmtree(project_root)
    result = repository.materialize()

    assert result.state == "updated"
    assert (project_root / "tracked.txt").read_text(encoding="utf-8") == "main\n"


def test_stale_main_push_is_rejected_and_task_conflict_is_detected(
    tmp_path: Path,
) -> None:
    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    project_root.mkdir(parents=True)
    (project_root / "shared.txt").write_text("base\n", encoding="utf-8")
    repository = LocalProjectRepository.for_project(user_home, project_root, 9)
    repository.bootstrap()

    first = tmp_path / "first"
    second = tmp_path / "second"
    git(tmp_path, "clone", repository.file_url, str(first))
    git(tmp_path, "clone", repository.file_url, str(second))
    for clone in (first, second):
        configure_identity(clone)

    (first / "shared.txt").write_text("first\n", encoding="utf-8")
    git(first, "add", "shared.txt")
    git(first, "commit", "-m", "feat: 第一项变更")
    first_head = git(first, "rev-parse", "HEAD")
    git(first, "push", "origin", "HEAD:task/1")

    (second / "shared.txt").write_text("second\n", encoding="utf-8")
    git(second, "add", "shared.txt")
    git(second, "commit", "-m", "feat: 第二项变更")
    second_head = git(second, "rev-parse", "HEAD")
    git(second, "push", "origin", "HEAD:task/2")

    git(first, "switch", "main")
    git(first, "merge", "--no-ff", first_head, "-m", "merge: 第一项变更")
    git(first, "push", "origin", "main")
    main_after_first = repository.resolve_ref("refs/heads/main")
    assert repository.mergeability(main_after_first, second_head) == "conflict"

    git(second, "switch", "main")
    (second / "stale.txt").write_text("stale\n", encoding="utf-8")
    git(second, "add", "stale.txt")
    git(second, "commit", "-m", "feat: 过期主分支提交")
    stale_push = subprocess.run(
        ["git", "push", "origin", "main"],
        cwd=second,
        capture_output=True,
        text=True,
        check=False,
    )
    assert stale_push.returncode != 0
    assert repository.resolve_ref("refs/heads/main") == main_after_first
