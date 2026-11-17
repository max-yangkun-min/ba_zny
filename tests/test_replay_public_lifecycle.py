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
from blade_agent.core.protocols.execution import ExecuteResult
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
    history.append({"kind": "message", "message": {"role": "user", "content": "hello"}})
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
    replay_id = engine.create_replay_session("source01", user_id="u", speed=1)
    if scenario in {"artifact", "remote-artifact"}:
        host_workspace = manager.sandbox_workspace_for_session(replay_id)
        workplace = tmp_path / "bss-workspace" if scenario == "remote-artifact" else host_workspace
        workplace.mkdir(parents=True, exist_ok=True)
        (workplace / "公文.docx").write_bytes(b"test document")
        (workplace / "folder.docx").mkdir()
        outside = tmp_path / "outside.docx"
        outside.write_bytes(b"not in workspace")
        (workplace / "link.docx").symlink_to(outside)
        if scenario == "remote-artifact":
            assert not (host_workspace / "公文.docx").exists()
            provider = engine._execution_runtime.sandbox.provider
            monkeypatch.setattr(provider, "remote_filesystem", True, raising=False)

            async def run_remote_check(command, *, cwd, timeout):
                assert cwd == manager.workspace_display_path(replay_id)
                process = await asyncio.create_subprocess_shell(
                    command, cwd=workplace, stdout=asyncio.subprocess.PIPE,
                )
                stdout, _ = await asyncio.wait_for(process.communicate(), timeout)
                return ExecuteResult(exit_code=process.returncode, output=stdout.decode())

            monkeypatch.setattr(provider, "execute_command", run_remote_check)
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
    monkeypatch.setattr(handlers, "request_task_session_stop", lambda sid: None)
    monkeypatch.setattr(chat, "get_app_cli_runtime", lambda *args, **kwargs: {})
    monkeypatch.setattr(chat, "get_runtime_env_store", lambda: deps.RuntimeEnvStore())
    monkeypatch.setattr(chat, "reconcile_app_background_refs", AsyncMock())
    monkeypatch.setattr(chat, "clear_app_context", lambda *args: None)
    monkeypatch.setattr(chat, "get_agent_board_store_optional", lambda: None)
    monkeypatch.setattr(chat, "_emit_workspace_files_changed", AsyncMock(), raising=False)
    service_auth.configure(manager.workspace)
    service_auth._load_or_create_key()
    from blade_agent.server.socketio_bridge import BusinessSocket

    sio = BusinessSocket()
    handlers.register_handlers(sio)

    @sio.on("connect")
    async def connect(sid, environ, auth):
        await sio.save_session(sid, {"user_id": "u"})
        return True

    sio.on("disconnect", AsyncMock())
    app = FastAPI()
    callback_gate = SimpleNamespace(enabled=False, entered=asyncio.Event(), release=asyncio.Event())

    @app.middleware("http")
    async def delay_callback_registration(request, call_next):
        if callback_gate.enabled and request.url.path == "/internal/runner/session-maintenance":
            payload = await request.json()
            if payload.get("operation") == "replay":
                callback_gate.entered.set()
                await callback_gate.release.wait()
        return await call_next(request)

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
        async with httpx.AsyncClient(base_url=url) as public:
            yield SimpleNamespace(engine=engine, manager=manager, sid=replay_id, sio=sio, wire=wire, public=public, adapter=adapter, background=background, events=events, url=config["socket"], callback_gate=callback_gate)
    finally:
        callback_gate.release.set()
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


