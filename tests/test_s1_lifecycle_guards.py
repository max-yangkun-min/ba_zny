"""S1 cleanup owns all session locks until actual I/O ends, including cancellation."""
import asyncio
from contextlib import asynccontextmanager
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from blade_agent.host._engine_computer import EngineComputerMixin
from blade_agent.host.sandbox._docker_reaper import _reap_containers
from blade_agent.host.sandbox.docker import ResetResult
from blade_agent.host.sandbox.runner_history_guard import idle_user_histories
from blade_agent.host.sessions.image_migration import try_history_guard
from blade_agent.server import runner_lifecycle as lifecycle
from blade_agent.server.runner_finalization import _until_disconnect


def histories(tmp_path):
    return [("s2", tmp_path / "s2" / "session.jsonl"), ("s1", tmp_path / "s1" / "session.jsonl")]


def target():
    return SimpleNamespace(status="running", short_id="container", labels={
        "blade.user_id": "alice", "blade.session_id": "old-unrelated-session", "blade.persistent": "true", "blade.sandbox_type": "default",
    }, reload=Mock(), stop=Mock(), remove=Mock())


@pytest.mark.asyncio
async def test_other_session_holding_shared_user_container_prevents_reap(tmp_path):
    paths = histories(tmp_path)
    container = target()
    with try_history_guard(paths[1][1]) as busy:
        assert busy
        await _reap_containers([container], timeout_sec=1, grace_period_sec=0,
            read_last_active_func=AsyncMock(return_value=0), on_reap=None, port_lock_root=tmp_path,
            history_paths_for_user=lambda user: paths)
    container.stop.assert_not_called()
    container.remove.assert_not_called()
    # The partially acquired other session lock was released on busy.
    with try_history_guard(paths[0][1]) as free:
        assert free


@pytest.mark.asyncio
async def test_cancelled_reaper_holds_all_locks_until_docker_stop_finishes(tmp_path):
    paths = histories(tmp_path)
    container = target()
    entered, release = threading.Event(), threading.Event()
    def stop(**kwargs):
        for _, path in paths:
            with try_history_guard(path) as free:
                assert not free
        entered.set()
        assert release.wait(3)
    container.stop.side_effect = stop
    task = asyncio.create_task(_reap_containers([container], timeout_sec=1, grace_period_sec=0,
        read_last_active_func=AsyncMock(return_value=0), on_reap=None, port_lock_root=tmp_path,
        history_paths_for_user=lambda user: paths))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        task.cancel()
        await asyncio.sleep(0.02)
        assert not task.done()
        for _, path in paths:
            with try_history_guard(path) as free:
                assert not free
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    for _, path in paths:
        with try_history_guard(path) as free:
            assert free


@pytest.mark.asyncio
async def test_unknown_session_authority_does_not_authorize_cleanup():
    async with idle_user_histories("alice", None) as idle:
        assert not idle


class Computer(EngineComputerMixin):
    def __init__(self, root):
        self._workspace = root
        self._session_manager = SimpleNamespace(
            index=SimpleNamespace(list_all=lambda **_: [SimpleNamespace(id="s1"), SimpleNamespace(id="s2")]),
            history_dir=lambda sid: root / sid,
        )
        self._execution_runtime = SimpleNamespace(drop_session_async=AsyncMock())
        self.stop = AsyncMock()
    async def ensure_user_home_async(self, user):
        return self._workspace / "home"
    @asynccontextmanager
    async def _home_mount_reset_guard(self, user):
        yield


