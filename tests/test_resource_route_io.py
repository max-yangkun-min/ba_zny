"""Resource reads yield the loop without moving loop-owned work to a thread."""

from contextlib import contextmanager
from contextvars import ContextVar
import asyncio
import inspect
import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.host.sessions.index import SessionIndex
from blade_agent.server.routes import resources as routes


_AUTH = SimpleNamespace(user_id="owner")
_GUARDED = [
    routes.get_mcp_app, routes.call_mcp_app,
    routes.list_session_plugins, routes.set_session_plugin_activation,
    routes.get_session_plugin_icon,
    routes.get_mcp_app_context, routes.update_mcp_app_context,
]


def _invoke(endpoint):
    arguments = {name: None for name in inspect.signature(endpoint).parameters}
    arguments.update(session_id="session", auth=_AUTH)
    return endpoint(**arguments)


async def _heartbeat_until(event):
    async with asyncio.timeout(2):
        while not event.is_set():
            await asyncio.sleep(0)
    await asyncio.sleep(0)


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", _GUARDED, ids=lambda endpoint: endpoint.__name__)
@pytest.mark.parametrize("owner,status", [(None, 404), ("other", 403)])
async def test_owner_lookup_yields_and_denies_before_resource_work(monkeypatch, endpoint, owner, status):
    entered, release = threading.Event(), threading.Event()
    loop_thread = threading.get_ident()
    request_context = ContextVar("request_context")
    request_context.set("trace")
    observed = []

    def get_session(_session_id):
        observed.append((threading.get_ident(), request_context.get()))
        entered.set()
        assert release.wait(3), "test did not release storage"
        return None if owner is None else SimpleNamespace(user_id=owner)

    monkeypatch.setattr(routes, "get_engine", lambda: SimpleNamespace(get_session=get_session))
    task = asyncio.create_task(_invoke(endpoint))
    try:
        await _heartbeat_until(entered)
        assert not task.done()
        assert len(observed) == 1
        assert observed[0][1] == "trace"
        assert observed[0][0] != loop_thread
    finally:
        release.set()
    with pytest.raises(HTTPException) as error:
        await task
    assert error.value.status_code == status


@pytest.mark.asyncio
async def test_real_db_session_is_opened_used_and_closed_on_worker(monkeypatch, tmp_path):
    index = SessionIndex(tmp_path)
    index.create("session", "test", user_id="owner")
    original = index._sessionmaker
    thread_ids = []

    @contextmanager
    def sessionmaker():
        thread_ids.append(threading.get_ident())
        with original() as session:
            class TracedSession:
                def execute(self, *args, **kwargs):
                    thread_ids.append(threading.get_ident())
                    return session.execute(*args, **kwargs)
            yield TracedSession()
        thread_ids.append(threading.get_ident())

    monkeypatch.setattr(index, "_sessionmaker", sessionmaker)
    record = SimpleNamespace(revision="rev", content="text", plugin="demo", server_alias="srv")
    engine = SimpleNamespace(get_session=index.get, mcp_app_context=SimpleNamespace(get=lambda *_args: record))
    monkeypatch.setattr(routes, "get_engine", lambda: engine)
    result = await routes.get_mcp_app_context("session", "source", _AUTH)
    assert result == {"revision": "rev", "content": "text", "plugin": "demo", "server_alias": "srv"}
    assert len(thread_ids) == 3
    assert len(set(thread_ids)) == 1
    assert thread_ids[0] != threading.get_ident()


@pytest.mark.asyncio
async def test_local_resource_read_yields_with_unchanged_result(monkeypatch):
    entered, release = threading.Event(), threading.Event()
    record = SimpleNamespace(revision="rev", content="text", plugin="demo", server_alias="srv")

    def slow_read(*_args):
        entered.set()
        assert release.wait(3)
        return record

    engine = SimpleNamespace(
        get_session=lambda _sid: SimpleNamespace(user_id="owner"),
        mcp_app_context=SimpleNamespace(get=slow_read),
    )
    monkeypatch.setattr(routes, "get_engine", lambda: engine)
    task = asyncio.create_task(routes.get_mcp_app_context("session", "source", _AUTH))
    try:
        await _heartbeat_until(entered)
        assert not task.done()
    finally:
        release.set()
    result = await task
    assert result == {"revision": "rev", "content": "text", "plugin": "demo", "server_alias": "srv"}


@pytest.mark.asyncio
async def test_cancelled_lookup_never_starts_loop_owned_resource_work(monkeypatch):
    entered, release, exited = threading.Event(), threading.Event(), threading.Event()

    def get_session(_sid):
        entered.set()
        try:
            assert release.wait(3)
            return SimpleNamespace(user_id="owner")
        finally:
            exited.set()

    monkeypatch.setattr(routes, "get_engine", lambda: SimpleNamespace(get_session=get_session))
    task = asyncio.create_task(routes.list_session_plugins("session", _AUTH))
    try:
        await _heartbeat_until(entered)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        release.set()
        await _heartbeat_until(exited)
