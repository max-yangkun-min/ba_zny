"""Public checkout through the real Go writer and Python maintenance callback."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
import socket
import subprocess
from types import SimpleNamespace

from fastapi import FastAPI
import httpx
import pytest
import pytest_asyncio
import uvicorn

from blade_agent.host.sessions import SessionManager
from blade_agent.host.sessions.image_migration import try_history_guard
from blade_agent.server import deps, runner_maintenance, service_auth
from blade_agent.server.routes import sessions
from blade_agent.server.runner_adapter import RunnerAdapter
from blade_agent.server.runner_client import RunnerInternalClient
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


@pytest.fixture(scope="module")
def checkpoint_binary(tmp_path_factory):
    binary = tmp_path_factory.mktemp("checkpoint-go") / "server.test"
    result = subprocess.run(["go", "test", "-c", "-o", str(binary), "./internal/server"],
                            cwd=Path(__file__).parents[1] / "ba", capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stderr
    return binary


@pytest_asyncio.fixture
async def checkpoint_service(tmp_path, monkeypatch, checkpoint_binary):
    manager = SessionManager(tmp_path / "workspace")
    bind_offline_history(manager)
    manager.create_session("s1", "checkout fixture", user_id="u")
    store = manager.history_store("s1")
    user = store.append({"kind": "message", "id": "msg:user", "message": {"role": "user", "content": "fixture input"}})
    assistant = store.append({"kind": "message", "id": "msg:assistant", "message": {"role": "assistant", "content": "fixture output"}})
    engine = make_context_engine(tmp_path, manager)
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    service_auth.configure(manager.workspace)
    service_auth._load_or_create_key()
    app = FastAPI()
    app.include_router(sessions.router)
    app.include_router(runner_maintenance.router)
    app.dependency_overrides[sessions.get_current_user_id] = lambda: "u"
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    python_url = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    python_task = asyncio.create_task(server.serve(sockets=[listener]))
    process = None
    runner_client = None
    try:
        async with asyncio.timeout(5):
            while not server.started:
                await asyncio.sleep(0.01)
        ready = tmp_path / "go-ready"
        process = await asyncio.create_subprocess_exec(
            str(checkpoint_binary), "-test.run=^TestCheckpointFixtureServer$", "-test.v",
            env={**os.environ, "BLADE_CHECKPOINT_WORKSPACE": str(manager.workspace),
                 "BLADE_CHECKPOINT_PYTHON_URL": python_url, "BLADE_CHECKPOINT_READY_FILE": str(ready)},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        async with asyncio.timeout(10):
            while not ready.exists():
                if process.returncode is not None:
                    stdout, stderr = await process.communicate()
                    pytest.fail(stdout.decode() + stderr.decode())
                await asyncio.sleep(0.01)
        go_url = ready.read_text()
        runner_client = RunnerInternalClient(go_url)
        engine.set_runner(RunnerAdapter(engine, None, runner_client, None))
        errors = []

        async def record_error(response):
            if response.is_error:
                await response.aread()
                errors.append((response.status_code, response.text))

        runner_client._client.event_hooks["response"].append(record_error)
        async with httpx.AsyncClient(base_url=python_url) as public, httpx.AsyncClient(base_url=go_url) as history:
            yield SimpleNamespace(public=public, history=history, manager=manager,
                                  user=user, assistant=assistant, errors=errors, engine=engine,
                                  runner_client=runner_client)
    finally:
        if runner_client is not None:
            await runner_client.close()
        if process is not None:
            stdout, stderr = await asyncio.wait_for(process.communicate(), 10)
            assert process.returncode == 0, stdout.decode() + stderr.decode()
        server.should_exit = True
        await asyncio.wait_for(python_task, 5)
        listener.close()


@pytest.mark.parametrize("target,position,linear,expected_tip", [
    ("user", "before", False, None),
    ("assistant", "before", False, "msg:user"),
    ("user", "turn_end", False, "msg:assistant"),
    ("assistant", "before", True, "msg:user"),
])
async def test_public_checkout_accepts_real_history_node(checkpoint_service, monkeypatch, target, position, linear, expected_tip):
    fixture = checkpoint_service
    prepare = fixture.engine._prepare_checkpoint_owned
    locked = []

    async def check_owned(*args):
        with try_history_guard(fixture.manager.history_dir("s1") / "session.jsonl") as acquired:
            locked.append(not acquired)
        return await prepare(*args)

    monkeypatch.setattr(fixture.engine, "_prepare_checkpoint_owned", check_owned)
    history = await fixture.history.get("/api/sessions/s1/history", headers={"Authorization": "Bearer fixture"})
    assert history.status_code == 200, history.text
    nodes = history.json()["nodes"]
    assert any(node["id"] == fixture.user for node in nodes)
    response = await fixture.public.post("/api/sessions/s1/checkout", json={
        "checkpoint_id": getattr(fixture, target), "position": position, "mode": "conversation", "linear": linear,
    })
    assert response.status_code == 200, (response.text, fixture.errors)
    assert response.json()["branch_tip"] == expected_tip
    assert fixture.manager.history_store("s1").active_branch == expected_tip
    assert locked == [True]


async def test_public_checkout_rejects_unknown_id_without_changing_branch(checkpoint_service):
    fixture = checkpoint_service
    response = await fixture.public.post("/api/sessions/s1/checkout", json={
        "checkpoint_id": "msg:missing", "position": "before", "mode": "conversation",
    })
    assert response.status_code == 400, (response.text, fixture.errors)
    assert response.json()["detail"] == "回溯位置不存在或参数无效"
    assert fixture.manager.history_store("s1").active_branch == fixture.assistant


async def test_public_checkout_reports_held_writer_as_conflict(checkpoint_service):
    fixture = checkpoint_service
    with try_history_guard(fixture.manager.history_dir("s1") / "session.jsonl") as acquired:
        assert acquired
        response = await fixture.public.post("/api/sessions/s1/checkout", json={
            "checkpoint_id": fixture.user, "position": "before", "mode": "conversation",
        })
    assert response.status_code == 409, (response.text, fixture.errors)
    assert response.json()["detail"] == "会话正在执行其他操作，请稍后重试"
    assert fixture.manager.history_store("s1").active_branch == fixture.assistant


async def test_public_checkout_keeps_internal_failure_500_without_exposing_its_body(checkpoint_service, monkeypatch):
    fixture = checkpoint_service

    async def fail(*args):
        raise RuntimeError("fixture-private-traceback-and-SQL")

    monkeypatch.setattr(fixture.engine, "_prepare_checkpoint_owned", fail)
    response = await fixture.public.post("/api/sessions/s1/checkout", json={
        "checkpoint_id": fixture.user, "position": "before", "mode": "conversation",
    })
    assert response.status_code == 500, (response.text, fixture.errors)
    assert response.json()["detail"] == "回溯操作失败，请刷新会话后重试"
    assert "fixture-private" not in response.text and "/internal/" not in response.text
    assert fixture.errors[0][0] == 500
    assert "fixture-private" in fixture.errors[0][1]
    assert fixture.manager.history_store("s1").active_branch == fixture.assistant


@pytest.mark.parametrize("content", ["技能推荐内容", "技能推荐\u0085内容"])
async def test_public_switch_branch_restores_context_tip(checkpoint_service, content):
    fixture = checkpoint_service
    context_id = "ctx:skill-recommendations"
    await fixture.runner_client.request("history/write", {
        "session_id": "s1", "command_id": "context-branch", "kind": "AppendRecord",
        "write": {"branch_tip": fixture.assistant, "record": {
            "kind": "context", "id": context_id, "parent_id": fixture.user,
            "loop_name": "root", "message": {"role": "user", "content": content},
            "source": {"kind": "skill-recommendations", "form": "snapshot", "key": "recall"},
            "data": {"contribution_name": "skill-recommendations", "action": "published"},
        }},
    })
    headers = {"Authorization": "Bearer fixture"}
    response = await fixture.history.get("/api/sessions/s1/history", headers=headers)
    assert response.status_code == 200, response.text
    new_tip = response.json()["active_branch"]
    assert new_tip == context_id
    assert new_tip in response.json()["branches"]
    assert any(node["id"] == new_tip and node["kind"] == "context" for node in response.json()["nodes"])
    for tip in (fixture.assistant, new_tip):
        response = await fixture.public.post("/api/sessions/s1/switch-branch", json={"checkpoint_id": tip})
        assert response.status_code == 200, (response.text, fixture.errors)
        assert response.json()["leaf_id"] == tip
    store = fixture.manager.history_store("s1")
    assert store.active_branch == new_tip
    assert store.entries()[-1]["message"]["content"] == content
