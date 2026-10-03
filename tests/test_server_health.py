from __future__ import annotations

import asyncio
import time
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
from blade_agent.server.session_service_routes import SessionServiceRouteStore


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
    monkeypatch.setattr(Engine, "reap_sandbox_orphans", AsyncMock())
    monkeypatch.setattr(app_module, "run_sandbox_preflight", lambda *args: SimpleNamespace(image="offline", docker_version="offline"))
    monkeypatch.setattr(Engine, "warmup_tokenizer_assets", lambda self: {"model": "offline"})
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
    app = create_app(workspace=workspace, skills_path=skills)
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


def test_lifespan_runs_periodic_sandbox_orphan_reaper(
    tmp_path: Path,
    monkeypatch,
) -> None:
    monkeypatch.setattr(app_module, "SANDBOX_ORPHAN_REAP_INTERVAL_SECONDS", 0.01)

    with (
        patch.object(Engine, "reap_sandbox_orphans", new_callable=AsyncMock) as mock_reap,
        patch.object(Engine, "warmup_tokenizer_assets", return_value={"model": "test"}),
    ):
        with _make_client(tmp_path):
            deadline = time.monotonic() + 1.0
            while mock_reap.await_count < 2 and time.monotonic() < deadline:
                time.sleep(0.01)
            assert mock_reap.await_count >= 2

        call_count_after_shutdown = mock_reap.await_count
        time.sleep(0.05)

    assert mock_reap.await_count == call_count_after_shutdown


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

        async def reconcile_startup(self) -> None:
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

    with patch.object(Engine, "warmup_tokenizer_assets", return_value={"model": "test"}):
        with _make_client(tmp_path) as client:
            assert reconciliation_started.wait(timeout=1.0)
            response = client.get("/api/health")
            assert response.status_code == 200

    assert reconciliation_cancelled.is_set()
    assert runtime_stopped.is_set()


def test_lifespan_initializes_network_before_agent_board_recovery(
    tmp_path: Path,
    monkeypatch,
) -> None:
    order: list[str] = []

    async def fake_network_start(monitor: NetworkEnvMonitor) -> None:
        monitor._env = NetworkEnv.CHINA
        monitor._startup_env = NetworkEnv.CHINA
        order.append("network")

    async def fake_recovery() -> None:
        order.append("recovery")

    monkeypatch.setattr(NetworkEnvMonitor, "start", fake_network_start)
    monkeypatch.setattr(app_module, "_run_startup_agent_board_recovery", fake_recovery)

    with patch.object(Engine, "warmup_tokenizer_assets", return_value={"model": "test"}):
        with _make_client(tmp_path):
            deadline = time.monotonic() + 1.0
            while "recovery" not in order and time.monotonic() < deadline:
                time.sleep(0.01)

    assert order[:2] == ["network", "recovery"]


def test_lifespan_preserves_runner_owned_chats_across_server_restart(
    tmp_path: Path,
    monkeypatch,
) -> None:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    index = SessionIndex(workspace)
    routes = SessionServiceRouteStore(workspace / ".sessions.db")
    for session_id in ("local-running", "remote-running", "local-waiting"):
        index.create(session_id, session_id)
        index.update_status(session_id, SessionStatus.RUNNING)
    index.update_status("local-waiting", SessionStatus.WAITING_FOR_INPUT)
    routes.bind("local-running", "http://ba-1:8020")
    routes.bind("local-waiting", "http://ba-1:8020")
    routes.bind("remote-running", "http://ba-2:8020")
    monkeypatch.setenv("BLADE_AGENT_SERVICE_URL", "http://ba-1:8020")

    app = create_app(workspace=workspace, skills_path=skills)
    with patch.object(
        Engine, "warmup_tokenizer_assets", return_value={"model": "test"}
    ):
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
    with patch.object(Engine, "warmup_tokenizer_assets", return_value={"model": "test"}):
        with _make_client(tmp_path):
            offline_runner_boundary.prepare.assert_awaited_once()

    assert cancelled.is_set() and cleanup_finished.is_set()
    stop.assert_not_awaited()
    offline_runner_boundary.close.assert_awaited_once()
    offline_runner_boundary.client.close.assert_awaited_once()
    offline_runner_boundary.transport.aclose.assert_awaited_once()


def test_lifespan_drains_owned_work_before_runner_transports(
    tmp_path: Path, monkeypatch, offline_runner_boundary,
) -> None:
    order = []

    async def idle():
        await asyncio.Future()

    def service(name):
        async def shutdown():
            assert "runner-close" not in order
            assert "redis-close" not in order
            order.append(name + "-drain")
        return SimpleNamespace(
            run=idle, stop=lambda: order.append(name + "-stop"), shutdown=shutdown,
        )

    monkeypatch.setattr(app_module, "get_scheduler", lambda: scheduled)
    monkeypatch.setattr(app_module, "get_operations_analytics_scheduler", lambda: analytics)
    scheduled, analytics = service("scheduler"), service("analytics")

    async def observers(_engine):
        assert "scheduler-stop" in order and "analytics-stop" in order
        assert "runner-close" not in order
        order.append("observer-drain")

    monkeypatch.setattr(app_module, "_shutdown_active_chats", observers)
    offline_runner_boundary.close.side_effect = lambda: order.append("runner-close")
    offline_runner_boundary.client.close.side_effect = lambda: order.append("client-close")
    offline_runner_boundary.transport.aclose.side_effect = lambda: order.append("redis-close")
    with _make_client(tmp_path):
        pass
    assert order.index("observer-drain") < order.index("runner-close")
    assert order.index("scheduler-drain") < order.index("runner-close")
    assert order.index("analytics-drain") < order.index("runner-close")
    assert order.index("runner-close") < order.index("client-close") < order.index("redis-close")
