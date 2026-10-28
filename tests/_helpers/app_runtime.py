"""Explicit external-service boundaries for ASGI route unit tests.

Do not make this fixture autouse: runner/process and lifecycle tests need the
real fail-closed service wiring. Route suites opt in by fixture dependency.
"""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.engine import Engine
from blade_agent.host.network_env import NetworkEnv, NetworkEnvMonitor
from blade_agent.server import app as app_module, deps
from blade_agent.server.runner_lifecycle import RunnerLifecycle
from blade_agent.host.runner_port import RunState
from blade_agent.host.sessions.image_migration import try_history_guard
from tests._helpers.history import bind_offline_history, clear_offline_history_owned


@pytest.fixture
def offline_app_runtime(monkeypatch, offline_model_http):
    async def offline_network_start(monitor):
        monitor._env = NetworkEnv.CHINA
        monitor._startup_env = NetworkEnv.CHINA

    monkeypatch.setattr(NetworkEnvMonitor, "start", offline_network_start)
    monkeypatch.setattr(Engine, "reap_sandbox_orphans", AsyncMock())
    monkeypatch.setattr(Engine, "warmup_tokenizer_assets", lambda self: {"model": "unit-fixture"})
    original_init = app_module.init_deps

    def init_route_services(*args, **kwargs):
        result = original_init(*args, **kwargs)
        engine = deps.get_engine()
        bind_offline_history(engine.session_manager, maintenance_owner=engine)
        monkeypatch.setattr(engine.skill_use_service._kernel, "_runtime_resolver",
            lambda _sid: SimpleNamespace(sandbox=SimpleNamespace(provider=None)))
        return result

    monkeypatch.setattr(app_module, "init_deps", init_route_services)
    async def no_gateway_instances(**_kwargs):
        for key in ():
            yield key

    transport = SimpleNamespace(
        aclose=AsyncMock(), eval=AsyncMock(return_value="1-0"),
        scan_iter=no_gateway_instances,
    )
    monkeypatch.setattr(deps, "get_runner_redis", lambda: transport)
    monkeypatch.setattr(RunnerLifecycle, "prepare", AsyncMock())
    monkeypatch.setattr(RunnerLifecycle, "start", lambda self: None)
    monkeypatch.setattr(RunnerLifecycle, "close", AsyncMock())


@pytest.fixture
def offline_maintenance(offline_app_runtime, monkeypatch):
    """Selected maintenance-route units explicitly provide an inactive owner."""
    initialize = app_module.init_deps

    def initialize_maintenance(*args, **kwargs):
        result = initialize(*args, **kwargs)
        bind_offline_maintenance_port(deps.get_engine(), monkeypatch)
        return result

    monkeypatch.setattr(app_module, "init_deps", initialize_maintenance)


def bind_offline_maintenance_port(engine, monkeypatch):
    """An explicit unit-service substitute, never a production Engine fallback."""
    manager, port = engine.session_manager, engine.runner

    async def empty_payload_control(operation, payload, **_kwargs):
        # These route units never submit LLM observations. Refuse a populated
        # store rather than pretending to flush or delete accepted Go writes.
        assert operation in {"payloads/flush", "payloads/purge"}, operation
        assert not engine._payload_log_store.list_payloads(payload["session_id"]), (
            "accepted payloads require the real go_payload_store fixture"
        )
        return {"ok": True}

    engine._payload_log_store.set_transport(SimpleNamespace(request=empty_payload_control))

    async def reject_execution(*_args, **_kwargs):
        raise AssertionError("offline route fixture does not execute runner submissions")

    def read_inactive_state(session_id):
        path = manager.history_dir(session_id) / "session.jsonl"
        active_runs, active_steps = set(), set()
        terminal = None
        if path.exists():
            for line in path.read_text().splitlines():
                record = json.loads(line)
                kind, run_id = record.get("kind"), record.get("run_id")
                step = (run_id, record.get("turn_id"), record.get("step_index"))
                if kind == "run_start":
                    active_runs.add(run_id)
                elif kind == "run_end":
                    active_runs.discard(run_id)
                    if not record.get("compaction_run"):
                        terminal = record
                elif kind == "step_start":
                    active_steps.add(step)
                elif kind == "step_end":
                    active_steps.discard(step)
        assert not active_runs and not active_steps, (
            "active runner facts require an explicit runner-state or real Go fixture"
        )
        if terminal is not None:
            return RunState(session_id, str(terminal["run_id"]), str(terminal["status"]), int(terminal.get("log_seq") or 0))
        session = manager.index.get(session_id)
        status = str(session.status) if session is not None else "created"
        assert status != "running", "running fixture state must explicitly declare its run"
        return RunState(session_id, status=status)

    async def state(session_id):
        return await asyncio.to_thread(read_inactive_state, session_id)

    async def maintain_session(session_id, operation, payload):
        assert operation == "delete", f"offline maintenance operation not implemented: {operation}"
        path = await asyncio.to_thread(lambda: manager.history_dir(session_id) / "session.jsonl")
        guard = try_history_guard(path)
        acquired = await asyncio.to_thread(guard.__enter__)
        try:
            assert acquired, "offline fixture history is busy"
            deleted = await engine._delete_session_owned(session_id, **payload)
            if deleted:
                await asyncio.to_thread(clear_offline_history_owned, manager, session_id, history_path=path)
            return {"deleted": deleted}
        finally:
            await asyncio.to_thread(guard.__exit__, None, None, None)

    monkeypatch.setattr(port, "state", state)
    monkeypatch.setattr(port, "maintain_session", maintain_session)
    monkeypatch.setattr(port, "submit", reject_execution)
    monkeypatch.setattr(port, "answer", reject_execution)
