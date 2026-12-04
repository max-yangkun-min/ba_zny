"""Public replay admission/stop through Socket.IO, REST and the real Go owner."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import socket
import subprocess
from types import SimpleNamespace
from unittest.mock import AsyncMock

from fastapi import FastAPI
import httpx
import pytest
import pytest_asyncio
from redis.asyncio import Redis
import socketio
import uvicorn

from blade_agent.host.sessions import SessionManager
from blade_agent.server import deps, runner_maintenance, runner_input, service_auth, socketio_chat_handlers as chat, socketio_handlers as handlers

from blade_agent.server.routes import sessions, app_cli
from blade_agent.server.runner_adapter import RunnerAdapter
from blade_agent.server.runner_client import RunnerInternalClient
from blade_agent.server.session_message_queue import SessionMessageQueueService, SessionMessageQueueStore
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


@pytest.fixture(scope="module")
def replay_public_binary(tmp_path_factory):
    configured = os.environ.get("BLADE_REPLAY_PUBLIC_BINARY")
    if configured:
        return Path(configured)
    binary = tmp_path_factory.mktemp("replay-go") / "server.test"
    result = subprocess.run(["go", "test", "-c", "-o", str(binary), "./internal/server"], cwd=Path(__file__).parents[1] / "ba", capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stderr
    return binary


@pytest_asyncio.fixture
async def replay_public(tmp_path, monkeypatch, replay_public_binary, request):
    manager = SessionManager(tmp_path / "workspace")
    bind_offline_history(manager)
    manager.create_session("source01", "source", user_id="u")
    history = manager.history_store("source01")
    input_id = history.append({"kind": "message", "message": {"role": "user", "content": "hello"}})
    scenario = getattr(request, "param", None)
    answer = "recorded answer " * (1 if scenario in {"short", "artifact", "remote-artifact"} else 150)
    assistant_id = history.append({"kind": "message", "message": {"role": "assistant", "content": answer}})
    if scenario in {"artifact", "remote-artifact"}:
        history.append_annotation({
            "kind": "post_chat_followup",
            "data": {
                "assistant_entry_id": assistant_id,
                "final_artifacts": [
                    {"kind": "file", "target": "公文.docx", "label": "公文"},
                    {"kind": "file", "target": "link.docx"},
                    {"kind": "file", "target": "missing.docx"},
                    {"kind": "file", "target": "folder.docx"},
                ],
            },
        })
    engine = make_context_engine(tmp_path, manager)
    monkeypatch.setattr(engine, "ensure_user_home_async", AsyncMock())
    monkeypatch.setattr(deps, "get_registry_pat_for_user", lambda *args, **kwargs: None)
    monkeypatch.setattr(app_cli, "reconcile_app_background_refs", AsyncMock())
    monkeypatch.setattr(app_cli, "get_app_cli_runtime", lambda *args, **kwargs: {})
    replay_id = "replay01"
    manager.create_session(replay_id, "replay", user_id="u")
    manager.update_replay_state(replay_id, {"source_session_id": "source01", "status": "replay", "speed": 5,
                                           "mode": "sandbox_files_only", "on_mismatch": "ask", "next_source_entry_id": input_id})
    background = {}
    queue = SessionMessageQueueService(SessionMessageQueueStore(manager.workspace / ".sessions.db"))


    for module in (handlers, chat, deps, sessions):
        if hasattr(module, "get_engine"):
            monkeypatch.setattr(module, "get_engine", lambda: engine)

        if hasattr(module, "get_session_message_queue"):
            monkeypatch.setattr(module, "get_session_message_queue", lambda: queue)
    monkeypatch.setattr(handlers, "get_background_sessions", lambda: background)
    monkeypatch.setattr(handlers, "_license_ok", AsyncMock(return_value=True))
    monkeypatch.setattr(chat, "_license_ok", AsyncMock(return_value=True))
    monkeypatch.setattr(chat, "get_app_cli_runtime", lambda *args, **kwargs: {})
    monkeypatch.setattr(chat, "get_runtime_env_store", lambda: deps.RuntimeEnvStore())
    monkeypatch.setattr(chat, "reconcile_app_background_refs", AsyncMock())
    monkeypatch.setattr(chat, "clear_app_context", lambda *args: None)
    monkeypatch.setattr(chat, "_emit_workspace_files_changed", AsyncMock(), raising=False)
    service_auth.configure(manager.workspace)
    service_auth._load_or_create_key()
    from blade_agent.server.socketio_bridge import BusinessSocket

    sio = BusinessSocket()
    handlers.register_handlers(sio)
    from blade_agent.server.session_access import SessionAccessHostStore

    access_hosts = SessionAccessHostStore(manager.workspace)
    monkeypatch.setattr(handlers, "get_session_access_host_store", lambda: access_hosts)
    sio.on("disconnect", AsyncMock())
    app = FastAPI()
    app.include_router(sio.router())
    app.include_router(sessions.router)
    app.include_router(runner_maintenance.router)
    app.include_router(runner_input.router)
    app.dependency_overrides[sessions.get_current_user_id] = lambda: "u"
    app.dependency_overrides[sessions.get_current_auth] = lambda: SimpleNamespace(user_id="u")
    monkeypatch.setattr(sessions, "get_socketio_server", lambda: sio)
    monkeypatch.setattr(deps, "get_socketio_server", lambda: sio)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    url = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off", ws="none"))
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    process = client = redis = wire = None
    try:
        async with asyncio.timeout(5):
            while not server.started:
                await asyncio.sleep(.01)
        ready = tmp_path / "ready.json"
        process = await asyncio.create_subprocess_exec(str(replay_public_binary), "-test.run=^TestReplayPublicFixtureServer$", "-test.v", env={**os.environ, "BLADE_REPLAY_WORKSPACE": str(manager.workspace), "BLADE_REPLAY_PYTHON_URL": url, "BLADE_REPLAY_READY": str(ready)}, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        async with asyncio.timeout(10):
            while not ready.exists():
                if process.returncode is not None:
                    out, err = await process.communicate()
                    pytest.fail(out.decode() + err.decode())
                await asyncio.sleep(.01)
        config = json.loads(ready.read_text())
        client = RunnerInternalClient(config["url"])
        redis = Redis.from_url(config["redis"] if "://" in config["redis"] else "redis://" + config["redis"], decode_responses=True, protocol=2)
        adapter = RunnerAdapter(engine, redis, client, None)
        engine.set_runner(adapter)
        manager.set_history_writer(lambda sid, operation, payload: client.request_sync("history/" + operation, {"session_id": sid, **payload}, timeout=None))
        queue.set_run_active_resolver(lambda sid: engine.has_running_chat(sid))
        for module in (deps, handlers):
            monkeypatch.setattr(module, "get_runner_adapter", lambda: adapter)
            if module is deps:
                monkeypatch.setattr(module, "get_runner_internal_client", lambda: client)
            if module is deps:
                monkeypatch.setattr(module, "get_runner_redis", lambda: redis)
        await sio.start()
        sio.worker = url
        wire = socketio.AsyncClient()
        events = []
        wire.on("turn:events", lambda data: events.extend(data.get("events", [])))
        await wire.connect(config["socket"], transports=["polling"])
        await wire.call("session:subscribe", {"session_id": replay_id}, timeout=3)
        async with httpx.AsyncClient(base_url=config["socket"]) as public:
            yield SimpleNamespace(engine=engine, manager=manager, sid=replay_id, sio=sio, wire=wire, public=public, adapter=adapter, background=background, events=events, url=config["socket"])
    finally:

        for task in tuple(background.values()):
            task.cancel()
        if background:
            await asyncio.wait_for(asyncio.gather(*tuple(background.values()), return_exceptions=True), 5)
        if wire is not None and wire.connected:
            await wire.disconnect()
        await sio.close()
        if process is not None:
            out, err = await asyncio.wait_for(process.communicate(), 10)
            assert process.returncode == 0, out.decode() + err.decode()
        if client is not None:
            await client.close()
        if redis is not None:
            await redis.aclose()
        server.should_exit = True
        await asyncio.wait_for(serving, 5)


@pytest.mark.parametrize("resolution", ["keep_replay", "continue_replay"])
@pytest.mark.parametrize("replay_public", ["short"], indirect=True)
async def test_unified_replay_lost_ack_retry_keeps_original_intent_and_owner(replay_public, resolution):
    fixture = replay_public
    saved = {"session_id": fixture.sid, "message": "different input", "client_request_id": "durable-replay", "options": {}}
    decision = await fixture.wire.call("chat:append", saved, timeout=3)
    assert decision["status"] == "decision_required", decision
    absent = await fixture.wire.call("chat:queue:request", {"session_id": fixture.sid, "client_request_id": "durable-replay"}, timeout=3)
    assert absent["status"] != "accepted", absent
    accepted = (await fixture.wire.call("chat:append", {**saved, "replay_resolution": resolution}, timeout=3))["delivery"]
    assert accepted["status"] == "accepted", accepted
    # Drop all sender-side state except the persisted business input and ID.
    await fixture.wire.disconnect()
    restored = socketio.AsyncClient()
    await restored.connect(fixture.url, transports=["polling"])
    try:
        retry = (await restored.call("chat:append", json.loads(json.dumps(saved)), timeout=3))["delivery"]
        assert retry["status"] == "accepted" and retry["item_id"] == accepted["item_id"], retry
        async with httpx.AsyncClient(base_url=fixture.url) as client:
            async with asyncio.timeout(12):
                while True:
                    facts = (await client.get("/fixture/facts", params={"session_id": fixture.sid})).json()
                    users = [entry for entry in facts["entries"] if entry.get("message", {}).get("role") == "user" and entry.get("client_request_id") == "durable-replay"]
                    ends = [entry for entry in facts["entries"] if entry.get("kind") == "run_end"]
                    if users and any(end.get("run_id") == users[0].get("input_run_id") for end in ends):
                        break
                    await asyncio.sleep(.01)
        assert len(users) == 1, facts
        run = users[0]["input_run_id"]
        assert [end for end in ends if end["run_id"] == run][0]["status"] == "completed", facts
        assert facts["model_calls"] == (0 if resolution == "keep_replay" else 1), facts
        # Playback may now be autonomous/exhausted; retry still returns the
        # original receipt and cannot submit a second actual input.
        settled = (await restored.call("chat:append", saved, timeout=3))["delivery"]
        assert settled["item_id"] == accepted["item_id"] and settled["execution_id"] == run, settled
        conflict = await restored.call("chat:append", {**saved, "options": {"replay_decision": "continue_replay"}}, timeout=3)
        assert conflict["status"] == "conflict", conflict
    finally:
        await restored.disconnect()


@pytest.mark.parametrize("resolution", ["keep_replay", "continue_replay"])
@pytest.mark.parametrize("replay_public", ["short"], indirect=True)
async def test_actual_sdk_process_restart_after_replay_ack_loss(replay_public, tmp_path, resolution):
    fixture = replay_public
    root = Path(__file__).parents[1]
    intent = tmp_path / "original-input.json"
    for _ in range(2):
        process = await asyncio.create_subprocess_exec(
            str(root / "web/packages/agent-client/node_modules/.bin/vitest"), "run", "tests/replay-public-process.test.ts", "--maxWorkers=1", "--no-file-parallelism",
            cwd=root / "web/packages/agent-client", env={**os.environ, "BLADE_REPLAY_PUBLIC_URL": fixture.url, "BLADE_REPLAY_PUBLIC_SESSION": fixture.sid,
                "BLADE_REPLAY_INTENT": str(intent), "BLADE_REPLAY_RESOLUTION": resolution}, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, err = await asyncio.wait_for(process.communicate(), 20)
            assert process.returncode == 0, out.decode() + err.decode()
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
    assert json.loads(intent.read_text()) == {"content": "different input", "options": {"requestId": "sdk-replay-restart"}}
    async with httpx.AsyncClient(base_url=fixture.url) as client:
        async with asyncio.timeout(10):
            while True:
                facts = (await client.get("/fixture/facts", params={"session_id": fixture.sid})).json()
                users = [entry for entry in facts["entries"] if entry.get("message", {}).get("role") == "user" and entry.get("client_request_id") == "sdk-replay-restart"]
                ends = [entry for entry in facts["entries"] if entry.get("kind") == "run_end"]
                if users and any(end.get("run_id") == users[0].get("input_run_id") for end in ends):
                    break
                await asyncio.sleep(.01)
    assert len(users) == 1 and users[0]["input_run_id"], facts
    assert facts["model_calls"] == (0 if resolution == "keep_replay" else 1), facts


async def test_queue_priority_and_explicit_batch_keep_per_request_consumption(replay_public):
    fixture = replay_public
    exited = await fixture.public.patch(f"/api/sessions/{fixture.sid}/replay", json={"status": "autonomous"})
    assert exited.status_code == 200, exited.text
    async with httpx.AsyncClient(base_url=fixture.url) as client:
        assert (await client.post("/fixture/pause", params={"session_id": fixture.sid})).status_code == 200
        for request_id, options in [("batch-one", {"batch_key": "background"}), ("batch-two", {"batch_key": "background"}), ("priority-user", {"queue_priority": 80}), ("incompatible", {"batch_key": "background", "thinking_override": True}), ("cancelled", {"batch_key": "background"})]:
            response = await fixture.wire.call("chat:append", {"session_id": fixture.sid, "client_request_id": request_id, "message": request_id,
                "options": {"queue_when_running": True, **options}}, timeout=3)
            assert response["delivery"]["status"] == "accepted", response
            if request_id == "cancelled":
                cancelled = await fixture.wire.call("chat:queue:cancel", {"session_id": fixture.sid, "item_id": response["delivery"]["item_id"]}, timeout=3)
                assert cancelled["status"] == "ok", cancelled
        await fixture.wire.call("chat:queue:resume", {"session_id": fixture.sid}, timeout=3)
        async with asyncio.timeout(10):
            while True:
                facts = (await client.get("/fixture/facts", params={"session_id": fixture.sid})).json()
                users = [entry for entry in facts["entries"] if entry.get("message", {}).get("role") == "user" and entry.get("client_request_id") in {"batch-one", "batch-two", "priority-user", "incompatible", "cancelled"}]
                ends = [entry for entry in facts["entries"] if entry.get("kind") == "run_end"]
                if len(users) == 4 and len(ends) == 3:
                    break
                await asyncio.sleep(.01)
    assert [user["client_request_id"] for user in users] == ["priority-user", "batch-one", "batch-two", "incompatible"], facts
    runs = {user["client_request_id"]: user["input_run_id"] for user in users}
    assert runs["batch-one"] == runs["batch-two"] != runs["priority-user"], facts
    assert runs["incompatible"] not in {runs["batch-one"], runs["priority-user"]}, facts
    assert facts["model_calls"] == 3, facts
    for request_id, run_id in runs.items():
        receipt = await fixture.wire.call("chat:queue:request", {"session_id": fixture.sid, "client_request_id": request_id}, timeout=3)
        assert receipt["execution_id"] == run_id, receipt
