"""S1 cleanup owns all session locks until actual I/O ends, including cancellation."""
import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from blade_agent.server import runner_lifecycle as lifecycle
from blade_agent.server.runner_finalization import _until_disconnect


def histories(tmp_path):
    return [("s2", tmp_path / "s2" / "session.jsonl"), ("s1", tmp_path / "s1" / "session.jsonl")]


def target():
    return SimpleNamespace(status="running", short_id="container", labels={
        "blade.user_id": "alice", "blade.session_id": "old-unrelated-session", "blade.persistent": "true", "blade.sandbox_type": "default",
    }, reload=Mock(), stop=Mock(), remove=Mock())


@pytest.mark.asyncio
async def test_explicit_reset_is_owned_by_os():
    from blade_agent.host._engine_computer import EngineComputerMixin

    engine = type("Computer", (EngineComputerMixin,), {})()
    result = await engine.reset_user_computer("alice")
    assert not result.success
    assert "Blade OS" in result.error_msg


@pytest.mark.asyncio
async def test_finalization_disconnect_cancels_inflight_generation():
    disconnected = asyncio.Event()
    cancelled = asyncio.Event()
    started = asyncio.Event()
    async def generate():
        started.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()
    async def receive():
        await disconnected.wait()
        return {"type": "http.disconnect"}
    request = SimpleNamespace(receive=receive)
    task = asyncio.create_task(_until_disconnect(request, generate()))
    await started.wait()
    disconnected.set()
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as raised:
        await task
    assert raised.value.status_code == 499
    assert cancelled.is_set()


@pytest.mark.asyncio
async def test_python_close_only_cancels_retained_business_units(monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    started = {name: asyncio.Event() for name in ("queue", "memory")}
    cancelled = set()

    async def business_unit(name):
        started[name].set()
        try:
            await asyncio.Future()
        finally:
            cancelled.add(name)

    client = SimpleNamespace(request=AsyncMock())
    owner = lifecycle.RunnerLifecycle(SimpleNamespace(client=client))
    monkeypatch.setattr(owner, "_dispatch_queue", lambda: business_unit("queue"))
    monkeypatch.setattr(owner, "_memory_indexes", lambda: business_unit("memory"))
    owner.start()
    original = tuple(owner.tasks)
    owner.start()
    assert tuple(owner.tasks) == original
    await asyncio.wait_for(asyncio.gather(*(event.wait() for event in started.values())), 2)
    await owner.close()
    assert cancelled == {"queue", "memory"} and not owner.tasks
    assert all(task.done() for task in original)
    client.request.assert_not_awaited()


@pytest.mark.asyncio
async def test_register_cancel_waits_for_db_thread_before_caller_settlement(tmp_path):
    import sqlalchemy as sa
    from blade_agent.server.runner_dispatch import ChatInput
    from blade_agent.server import service_auth
    service_auth.configure(tmp_path)
    db = sa.create_engine(f"sqlite:///{tmp_path / 'waiters.db'}")
    with db.begin() as conn:
        conn.execute(sa.text("CREATE TABLE session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT DEFAULT 'waiting',PRIMARY KEY(session_id,run_id))"))
    entered, release = threading.Event(), threading.Event()
    lookups = []
    def get_session(_):
        lookups.append(True)
        if len(lookups) == 2:
            entered.set()
            assert release.wait(3)
        return SimpleNamespace(user_id="alice")
    redis = SimpleNamespace(eval=AsyncMock())
    engine = SimpleNamespace(get_session=get_session)
    registered_at_return = []
    async def submit():
        try:
            await lifecycle.submit_waited_run(db, engine, redis, session_id="s1", user_id="alice", owner="board:1", input=ChatInput(message="hello"), run_id="r1")
        finally:
            with db.connect() as conn:
                registered_at_return.append(conn.execute(sa.text("SELECT COUNT(*) FROM session_run_waiters")).scalar_one())
    task = asyncio.create_task(submit())
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        task.cancel()
        await asyncio.sleep(0.02)
        assert not task.done()
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert registered_at_return == [1]
    redis.eval.assert_not_awaited()
    db.dispose()


@pytest.mark.asyncio
async def test_go_readiness_retries_only_transport_and_server_startup_failures():
    import httpx
    request = httpx.Request("POST", "http://internal/maintenance/status")
    unavailable = httpx.HTTPStatusError("starting", request=request, response=httpx.Response(503, request=request))
    client = SimpleNamespace(request=AsyncMock(side_effect=[httpx.ConnectError("not listening"), unavailable, {"ready": False}]))
    owner = lifecycle.RunnerLifecycle(SimpleNamespace(client=client))
    await owner._wait_go_available()
    assert client.request.await_count == 3
    assert all(call.kwargs == {"timeout": 2} for call in client.request.await_args_list)


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [401, 403, 422])
async def test_go_readiness_does_not_hide_authentication_or_configuration_errors(status):
    import httpx
    request = httpx.Request("POST", "http://internal/maintenance/status")
    error = httpx.HTTPStatusError("invalid configuration", request=request, response=httpx.Response(status, request=request))
    client = SimpleNamespace(request=AsyncMock(side_effect=error))
    owner = lifecycle.RunnerLifecycle(SimpleNamespace(client=client))
    with pytest.raises(httpx.HTTPStatusError) as raised:
        await owner._wait_go_available()
    assert raised.value is error
    assert client.request.await_count == 1


