"""Real SQLite owner, scheduler, terminal history, and guarded-delete boundary."""
from __future__ import annotations

import asyncio
import json
from unittest.mock import Mock

import pytest
import sqlalchemy as sa

from blade_agent.host.operations_analytics import OperationsAnalyticsStore
from blade_agent.server import operations_analytics_runner as module
from blade_agent.server.operations_analytics_scheduler import OperationsAnalyticsScheduler
from blade_agent.server.runner_dispatch import RunTimeout
from blade_agent.server.runner_lifecycle import get_owned_run_settlements
from server.tests.test_operations_analytics_runner import _Engine


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["cancel", "timeout-result"])
@pytest.mark.parametrize("terminal_kind", ["run_end", "run_rejected"])
async def test_owner_keeps_resources_and_batch_until_exact_durable_terminal(
    tmp_path, monkeypatch, outcome, terminal_kind,
):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    engine = _Engine(tmp_path)
    engine.runner.db = store._sessionmaker.kw["bind"]
    with engine.runner.db.begin() as conn:
        conn.execute(sa.text("CREATE TABLE session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT,PRIMARY KEY(session_id,run_id))"))
    manager = get_owned_run_settlements(engine.runner)
    manager.grace_seconds = 0
    manager.retry_seconds = 0
    entered, stop_requested, terminal_ready = asyncio.Event(), asyncio.Event(), asyncio.Event()
    ticket = {}
    async def chat(sid, _prompt, **kwargs):
        ticket.update(sid=sid, rid=kwargs["run_id"])
        with engine.runner.db.begin() as conn:
            conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,'waiting')"),
                         {**ticket, "owner": kwargs["run_owner"]})
        # Wrong-run durable terminal and matching partial terminal prove nothing.
        history = engine.runner.history_path(sid)
        partial_end = {"kind": terminal_kind, "run_id": ticket["rid"], "status": "interrupted", "finish_reason": "interrupted", "reason": "cancelled"}
        history.write_text(json.dumps({"kind": "run_end", "run_id": "different", "status": "completed", "finish_reason": "terminal_tool"}) + "\n" + json.dumps(partial_end))
        (engine.created_root / "分析结果.yaml").write_text("批次: {}\n整体: {结论: original}\n")
        entered.set()
        if outcome == "timeout-result":
            raise RunTimeout({"result_path": "分析结果.yaml"})
        await asyncio.Event().wait()
    async def stop(_ticket):
        stop_requested.set()
        await terminal_ready.wait()
    monkeypatch.setattr(engine, "chat", chat)
    monkeypatch.setattr(engine.runner, "stop", stop)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _: "prompt")
    ingest = Mock(wraps=store.ingest_yaml)
    monkeypatch.setattr(store, "ingest_yaml", ingest)
    runner = module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path)
    scheduler = OperationsAnalyticsScheduler(store, owner="one", runner=runner)
    batch_id = await scheduler.trigger(actor_user_id="alice")
    tasks = list(scheduler._tasks)
    await asyncio.wait_for(entered.wait(), 2)
    if outcome == "cancel":
        tasks[0].cancel()
    await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 2)
    await asyncio.wait_for(stop_requested.wait(), 2)
    batch = store.get_batch(batch_id)
    assert batch.status == "running" and batch.finished_at is None and batch.lease_key is not None
    assert engine.get_session(ticket["sid"]) is not None
    assert engine.created_root.exists() and not engine._execution_runtime.dropped
    assert not getattr(engine._execution_runtime.provider, "stopped", False)
    with engine.runner.db.connect() as conn:
        assert conn.execute(sa.text("SELECT state FROM session_run_waiters")).scalar_one() == "waiting"
    # The captured submitted result, not later on-disk edits, must be ingested.
    (engine.created_root / "分析结果.yaml").write_text("批次: {}\n整体: {结论: replaced}\n")
    with engine.runner.history_path(ticket["sid"]).open("a") as stream:
        stream.write("\n")  # Only now is the matching control durable/complete.
    pending = list(manager.tasks.values())
    terminal_ready.set()
    assert await asyncio.wait_for(asyncio.gather(*pending), 2) == [True]
    batch = store.get_batch(batch_id)
    assert batch.status == ("completed" if outcome == "timeout-result" else "interrupted")
    assert batch.lease_key is None
    if outcome == "timeout-result":
        assert "original" in batch.result_yaml and "replaced" not in batch.result_yaml
        assert ingest.call_count == 1
    else:
        ingest.assert_not_called()
    assert engine._execution_runtime.dropped and not engine.created_root.exists()
    assert engine.get_session(ticket["sid"]) is None


@pytest.mark.asyncio
async def test_cleanup_failure_retries_without_reingesting_result(tmp_path, monkeypatch):
    from server.tests.test_operations_analytics_runner import _Store
    engine, store = _Engine(tmp_path), _Store(tmp_path)
    manager = get_owned_run_settlements(engine.runner)
    manager.retry_seconds = 0
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _: "prompt")
    ingest = Mock(wraps=store.ingest_yaml)
    monkeypatch.setattr(store, "ingest_yaml", ingest)
    original_create = engine.create_temporary_sandbox_provider
    calls = []
    def create(*args, **kwargs):
        provider = original_create(*args, **kwargs)
        session_id = args[1]
        async def stop():
            calls.append(True)
            if len(calls) == 1:
                raise RuntimeError("BSS removal unavailable")
            else:
                assert engine.get_session(session_id) is not None
                assert engine.created_root.exists()
                provider.stopped = True
        provider.stop = stop
        return provider
    monkeypatch.setattr(engine, "create_temporary_sandbox_provider", create)
    await module.OperationsAnalyticsRunner(engine, store)("retry-cleanup", "alice")
    assert len(calls) == 2 and ingest.call_count == 1
    assert store.status == "completed" and not engine.created_root.exists()


@pytest.mark.asyncio
async def test_pre_session_failure_cleans_only_never_submitted_local_resources(tmp_path, monkeypatch):
    from server.tests.test_operations_analytics_runner import _Store
    engine, store = _Engine(tmp_path), _Store(tmp_path)
    def fail(*_args, **_kwargs):
        raise ValueError("prepare failed")
    monkeypatch.setattr(module, "prepare_workspace", fail)
    with pytest.raises(ValueError, match="prepare failed"):
        await module.OperationsAnalyticsRunner(engine, store)("prepare-failed", "alice")
    assert engine._execution_runtime.provider.stopped
    assert not engine.created_root.exists()
    assert store.status == "failed"
    with engine.runner.db.connect() as conn:
        assert conn.execute(sa.text("SELECT count(*) FROM session_run_waiters")).scalar_one() == 0


@pytest.mark.asyncio
async def test_lost_settlement_owner_never_cleans_analytics_resources(tmp_path, monkeypatch):
    from server.tests.test_operations_analytics_runner import _Store
    engine, store = _Engine(tmp_path), _Store(tmp_path)
    original_chat = engine.chat
    async def chat(*args, **kwargs):
        result = await original_chat(*args, **kwargs)
        with engine.runner.db.begin() as conn:
            conn.execute(sa.text("UPDATE session_run_waiters SET state='interrupted'"))
        return result
    monkeypatch.setattr(engine, "chat", chat)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _: "prompt")
    await module.OperationsAnalyticsRunner(engine, store)("lost-owner", "alice")
    assert store.raw is None
    assert engine.get_session("ops-analytics-lost-owner") is not None
    assert engine.created_root.exists() and not engine._execution_runtime.dropped
    assert not getattr(engine._execution_runtime.provider, "stopped", False)
