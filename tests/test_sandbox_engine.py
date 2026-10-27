"""Engine-level tests for sandbox lifecycle: reap_orphans and delete_session."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import pytest

from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.host.sandbox import SandboxCreateError
from blade_agent.host.sessions import PayloadRecord
from tests._helpers.payloads import go_payload_store, go_payload_url  # noqa: F401


class _StubLLM:
    default_model = "default-model"


def _make_engine(tmp_path: Path) -> Engine:
    engine = Engine(

        tmp_path / "workspace",
        EngineConfig(model="test-model"),
        llm_client=_StubLLM(),
    )
    from tests._helpers.history import bind_offline_history
    bind_offline_history(engine.session_manager, maintenance_owner=engine)
    engine._payload_log_store.set_transport(SimpleNamespace(request=AsyncMock(return_value={"ok": True})))
    return engine


def _bind_delete_owner(engine: Engine, monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.server.runner_adapter import RunnerAdapter
    from tests._helpers.app_runtime import bind_offline_maintenance_port

    engine.set_runner(RunnerAdapter(engine, redis=None, client=None, db=None))
    bind_offline_maintenance_port(engine, monkeypatch)


def test_user_sandbox_fails_closed_without_bss(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "")
    monkeypatch.setenv("BLADE_SANDBOX_SERVICE_TOKEN", "")
    engine = _make_engine(tmp_path)
    session_id = engine.create_session("intent", user_id="user-1")

    with pytest.raises(SandboxCreateError, match="BLADE_SERVICE_SANDBOX_URL"):
        engine._create_sandbox_provider(session_id=session_id)


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_delete_session_async_calls_drop_session_async(tmp_path: Path, monkeypatch) -> None:
    engine = _make_engine(tmp_path)
    _bind_delete_owner(engine, monkeypatch)
    session_id = engine.create_session("intent", user_id="user-1")

    drop_mock = AsyncMock()
    cleanup_mock = AsyncMock()
    engine._execution_runtime.drop_session_async = drop_mock  # type: ignore[assignment]
    engine._execution_runtime.cleanup_runtime_state_async = cleanup_mock  # type: ignore[assignment]

    await engine.delete_session_async(session_id)

    cleanup_mock.assert_awaited_once_with(session_id, ensure_runtime=False)
    drop_mock.assert_called_once_with(session_id)
    assert engine.get_session(session_id) is None


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.process
@pytest.mark.usefixtures("go_payload_store")
async def test_delete_session_failure_restores_payload_logging(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    _bind_delete_owner(engine, monkeypatch)
    session_id = engine.create_session("intent", user_id="user-1")
    record = PayloadRecord(
        id="before-delete",
        session_id=session_id,
        chat_run_id="run-1",
        model="model-a",
        request_body={"messages": []},
        started_at="2026-07-17T00:00:00+00:00",
    )
    await engine._payload_log_store.enqueue_completed(record, None, 1)
    await engine._payload_log_store.close_session(session_id)
    monkeypatch.setattr(
        engine._session_manager.index,
        "delete",
        Mock(side_effect=RuntimeError("database unavailable")),
    )

    with pytest.raises(RuntimeError, match="database unavailable"):
        await engine.delete_session_async(session_id)

    assert engine.get_session(session_id) is not None
    assert len(engine._payload_log_store.list_payloads(session_id)) == 1
    after_failure = PayloadRecord(
        id="after-delete-failure",
        session_id=session_id,
        chat_run_id="run-2",
        model="model-a",
        request_body={"messages": [{"role": "user", "content": "still active"}]},
        started_at="2026-07-17T00:01:00+00:00",
    )
    await engine._payload_log_store.enqueue_completed(after_failure, None, 1)
    await engine._payload_log_store.close_session(session_id)
    [snapshot] = engine._payload_log_store.list_payloads(session_id)
    detail = engine._payload_log_store.get_payload(session_id, snapshot["id"])
    assert detail is not None
    assert detail["request_body"] == after_failure.request_body


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_delete_session_cancellation_restores_payload_logging(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    engine = _make_engine(tmp_path)
    _bind_delete_owner(engine, monkeypatch)
    session_id = engine.create_session("intent", user_id="user-1")
    block_started = asyncio.Event()

    async def block_until_cancelled(blocked_session_id: str) -> None:
        block_started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(engine._payload_log_store, "close_session", block_until_cancelled)

    deletion = asyncio.create_task(engine.delete_session_async(session_id))
    try:
        await asyncio.wait_for(block_started.wait(), timeout=3)
        deletion.cancel()
        with pytest.raises(asyncio.CancelledError):
            await deletion
    finally:
        if not deletion.done():
            deletion.cancel()
        await asyncio.gather(deletion, return_exceptions=True)

    assert engine.get_session(session_id) is not None


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_delete_session_async_concurrent_same_session(tmp_path: Path, monkeypatch) -> None:
    engine = _make_engine(tmp_path)
    _bind_delete_owner(engine, monkeypatch)
    session_id = engine.create_session("intent", user_id="user-1")

    from fastapi import HTTPException
    from blade_agent.host.sessions.image_migration import try_history_guard

    maintain = engine.runner.maintain_session
    async def service_conflict(*args, **kwargs):
        try:
            return await maintain(*args, **kwargs)
        except AssertionError as error:
            if str(error) != "offline fixture history is busy":
                raise
            raise HTTPException(409, "会话正在执行其他操作，请稍后重试") from error
    monkeypatch.setattr(engine.runner, "maintain_session", service_conflict)
    entered, release = asyncio.Event(), asyncio.Event()
    block = engine._payload_log_store.close_session
    async def hold_before_commit(sid):
        await block(sid)
        entered.set()
        await release.wait()
    monkeypatch.setattr(engine._payload_log_store, "close_session", hold_before_commit)
    history = engine.session_manager.history_dir(session_id) / "session.jsonl"
    first = asyncio.create_task(engine.delete_session_async(session_id))
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        with pytest.raises(HTTPException) as conflict:
            await engine.delete_session_async(session_id)
        assert conflict.value.status_code == 409
        assert engine.get_session(session_id) is not None
        with try_history_guard(history) as acquired:
            assert not acquired
    finally:
        release.set()
        await asyncio.gather(first, return_exceptions=True)
    assert await first is True
    assert engine.get_session(session_id) is None
    with try_history_guard(history) as acquired:
        assert acquired
    assert await engine.delete_session_async(session_id) is False


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_create_session_rollback_works_under_event_loop(tmp_path: Path) -> None:
    """create_session rollback should not raise RuntimeError under a running event loop."""
    engine = _make_engine(tmp_path)

    with patch(
        "blade_agent.host._engine_session_create.write_session_skill_sources_manifest",
        side_effect=RuntimeError("init failed"),
    ):
        with pytest.raises(RuntimeError, match="init failed"):
            engine.create_session(
                "will-fail",
                user_id="user-1",
            )

    sessions = engine._session_manager.index.list_all()
    assert len(sessions) == 0


@pytest.mark.usefixtures("offline_model_metadata")
def test_delete_session_sync_delegates_to_async_cleanup(tmp_path: Path) -> None:
    engine = _make_engine(tmp_path)
    session_id = engine.create_session("intent", user_id="user-1")

    with patch.object(engine, "delete_session_async", new_callable=AsyncMock) as mock_delete_async:
        mock_delete_async.return_value = True
        deleted = engine.delete_session(session_id)

    assert deleted is True
    mock_delete_async.assert_called_once_with(session_id)


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_request", [False, True], ids=["finish", "cancel-request"])
@pytest.mark.usefixtures("offline_model_metadata")
async def test_delete_waits_off_loop_for_plugin_writer_and_finishes_cleanup(tmp_path, monkeypatch, cancel_request):
    import threading

    engine = _make_engine(tmp_path)
    _bind_delete_owner(engine, monkeypatch)
    session_id = engine.create_session("intent", user_id="user-1")
    engine._execution_runtime.drop_session_async = AsyncMock()
    engine._execution_runtime.cleanup_runtime_state_async = AsyncMock()
    started, release, deleting = threading.Event(), threading.Event(), threading.Event()
    index = engine.session_manager.index
    store = engine.resources.store_for(session_id)

    def hold_writer():
        started.set()
        assert release.wait(timeout=2), "delete blocked the event loop while waiting for the writer"

    original_delete = engine.session_manager.index.delete
    def delete(sid, **kwargs):
        deleting.set()
        return original_delete(sid, **kwargs)
    monkeypatch.setattr(engine.session_manager.index, "delete", delete)
    writer = asyncio.create_task(asyncio.to_thread(index.run_plugin_mutation, session_id, hold_writer))
    assert await asyncio.to_thread(started.wait, 2)
    deletion = asyncio.create_task(engine.delete_session_async(session_id))
    try:
        assert await asyncio.to_thread(deleting.wait, 2)
        if cancel_request:
            deletion.cancel()
            await asyncio.sleep(0)
            assert not deletion.done()
    finally:
        release.set()
        await writer
    if cancel_request:
        with pytest.raises(asyncio.CancelledError):
            await deletion
    else:
        assert await deletion
    assert index.get(session_id) is None
    assert not store.root.exists()
    assert not store.meta_root.exists()


@pytest.mark.asyncio
async def test_idle_only_delete_never_stops_running_session(tmp_path):
    from types import SimpleNamespace
    from blade_agent.host.runner_port import RunState

    engine = _make_engine(tmp_path)
    runner = SimpleNamespace(
        state=AsyncMock(return_value=RunState(session_id="s", run_id="r", status="running")),
        stop=AsyncMock(), maintain_session=AsyncMock(),
    )
    engine.set_runner(runner)
    with pytest.raises(ValueError, match="正在运行"):
        await engine.delete_session_async("s", require_idle=True)
    runner.stop.assert_not_awaited()
    runner.maintain_session.assert_not_awaited()