@pytest.mark.asyncio
async def test_explicit_reset_awaits_stop_and_keeps_all_session_guards(tmp_path, monkeypatch):
    engine = Computer(tmp_path)
    monkeypatch.setattr("blade_agent.host._engine_computer.get_process_docker_client", lambda: object())
    async def reset(user, client):
        assert engine.stop.await_count == 2
        for _, path in engine._user_session_history_paths(user):
            with try_history_guard(path) as free:
                assert not free
        return ResetResult(success=False, error_msg="fixture")
    monkeypatch.setattr("blade_agent.host._engine_computer.reset_docker_user_computer", reset)
    result = await engine.reset_user_computer("alice")
    assert result.error_msg == "fixture"
    assert engine._execution_runtime.drop_session_async.await_count == 2
    assert [call.args for call in engine.stop.await_args_list] == [("s1",), ("s2",)]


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
    async def gone():
        return disconnected.is_set()
    request = SimpleNamespace(is_disconnected=gone)
    task = asyncio.create_task(_until_disconnect(request, generate()))
    await started.wait()
    disconnected.set()
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as raised:
        await task
    assert raised.value.status_code == 499
    assert cancelled.is_set()


@pytest.mark.asyncio
async def test_finalizer_waits_for_http_ready_and_close_cancels_owned_calls(monkeypatch):
    monkeypatch.setattr(lifecycle, "is_multi_worker", lambda: False)
    ready = asyncio.Event()
    finalized = asyncio.Event()
    cancelled = asyncio.Event()
    async def request(operation, **kwargs):
        if operation == "maintenance/finalize":
            finalized.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()
    owner = lifecycle.RunnerLifecycle(SimpleNamespace(client=SimpleNamespace(request=request)))
    monkeypatch.setattr(owner, "_wait_python_ready", ready.wait)
    monkeypatch.setattr(owner, "_memory_indexes", AsyncMock())
    owner.start()
    original = tuple(owner.tasks)
    owner.start()
    assert tuple(owner.tasks) == original
    await asyncio.sleep(0)
    assert not finalized.is_set()
    ready.set()
    await finalized.wait()
    await owner.close()
    assert cancelled.is_set() and not owner.tasks
    assert all(task.done() for task in original)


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
            # Envelope preparation is read-only; cancellation must drain the
            # later registration worker that can commit a durable waiter.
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
async def test_guard_enumeration_is_off_loop_and_repeated_cancel_cannot_leak(tmp_path):
    entered, release = threading.Event(), threading.Event()
    main_thread = threading.get_ident()
    path = tmp_path / "s1" / "session.jsonl"
    def paths(user):
        assert threading.get_ident() != main_thread
        entered.set()
        assert release.wait(3)
        return [("s1", path)]
    async def maintain():
        async with idle_user_histories("alice", paths):
            pytest.fail("cancelled maintenance started")
    task = asyncio.create_task(maintain())
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        for _ in range(3):
            task.cancel()
            await asyncio.sleep(0.01)
            assert not task.done()
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    with try_history_guard(path) as free:
        assert free


@pytest.mark.asyncio
async def test_container_replacement_holds_all_guards_through_initialization(tmp_path, monkeypatch):
    from blade_agent.host.sandbox.docker import DockerSandboxProvider, SandboxCreateError
    paths = histories(tmp_path)
    provider = DockerSandboxProvider(tmp_path / "workspace", user_id="alice", history_paths_for_user=lambda _: paths)
    old, new = target(), target()
    removed = AsyncMock()
    async def create(*args, **kwargs):
        assert kwargs == {"port_locked": True}
        for _, path in paths:
            with try_history_guard(path) as free:
                assert not free
        return new, True
    monkeypatch.setattr(provider, "_remove_stale_persistent_container", removed)
    monkeypatch.setattr(provider, "_create_persistent_container_with_retry", create)
    with try_history_guard(paths[0][1]):
        with pytest.raises(SandboxCreateError):
            await provider._replace_stale_persistent_container(old, "default", "old", "name")
    removed.assert_not_awaited()
    assert await provider._replace_stale_persistent_container(old, "default", "old", "name") == (new, True)
    removed.assert_awaited_once()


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
        def _get_bg_manager(self, session_id):
            assert session_id == "owned-session"
            assert threading.get_ident() != event_thread
            entered.set()
            assert release.wait(2)
            return SimpleNamespace(stop_all=stopped)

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
