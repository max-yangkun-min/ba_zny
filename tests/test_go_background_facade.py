"""Ownership capture and internal stop callers share the Go boundary."""
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host._engine_background import EngineBackgroundMixin
from blade_agent.host.execution import LocalExecutionRuntime, SessionExecutionRuntime
from blade_agent.host.execution.bg_registry import BgTaskRegistry
from blade_agent.host.execution.bg_state import StopReason
from tests._helpers.fake_sandbox import fake_runtime_provider


@pytest.mark.asyncio
async def test_runtime_freezes_owner_for_teardown_after_session_row_deleted(tmp_path):
    sessions = {"s": SimpleNamespace(user_id="alice")}
    runner = SimpleNamespace(background=AsyncMock(return_value={"results": []}))

    class Engine(EngineBackgroundMixin):
        _session_manager = SimpleNamespace(index=SimpleNamespace(get=sessions.get))

    engine = Engine()
    engine.runner = runner
    runtime = SessionExecutionRuntime(
        tmp_path, session_dir_resolver=lambda sid: tmp_path / sid,
        sandbox_provider_factory=lambda root, sid: fake_runtime_provider(root),
        background_control_factory=engine._background_control_for_session,
    )
    local = runtime.runtime_for_session("s")
    del sessions["s"]
    await runtime.drop_session_async("s")
    runner.background.assert_awaited_once_with("stop-all", {
        "session_id": "s", "user_id": "alice", "reason": "session_teardown", "debug": True,
    })
    assert local._sandbox_background_manager._closed


@pytest.mark.asyncio
async def test_registry_forwards_each_stop_caller_without_local_protocol(tmp_path):
    calls = []
    async def control(operation, payload):
        calls.append((operation, payload))
        return {"ok": False, "reason": "probe_unknown", "results": []}
    provider = fake_runtime_provider(tmp_path)
    registry = BgTaskRegistry(provider, background_control=control)
    assert (await registry.stop("bg-x", reason=StopReason.LOG_BUDGET))["ok"] is False
    await registry.stop_owned_by("child-1")
    await registry.stop_all()
    assert calls == [
        ("stop", {"task_id": "bg-x", "reason": "log_budget", "debug": True}),
        ("stop-all", {"reason": "session_teardown", "owner": "child-1", "debug": True}),
        ("stop-all", {"reason": "session_teardown", "debug": True}),
    ]


@pytest.mark.asyncio
async def test_runtime_teardown_retains_unconfirmed_results(tmp_path):
    result = {"ok": False, "reason": "probe_unknown"}
    control = AsyncMock(return_value={"results": [result]})
    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path), background_control=control)
    assert await runtime.stop_all_backgrounds() == [result]
    control.assert_awaited_once()


@pytest.mark.asyncio
async def test_active_session_routes_single_stop_and_owner_cleanup(tmp_path):
    callbacks = {}
    def factory(sid):
        callbacks[sid] = AsyncMock(return_value={"ok": True, "message": sid, "results": []})
        return callbacks[sid]
    runtime = SessionExecutionRuntime(
        tmp_path, session_dir_resolver=lambda sid: tmp_path / sid,
        sandbox_provider_factory=lambda root, sid: fake_runtime_provider(root),
        background_control_factory=factory,
    )
    first = runtime.background_manager_for_session("a")
    second = runtime.background_manager_for_session("b")
    assert first is not second
    with runtime.activate_session("b"):
        assert await runtime.stop_background("bg-same") == "b"
    await first.stop_owned_by("child")
    callbacks["b"].assert_awaited_once_with("stop", {"task_id": "bg-same", "reason": "user_stop", "debug": True})
    callbacks["a"].assert_awaited_once_with("stop-all", {"reason": "session_teardown", "owner": "child", "debug": True})