@pytest.mark.parametrize("entrypoint", ["socket", "rest"])
async def test_accepted_replay_can_stop_before_go_admission(replay_public, monkeypatch, entrypoint):
    fixture = replay_public
    original = fixture.engine.run_replay_turn
    entered, release = asyncio.Event(), asyncio.Event()

    async def delayed(*args, **kwargs):
        entered.set()
        await release.wait()
        return await original(*args, **kwargs)

    monkeypatch.setattr(fixture.engine, "run_replay_turn", delayed)
    ack = await fixture.wire.call("chat:send", {"session_id": fixture.sid, "message": "hello", "client_request_id": "request-before-play"}, timeout=3)
    assert ack["status"] == "accepted", ack
    await asyncio.wait_for(entered.wait(), 3)
    if entrypoint == "socket":
        stopped = await fixture.wire.call("chat:stop", {"session_id": fixture.sid}, timeout=3)
    else:
        response = await fixture.public.post(f"/api/sessions/{fixture.sid}/stop")
        assert response.status_code == 200, response.text
        stopped = response.json()
    release.set()
    assert stopped["status"] != "idle", stopped
    assert fixture.sid not in fixture.background
    assert not (await fixture.adapter.state(fixture.sid)).running
    entries = [json.loads(line) for line in (fixture.manager.history_dir(fixture.sid) / "session.jsonl").read_text().splitlines()]
    assert not any(entry.get("kind") in {"run_start", "run_end"} for entry in entries)
    assert not any(entry.get("message", {}).get("role") == "user" for entry in entries)


@pytest.mark.parametrize("entrypoint", ["socket", "rest"])
async def test_playing_replay_stop_releases_writer_before_autonomous_send(replay_public, entrypoint):
    fixture = replay_public
    ack = await fixture.wire.call("chat:send", {"session_id": fixture.sid, "message": "hello", "client_request_id": "playing"}, timeout=3)
    assert ack["status"] == "accepted", ack
    async with asyncio.timeout(3):
        while not (await fixture.adapter.state(fixture.sid)).running:
            await asyncio.sleep(.01)
    if entrypoint == "socket":
        reply = await fixture.wire.call("chat:stop", {"session_id": fixture.sid}, timeout=3)
    else:
        reply = (await fixture.public.post(f"/api/sessions/{fixture.sid}/stop")).json()
    assert reply["status"] == "stopped", reply
    assert fixture.sid not in fixture.background
    state = await fixture.adapter.state(fixture.sid)
    assert not state.running and not state.busy
    exited = await fixture.public.patch(f"/api/sessions/{fixture.sid}/replay", json={"status": "autonomous"})
    assert exited.status_code == 200, exited.text
    ordinary = await fixture.wire.call("chat:send", {"session_id": fixture.sid, "message": "ordinary input"}, timeout=3)
    assert ordinary["status"] == "accepted", ordinary
    async with asyncio.timeout(5):
        while True:
            entries = [json.loads(line) for line in (fixture.manager.history_dir(fixture.sid) / "session.jsonl").read_text().splitlines()]
            ends = [entry for entry in entries if entry.get("kind") == "run_end" and entry.get("run_id") == ordinary["chat_run_id"]]
            if ends:
                break
            await asyncio.sleep(.01)
    assert len(ends) == 1 and ends[0]["status"] == "completed", entries
    assert ends[0]["run_id"] == ordinary["chat_run_id"]


