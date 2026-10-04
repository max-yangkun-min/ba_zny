"""Resource reads yield the loop without moving loop-owned work to a thread."""

from contextlib import contextmanager
from contextvars import ContextVar
import asyncio
import inspect
import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.host.resources.sync import AccountSync
from blade_agent.host.sessions.index import SessionIndex
from blade_agent.server.routes import resources as routes


_AUTH = SimpleNamespace(user_id="owner")
_GUARDED = [
    routes.get_mcp_app, routes.call_mcp_app, routes.list_session_workflows,
    routes.list_session_plugins, routes.set_session_plugin_activation,
    routes.get_session_plugin_config, routes.update_session_plugin_config,
    routes.prepare_session_plugin_config, routes.get_session_plugin_icon,
    routes.run_workflow_agent, routes.get_mcp_app_context, routes.update_mcp_app_context,
]


def _invoke(endpoint):
    arguments = {name: None for name in inspect.signature(endpoint).parameters}
    arguments.update(session_id="session", auth=_AUTH)
    return endpoint(**arguments)


async def _heartbeat_until(event):
    # Independent loop work must run while the storage worker is held open.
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

    # No resources attribute: a denied lookup must never reach resource work.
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
    sync = AccountSync(lambda _sid: None, lambda _sid: None)
    loop = asyncio.get_running_loop()
    background = asyncio.Event()

    async def run_guarded(_sid):
        assert asyncio.get_running_loop() is loop
        background.set()

    monkeypatch.setattr(sync, "_run_guarded", run_guarded)
    resources = SimpleNamespace(sync=sync, list_workflows=lambda _sid: [{"name": "demo"}])
    monkeypatch.setattr(routes, "get_engine", lambda: SimpleNamespace(get_session=index.get, resources=resources))
    result = await routes.list_session_workflows("session", _AUTH)
    await asyncio.wait_for(background.wait(), 2)
    await sync.state("session").task
    assert result == {"workflows": [{"name": "demo"}], "sync_version": 0}
    assert len(thread_ids) == 3
    assert len(set(thread_ids)) == 1
    assert thread_ids[0] != threading.get_ident()


@pytest.mark.asyncio
@pytest.mark.parametrize("read", ["workflows", "context"])
async def test_local_resource_read_yields_with_unchanged_result(monkeypatch, read):
    entered, release = threading.Event(), threading.Event()
    record = SimpleNamespace(revision="rev", content="text", plugin="demo", server_alias="srv")

    def slow_read(*_args):
        entered.set()
        assert release.wait(3)
        return [{"name": "demo"}] if read == "workflows" else record

    def ensure(_sid):
        assert asyncio.get_running_loop() is loop

    loop = asyncio.get_running_loop()
    engine = SimpleNamespace(
        get_session=lambda _sid: SimpleNamespace(user_id="owner"),
        resources=SimpleNamespace(list_workflows=slow_read, sync=SimpleNamespace(ensure=ensure, version=lambda _sid: 7)),
        mcp_app_context=SimpleNamespace(get=slow_read),
    )
    monkeypatch.setattr(routes, "get_engine", lambda: engine)
    operation = (routes.list_session_workflows("session", _AUTH) if read == "workflows"
                 else routes.get_mcp_app_context("session", "source", _AUTH))
    task = asyncio.create_task(operation)
    try:
        await _heartbeat_until(entered)
        assert not task.done()
    finally:
        release.set()
    result = await task
    assert result == ({"workflows": [{"name": "demo"}], "sync_version": 7} if read == "workflows"
                      else {"revision": "rev", "content": "text", "plugin": "demo", "server_alias": "srv"})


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
    task = asyncio.create_task(routes.list_session_workflows("session", _AUTH))
    try:
        await _heartbeat_until(entered)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        release.set()
        await _heartbeat_until(exited)
