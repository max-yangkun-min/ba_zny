from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest


@pytest.mark.parametrize("has_pending", [False, True])
def test_invalidating_native_pending_request_interrupts_every_old_turn(
    monkeypatch, has_pending: bool
) -> None:
    from blade_agent.server import socketio_daemon

    done = asyncio.Event()
    monkeypatch.setattr(
        socketio_daemon,
        "_native_pending_requests",
        {"s1": {"request_id": 7}} if has_pending else {},
    )
    monkeypatch.setattr(socketio_daemon, "_native_turn_status", {})
    monkeypatch.setattr(socketio_daemon, "_native_turn_events", {"s1": done})
    monkeypatch.setattr(socketio_daemon, "_native_turn_generations", {"s1": 2})

    socketio_daemon.invalidate_native_pending_request("s1")

    assert socketio_daemon.native_pending_request("s1") is None
    assert socketio_daemon._native_turn_status["s1"] == "interrupted"
    assert done.is_set()


def test_invalidating_old_generation_preserves_newer_native_turn(monkeypatch) -> None:
    from blade_agent.server import socketio_daemon

    new_done = asyncio.Event()
    monkeypatch.setattr(
        socketio_daemon,
        "_native_pending_requests",
        {"s1": {"request_id": 7, "runtime_generation": 2}},
    )
    monkeypatch.setattr(socketio_daemon, "_native_turn_status", {"s1": "running"})
    monkeypatch.setattr(socketio_daemon, "_native_turn_events", {"s1": new_done})
    monkeypatch.setattr(socketio_daemon, "_native_turn_generations", {"s1": 3})

    socketio_daemon.invalidate_native_pending_request("s1", 2)

    assert socketio_daemon.native_pending_request("s1") is None
    assert socketio_daemon._native_turn_status["s1"] == "running"
    assert not new_done.is_set()


@pytest.mark.asyncio
async def test_closing_native_event_interrupts_without_disconnect(monkeypatch) -> None:
    from blade_agent.server import socketio_daemon

    done = asyncio.Event()
    binding = SimpleNamespace(
        daemon_id="daemon-1",
        runtime_type="native",
        runtime_state="closing",
        runtime_generation=2,
    )
    index = SimpleNamespace(
        get=lambda _session_id: (_ for _ in ()).throw(AssertionError("active lookup")),
        get_including_closed=lambda _session_id: binding,
    )
    monkeypatch.setattr(socketio_daemon, "get_session_runtime_index", lambda: index)
    monkeypatch.setattr(socketio_daemon, "_native_pending_requests", {"s1": {"request_id": 7}})
    monkeypatch.setattr(socketio_daemon, "_native_turn_status", {})
    monkeypatch.setattr(socketio_daemon, "_native_turn_events", {"s1": done})
    monkeypatch.setattr(socketio_daemon, "_native_turn_generations", {"s1": 2})

    await socketio_daemon._forward_native_event(
        {"session_id": "s1", "event_type": "llm:response:done", "payload": {}},
        daemon_id="daemon-1",
    )

    assert socketio_daemon.native_pending_request("s1") is None
    assert socketio_daemon._native_turn_status["s1"] == "interrupted"
    assert done.is_set()


