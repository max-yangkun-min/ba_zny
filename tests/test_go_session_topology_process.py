"""Eight independent Python workers retire/rebuild behind the real Go runtime."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import socket
import sys

import httpx
import pytest
import socketio

from blade_agent.host.sessions import SessionManager
from blade_agent.server.session_message_queue import SessionMessageQueueStore
from blade_agent.server import service_auth
from blade_agent.server.session_access import SessionAccessHostStore
from tests._helpers.history import bind_offline_history
from tests.test_replay_public_lifecycle import replay_public_binary  # noqa: F401

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


async def test_old_session_survives_worker_topology_changes(tmp_path, replay_public_binary):  # noqa: F811
    root = Path(__file__).parents[1]
    manager = SessionManager(tmp_path / "workspace")
    bind_offline_history(manager)
    manager.create_session("oldsession", "existing", user_id="u")
    manager.create_session("contextprep", "preparation", user_id="u")
    SessionMessageQueueStore(manager.workspace / ".sessions.db")
    service_auth.configure(manager.workspace)
    service_auth._load_or_create_key()
    # Historical owner is deliberately unreachable throughout the test.
    import sqlite3
    with sqlite3.connect(manager.workspace / ".sessions.db") as db:
        db.execute("INSERT INTO session_service_routes(session_id,service_url,created_at,updated_at) VALUES (?,?,'now','now')", ("oldsession", "http://127.0.0.1:1"))
    ready = tmp_path / "ready.json"
    ports = []
    listeners = []
    for _ in range(8):
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        ports.append(listener.getsockname()[1])
        listeners.append(listener)
    for listener in listeners:
        listener.close()
    workers = {}
    go = wire = None
    async with httpx.AsyncClient(timeout=2) as http:
        async def wait_until(check):
            async with asyncio.timeout(30):
                while not await check():
                    await asyncio.sleep(.02)
        async def start(index):
            log = (tmp_path / f"worker-{index}.log").open("ab")
            try:
                workers[index] = await asyncio.create_subprocess_exec(sys.executable, "-m", "tests._helpers.session_topology_worker", str(manager.workspace), str(ready), str(ports[index]), cwd=root, stdout=log, stderr=log)
            finally:
                log.close()
        async def attached(index):
            try:
                return (await http.get(f"http://127.0.0.1:{ports[index]}/fixture/health")).json()["attached"]
            except (httpx.HTTPError, KeyError):
                if workers[index].returncode is not None:
                    pytest.fail((tmp_path / f"worker-{index}.log").read_text())
                return False
        async def stop(index):
            proc = workers.pop(index)
            if proc.returncode is None:
                proc.terminate()
            await asyncio.wait_for(proc.wait(), 10)
        events = []
        try:
            for index in range(8):
                await start(index)
            urls = [f"http://127.0.0.1:{port}" for port in ports]
            go = await asyncio.create_subprocess_exec(str(replay_public_binary), "-test.run=^TestReplayPublicFixtureServer$", "-test.v", env={**os.environ, "BLADE_REPLAY_WORKSPACE": str(manager.workspace), "BLADE_REPLAY_PYTHON_URL": urls[0], "BLADE_REPLAY_READY": str(ready), "BLADE_TOPOLOGY_WORKERS": ",".join(urls)}, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            async def ready_check():
                return ready.exists()
            await wait_until(ready_check)
            config = json.loads(ready.read_text())
            for index in workers:
                await wait_until(lambda i=index: attached(i))
            # Two actual worker processes prepare different inputs at the same
            # admission point; neither may remove its peer's still-eligible file.
            headers = {"Authorization": "Bearer " + service_auth._load_or_create_key().hex()}
            async def prepare_context(worker, epoch, context):
                response = await http.post(urls[worker] + "/internal/runner/prepare-chat-input", headers=headers, json={
                    "session_id": "contextprep", "user_id": "u", "admission_log_seq": epoch,
                    "payload": {"session_id": "contextprep", "message": "hello", "app_context": context},
                }, timeout=10)
                return response
            prepared = await asyncio.gather(prepare_context(0, 0, {"route": "a"}), prepare_context(1, 0, {"route": "b"}))
            assert all(response.status_code == 200 for response in prepared), [response.text for response in prepared]
            contexts = manager.runtime_state_dir("contextprep") / "app-cli" / "contexts"
            names = [Path(response.json()["runtime_env"]["BLADE_APP_CONTEXT_FILE"]).name for response in prepared]
            assert (await prepare_context(2, 0, None)).status_code == 200
            assert all((contexts / name).exists() for name in names)
            assert (await prepare_context(3, 1, None)).status_code == 200
            assert not any((contexts / name).exists() for name in names)
            assert (await prepare_context(4, 0, {"route": "late"})).status_code == 409
            async def connect():
                nonlocal wire
                if wire is not None:
                    await wire.disconnect()
                wire = socketio.AsyncClient()
                wire.on("turn:events", lambda data: events.extend(data.get("events", [])))
                await wire.connect(config["socket"], transports=["polling"])
                result = await wire.call("session:subscribe", {"session_id": "oldsession"}, timeout=5)
                assert result.get("ok") is not False, result
            requests = []
            async def send(stage, transition=None, active_transition=None):
                await connect()
                if active_transition is not None:
                    await http.post(config["socket"] + "/fixture/hold")
                request = f"topology-{stage}"
                payload = {"session_id": "oldsession", "message": stage, "client_request_id": request, "prepared_options": {}}
                if transition is None:
                    ack = await wire.call("chat:append", payload, timeout=5)
                    assert ack.get("status") != "error", ack
                else:
                    # Persist pending while dispatch is paused, then lose the
                    # append ACK and retire workers before reconciling it.
                    paused = await http.post(config["socket"] + "/fixture/pause", params={"session_id": "oldsession"})
                    assert paused.status_code == 200 and paused.json()["paused"] is True
                    await wire.emit("chat:append", payload)
                    async def persisted():
                        def read():
                            with sqlite3.connect(manager.workspace / ".sessions.db") as db:
                                return db.execute("SELECT status FROM queued_chat_messages WHERE client_request_id=?", (request,)).fetchone()
                        row = await asyncio.to_thread(read)
                        return row is not None and row[0] == "pending"
                    await wait_until(persisted)
                    await wire.disconnect()
                    await transition()
                    await connect()
                # Repeat the same immutable input after receipt loss.
                repeated = await wire.call("chat:append", payload, timeout=5)
                assert repeated.get("status") != "error", repeated
                requests.append(request)
                if transition is not None:
                    await wire.call("chat:queue:resume", {"session_id": "oldsession"}, timeout=5)
                if active_transition is not None:
                    async def started():
                        data = (await http.get(config["socket"] + "/fixture/facts", params={"session_id": "oldsession"})).json()
                        return data["model_calls"] == len(requests) and bool(data["lease"])
                    await wait_until(started)
                    before = (await http.get(config["socket"] + "/fixture/facts", params={"session_id": "oldsession"})).json()
                    await wire.disconnect()
                    await active_transition()
                    await connect()
                    after = (await http.get(config["socket"] + "/fixture/facts", params={"session_id": "oldsession"})).json()
                    assert after["lease"] == before["lease"]
                    assert after["model_calls"] == before["model_calls"]
                    await http.post(config["socket"] + "/fixture/release")
                async def settled():
                    data = (await http.get(config["socket"] + "/fixture/facts", params={"session_id": "oldsession"})).json()
                    users = [e for e in data["entries"] if e.get("kind") == "message" and e.get("message", {}).get("role") == "user"]
                    return (len(users) == len(requests) and data["model_calls"] == len(requests)
                            and sum(e.get("kind") == "run_end" for e in data["entries"]) == len(requests))
                await wait_until(settled)
                receipt = await wire.call("chat:queue:request", {"session_id": "oldsession", "client_request_id": request}, timeout=5)
                assert receipt.get("status") != "error", receipt
                origin = await asyncio.to_thread(SessionAccessHostStore(manager.workspace).get, "oldsession")
                assert origin is not None and origin.origin == config["socket"]
            await send("eight")
            async def shrink_to_one():
                for index in range(1, 8):
                    await stop(index)
            await send("eight-to-one", shrink_to_one)
            for index in range(1, 8):
                await start(index)
                await wait_until(lambda i=index: attached(i))
            await send("one-to-eight")
            async def shrink_to_four():
                for index in range(4, 8):
                    await stop(index)
            await send("eight-to-four", active_transition=shrink_to_four)
            # Retire the original process too, with all session data intact.
            await stop(0)
            await send("original-exited")
            await start(0)
            await wait_until(lambda: attached(0))
            await send("rebuilt")
            facts = (await http.get(config["socket"] + "/fixture/facts", params={"session_id": "oldsession"})).json()
            assert facts["model_calls"] == 6
            assert sum(e.get("kind") == "message" and e.get("message", {}).get("role") == "user" for e in facts["entries"]) == 6
            assert events, "real Go runner events must reach the subscribed client"
        finally:
            if ready.exists():
                await http.post(config["socket"] + "/fixture/release")
            if wire is not None:
                await wire.disconnect()
            for index in tuple(workers):
                await stop(index)
            if go is not None:
                try:
                    out, err = await asyncio.wait_for(go.communicate(), 15)
                except TimeoutError:
                    go.kill()
                    out, err = await go.communicate()
                assert go.returncode == 0, out.decode() + err.decode()
