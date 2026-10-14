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
    return engine


def _bind_delete_owner(engine: Engine, monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.server.runner_adapter import RunnerAdapter
    from tests._helpers.app_runtime import bind_offline_maintenance_port

    # Only the external owner transport is substituted. The helper holds the
    # real history sidecar around the retained deletion/SQL/files callback.
    engine.set_runner(RunnerAdapter(engine, redis=None, client=None, db=None))
    bind_offline_maintenance_port(engine, monkeypatch)



@pytest.mark.asyncio
async def test_bss_mode_rejects_agent_computer_maintenance(tmp_path: Path) -> None:
    engine = Engine(
        tmp_path / "workspace",
        EngineConfig(model="test-model"),
        llm_client=_StubLLM(),
    )
    assert not (await engine.reset_user_computer("user-1")).success
    assert not (await engine.restart_user_sandbox("user-1")).success
    assert not (await engine.upgrade_user_computer("user-1")).success
    assert (await engine.get_computer_upgrade_status("user-1"))["reason"] == "managed_in_os"
    await engine.reap_sandbox_orphans()
    assert await engine.cleanup_legacy_sandbox_containers() == 0


def test_user_sandbox_fails_closed_without_bss(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "")
    monkeypatch.setenv("BLADE_SANDBOX_SERVICE_TOKEN", "")
    engine = _make_engine(tmp_path)
    session_id = engine.create_session("intent", user_id="user-1")

    with pytest.raises(SandboxCreateError, match="BLADE_SERVICE_SANDBOX_URL"):
        engine._create_sandbox_provider(session_id=session_id)




# ---------------------------------------------------------------------------
# reap_sandbox_orphans
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_reap_sandbox_orphans_never_manages_user_docker(tmp_path: Path) -> None:
    engine = _make_engine(tmp_path)

    await engine.reap_sandbox_orphans()
    assert await engine.cleanup_legacy_sandbox_containers() == 0


# ---------------------------------------------------------------------------
# delete_session_async
# ---------------------------------------------------------------------------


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
@pytest.mark.parametrize("failure_point", ["before-commit", "after-commit"])
@pytest.mark.usefixtures("offline_model_metadata")
async def test_daemon_delete_recovers_using_database_outcome(tmp_path: Path, failure_point: str, monkeypatch) -> None:
    from blade_agent.host.sessions.runtime_index import SessionRuntimeIndex

    engine = _make_engine(tmp_path)
    _bind_delete_owner(engine, monkeypatch)
    session_id = engine.create_session("intent", user_id="user-1")
    runtime_index = SessionRuntimeIndex(tmp_path / "workspace")
    runtime_index.bind(session_id, "daemon", daemon_id="desktop")
    engine._session_runtime_index = runtime_index
    controls = []

    async def request(_daemon_id, method, params, **_kwargs):
        assert method == "session_runtime_fence"
        controls.append((params["action"], params["runtime_generation"]))
        return {"ok": True, "result": {}}

    engine._daemon_registry = SimpleNamespace(send_request=request)
    engine._execution_runtime.drop_session_async = AsyncMock()
    engine._execution_runtime.cleanup_runtime_state_async = AsyncMock()
    engine._payload_log_store.block_session = AsyncMock()
    engine._payload_log_store.unblock_session = AsyncMock()
    engine.resources.uncancel_session = Mock()
    original_delete = engine.session_manager.index.delete

    def delete_with_lost_result(*args, **kwargs):
        if failure_point == "after-commit":
            original_delete(*args, **kwargs)
        raise RuntimeError("database result unavailable")

    monkeypatch.setattr(engine.session_manager.index, "delete", delete_with_lost_result)
    with pytest.raises(RuntimeError, match="database result"):
        await engine.delete_session_async(session_id)
    engine._execution_runtime.cleanup_runtime_state_async.assert_not_awaited()
    if failure_point == "before-commit":
        assert controls == [("close", 2), ("open", 3)]
        assert engine.get_session(session_id) is not None
        assert runtime_index.get(session_id).runtime_generation == 3
        engine._payload_log_store.unblock_session.assert_awaited_once_with(session_id)
        engine.resources.uncancel_session.assert_called_once_with(session_id)
    else:
        assert controls == [("close", 2)]
        assert engine.get_session(session_id) is None
        assert runtime_index.get_including_closed(session_id).runtime_state == "deleted"
        engine._payload_log_store.unblock_session.assert_not_awaited()
        engine.resources.uncancel_session.assert_not_called()
        await engine.cleanup_pending_daemon_runtimes()
        assert controls[-1] == ("cleanup", 2)
        assert runtime_index.get_including_closed(session_id) is None
        cleaned = list(controls)
        await engine.cleanup_pending_daemon_runtimes()
        assert controls == cleaned  # the committed daemon cleanup is idempotent


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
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
    assert session_id not in engine._payload_log_store._blocked_sessions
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
        engine._payload_log_store._blocked_sessions.add(blocked_session_id)
        block_started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(engine._payload_log_store, "block_session", block_until_cancelled)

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
    assert session_id not in engine._payload_log_store._blocked_sessions


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_delete_session_async_concurrent_same_session(tmp_path: Path, monkeypatch) -> None:
    engine = _make_engine(tmp_path)
    _bind_delete_owner(engine, monkeypatch)
    session_id = engine.create_session("intent", user_id="user-1")

    from fastapi import HTTPException
    from blade_agent.host.sessions.image_migration import try_history_guard

    # S1 maintenance is deliberately nonblocking: a second owner receives the
    # same conflict as Go's ErrHistoryBusy, then retries after the first exits.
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
    block = engine._payload_log_store.block_session
    async def hold_before_commit(sid):
        await block(sid)
        entered.set()
        await release.wait()
    monkeypatch.setattr(engine._payload_log_store, "block_session", hold_before_commit)
    history = engine.session_manager.history_dir(session_id) / "session.jsonl"
    first = asyncio.create_task(engine.delete_session_async(session_id))
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        with pytest.raises(HTTPException) as conflict:
            await engine.delete_session_async(session_id)
        assert conflict.value.status_code == 409
        assert engine.get_session(session_id) is not None  # no early SQL delete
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


# ---------------------------------------------------------------------------
# delete_session (sync) — delegates to async cleanup
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_create_session_rollback_works_under_event_loop(tmp_path: Path) -> None:
    """create_session rollback should not raise RuntimeError under a running event loop."""
    engine = _make_engine(tmp_path)

    # Patch manifest creation to fail — simulates initialization error
    with patch(
        "blade_agent.host._engine_session_create.write_session_skill_sources_manifest",
        side_effect=RuntimeError("init failed"),
    ):
        with pytest.raises(RuntimeError, match="init failed"):
            engine.create_session(
                "will-fail",
                user_id="user-1",
            )

    # The partially created session should have been cleaned up
    # (no leftover session in session manager)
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


def test_engine_config_reads_sandbox_image_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    image = "registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:default-42"
    monkeypatch.setenv("SANDBOX_IMAGE", image)

    config = EngineConfig(model="test-model")

    assert config.sandbox_image == image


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