async def test_actual_public_sdk_stops_loading_replay_and_resumes(replay_public, monkeypatch):
    fixture = replay_public
    original = fixture.engine.run_replay_turn

    async def delayed(*args, **kwargs):
        await asyncio.sleep(10)
        return await original(*args, **kwargs)

    monkeypatch.setattr(fixture.engine, "run_replay_turn", delayed)
    root = Path(__file__).parents[1]
    process = await asyncio.create_subprocess_exec(
        str(root / "web/packages/agent-client/node_modules/.bin/vitest"), "run", "tests/replay-public-process.test.ts", "--maxWorkers=1", "--no-file-parallelism",
        cwd=root / "web/packages/agent-client", env={**os.environ, "BLADE_REPLAY_PUBLIC_URL": fixture.url, "BLADE_REPLAY_PUBLIC_SESSION": fixture.sid},
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(process.communicate(), 25)
        assert process.returncode == 0, out.decode() + err.decode()
        entries = [json.loads(line) for line in (fixture.manager.history_dir(fixture.sid) / "session.jsonl").read_text().splitlines()]
        ends = [entry for entry in entries if entry.get("kind") == "run_end"]
        assert len(ends) == 2 and {end["status"] for end in ends} == {"interrupted", "completed"}
        assert len({end["run_id"] for end in ends}) == 2
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


async def test_stop_waits_for_replay_callback_registration_and_same_owner_release(replay_public):
    fixture = replay_public
    gate = fixture.callback_gate
    gate.enabled = True
    ack = await fixture.wire.call("chat:send", {"session_id": fixture.sid, "message": "hello", "client_request_id": "registration-race"}, timeout=3)
    assert ack["status"] == "accepted"
    await asyncio.wait_for(gate.entered.wait(), 3)
    stopping = asyncio.create_task(fixture.wire.call("chat:stop", {"session_id": fixture.sid, "chat_run_id": ack["chat_run_id"]}, timeout=3))
    await asyncio.sleep(.08)
    assert not stopping.done()
    assert fixture.sid in fixture.background
    gate.release.set()
    stopped = await stopping
    assert stopped["status"] == "stopped"
    assert stopped["cancelled_client_request_ids"] == ["registration-race"]
    assert fixture.sid not in fixture.background
    state = await fixture.adapter.state(fixture.sid)
    assert not state.running and not state.busy


@pytest.mark.parametrize("replay_public", ["short"], indirect=True)
async def test_unknown_stop_keeps_accepted_task_until_real_owner_finishes(replay_public, monkeypatch):
    fixture = replay_public
    gate = fixture.callback_gate
    gate.enabled = True
    maintain = fixture.adapter.maintain_session

    async def unknown_stop(session_id, operation, payload):
        if operation == "replay-stop":
            raise httpx.ReadError("fixture stop response lost")
        return await maintain(session_id, operation, payload)

    monkeypatch.setattr(fixture.adapter, "maintain_session", unknown_stop)
    ack = await fixture.wire.call("chat:send", {"session_id": fixture.sid, "message": "hello", "client_request_id": "uncertain-stop"}, timeout=3)
    assert ack["status"] == "accepted"
    await asyncio.wait_for(gate.entered.wait(), 3)
    stopped = await fixture.wire.call("chat:stop", {"session_id": fixture.sid}, timeout=7)
    assert stopped == {"status": "stopping", "chat_run_id": ack["chat_run_id"]}
    assert fixture.sid in fixture.background
    gate.release.set()
    async with asyncio.timeout(3):
        while fixture.sid in fixture.background:
            await asyncio.sleep(.01)
    assert not (await fixture.adapter.state(fixture.sid)).busy


@pytest.mark.parametrize("replay_public", ["artifact", "remote-artifact"], indirect=True)
async def test_replay_publishes_download_card_in_live_turn_and_history(replay_public):
    fixture = replay_public
    response = await fixture.wire.call("chat:append", {
        "session_id": fixture.sid,
        "message": "hello",
        "client_request_id": "replay-document",
        "options": {},
    }, timeout=3)
    assert response["delivery"]["status"] == "accepted", response

    async with asyncio.timeout(10):
        while True:
            events = [
                event
                for record in fixture.events if record["type"] == "log:record"
                for event in record["payload"].get("events", [])
            ]
            turns = [
                event["payload"]["turn"] for event in events
                if event["type"] == "turn:snapshot" and event["payload"]["turn"].get("post_chat_followup")
            ]
            if turns and any(event["type"] == "chat:end" for event in events):
                break
            await asyncio.sleep(.01)
    artifact = {"kind": "file", "target": "公文.docx", "label": "公文"}
    assert turns[-1]["post_chat_followup"]["final_artifacts"] == [artifact]

    async with httpx.AsyncClient(base_url=fixture.url) as client:
        response = await client.get(f"/api/sessions/{fixture.sid}/turns")
        response.raise_for_status()
    historical_turn = next(
        turn for turn in response.json()["turns"] if turn["turn_id"] == turns[-1]["turn_id"]
    )
    assert historical_turn["post_chat_followup"]["final_artifacts"] == [artifact]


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
