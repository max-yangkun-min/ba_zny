from __future__ import annotations

import asyncio
import subprocess
import shlex
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import solution_name as routes


@pytest.fixture
def skill_client(tmp_path: Path, monkeypatch):
    workspace = tmp_path / "project with spaces"
    workspace.mkdir()
    calls = []
    state = SimpleNamespace(
        runtime_type="sandbox", result=None, denied=False, prelude=""
    )

    async def run_command(command, *, cwd, timeout):
        calls.append((command, cwd, timeout))
        if state.result is not None:
            return state.result
        proc = await asyncio.to_thread(
            subprocess.run,
            ["sh", "-c", state.prelude + command],
            cwd=cwd,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return ExecuteResult(
            output=proc.stdout + proc.stderr, exit_code=proc.returncode
        )

    def resolve_skill(skill_id, root, **kwargs):
        source = root / "source"
        source.mkdir(parents=True, exist_ok=True)
        (source / "SKILL.md").write_text("# Imported", encoding="utf-8")
        return SimpleNamespace(
            dir_name="source",
            display_name="财务 Node.js",
            skill_id=skill_id,
            description="Imported skill",
        )

    engine = SimpleNamespace(
        get_session_sandbox=lambda sid: workspace,
        session_manager=SimpleNamespace(
            workspace_display_path=lambda sid: str(workspace)
        ),
        skill_registry=SimpleNamespace(resolve_skill=resolve_skill),
        _execution_runtime=SimpleNamespace(
            runtime_for_session=lambda sid: SimpleNamespace(run_command=run_command)
        ),
    )

    def owned(*args):
        if state.denied:
            raise HTTPException(403, "Access denied")

    monkeypatch.setattr(routes, "get_engine", lambda: engine)
    monkeypatch.setattr(routes, "_get_owned_session", owned)
    monkeypatch.setattr(
        routes,
        "get_session_runtime_index",
        lambda: SimpleNamespace(get=lambda sid: state),
    )
    monkeypatch.setattr(
        routes, "get_registry_pat_for_user", lambda *args, **kwargs: None
    )
    app = FastAPI()
    app.include_router(routes.router)
    app.dependency_overrides[routes.get_current_auth] = lambda: AuthenticatedUser(
        user_id="owner",
        username="owner",
        avatar_url=None,
    )
    with TestClient(app) as client:
        yield client, workspace, calls, state


@pytest.mark.process
@pytest.mark.parametrize("profile", ["normal", "login-cd", "exit-trap"])
def test_skill_writes_use_authoritative_workspace_and_preserve_responses(
    skill_client, profile
):
    client, workspace, calls, state = skill_client
    other = workspace.parent / "other project"
    foreign = other / "solution_name" / "skills" / "财务 Node.js"
    foreign.mkdir(parents=True)
    sentinel = foreign / "keep"
    sentinel.write_text("keep")
    if profile == "login-cd":
        state.prelude = (
            f"rm() {{ return 0; }}; echo DELETED; cd {shlex.quote(str(other))}; "
        )
    if profile == "exit-trap":
        state.prelude = "trap 'echo profile-exit' EXIT; "
    prefix = "/api/sessions/session/solution-"
    imported = client.post(prefix + "import-skill", json={"skill_id": "org/accounting"})
    assert imported.status_code == 200, imported.text
    folder = imported.json()["dir_name"]
    target = workspace / "solution_name" / "skills" / folder
    assert (target / "SKILL.md").read_text() == "# Imported"
    assert (target / ".skill_id").read_text() == "org/accounting"
    assert not (workspace / ".tmp_skills" / "source").exists()
    deleted = client.post(prefix + "delete-skill", json={"dir_name": folder})
    assert deleted.json() == {"success": True, "dir_name": folder, "deleted": True}
    assert not target.exists()
    assert (
        client.post(prefix + "delete-skill", json={"dir_name": folder}).status_code
        == 404
    )
    cancelled = client.post(prefix + "cancel-import", json={"dir_name": folder})
    assert cancelled.json() == {"success": True, "dir_name": folder, "deleted": False}
    assert sentinel.read_text() == "keep"
    assert [cwd for _, cwd, _ in calls] == [str(workspace)] * 4
    assert [timeout for _, _, timeout in calls] == [60, 30, 30, 30]


@pytest.mark.parametrize("operation", ["import-skill", "cancel-import", "delete-skill"])
def test_skill_writes_reject_other_owner_and_native_before_mutation(
    skill_client, operation
):
    client, workspace, calls, state = skill_client
    endpoint = f"/api/sessions/session/solution-{operation}"
    body = {"skill_id": "org/skill", "dir_name": "skill"}
    state.denied = True
    assert client.post(endpoint, json=body).status_code == 403
    state.denied = False
    state.runtime_type = "native"
    assert client.post(endpoint, json=body).status_code == 422
    assert not calls
    assert not list(workspace.iterdir())


@pytest.mark.parametrize("operation", ["cancel-import", "delete-skill"])
def test_skill_removal_rejects_traversal_and_does_not_replay_failure(
    skill_client, operation
):
    client, _, calls, state = skill_client
    endpoint = f"/api/sessions/session/solution-{operation}"
    assert client.post(endpoint, json={"dir_name": "../other"}).status_code == 400
    assert not calls
    state.result = ExecuteResult(
        output="daemon disconnected after dispatch", exit_code=1
    )
    assert client.post(endpoint, json={"dir_name": "Node.js"}).status_code == 500
    assert len(calls) == 1
    state.result = ExecuteResult(output="", exit_code=None, timed_out=True)
    expected = 504 if operation == "delete-skill" else 500
    assert client.post(endpoint, json={"dir_name": "Node.js"}).status_code == expected
    assert len(calls) == 2


@pytest.mark.process
@pytest.mark.parametrize("operation", ["import-skill", "cancel-import", "delete-skill"])
def test_profile_exit_cannot_report_success(skill_client, operation):
    client, workspace, calls, state = skill_client
    state.prelude = "exit 0; "
    response = client.post(
        f"/api/sessions/session/solution-{operation}",
        json={"skill_id": "org/accounting", "dir_name": "Node.js"},
    )
    assert response.status_code == 500
    assert "did not confirm completion" in response.json()["detail"]
    assert len(calls) == 1
    assert not (workspace / "solution_name").exists()


@pytest.mark.process
def test_failed_workspace_cd_does_not_delete_in_profile_directory(skill_client):
    client, workspace, calls, state = skill_client
    other = workspace.parent / "other project"
    foreign = other / "solution_name" / "skills" / "Node.js"
    foreign.mkdir(parents=True)
    sentinel = foreign / "keep"
    sentinel.write_text("keep")
    state.prelude = (
        f"cd {shlex.quote(str(other))}; rmdir {shlex.quote(str(workspace))}; "
    )
    response = client.post(
        "/api/sessions/session/solution-delete-skill", json={"dir_name": "Node.js"}
    )
    assert response.status_code == 500
    assert sentinel.read_text() == "keep"
    assert len(calls) == 1