@pytest.mark.asyncio
async def test_daemon_control_transactions_leave_event_loop(tmp_path, monkeypatch) -> None:
    """A blocked heartbeat commit must not stall other loop tasks or skip inventory."""
    import json
    import threading

    from sqlalchemy import event
    from starlette.websockets import WebSocketDisconnect

    from blade_agent.host import db
    from blade_agent.server import daemon_builtin_provision, socketio_daemon
    from blade_agent.server.daemon_registry import DaemonRegistry
    from blade_agent.server.daemon_store import DaemonStore

    store = DaemonStore(tmp_path / "daemon.db")
    store._user_db.ensure_casdoor_user("u1", "user-1")
    key = store.generate_key("u1")
    registry = DaemonRegistry()
    loop = asyncio.get_running_loop()
    loop_thread = threading.get_ident()
    committing = asyncio.Event()
    release = threading.Event()
    commits = []
    queries = []

    def check_query(*_args):
        assert threading.get_ident() != loop_thread
        queries.append(threading.get_ident())

    def check_commit(*_args):
        assert threading.get_ident() != loop_thread
        commits.append(threading.get_ident())
        if len(commits) == 2:  # upsert, then heartbeat
            loop.call_soon_threadsafe(committing.set)
            assert release.wait(2), "event loop could not release heartbeat commit"

    async def noop(*_args):
        pass

    monkeypatch.setattr(socketio_daemon, "_recover_daemon_task_runs", noop)
    monkeypatch.setattr(daemon_builtin_provision, "provision_builtin_skills", noop)
    monkeypatch.setattr(socketio_daemon, "_heartbeat_loop", noop)

    class Socket:
        query_params = {"key": key, "machine_id": "machine-1"}
        connected = None
        messages = iter([
            {"type": "pong"},
            {"type": "runtime_inventory", "runtimes": [{"id": "r1", "provider": "test"}]},
        ])

        async def accept(self):
            assert threading.get_ident() == loop_thread

        async def send_json(self, message):
            assert threading.get_ident() == loop_thread
            assert len(commits) == 1  # registration has committed before connected
            self.connected = message

        async def receive_text(self):
            message = next(self.messages, None)
            if message is None:
                raise WebSocketDisconnect()
            return json.dumps(message)

    engine = db.get_engine(store._db_path)
    event.listen(engine, "before_cursor_execute", check_query)
    event.listen(engine, "commit", check_commit)
    socket = Socket()
    handler = asyncio.create_task(
        socketio_daemon.daemon_websocket_handler(socket, registry, store)
    )
    try:
        await asyncio.wait_for(committing.wait(), 2)
        assert not handler.done()
        assert registry.is_online(socket.connected["daemon_id"])
        release.set()
        await asyncio.wait_for(handler, 2)
        assert len(commits) == 3
        assert queries
    finally:
        release.set()
        await asyncio.gather(handler, return_exceptions=True)
        event.remove(engine, "before_cursor_execute", check_query)
        event.remove(engine, "commit", check_commit)

    instance = store.get_instance(socket.connected["daemon_id"])
    assert instance.agent_runtimes[0]["id"] == "r1"
    assert instance.last_seen_at
    assert not registry.is_online(instance.id)


@pytest.mark.asyncio
async def test_overlapping_daemon_handshakes_keep_arrival_order(monkeypatch) -> None:
    """A slow older lookup cannot register after a reconnect; other machines proceed."""
    import threading

    from starlette.websockets import WebSocketDisconnect

    from blade_agent.server import daemon_builtin_provision, socketio_daemon
    from blade_agent.server.daemon_registry import DaemonRegistry

    loop = asyncio.get_running_loop()
    lookup_started = asyncio.Event()
    release_lookup = threading.Event()
    verified = []
    registered = []
    registry = DaemonRegistry()

    def verify_key(key):
        verified.append(key)
        if key == "old":
            loop.call_soon_threadsafe(lookup_started.set)
            assert release_lookup.wait(3)
        return ("u1",)

    def upsert_instance(**kwargs):
        return SimpleNamespace(
            id=kwargs["machine_id"], label="test", allowed_paths=["~/"], agent_runtimes=[]
        )

    async def noop(*_args):
        pass

    monkeypatch.setattr(socketio_daemon, "_recover_daemon_task_runs", noop)
    monkeypatch.setattr(socketio_daemon, "_heartbeat_loop", noop)
    monkeypatch.setattr(daemon_builtin_provision, "provision_builtin_skills", noop)
    store = SimpleNamespace(verify_key=verify_key, upsert_instance=upsert_instance)

    class Socket:
        def __init__(self, key, machine):
            self.query_params = {"key": key, "machine_id": machine}
            self.connected = asyncio.Event()
            self.disconnect = asyncio.Event()

        async def accept(self):
            pass

        async def send_json(self, message):
            registered.append(self.query_params["key"])
            self.connected.set()

        async def receive_text(self):
            await self.disconnect.wait()
            raise WebSocketDisconnect()

    old = Socket("old", "machine-1")
    new = Socket("new", "machine-1")
    other = Socket("other", "machine-2")
    tasks = []

    def start(socket):
        task = asyncio.create_task(
            socketio_daemon.daemon_websocket_handler(socket, registry, store)
        )
        tasks.append(task)
        return task

    try:
        old_task = start(old)
        await asyncio.wait_for(lookup_started.wait(), 2)
        start(new)
        start(other)
        await asyncio.wait_for(other.connected.wait(), 2)
        assert "new" not in verified
        release_lookup.set()
        await asyncio.wait_for(new.connected.wait(), 2)
        assert registered.index("old") < registered.index("new")
        assert registry.get("machine-1").ws is new
        old.disconnect.set()
        await asyncio.wait_for(old_task, 2)
        assert registry.get("machine-1").ws is new
    finally:
        release_lookup.set()
        for socket in (old, new, other):
            socket.disconnect.set()
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 4)
    assert not registry.is_online("machine-1")
    assert not registry._handshake_locks
