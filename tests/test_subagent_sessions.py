"""Durable subagent metadata, intent retries, and managed Git worktrees."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import os
from pathlib import Path
import subprocess
from types import SimpleNamespace
from uuid import uuid4

from alembic import command
from fastapi import HTTPException
import pytest
import sqlalchemy as sa

from blade_agent.host.db import _alembic_config
from blade_agent.host.sessions import SessionManager
from blade_agent.server.routes._runner_subagents import SpawnIntent, prepare_subagent, remove_subagent_worktree
from tests._helpers.history import bind_offline_history


@pytest.mark.parametrize("postgres", [False, True], ids=["sqlite", "postgres"])
def test_subagent_migration_upgrades_previous_head(tmp_path, postgres):
    url = f"sqlite:///{tmp_path / 'subagents.db'}"
    schema = None
    admin = None
    if postgres:
        raw_url = os.environ.get("BLADE_AGENT_TEST_PG_URL")
        if raw_url is None:
            pytest.skip("set BLADE_AGENT_TEST_PG_URL")
        admin = sa.create_engine(raw_url.replace("postgresql://", "postgresql+psycopg://"))
        schema = "subagents_" + uuid4().hex
        with admin.begin() as connection:
            connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
        url = admin.url.update_query_dict({"options": f"-csearch_path={schema}"})
    db = sa.create_engine(url)
    try:
        with db.connect() as connection:
            config = _alembic_config(db.url.render_as_string(hide_password=False))
            config.attributes["connection"] = connection
            command.upgrade(config, "c4464b0a1b2c")
            connection.exec_driver_sql(
                "INSERT INTO sessions(id,intent,created_at,updated_at) VALUES ('parent','parent','2026','2026')"
            )
            connection.commit()
            command.upgrade(config, "d4673a1b2c3d")
            with connection.begin_nested():
                original = connection.exec_driver_sql(
                    "SELECT parent_session_id,subagent_readonly FROM sessions WHERE id='parent'"
                ).one()
                assert original == (None, False)
                insert = sa.text(
                    "INSERT INTO sessions(id,intent,created_at,updated_at,parent_session_id,subagent_name,"
                    "subagent_create_request_id,subagent_readonly) VALUES "
                    "(:id,'child','2026','2026',:parent,:name,:request,TRUE)"
                )
                connection.execute(insert, dict(id="child", parent="parent", name="/root/one", request="request"))
                for name, request in ((None, "new"), (" ", "new"), ("/root/two", None),
                                      ("/root/one", "different"), ("/root/other", "request")):
                    with pytest.raises(sa.exc.IntegrityError), connection.begin_nested():
                        connection.execute(insert, dict(id="other", parent="parent", name=name, request=request))
                connection.execute(insert, dict(id="allowed", parent="another", name="/root/one", request="request"))
            connection.commit()
            command.downgrade(config, "e81ab940c732")
            assert "subagent_name" not in {item["name"] for item in sa.inspect(connection).get_columns("sessions")}
    finally:
        db.dispose()
        if admin is not None:
            with admin.begin() as connection:
                connection.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
            admin.dispose()


@pytest.mark.asyncio
async def test_child_prepare_retries_original_intent_and_protects_dirty_worktree(tmp_path, monkeypatch):
    monkeypatch.delenv("BLADE_AGENT_DATABASE_URL", raising=False)
    home = tmp_path / "home"
    repo = home / "project"
    repo.mkdir(parents=True)
    subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)
    subprocess.run(["git", "-C", str(repo), "-c", "user.name=Tester", "-c", "user.email=test@example.invalid",
                    "commit", "--allow-empty", "-qm", "base"], check=True)
    manager = SessionManager(tmp_path / "sessions")
    bind_offline_history(manager)
    parent, _ = manager.create_session("parent", "plan", user_id="owner", workspace_path=str(repo), model="test-model")

    async def user_home(_user):
        return home

    @asynccontextmanager
    async def sandbox_commands(_user):
        async def execute(script, cwd, _timeout):
            command_line = script.replace("/root/", str(home) + "/")
            directory = home if cwd == "/root" else Path(cwd.replace("/root/", str(home) + "/"))
            proc = await asyncio.create_subprocess_shell(
                command_line, cwd=directory, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            )
            output, _ = await proc.communicate()
            return SimpleNamespace(
                timed_out=False, exit_code=proc.returncode, output=output.decode().replace(str(home), "/root"),
            )
        yield execute

    def create_session(*args, **kwargs):
        for key in ("solution_input", "defer_solution_init"):
            kwargs.pop(key)
        return manager.create_session(kwargs.pop("session_id"), *args, **kwargs)

    engine = SimpleNamespace(
        session_manager=manager, create_session=create_session,
        get_session_solution_snapshot=lambda _: None,
        ensure_user_home_async=user_home, user_sandbox_commands=sandbox_commands,
    )
    intent = SpawnIntent(name="核对", task="检查账目", request_id="first", isolation="worktree")
    result = await prepare_subagent(engine, parent, intent)
    assert result["created"] and result["name"] == "/root/核对"
    child = manager.index.get(result["session_id"])
    assert child.parent_session_id == parent.id
    assert child.subagent_readonly and child.subagent_create_request_id == "first"
    assert child.model == parent.model and not child.session_env
    retry = await prepare_subagent(engine, parent, intent.model_copy(update={"name": "/root/核对"}))
    assert retry == {**result, "created": False}
    for name in ("root/核对", "/root/", "/root/核对/补充", "核对\x7f"):
        with pytest.raises(HTTPException, match="名称必须使用"):
            await prepare_subagent(engine, parent, intent.model_copy(update={"name": name}))
    with pytest.raises(HTTPException, match="创建参数有变化"):
        await prepare_subagent(engine, parent, intent.model_copy(update={"task": "changed"}))
    with pytest.raises(HTTPException, match="已存在"):
        await prepare_subagent(engine, parent, intent.model_copy(update={"request_id": "second"}))
    with pytest.raises(HTTPException, match="不能创建"):
        await prepare_subagent(engine, child, intent)
    dirty = Path(result["workspace_path"].replace("/root/", str(home) + "/")) / "keep-me.txt"
    dirty.write_text("work in progress")
    with pytest.raises(HTTPException, match="已保留"):
        await remove_subagent_worktree(engine, child)
    assert dirty.read_text() == "work in progress"
    dirty.unlink()
    await remove_subagent_worktree(engine, child)
    await remove_subagent_worktree(engine, child)
    assert not dirty.parent.exists()
    subprocess.run(["git", "-C", str(repo), "show-ref", "--verify", f"refs/heads/{result['branch']}"], check=True)
