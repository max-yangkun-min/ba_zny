"""Board generations use the durable runner queue and retain their worktree."""

from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4
import os

from alembic import command
import pytest
import sqlalchemy as sa

from blade_agent.host.agent_board.models import AgentBoardTaskStatus
from blade_agent.host.agent_board.task_workspace import TaskWorkspace
from blade_agent.host.db import _alembic_config
from blade_agent.server.routes import _agent_board_task_runs as board
from blade_agent.server.routes._agent_board_upgrade import reconcile_legacy_runs


@pytest.mark.parametrize("backend", ["sqlite", "postgres"])
def test_upgrade_board_columns_and_reconcile_old_runs(tmp_path, backend):
    admin = schema = None
    url = f"sqlite:///{tmp_path / 'board.db'}"
    if backend == "postgres":
        raw_url = os.environ.get("BLADE_AGENT_TEST_PG_URL")
        if not raw_url:
            pytest.skip("set BLADE_AGENT_TEST_PG_URL")
        admin = sa.create_engine(raw_url.replace("postgresql://", "postgresql+psycopg://"))
        schema = "board_" + uuid4().hex
        with admin.begin() as conn:
            conn.exec_driver_sql(f"CREATE SCHEMA {schema}")
        url = admin.url.update_query_dict({"options": f"-csearch_path={schema}"})
    engine = sa.create_engine(url)
    try:
        with engine.connect() as conn:
            config = _alembic_config(engine.url.render_as_string(hide_password=False))
            config.attributes["connection"] = conn
            command.upgrade(config, "d4673a1b2c3d")
            conn.execute(sa.text(
                "INSERT INTO agent_board_project(id,user_id,name,description,workspace_path,create_mode,status,created_at,updated_at,workspace_key) "
                "VALUES(1,'u','board','','/root/project','blank','running','created','unchanged','board-workspace')"
            ))
            statuses = ("unassigned", "in_progress", "review", "done", "in_progress", "in_progress")
            for i, status in enumerate(statuses, 1):
                conn.execute(sa.text(
                    "INSERT INTO agent_board_task(id,project_id,title,status,assignee_type,assignee_name,created_at,updated_at) "
                    "VALUES(:id,1,'task',:status,'agent','agent','created','unchanged')"
                ), {"id": i, "status": status})
            for task, state, sid, rid in [(2, "queued", None, None), (5, "running", "live", "r5"), (6, "stopping", "ended", "r6")]:
                conn.execute(sa.text(
                    "INSERT INTO agent_board_task_run(id,project_id,task_id,generation,state,session_id,runner_run_id,created_at,updated_at) "
                    "VALUES(:id,1,:id,1,:state,:sid,:rid,'created','unchanged')"
                ), {"id": task, "state": state, "sid": sid, "rid": rid})
                conn.execute(sa.text("UPDATE agent_board_task SET active_run_id=:id,session_id=:sid WHERE id=:id"),
                             {"id": task, "sid": sid})
            conn.execute(sa.text(
                "CREATE TABLE IF NOT EXISTS session_run_terminals(session_id TEXT,run_id TEXT,status TEXT,finish_reason TEXT)"
            ))
            conn.execute(sa.text(
                "INSERT INTO session_run_terminals VALUES('ended','r6','completed','end_turn')"
            ))
            conn.execute(sa.text(
                "CREATE TABLE IF NOT EXISTS session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT)"
            ))
            conn.commit()
            command.upgrade(config, "head")
            assert conn.execute(sa.text("SELECT status FROM agent_board_task ORDER BY id")).scalars().all() == [
                "todo", "running", "ended", "archive", "running", "running",
            ]
        histories = {"live": [{"kind": "run_start", "run_id": "r5"}], "ended": []}
        assert reconcile_legacy_runs(engine, histories.__getitem__, lambda sid: sid == "live") == 3
        assert reconcile_legacy_runs(engine, histories.__getitem__, lambda sid: sid == "live") == 0
        with engine.connect() as conn:
            assert conn.execute(sa.text("SELECT status FROM agent_board_task ORDER BY id")).scalars().all() == [
                "todo", "ended", "ended", "archive", "running", "ended",
            ]
            assert conn.execute(sa.text("SELECT DISTINCT updated_at FROM agent_board_task")).scalars().all() == ["unchanged"]
            assert conn.execute(sa.text("SELECT state FROM agent_board_task_run ORDER BY id")).scalars().all() == [
                "interrupted", "", "completed",
            ]
            assert conn.execute(sa.text("SELECT COUNT(*) FROM queued_chat_messages")).scalar_one() == 0
    finally:
        engine.dispose()
        if admin:
            with admin.begin() as conn:
                conn.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
            admin.dispose()


