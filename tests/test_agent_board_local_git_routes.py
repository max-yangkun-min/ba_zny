from __future__ import annotations

import asyncio
import base64
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.agent_board.models import AgentBoardTaskStatus
from blade_agent.host.agent_board.local_git import (
    LocalGitError,
    LocalProjectRepository,
    revision_ref,
)
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db
from blade_agent.server.routes import agent_board_changes
from blade_agent.server.routes.agent_board import (
    _migration_git_env,
    _migration_source,
    _sanitize_git_url,
)
from blade_agent.server.routes.agent_board_changes import record_task_revision
from blade_agent.server.routes.agent_board_changes import project_repository


def _git(cwd: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr or result.stdout
    return result.stdout.strip()


def _auth(user_id: str) -> dict[str, str]:
    get_user_db().ensure_casdoor_user(user_id, f"user-{user_id}")
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def test_migration_credentials_are_not_persisted() -> None:
    source_url, username, password = _sanitize_git_url(
        "https://alice:p%40ss@gitea.example/team/repo.git"
    )

    assert source_url == "https://gitea.example/team/repo.git"
    assert username == "alice"
    assert password == "p@ss"
    user_db = SimpleNamespace(get_env_bucket=lambda *_args: {})
    env = _migration_git_env(
        source_url,
        "u1",
        user_db,
        {},
        inline_username=username,
        inline_password=password,
    )
    assert env is not None
    expected = base64.b64encode(b"alice:p@ss").decode()
    assert env["GIT_CONFIG_VALUE_0"] == f"Authorization: Basic {expected}"

    ssh_url, ssh_username, ssh_password = _sanitize_git_url(
        "ssh://alice:secret@gitea.example/team/repo.git"
    )
    assert ssh_url == "ssh://alice@gitea.example/team/repo.git"
    assert ssh_username == "alice"
    assert ssh_password == "secret"
    assert _migration_git_env(ssh_url, "u1", user_db, {}) is None


def test_migration_source_recovers_legacy_url_and_credentials() -> None:
    legacy = {
        "gitea_host": "https://alice:token@gitea.example",
        "gitea_repo": "team/repo.git",
    }
    project = SimpleNamespace(
        source_repo_url="https://gitea.example/team/repo.git"
    )
    repository = SimpleNamespace(worktree_origin=lambda: "")
    source_url, username, password = _migration_source(
        project, repository, legacy
    )

    assert source_url == "https://gitea.example/team/repo.git"
    assert username == "alice"
    assert password == "token"

    source_url, _, _ = _migration_source(
        SimpleNamespace(source_repo_url="team/repo.git"),
        SimpleNamespace(
            worktree_origin=lambda: "https://gitea.example/team/repo.git"
        ),
        {"gitea_repo": "team/repo.git", "gitea_host": ""},
    )
    assert source_url == "https://gitea.example/team/repo.git"


@pytest.mark.asyncio
async def test_local_git_worker_skips_projects_waiting_for_migration(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = SimpleNamespace(id=7, user_id="u1", code_source="gitea")
    store = SimpleNamespace(list_for_user=lambda _user_id: [project])
    user_db = SimpleNamespace(list_user_ids=lambda: ["u1"])
    opened: list[int] = []
    monkeypatch.setattr(agent_board_changes, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(agent_board_changes, "get_user_db", lambda: user_db)
    monkeypatch.setattr(
        agent_board_changes,
        "project_repository",
        lambda item: opened.append(item.id),
    )

    await agent_board_changes.process_local_git_projects_once()

    assert opened == []


def test_change_routes_close_and_restore_are_idempotent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    client = TestClient(create_app(workspace=workspace, skills_path=skills))
    headers = _auth("local-git-user")
    user_home = get_engine().session_manager.local_user_home("local-git-user")
    (user_home / "projects").mkdir(parents=True, exist_ok=True)
    internal_repos = user_home / "projects" / ".repos"
    internal_events = internal_repos / ".events"
    internal_events.mkdir(parents=True)
    for broad_source in (
        "/root",
        "/root/projects",
        "/root/projects/.repos",
        "/root/projects/.repos/.events",
    ):
        rejected = client.post(
            "/api/agent-board/projects",
            headers=headers,
            json={
                "name": "不应创建的项目",
                "description": "",
                "create_mode": "local",
                "source_path": broad_source,
            },
        )
        assert rejected.status_code == 400, rejected.text
    assert get_agent_board_store().list_for_user("local-git-user") == []

    response = client.post(
        "/api/agent-board/projects",
        headers=headers,
        json={
            "name": "Local Git App",
            "description": "",
            "create_mode": "blank",
        },
    )
    assert response.status_code == 200, response.text
    project_id = response.json()["id"]
    store = get_agent_board_store()
    project = store.get_for_user(project_id, "local-git-user")
    assert project is not None
    repository = project_repository(project)
    failed_file = repository.project_root / "failed.txt"
    failed_file.write_text("draft\n", encoding="utf-8")
    _git(repository.project_root, "add", "failed.txt")
    task_ids_before_failure = {item.id for item in store.list_tasks(project_id)}

    def fail_publish(self, task_id, message):  # noqa: ANN001, ANN202, ARG001
        raise LocalGitError("模拟发布失败")

    with monkeypatch.context() as patch:
        patch.setattr(LocalProjectRepository, "publish_staged_changes", fail_publish)
        failed_publish = client.post(
            f"/api/agent-board/projects/{project_id}/git/commit-push",
            headers=headers,
            json={"message": "feat: 模拟网页发布失败"},
        )
    assert failed_publish.status_code == 409, failed_publish.text
    assert {item.id for item in store.list_tasks(project_id)} == task_ids_before_failure
    _git(repository.project_root, "reset", "--hard", "HEAD")
    failed_file.unlink(missing_ok=True)

    task = store.create_task(
        project_id,
        title="实现本地变更",
        status=AgentBoardTaskStatus.REVIEW,
        assignee_type="agent",
        assignee_name="default",
    )

    clone = tmp_path / "task-clone"
    _git(tmp_path, "clone", repository.file_url, str(clone))
    _git(clone, "config", "user.name", "Test Agent")
    _git(clone, "config", "user.email", "test@blade.local")
    _git(clone, "switch", "-c", f"task/{task.id}", "origin/main")
    (clone / "feature.txt").write_text("done\n", encoding="utf-8")
    _git(clone, "add", "feature.txt")
    _git(clone, "commit", "-m", "feat: 完成本地变更")
    _git(clone, "push", "origin", f"HEAD:task/{task.id}")
    revision = record_task_revision(project, task)
    assert revision is not None

    change_url = f"/api/agent-board/projects/{project_id}/changes/{task.id}"
    first_head = revision["head_sha"]
    assert repository.resolve_ref(revision_ref(task.id, 1)) == first_head

    (clone / "follow-up.txt").write_text("revision 2\n", encoding="utf-8")
    _git(clone, "add", "follow-up.txt")
    _git(clone, "commit", "-m", "feat: 补充本地变更")
    _git(clone, "push", "origin", f"HEAD:task/{task.id}")
    second_head = _git(clone, "rev-parse", "HEAD")

    stale_merge = client.post(
        f"{change_url}/merge",
        headers=headers,
        json={"revision": 1, "head_sha": first_head},
    )
    assert stale_merge.status_code == 409, stale_merge.text
    stale_diff = client.get(
        f"{change_url}/diff",
        headers=headers,
        params={"revision": 1, "head_sha": first_head},
    )
    assert stale_diff.status_code == 409, stale_diff.text
    stale_close = client.post(
        f"{change_url}/close",
        headers=headers,
        json={"revision": 1, "head_sha": first_head},
    )
    assert stale_close.status_code == 409, stale_close.text
    assert repository.resolve_ref(f"refs/heads/task/{task.id}") == second_head

    change = client.get(change_url, headers=headers)
    assert change.status_code == 200, change.text
    assert change.json()["lifecycle"] == "review"
    assert change.json()["revision"] == 2
    assert change.json()["head_sha"] == second_head
    delivered_at = change.json()["delivered_at"]
    current_diff = client.get(
        f"{change_url}/diff",
        headers=headers,
        params={"revision": 2, "head_sha": second_head},
    )
    assert current_diff.status_code == 200, current_diff.text
    assert repository.resolve_ref(revision_ref(task.id, 1)) == first_head
    assert repository.resolve_ref(revision_ref(task.id, 2)) == second_head
    revision_events = [
        event
        for event in store.list_task_events(project_id, task.id)
        if event.kind == "change_revision"
    ]
    assert len(revision_events) == 2
    assert delivered_at == revision_events[-1].created_at
    assert store.update_task(
        task.id, project_id, title="更新任务标题但不改变交付时间"
    ) is not None
    refreshed_change = client.get(change_url, headers=headers)
    assert refreshed_change.status_code == 200, refreshed_change.text
    assert refreshed_change.json()["delivered_at"] == delivered_at

    comment = client.post(
        f"/api/agent-board/projects/{project_id}/board-tasks/{task.id}/comments",
        headers=headers,
        json={"message": "请补充测试说明"},
    )
    assert comment.status_code == 200, comment.text
    review_event = next(
        event
        for event in reversed(store.list_task_events(project_id, task.id))
        if event.kind == "review_comment"
    )
    assert review_event.actor == "user"

    for linked_session in store.list_sessions(project_id):
        store.remove_session(project_id, linked_session.session_id)
    for _ in range(2):
        merge = client.post(
            f"{change_url}/merge",
            headers=headers,
            json={"revision": 2, "head_sha": second_head},
        )
        assert merge.status_code == 200, merge.text
        assert merge.json()["state"] == "queued"
    merge_events = [
        event
        for event in store.list_task_events(project_id, task.id)
        if event.kind == "merge_requested"
    ]
    assert len(merge_events) == 1

    for _ in range(2):
        close = client.post(
            f"{change_url}/close",
            headers=headers,
            json={"revision": 2, "head_sha": second_head},
        )
        assert close.status_code == 200, close.text
        assert close.json()["state"] == "closed"
    assert client.get(change_url, headers=headers).json()["lifecycle"] == "closed"
    assert (
        client.post(
            f"{change_url}/merge",
            headers=headers,
            json={"revision": 2, "head_sha": second_head},
        ).status_code
        == 409
    )

    dispatched_task_ids: list[int] = []

    async def capture_dispatch(*args):  # noqa: ANN002, ANN202
        dispatched_task_ids.append(args[1].id)
        return "delivered"

    monkeypatch.setattr(
        agent_board_changes, "_dispatch_merge_request", capture_dispatch
    )
    asyncio.run(agent_board_changes.process_local_git_projects_once())
    assert task.id not in dispatched_task_ids

    for _ in range(2):
        restore = client.post(f"{change_url}/restore", headers=headers)
        assert restore.status_code == 200, restore.text
        assert restore.json()["state"] == "review"
    assert client.get(change_url, headers=headers).json()["lifecycle"] == "review"


def test_gitea_project_migration_is_atomic_and_dirty_safe(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    client = TestClient(create_app(workspace=workspace, skills_path=skills))
    headers = _auth("migration-user")
    store = get_agent_board_store()
    user_home = get_engine().session_manager.local_user_home("migration-user")

    source_worktree = tmp_path / "gitea-worktree"
    source_worktree.mkdir()
    _git(source_worktree, "init", "--initial-branch=main")
    _git(source_worktree, "config", "user.name", "Gitea User")
    _git(source_worktree, "config", "user.email", "gitea@blade.local")
    (source_worktree / "app.txt").write_text("source\n", encoding="utf-8")
    _git(source_worktree, "add", "app.txt")
    _git(source_worktree, "commit", "-m", "feat: Gitea 历史")
    _git(source_worktree, "tag", "v1")
    source_bare = tmp_path / "gitea.git"
    _git(tmp_path, "clone", "--bare", str(source_worktree), str(source_bare))

    clean = store.create(
        user_id="migration-user",
        name="待迁移项目",
        description="",
        dir_path="/root/projects/p-clean",
        create_mode="local",
    )
    clean_root = user_home / "projects" / "p-clean"
    clean_root.parent.mkdir(parents=True, exist_ok=True)
    _git(tmp_path, "clone", str(source_bare), str(clean_root))
    _git(
        clean_root,
        "remote",
        "set-url",
        "origin",
        "https://example.invalid/temporary-fork.git",
    )
    store.set_code_source_for_user(
        clean.id,
        "migration-user",
        "gitea",
        source_repo_url=source_bare.as_uri(),
        expected_source="local_git",
    )

    migrated = client.post(
        f"/api/agent-board/projects/{clean.id}/migrate-to-local-git",
        headers=headers,
    )

    assert migrated.status_code == 200, migrated.text
    assert migrated.json()["state"] == "migrated"
    assert migrated.json()["ref_count"] == 2
    clean_after = store.get_for_user(clean.id, "migration-user")
    assert clean_after is not None
    assert clean_after.code_source == "local_git"
    clean_repo = LocalProjectRepository.for_project(user_home, clean_root, clean.id)
    assert clean_repo.resolve_ref("refs/tags/v1") == _git(
        source_worktree, "rev-parse", "v1"
    )
    assert _git(clean_root, "remote", "get-url", "origin") == clean_repo.file_url

    repeated = client.post(
        f"/api/agent-board/projects/{clean.id}/migrate-to-local-git",
        headers=headers,
    )
    assert repeated.status_code == 200, repeated.text
    assert repeated.json()["state"] == "already_migrated"

    dirty = store.create(
        user_id="migration-user",
        name="有现场的项目",
        description="",
        dir_path="/root/projects/p-dirty",
        create_mode="local",
    )
    dirty_root = user_home / "projects" / "p-dirty"
    _git(tmp_path, "clone", str(source_bare), str(dirty_root))
    (dirty_root / "app.txt").write_text("local draft\n", encoding="utf-8")
    store.set_code_source_for_user(
        dirty.id,
        "migration-user",
        "gitea",
        source_repo_url=source_bare.as_uri(),
        expected_source="local_git",
    )

    blocked = client.post(
        f"/api/agent-board/projects/{dirty.id}/migrate-to-local-git",
        headers=headers,
    )

    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["detail"]["state"] == "worktree_dirty"
    blocked_sync = client.post(
        f"/api/agent-board/projects/{dirty.id}/sync-repo",
        headers=headers,
    )
    assert blocked_sync.status_code == 409
    dirty_after = store.get_for_user(dirty.id, "migration-user")
    assert dirty_after is not None
    assert dirty_after.code_source == "gitea"
    dirty_repo = LocalProjectRepository.for_project(user_home, dirty_root, dirty.id)
    assert dirty_repo.exists()
    assert _git(dirty_root, "remote", "get-url", "origin") == str(source_bare)
    assert (dirty_root / "app.txt").read_text(encoding="utf-8") == "local draft\n"

    diverged = store.create(
        user_id="migration-user",
        name="有本地提交的项目",
        description="",
        dir_path="/root/projects/p-diverged",
        create_mode="local",
    )
    diverged_root = user_home / "projects" / "p-diverged"
    _git(tmp_path, "clone", str(source_bare), str(diverged_root))
    _git(diverged_root, "config", "user.name", "Local User")
    _git(diverged_root, "config", "user.email", "local@blade.local")
    (diverged_root / "local.txt").write_text("not pushed\n", encoding="utf-8")
    _git(diverged_root, "add", "local.txt")
    _git(diverged_root, "commit", "-m", "feat: 仅本地提交")
    store.set_code_source_for_user(
        diverged.id,
        "migration-user",
        "gitea",
        source_repo_url=source_bare.as_uri(),
        expected_source="local_git",
    )

    diverged_response = client.post(
        f"/api/agent-board/projects/{diverged.id}/migrate-to-local-git",
        headers=headers,
    )

    assert diverged_response.status_code == 409, diverged_response.text
    assert diverged_response.json()["detail"]["state"] == "worktree_diverged"
    diverged_after = store.get_for_user(diverged.id, "migration-user")
    assert diverged_after is not None
    assert diverged_after.code_source == "gitea"
    assert _git(diverged_root, "remote", "get-url", "origin") == str(source_bare)


@pytest.mark.asyncio
async def test_async_merge_dispatch_is_recorded_only_after_chat_succeeds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = SimpleNamespace(id=7, user_id="u1")
    task = SimpleNamespace(id=9, title="合并测试", origin_session_id=None)
    revision = {"branch": "task/9", "revision": 1, "head_sha": "abc123"}
    recorded: list[str] = []
    prepared: list[tuple[int, str]] = []

    class FakeEngine:
        def __init__(self) -> None:
            self.should_fail = True
            self.calls = 0
            self.started = asyncio.Event()
            self.release = asyncio.Event()
            self.finished = asyncio.Event()

        def _has_running_chat(self, session_id: str) -> bool:  # noqa: ARG002
            return False

        async def chat(self, *args, **kwargs) -> None:  # noqa: ANN002, ANN003
            assert prepared[-1] == (project.id, "main")
            self.calls += 1
            self.started.set()
            await self.release.wait()
            self.finished.set()
            if self.should_fail:
                raise RuntimeError("模拟投递失败")

    engine = FakeEngine()
    monkeypatch.setattr(agent_board_changes, "_main_session", lambda *args: "main")
    monkeypatch.setattr(agent_board_changes, "get_engine", lambda: engine)
    monkeypatch.setattr(agent_board_changes, "get_socketio_server", lambda: object())
    monkeypatch.setattr(
        agent_board_changes, "create_socket_bridge", lambda *args: object()
    )
    monkeypatch.setattr(
        agent_board_changes,
        "_mark_merge_dispatched",
        lambda _task, head_sha: recorded.append(head_sha),
    )

    async def fake_prepare(item, session_id, branch="main"):  # noqa: ANN001, ANN202
        assert session_id == "main"
        prepared.append((item.id, branch))
        return {"branch": branch, "head_sha": "main-sha"}

    monkeypatch.setattr(
        agent_board_changes, "_prepare_project_session_repository", fake_prepare
    )

    state = await agent_board_changes._dispatch_merge_request(project, task, revision)
    assert state == "delivered"
    await engine.started.wait()
    repeated_state = await agent_board_changes._dispatch_merge_request(
        project, task, revision
    )
    assert repeated_state == "delivered"
    assert engine.calls == 1
    assert recorded == []
    engine.release.set()
    await engine.finished.wait()
    await asyncio.sleep(0)
    assert recorded == []
    dispatch_key = (project.id, task.id, revision["head_sha"])
    assert dispatch_key not in agent_board_changes._merge_dispatches_in_flight

    engine.should_fail = False
    engine.started = asyncio.Event()
    engine.release = asyncio.Event()
    engine.finished.clear()
    await agent_board_changes._dispatch_merge_request(project, task, revision)
    await engine.started.wait()
    engine.release.set()
    await engine.finished.wait()
    await asyncio.sleep(0)
    assert recorded == ["abc123"]
    assert dispatch_key not in agent_board_changes._merge_dispatches_in_flight


def test_main_session_rejects_session_linked_to_another_project(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = SimpleNamespace(id=7, user_id="u1")
    other_project = SimpleNamespace(id=8, user_id="u1")
    task = SimpleNamespace(origin_session_id="other-main")

    class FakeIndex:
        def get(self, session_id: str) -> SimpleNamespace:
            assert session_id == "other-main"
            return SimpleNamespace(user_id="u1", is_headless=False)

    class FakeStore:
        def list_sessions(self, project_id: int) -> list[object]:
            assert project_id == project.id
            return []

        def get_by_session(self, session_id: str) -> SimpleNamespace:
            assert session_id == "other-main"
            return other_project

    engine = SimpleNamespace(session_manager=SimpleNamespace(index=FakeIndex()))
    monkeypatch.setattr(agent_board_changes, "get_engine", lambda: engine)
    monkeypatch.setattr(agent_board_changes, "get_agent_board_store", FakeStore)

    assert agent_board_changes._main_session(project, task) is None


@pytest.mark.asyncio
async def test_busy_main_session_keeps_merge_request_queued(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = SimpleNamespace(id=7, user_id="u1")
    task = SimpleNamespace(id=9, title="合并测试", origin_session_id=None)
    revision = {"branch": "task/9", "revision": 1, "head_sha": "abc123"}
    engine = SimpleNamespace(_has_running_chat=lambda _session_id: True)
    monkeypatch.setattr(agent_board_changes, "_main_session", lambda *_args: "main")
    monkeypatch.setattr(agent_board_changes, "get_engine", lambda: engine)

    state = await agent_board_changes._dispatch_merge_request(project, task, revision)

    assert state == "queued"
