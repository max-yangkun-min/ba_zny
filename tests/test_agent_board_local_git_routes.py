from __future__ import annotations

import asyncio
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


@pytest.mark.asyncio
async def test_async_merge_dispatch_is_recorded_only_after_chat_succeeds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = SimpleNamespace(id=7, user_id="u1")
    task = SimpleNamespace(id=9, title="合并测试", origin_session_id=None)
    revision = {"branch": "task/9", "revision": 1, "head_sha": "abc123"}
    recorded: list[str] = []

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
