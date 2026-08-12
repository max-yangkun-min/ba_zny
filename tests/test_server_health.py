from __future__ import annotations

import asyncio
import time
from pathlib import Path
from threading import Event
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from blade_agent.host.engine import Engine
from blade_agent.host.network_env import NetworkEnv, NetworkEnvMonitor
from blade_agent.server import app as app_module
from blade_agent.server.app import create_app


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
