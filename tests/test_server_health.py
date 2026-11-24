from __future__ import annotations

import asyncio
from pathlib import Path
from threading import Event
from unittest.mock import AsyncMock, patch
from types import SimpleNamespace

import pytest

from fastapi.testclient import TestClient

from blade_agent.host.engine import Engine
from blade_agent.host.network_env import NetworkEnv, NetworkEnvMonitor
from blade_agent.host.sessions import SessionIndex, SessionStatus
from blade_agent.server import app as app_module
from blade_agent.server.app import create_app
from blade_agent.server import deps
from blade_agent.server.runner_lifecycle import RunnerLifecycle
from blade_agent.host.db_models import SessionServiceRoute


_START_NETWORK_MONITOR = NetworkEnvMonitor.start


@pytest.fixture(autouse=True)
def offline_runner_boundary(monkeypatch):
    """Health tests drive the real ASGI lifecycle with isolated runner I/O.

    Runner recovery/claims are tested by runner_lifecycle tests. These tests
    assert application readiness and shutdown without requiring Redis or ba.
    """
    async def offline_network_start(monitor):
        monitor._env = NetworkEnv.CHINA
        monitor._startup_env = NetworkEnv.CHINA

    monkeypatch.setattr(NetworkEnvMonitor, "start", offline_network_start)
    transport = SimpleNamespace(aclose=AsyncMock())
    client = SimpleNamespace(close=AsyncMock())
    adapter = SimpleNamespace(client=client)
    monkeypatch.setattr(deps, "get_runner_redis", lambda: transport)
    monkeypatch.setattr(deps, "get_runner_adapter", lambda: adapter)
    prepare, close = AsyncMock(), AsyncMock()
    monkeypatch.setattr(RunnerLifecycle, "prepare", prepare)
    monkeypatch.setattr(RunnerLifecycle, "start", lambda self: None)
    monkeypatch.setattr(RunnerLifecycle, "close", close)
    yield SimpleNamespace(prepare=prepare, close=close, transport=transport, client=client)


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    app = create_app(workspace=workspace)
    return TestClient(app)


def test_health_endpoint_returns_ok(tmp_path: Path) -> None:
    with _make_client(tmp_path) as client:
        response = client.get("/api/health")

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "service": "blade-agent",
        "sdk_auth_version": "1",
    }


def test_self_test_endpoint_returns_engine_result(tmp_path: Path) -> None:
    expected = {
        "service": "blade-agent",
        "status": "healthy",
        "steps": [
            {
                "name": "大模型响应",
                "status": "healthy",
                "latency_ms": 1,
                "detail": "OK",
            }
        ],
        "error": None,
    }
    with patch.object(Engine, "run_self_test", new_callable=AsyncMock) as mock_self_test:
        mock_self_test.return_value = expected
        with _make_client(tmp_path) as client:
            response = client.get("/test")

    assert response.status_code == 200
    assert response.json() == expected


def test_self_test_endpoint_wraps_top_level_error(tmp_path: Path) -> None:
    with patch.object(Engine, "run_self_test", new_callable=AsyncMock) as mock_self_test:
        mock_self_test.side_effect = RuntimeError("boom")
        with _make_client(tmp_path) as client:
            response = client.get("/test")

    assert response.status_code == 200
    assert response.json() == {
        "service": "blade-agent",
        "status": "unhealthy",
        "steps": [],
        "error": "RuntimeError: boom",
    }




def test_lifespan_does_not_wait_for_search_reconciliation_and_cleans_it_up(
    tmp_path: Path,
    monkeypatch,
) -> None:
    reconciliation_started = Event()
    reconciliation_cancelled = Event()
    runtime_stopped = Event()

    class BlockingSearchIndexRuntime:
        async def start(self) -> None:
            pass

        async def reconcile_startup(self, *, delay_seconds: float = 0) -> None:
            assert delay_seconds > 0
            reconciliation_started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                reconciliation_cancelled.set()
                raise

        async def stop(self) -> None:
            runtime_stopped.set()

    runtime = BlockingSearchIndexRuntime()
    monkeypatch.setattr(app_module, "get_search_index_runtime", lambda: runtime)

    with _make_client(tmp_path) as client:
        assert reconciliation_started.wait(timeout=1.0)
        response = client.get("/api/health")
        assert response.status_code == 200

    assert reconciliation_cancelled.is_set()
    assert runtime_stopped.is_set()


