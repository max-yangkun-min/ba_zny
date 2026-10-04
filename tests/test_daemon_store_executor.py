"""A slow daemon transaction must not consume the shared executor's workers."""

from __future__ import annotations

import asyncio
import contextvars
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from sqlalchemy import event
from starlette.websockets import WebSocketDisconnect


@pytest.mark.parametrize(
    "cancel_running", [False, True], ids=["burst", "cancel-running"]
)
def test_daemon_write_burst_keeps_default_executor_available(
    tmp_path, monkeypatch, cancel_running
):
    from blade_agent.host import db
    from blade_agent.server import (
        daemon_builtin_provision,
        daemon_store,
        socketio_daemon,
    )
    from blade_agent.server.daemon_registry import DaemonRegistry
    from blade_agent.server.routes.daemon import refresh_runtime_inventory

    store = daemon_store.DaemonStore(tmp_path / "daemon.db")
    store._user_db.ensure_casdoor_user("u1", "user-1")
    key = store.generate_key("u1")
    release = threading.Event()
    entered = []
    context = contextvars.ContextVar("daemon-test-context", default="missing")
    commits = []

    for name in ("touch_heartbeat", "sync_agent_runtimes", "upsert_instance"):
        original = getattr(store, name)

        def tracked(*args, _name=name, _original=original, **kwargs):
            entered.append((_name, threading.current_thread().name, context.get()))
            return _original(*args, **kwargs)

        monkeypatch.setattr(store, name, tracked)

    async def noop(*_args):
        pass

    monkeypatch.setattr(socketio_daemon, "_heartbeat_loop", noop)
    monkeypatch.setattr(socketio_daemon, "_recover_daemon_task_runs", noop)
    monkeypatch.setattr(daemon_builtin_provision, "provision_builtin_skills", noop)

    async def scenario():
        loop = asyncio.get_running_loop()
        # More writers than shared workers reproduces the original starvation.
        loop.set_default_executor(
            ThreadPoolExecutor(max_workers=2, thread_name_prefix="shared-test")
        )
        registry = DaemonRegistry()
        committing = asyncio.Event()

        def block_first_commit(*_args):
            commits.append(threading.current_thread().name)
            if len(commits) == 1:
                loop.call_soon_threadsafe(committing.set)
                assert release.wait(5), "test did not release the transaction"

        class Socket:
            def __init__(self, machine):
                self.query_params = {"key": key, "machine_id": machine}
                self.connected = asyncio.Event()
                self.received = asyncio.Event()
                self.completed = asyncio.Event()
                self.messages = asyncio.Queue()

            async def accept(self):
                pass

            async def send_json(self, message):
                self.connected.set()

            async def receive_text(self):
                if self.received.is_set():
                    self.completed.set()
                message = await self.messages.get()
                if message is None:
                    raise WebSocketDisconnect()
                self.received.set()
                return json.dumps(message)

        sockets = [Socket(f"machine-{i}") for i in range(6)]
        context.set("request-context")
        tasks = [
            asyncio.create_task(
                socketio_daemon.daemon_websocket_handler(s, registry, store)
            )
            for s in sockets
        ]
        engine = db.get_engine(store._db_path)
        listening = False
        try:
            await asyncio.wait_for(
                asyncio.gather(*(s.connected.wait() for s in sockets)), 3
            )
            assert all(name.startswith("daemon-store") for _, name, _ in entered)
            instances = {i.machine_id: i.id for i in store.list_instances("u1")}
            entered.clear()
            event.listen(engine, "commit", block_first_commit)
            listening = True
            sockets[0].messages.put_nowait({"type": "pong"})
            await asyncio.wait_for(committing.wait(), 2)
            for i, socket in enumerate(sockets[1:], 1):
                socket.messages.put_nowait(
                    {"type": "pong"}
                    if i % 2
                    else {
                        "type": "runtime_inventory",
                        "runtimes": [{"id": "r1", "provider": "test"}],
                    }
                )
            await asyncio.wait_for(
                asyncio.gather(*(s.received.wait() for s in sockets)), 2
            )
            if cancel_running:
                tasks[0].cancel()
                with pytest.raises(asyncio.CancelledError):
                    await tasks[0]
            refreshed = asyncio.Event()

            async def refresh(*_args, **_kwargs):
                refreshed.set()
                return {"result": {"runtimes": [{"id": "rest-r1", "provider": "test"}]}}

            refresh_task = asyncio.create_task(
                refresh_runtime_inventory(
                    instances["machine-5"],
                    "u1",
                    store,
                    SimpleNamespace(is_online=lambda _: True, send_request=refresh),
                )
            )
            tasks.append(refresh_task)
            await asyncio.wait_for(refreshed.wait(), 2)
            # Both an unrelated default-pool task and a real key query must finish
            # while the write remains blocked, even after its caller is cancelled.
            probe, auth = await asyncio.wait_for(
                asyncio.gather(
                    asyncio.to_thread(lambda: threading.current_thread().name),
                    asyncio.to_thread(store.verify_key, key),
                ),
                2,
            )
            assert probe.startswith("shared-test")
            assert auth[0] == "u1"
            assert len(entered) == 1
            assert entered[0][1].startswith("daemon-store")
            assert entered[0][2] == "request-context"
            assert not release.is_set()
            release.set()
            active = sockets[1:] if cancel_running else sockets
            await asyncio.wait_for(
                asyncio.gather(*(s.completed.wait() for s in active)), 3
            )
            assert (await asyncio.wait_for(refresh_task, 2))["ok"]
            assert len(commits) == 7
            assert len(entered) == 7
            assert all(name.startswith("daemon-store") for name in commits)
            assert (
                store.get_instance(instances["machine-2"]).agent_runtimes[0]["id"]
                == "r1"
            )
            assert (
                store.get_instance(instances["machine-5"]).agent_runtimes[0]["id"]
                == "rest-r1"
            )
        finally:
            release.set()
            for socket in sockets:
                socket.messages.put_nowait(None)
            await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 5)
            if listening:
                event.remove(engine, "commit", block_first_commit)

    asyncio.run(scenario())


@pytest.mark.asyncio
@pytest.mark.parametrize("revoke", [False, True], ids=["rotate", "revoke"])
async def test_key_change_cancel_still_disconnects_daemons(tmp_path, monkeypatch, revoke):
    from unittest.mock import AsyncMock

    from blade_agent.server.daemon_store import DaemonStore
    from blade_agent.server.routes import daemon

    store = DaemonStore(tmp_path / "daemon.db")
    store._user_db.ensure_casdoor_user("u1", "user-1")
    old_key = store.generate_key("u1")
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    release = threading.Event()
    method = "revoke_key" if revoke else "generate_key"
    original = getattr(store, method)

    def slow_change(user_id):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(5)
        return original(user_id)

    monkeypatch.setattr(store, method, slow_change)
    disconnect = AsyncMock()
    registry = SimpleNamespace(disconnect_user_daemons=disconnect)
    route = daemon.revoke_key if revoke else daemon.generate_key
    caller = asyncio.create_task(route("u1", store, registry))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        caller.cancel()
    finally:
        release.set()
    result = await asyncio.wait_for(caller, 2)
    key = store.get_key("u1")
    if revoke:
        assert key == "" and result is None
    else:
        assert key == result.key and key != old_key
    disconnect.assert_awaited_once_with(
        "u1", reason="daemon key revoked" if revoke else "daemon key rotated"
    )