@pytest.mark.asyncio
async def test_python_readiness_uses_internal_factory_and_configured_worker_port(monkeypatch):
    import httpx
    from blade_agent.server.internal_http import internal_async_client

    requests = []
    clients = []
    def reply(request):
        requests.append(str(request.url))
        return httpx.Response(200)
    def factory():
        client = internal_async_client(transport=httpx.MockTransport(reply))
        clients.append(client)
        assert client.trust_env is False
        assert client.follow_redirects is False
        return client
    monkeypatch.setenv("BLADE_AGENT_INTERNAL_PORT", "18027")
    monkeypatch.setattr(lifecycle, "internal_async_client", factory)
    owner = lifecycle.RunnerLifecycle(SimpleNamespace())
    await owner._wait_python_ready()
    assert requests == ["http://127.0.0.1:18027/healthz"]
    assert len(clients) == 1 and clients[0].is_closed


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_board_background_cleanup_cold_lookup_is_off_loop_and_drained(cancel):
    from blade_agent.host._engine_background import EngineBackgroundMixin

    entered, release = threading.Event(), threading.Event()
    event_thread = threading.get_ident()
    stopped = AsyncMock()

    class ColdEngine(EngineBackgroundMixin):
        def _background_control_for_session(self, session_id):
            assert session_id == "owned-session"
            assert threading.get_ident() != event_thread
            entered.set()
            assert release.wait(2)
            async def control(operation, payload):
                await stopped()
                return {}
            return control

    pending = asyncio.create_task(ColdEngine().stop_all_background_tasks("owned-session"))
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        if cancel:
            pending.cancel()
            await asyncio.sleep(0)
            pending.cancel()
        assert not pending.done()
        stopped.assert_not_awaited()
    finally:
        release.set()
    if cancel:
        with pytest.raises(asyncio.CancelledError):
            await pending
        stopped.assert_not_awaited()
    else:
        await pending
        stopped.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["list", "output", "stop"])
async def test_background_api_lookup_stays_off_loop(operation):
    from blade_agent.host._engine_background import EngineBackgroundMixin

    entered, release = threading.Event(), threading.Event()
    event_thread = threading.get_ident()


    class Engine(EngineBackgroundMixin):
        def _background_control_for_session(self, session_id):
            assert session_id == "owned"
            assert threading.get_ident() != event_thread
            entered.set()
            assert release.wait(2)
            async def control(operation, payload):
                return {"tasks": []} if operation == "list" else {"reason": "not_found"}
            return control

    engine = Engine()
    if operation == "list":
        pending = asyncio.create_task(engine.list_background_tasks("owned"))
    elif operation == "output":
        pending = asyncio.create_task(engine.get_background_task_output("owned", "task"))
    else:
        pending = asyncio.create_task(engine.stop_background_task("owned", "task"))
    try:
        assert await asyncio.to_thread(entered.wait, 1)
        release.set()
        assert await pending == ([] if operation == "list" else None)
    finally:
        release.set()
        await asyncio.gather(pending, return_exceptions=True)