def test_lifespan_serves_health_while_network_probe_is_pending(
    tmp_path: Path, monkeypatch, offline_model_http,
) -> None:
    from blade_agent.host import network_env

    started = Event()
    recovered = Event()
    cancelled = Event()

    async def blocked_network_probe() -> NetworkEnv:
        started.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    async def recovery() -> None:
        recovered.set()

    monkeypatch.setattr(NetworkEnvMonitor, "start", _START_NETWORK_MONITOR)
    monkeypatch.setattr(network_env, "probe_network", blocked_network_probe)
    monkeypatch.setattr(network_env, "probe_services", AsyncMock(return_value=[]))
    monkeypatch.setattr(app_module, "_run_startup_agent_board_recovery", recovery)
    monkeypatch.setenv("MODEL_ID", "auto")
    monkeypatch.setenv("BASE_URL", "http://models.invalid/v1")
    monkeypatch.setenv("API_KEY", "offline-model-probe-test")

    with _make_client(tmp_path) as client:
        assert started.wait(1)
        assert recovered.wait(1)
        assert client.get("/api/health").status_code == 200
        assert not cancelled.is_set()
        assert offline_model_http.calls == []

    assert cancelled.is_set()


def test_lifespan_preserves_runner_owned_chats_across_server_restart(
    tmp_path: Path,
    monkeypatch,
) -> None:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    index = SessionIndex(workspace)
    for session_id in ("local-running", "remote-running", "local-waiting"):
        index.create(session_id, session_id)
        index.update_status(session_id, SessionStatus.RUNNING)
    index.update_status("local-waiting", SessionStatus.WAITING_FOR_INPUT)
    with index._sessionmaker() as database:
        for sid,url in (("local-running","http://ba-1:8020"),("local-waiting","http://ba-1:8020"),("remote-running","http://ba-2:8020")):
            database.add(SessionServiceRoute(session_id=sid, service_url=url, created_at="", updated_at=""))
        database.commit()
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://ba-1:8020")

    app = create_app(workspace=workspace)
    with TestClient(app):
        assert index.get("local-running").status is SessionStatus.RUNNING  # type: ignore[union-attr]
        assert index.get("remote-running").status is SessionStatus.RUNNING  # type: ignore[union-attr]
        assert index.get("local-waiting").status is SessionStatus.WAITING_FOR_INPUT  # type: ignore[union-attr]


def test_lifespan_waits_for_observer_shutdown_without_stopping_run(
    tmp_path: Path, monkeypatch, offline_runner_boundary,
) -> None:
    cancelled, cleanup_finished = Event(), Event()
    observers = {}
    original_shutdown = app_module._shutdown_active_chats
    stop = AsyncMock(side_effect=AssertionError("shutdown must not stop a run"))

    async def observer():
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()
            await asyncio.sleep(0)
            cleanup_finished.set()

    async def shutdown(engine):
        observers["active-session"] = asyncio.create_task(observer())
        await asyncio.sleep(0)
        await original_shutdown(SimpleNamespace(stop_session=stop))
        assert observers["active-session"].done()

    monkeypatch.setattr(app_module, "get_background_sessions", lambda: observers)
    monkeypatch.setattr(app_module, "_shutdown_active_chats", shutdown)
    with _make_client(tmp_path):
        offline_runner_boundary.prepare.assert_awaited_once()

    assert cancelled.is_set() and cleanup_finished.is_set()
    stop.assert_not_awaited()
    offline_runner_boundary.close.assert_awaited_once()
    offline_runner_boundary.client.close.assert_awaited_once()
    offline_runner_boundary.transport.aclose.assert_awaited_once()


@pytest.mark.parametrize("worker_id", ["0", "1"], ids=["primary", "peer"])
def test_lifespan_drains_owned_work_before_runner_transports(
    tmp_path: Path, monkeypatch, offline_runner_boundary, worker_id,
) -> None:
    client = _make_client(tmp_path)
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_WORKER_ID", worker_id)
    order = []

    def service(name):
        started = Event()

        async def run():
            started.set()
            await asyncio.Future()

        async def shutdown():
            assert "runner-close" not in order
            assert "redis-close" not in order
            order.append(name + "-drain")
        return SimpleNamespace(
            run=run, stop=lambda: order.append(name + "-stop"), shutdown=shutdown,
            started=started,
        )

    scheduler = service("scheduler")
    analytics = service("analytics")
    monkeypatch.setattr(app_module, "get_scheduler", lambda: scheduler)
    monkeypatch.setattr(app_module, "get_operations_analytics_scheduler", lambda: analytics)

    async def observers(_engine):
        assert "analytics-stop" in order
        assert "runner-close" not in order
        order.append("observer-drain")

    monkeypatch.setattr(app_module, "_shutdown_active_chats", observers)
    offline_runner_boundary.close.side_effect = lambda: order.append("runner-close")
    offline_runner_boundary.client.close.side_effect = lambda: order.append("client-close")
    offline_runner_boundary.transport.aclose.side_effect = lambda: order.append("redis-close")
    with client:
        if worker_id == "0":
            assert scheduler.started.wait(timeout=1)
            assert analytics.started.wait(timeout=1)
    assert scheduler.started.is_set() == (worker_id == "0")
    assert analytics.started.is_set() == (worker_id == "0")
    assert order.index("scheduler-drain") < order.index("runner-close")
    assert order.index("observer-drain") < order.index("runner-close")
    assert order.index("analytics-drain") < order.index("runner-close")
    assert order.index("runner-close") < order.index("client-close") < order.index("redis-close")
