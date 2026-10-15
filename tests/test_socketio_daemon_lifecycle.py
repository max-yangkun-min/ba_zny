from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest


@pytest.mark.asyncio
async def test_daemon_control_transactions_leave_event_loop(tmp_path, monkeypatch) -> None:
    """A blocked heartbeat commit must not stall other loop tasks or skip inventory."""
    import json
    import threading

    from sqlalchemy import event
    from starlette.websockets import WebSocketDisconnect

    from blade_agent.host import db
    from blade_agent.server import socketio_daemon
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

    from blade_agent.server import socketio_daemon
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

    monkeypatch.setattr(socketio_daemon, "_heartbeat_loop", noop)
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


@pytest.mark.asyncio
async def test_capture_requires_current_owned_computer_link(tmp_path, monkeypatch) -> None:
    """A pushed image cannot bypass disabled links, tenant isolation or deleted sessions."""
    import threading
    from unittest.mock import AsyncMock

    import sqlalchemy as sa
    from sqlalchemy import event

    from blade_agent.host import db
    from blade_agent.host.db_models import SessionRow
    from blade_agent.server import deps, socketio_daemon
    from blade_agent.server.session_computer_store import SessionComputerStore

    path = tmp_path / "capture.db"
    store = SessionComputerStore(path)
    with store._session() as session:
        session.add_all([
            SessionRow(id="mine", intent="test", user_id="u1", created_at="now", updated_at="now"),
            SessionRow(id="theirs", intent="test", user_id="u2", created_at="now", updated_at="now"),
        ])
        session.commit()
    store.set_enabled("mine", "d1", "u1", True)
    # Even a stale/corrupt link cannot authorize another owner's session.
    store.set_enabled("theirs", "d1", "u1", True)
    emit = AsyncMock()
    monkeypatch.setattr(deps, "get_session_computer_store", lambda: store)
    monkeypatch.setattr(deps, "get_socketio_server", lambda: SimpleNamespace(emit=emit))
    loop_thread = threading.get_ident()
    queries = []

    def on_query(*_args):
        assert threading.get_ident() != loop_thread
        queries.append(1)

    engine = db.get_engine(path)

    async def forward(sid="mine", daemon="d1", user="u1", kind="daemon:capture_frame"):
        message = {"type": kind, "session_id": sid, "stream_id": "cap_test", "data_base64": "frame"}
        event.listen(engine, "before_cursor_execute", on_query)
        before = len(queries)
        try:
            await socketio_daemon._forward_capture_event(message, daemon_id=daemon, user_id=user)
        finally:
            event.remove(engine, "before_cursor_execute", on_query)
        assert len(queries) == before + 1  # Single query per frame, no loop-thread IO.
        return message

    for kind in ("daemon:capture_frame", "daemon:capture_stopped"):
        message = await forward(kind=kind)
        emit.assert_awaited_with(kind, message, room="mine")
    emit.reset_mock()
    await forward(daemon="unlinked")
    await forward(user="u2")
    await forward(sid="theirs")
    store.set_enabled("mine", "d1", "u1", False)
    await forward()
    store.set_enabled("mine", "d1", "u1", True)
    with store._session() as session:
        session.execute(sa.delete(SessionRow).where(SessionRow.id == "mine"))
        session.commit()
    await forward()
    emit.assert_not_awaited()
