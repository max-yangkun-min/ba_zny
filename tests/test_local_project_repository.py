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
    git(source_worktree, "branch", "task/123")
    source_bare = tmp_path / "gitea.git"
    git(tmp_path, "clone", "--bare", str(source_worktree), str(source_bare))

    user_home = tmp_path / "user"
    project_root = user_home / "projects" / "demo"
    git(tmp_path, "clone", str(source_bare), str(project_root))
    repository = LocalProjectRepository.for_project(user_home, project_root, 23)

    first = repository.migrate_from(source_bare.as_uri())

    assert first.created is True
    assert first.default_branch == "main"
    assert first.ref_count == 4
    assert repository.resolve_ref("refs/heads/develop") == git(
        source_worktree, "rev-parse", "develop"
    )
    assert repository.resolve_ref("refs/heads/release") == git(
        source_worktree, "rev-parse", "release"
    )
    assert repository.resolve_ref("refs/tags/v1.0.0") == git(
        source_worktree, "rev-parse", "v1.0.0"
    )
    assert repository.resolve_ref("refs/heads/task/123", required=False) == ""
    assert repository.resolve_ref("refs/blade/imported/heads/task/123") == git(
        source_worktree, "rev-parse", "task/123"
    )
    assert repository.list_task_branches() == {}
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
    assert repository.resolve_ref("refs/blade/imported/heads/task/123") == git(
        source_worktree, "rev-parse", "task/123"
    )
    assert repository.list_task_branches() == {}
    assert repository.resolve_ref("refs/heads/release", required=False) == ""
    assert repository.resolve_ref("refs/tags/v1.0.0", required=False) == ""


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