@pytest.mark.asyncio
async def test_followup_uses_existing_session_and_generation(monkeypatch, tmp_path):
    project = SimpleNamespace(id=2, user_id="owner", owner_session_id=None, workspace_path="/root/project")
    workspace = TaskWorkspace("shared_workspace", "/root/project", "non_git")
    task = SimpleNamespace(id=9, title="核对金额", description="本月", project_id=2, session_id="existing",
                           execution_json=workspace.to_json(), active_run_id=4, status=AgentBoardTaskStatus.ENDED)
    store = SimpleNamespace(get_task=lambda *_: task, add_task_event=lambda **_: None)
    manager = SimpleNamespace(index=SimpleNamespace(get=lambda _: object()))
    engine = SimpleNamespace(session_manager=manager, ensure_user_home_async=AsyncMock())
    client = SimpleNamespace(request=AsyncMock(return_value={"run_id": 5}))
    monkeypatch.setattr(board, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(board, "get_engine", lambda: engine)
    monkeypatch.setattr(board, "get_runner_internal_client", lambda: client)
    monkeypatch.setattr(board, "project_runtime", AsyncMock(return_value=SimpleNamespace(host_home=tmp_path)))
    await board.dispatch_task(task, project, actor="member", instruction="补充上月")
    path, payload = client.request.await_args.args
    assert path == "board-dispatch"
    assert (payload["session_id"], payload["previous_run_id"], payload["actor"]) == ("existing", 4, "member")
    assert "补充上月" in payload["message"]
    assert "submit_result" not in payload["message"]
    await board.stop_task_run(task)
    client.request.assert_awaited_with("board-stop", {"session_id": "existing"})


@pytest.mark.asyncio
async def test_dirty_worktree_requires_confirmation_and_preserves_branch(monkeypatch, tmp_path):
    from blade_agent.host.agent_board.git_runner import LocalGitRunner
    from blade_agent.host.agent_board.task_workspace import prepare_task_workspace

    repo = tmp_path / "project"
    repo.mkdir()
    git = LocalGitRunner()
    await git.run(repo, "init")
    await git.run(repo, "config", "user.name", "Test")
    await git.run(repo, "config", "user.email", "test@example.invalid")
    (repo / "readme.txt").write_text("first")
    await git.run(repo, "add", ".")
    await git.run(repo, "commit", "-m", "initial")
    workspace = await prepare_task_workspace(
        git=git, user_home=tmp_path, project_workspace=repo, visible_project_workspace="/root/project",
        project_id=2, task_id=9,
    )
    root = tmp_path / workspace.worktree_root.removeprefix("/root/")
    (root / "draft.txt").write_text("keep me")
    task = SimpleNamespace(id=9, project_id=2, session_id="existing", active_run_id=4, execution_json=workspace.to_json())
    store = SimpleNamespace(get_task=lambda *_: task, get=lambda _: SimpleNamespace(user_id="owner"))
    monkeypatch.setattr(board, "get_agent_board_store", lambda: store)
    monkeypatch.setattr(board, "project_runtime", AsyncMock(return_value=SimpleNamespace(host_home=tmp_path, user_id=None)))
    request = {"task_id": 9, "project_id": 2, "session_id": "existing", "previous_run_id": 4}
    assert await board.guarded_board_cleanup(request) == {"removed": False, "workspace_path": workspace.worktree_root}
    assert (root / "draft.txt").read_text() == "keep me"
    assert await board.guarded_board_cleanup({**request, "confirm_dirty": True}) == {"removed": True}
    assert not root.exists()
    assert await git.run(repo, "rev-parse", "--verify", workspace.branch)
