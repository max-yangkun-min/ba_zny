"""Review regressions for the retained analytics cleanup owner."""
from __future__ import annotations

import asyncio
import threading

import pytest

from blade_agent.server import operations_analytics_runner as module
from server.tests.test_operations_analytics_runner import _Engine, _Store


@pytest.mark.asyncio
async def test_cancel_during_session_delete_still_removes_batch_files(tmp_path, monkeypatch):
    engine, store = _Engine(tmp_path), _Store(tmp_path)
    entered, release = threading.Event(), threading.Event()
    original = engine._session_manager.delete_session

    def delete(session_id):
        entered.set()
        assert release.wait(3)
        return original(session_id)

    monkeypatch.setattr(engine._session_manager, "delete_session", delete)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda path: "prompt")
    task = asyncio.create_task(module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path)("cleanup-cancel", "owner"))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert engine._execution_runtime.dropped
    assert engine.created_root is not None and not engine.created_root.exists()


@pytest.mark.asyncio
async def test_cancel_during_runtime_drop_finishes_every_cleanup_stage(tmp_path, monkeypatch):
    engine, store = _Engine(tmp_path), _Store(tmp_path)
    entered, release = asyncio.Event(), asyncio.Event()
    deleted = []

    async def drop(session_id):
        entered.set()
        await release.wait()
        engine._execution_runtime.dropped = True

    monkeypatch.setattr(engine._execution_runtime, "drop_session_async", drop)
    monkeypatch.setattr(engine._session_manager, "delete_session", lambda sid: deleted.append(sid))
    monkeypatch.setattr(module, "load_analyst_prompt", lambda path: "prompt")
    task = asyncio.create_task(module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path)("drop-cancel", "owner"))
    await asyncio.wait_for(entered.wait(), 3)
    task.cancel()
    await asyncio.sleep(0)
    task.cancel()  # Repeated shutdown cancellation still cannot split cleanup.
    assert not task.done()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert engine._execution_runtime.dropped
    assert deleted == ["ops-analytics-drop-cancel"]
    assert engine.created_root is not None and not engine.created_root.exists()


@pytest.mark.asyncio
async def test_cleanup_cancellation_preserves_original_business_failure(tmp_path, monkeypatch):
    engine, store = _Engine(tmp_path), _Store(tmp_path)
    entered, release = asyncio.Event(), asyncio.Event()

    async def failed_chat(*args, **kwargs):
        raise ValueError("business failure")

    async def drop(session_id):
        entered.set()
        await release.wait()
        engine._execution_runtime.dropped = True

    monkeypatch.setattr(engine, "chat", failed_chat)
    monkeypatch.setattr(engine._execution_runtime, "drop_session_async", drop)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda path: "prompt")
    task = asyncio.create_task(module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path)("failed-cleanup", "owner"))
    await asyncio.wait_for(entered.wait(), 3)
    task.cancel()
    release.set()
    with pytest.raises(ValueError, match="business failure"):
        await task
    assert store.status == "failed" and store.error == "business failure"
    assert engine.created_root is not None and not engine.created_root.exists()
