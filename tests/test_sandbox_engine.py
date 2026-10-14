"""Engine-level tests for sandbox lifecycle: reap_orphans and delete_session."""

from __future__ import annotations

import asyncio
import fcntl
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import pytest

from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.host.sandbox.docker import (
    ResetResult,
    RestartResult,
    SandboxCreateError,
    UpgradeResult,
    persistent_container_lock,
)
from blade_agent.host.sandbox.port_lifecycle_lock import user_port_lifecycle_lock
from blade_agent.host.sessions import PayloadRecord
from blade_agent.services.sandbox_port_pool import DEFAULT_USER_BLOCK_SIZE, SandboxPortPool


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


# ---------------------------------------------------------------------------
# reap_sandbox_orphans
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_reap_sandbox_orphans_delegates_to_sandbox_provider(tmp_path: Path) -> None:
    engine = _make_engine(tmp_path)

    with patch(
        "blade_agent.host.sandbox.docker.DockerSandboxProvider.reap_orphans",
        new_callable=AsyncMock,
    ) as mock_reap:
        await engine.reap_sandbox_orphans()

    mock_reap.assert_called_once()
    kwargs = mock_reap.call_args.kwargs
    assert "timeout_sec" in kwargs
    assert "grace_period_sec" in kwargs
    assert kwargs["timeout_sec"] > 0
    assert kwargs["grace_period_sec"] > 0


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_reap_sandbox_orphans_swallows_exception(tmp_path: Path) -> None:
    engine = _make_engine(tmp_path)

    with patch(
        "blade_agent.host.sandbox.docker.DockerSandboxProvider.reap_orphans",
        new_callable=AsyncMock,
        side_effect=RuntimeError("docker daemon unreachable"),
    ):
        # Should not raise
        await engine.reap_sandbox_orphans()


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
@pytest.mark.usefixtures("offline_model_metadata")
async def test_get_computer_upgrade_status_keeps_shared_docker_client_open(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import docker.errors

    engine = _make_engine(tmp_path)
    client = SimpleNamespace(close=Mock())
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_container_version",
        Mock(side_effect=docker.errors.NotFound("missing")),
    )

    status = await engine.get_computer_upgrade_status("user-1")

    assert status["reason"] == "no_container"
    # 进程级共享客户端不属于调用方，关掉它会让后续所有 Docker 调用失效
    client.close.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_upgrade_status_sees_non_default_persistent_container(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path)
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client", lambda: SimpleNamespace()
    )
    read_version = Mock(return_value="v1.0.0")
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_container_version", read_version
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.resolve_newest_local_sandbox_image",
        Mock(return_value=("sandbox:v2.0.0", (2, 0, 0))),
    )

    status = await engine.get_computer_upgrade_status("user-1")

    assert status["upgrade_available"] is True
    assert read_version.call_args.args[2] is None


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_manual_upgrade_keeps_named_volume_for_future_providers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = _make_engine(tmp_path)
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client", lambda: SimpleNamespace()
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_container_version",
        Mock(return_value="v1.0.0"),
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.resolve_newest_local_sandbox_image",
        Mock(return_value=("sandbox:v2.0.0", (2, 0, 0))),
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_home_mount_mode",
        AsyncMock(return_value="volume"),
    )
    validate = AsyncMock()
    monkeypatch.setattr(engine, "_validate_persistent_user_home_mount", validate)
    upgrade = AsyncMock(return_value=UpgradeResult(success=True, target_version="v2.0.0"))
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.upgrade_docker_user_computer", upgrade
    )

    result = await engine.upgrade_user_computer("user-1")

    assert result.success is True
    assert engine._home_volume_marker("user-1").is_file()
    user_home = await engine.ensure_user_home_async("user-1")
    provider = engine._build_user_sandbox_provider("user-1", root=user_home, user_home=user_home)
    assert provider._user_home_host_path is None
    assert provider._root.parent == user_home / "智能助手工作空间"
    assert provider._root.parent != user_home.parent
    await provider.disconnect()
    session_id = engine.create_session("after upgrade", user_id="user-1")
    session_provider = engine._create_sandbox_provider(session_id=session_id)
    assert session_provider._user_home_host_path is None
    await session_provider.disconnect()
    validate.assert_awaited_once()
    upgrade.assert_awaited_once()


@pytest.mark.usefixtures("offline_model_metadata")
def test_preserved_volume_conflicts_with_registered_home(tmp_path: Path) -> None:
    engine = _make_engine(tmp_path)
    engine._preserve_home_volume("user-1")
    user_home = tmp_path / "blade-os-users" / "42"
    user_home.mkdir(parents=True)
    engine.session_manager.register_user_home("user-1", user_home)

    with pytest.raises(SandboxCreateError, match="HOME 卷与已登记的用户主目录冲突"):
        engine._build_user_sandbox_provider(
            "user-1", root=user_home, user_home=user_home
        )
    session_id = engine.create_session("after Blade OS home", user_id="user-1")
    with pytest.raises(SandboxCreateError, match="HOME 卷与已登记的用户主目录冲突"):
        engine._create_sandbox_provider(session_id=session_id)


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_existing_provider_refuses_changed_home_mount_policy(tmp_path: Path) -> None:
    engine = _make_engine(tmp_path)
    user_home = await engine.ensure_user_home_async("user-1")
    provider = engine._build_user_sandbox_provider(
        "user-1", root=user_home, user_home=user_home
    )
    engine._preserve_home_volume("user-1")

    with pytest.raises(SandboxCreateError, match="挂载方式已变化"):
        await provider._ensure_persistent_container("default")
    run = Mock()
    with pytest.raises(SandboxCreateError, match="挂载方式已变化"):
        provider._run_container_with_io_fallback(
            SimpleNamespace(containers=SimpleNamespace(run=run)), {"name": "test"}
        )
    run.assert_not_called()
    await provider.disconnect()


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_upgrade_user_computer_keeps_shared_docker_client_open(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    client = SimpleNamespace(close=Mock())
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.resolve_newest_local_sandbox_image",
        Mock(return_value=None),
    )

    result = await engine.upgrade_user_computer("user-1")

    assert result == UpgradeResult(success=False, error_msg="无可升级的版本")
    # 进程级共享客户端不属于调用方，关掉它会让后续所有 Docker 调用失效
    client.close.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_upgrade_user_computer_resolves_home_before_reset(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    client = SimpleNamespace(close=Mock())
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.resolve_newest_local_sandbox_image",
        Mock(return_value=("registry.example/sandbox:v2.0.0", (2, 0, 0))),
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_container_version",
        Mock(return_value="v1.0.0"),
    )
    monkeypatch.setattr(
        engine,
        "ensure_user_home_async",
        AsyncMock(side_effect=RuntimeError("home unavailable")),
    )
    upgrade = AsyncMock()
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.upgrade_docker_user_computer",
        upgrade,
    )

    with pytest.raises(RuntimeError, match="home unavailable"):
        await engine.upgrade_user_computer("user-1")

    upgrade.assert_not_awaited()
    # 进程级共享客户端不属于调用方，关掉它会让后续所有 Docker 调用失效
    client.close.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_upgrade_user_computer_rejects_home_drift_before_reset(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    client = SimpleNamespace(close=Mock())
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.resolve_newest_local_sandbox_image",
        Mock(return_value=("registry.example/sandbox:v2.0.0", (2, 0, 0))),
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_container_version",
        Mock(return_value="v1.0.0"),
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_home_mount_mode",
        AsyncMock(return_value="bind"),
    )
    monkeypatch.setattr(
        engine,
        "_validate_persistent_user_home_mount",
        AsyncMock(side_effect=RuntimeError("mount drift")),
    )
    upgrade = AsyncMock()
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.upgrade_docker_user_computer",
        upgrade,
    )

    with pytest.raises(RuntimeError, match="mount drift"):
        await engine.upgrade_user_computer("user-1")

    upgrade.assert_not_awaited()
    # 进程级共享客户端不属于调用方，关掉它会让后续所有 Docker 调用失效
    client.close.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_reset_user_computer_keeps_shared_docker_client_open(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    client = SimpleNamespace(close=Mock())
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )
    reset = AsyncMock(return_value=ResetResult(success=False, error_msg="boom"))
    monkeypatch.setattr("blade_agent.host._engine_computer.reset_docker_user_computer", reset)

    result = await engine.reset_user_computer("user-1")

    assert result == ResetResult(success=False, error_msg="boom")
    reset.assert_awaited_once_with("user-1", client)
    # 进程级共享客户端不属于调用方，关掉它会让后续所有 Docker 调用失效
    client.close.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.parametrize("shared_mount", [False, True], ids=["personal-home", "shared-mount"])
async def test_reset_user_computer_recreates_registered_home(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    shared_mount: bool,
) -> None:
    engine = _make_engine(tmp_path)
    user_home = tmp_path / "blade-os-users" / "42"
    user_home.mkdir(parents=True)
    (user_home / "old.txt").write_text("remove", encoding="utf-8")
    share = user_home / "共享"
    if shared_mount:
        share.mkdir()
        (share / "sentinel").write_text("public data", encoding="utf-8")
        monkeypatch.setattr(
            "blade_agent.host.sessions._workspace_cleanup._mount_points", lambda: {share}
        )
    engine.session_manager.register_user_home("user-1", user_home)
    engine._preserve_home_volume("user-1")
    client = SimpleNamespace(close=Mock())
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.reset_docker_user_computer",
        AsyncMock(return_value=ResetResult(success=True)),
    )

    result = await engine.reset_user_computer("user-1")

    assert result.success
    assert user_home.is_dir()
    assert list(user_home.iterdir()) == ([share] if shared_mount else [])
    if shared_mount:
        assert (share / "sentinel").read_text(encoding="utf-8") == "public data"
        assert (await engine.reset_user_computer("user-1")).success
        assert (share / "sentinel").read_text(encoding="utf-8") == "public data"
    assert engine.session_manager.user_home_for_user("user-1") == user_home
    assert not engine._home_volume_marker("user-1").exists()


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_reset_holds_home_mount_lock_through_docker_cleanup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    engine._preserve_home_volume("user-1")
    client = SimpleNamespace(close=Mock())
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )

    def can_acquire_mount_lock() -> bool:
        fd = os.open(engine._home_volume_marker("user-1").with_suffix(".lock"), os.O_RDWR)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return False
            return True
        finally:
            os.close(fd)

    async def reset_docker(_user_id: str, _client: object) -> ResetResult:
        assert engine._home_volume_marker("user-1").is_file()
        assert not await asyncio.to_thread(can_acquire_mount_lock)
        return ResetResult(success=True)

    monkeypatch.setattr(
        "blade_agent.host._engine_computer.reset_docker_user_computer",
        reset_docker,
    )

    result = await engine.reset_user_computer("user-1")

    assert result.success
    assert not engine._home_volume_marker("user-1").exists()
    assert await asyncio.to_thread(can_acquire_mount_lock)


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_reset_serializes_port_release_with_container_creation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.services import sandbox_port_pool

    engine = _make_engine(tmp_path)
    pool = SandboxPortPool(
        tmp_path / "ports.db",
        host_port_start=21000,
        host_port_end=21000 + DEFAULT_USER_BLOCK_SIZE - 1,
    )
    monkeypatch.setattr(sandbox_port_pool, "_can_bind_port", lambda _port, _family: True)
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: SimpleNamespace(),
    )
    published: list[int] = []
    reserved = asyncio.Event()
    publish = asyncio.Event()
    reset_entered = asyncio.Event()

    async def reset_docker(_user_id: str, _client: object) -> ResetResult:
        reset_entered.set()
        published.clear()
        return ResetResult(success=True)

    monkeypatch.setattr(
        "blade_agent.host._engine_computer.reset_docker_user_computer", reset_docker
    )

    async def create_before_reset() -> list[int]:
        # A separate file descriptor stands in for another worker.
        async with user_port_lifecycle_lock(engine._workspace, "user-1"):
            bindings = await asyncio.to_thread(pool.ensure_user_block, "user-1", set(), renew=True)
            reserved.set()
            await publish.wait()  # Docker run is delayed after port reservation.
            ports = [binding.host_port for binding in bindings]
            published.extend(ports)
            return ports

    creating = asyncio.create_task(create_before_reset())
    await reserved.wait()
    resetting = asyncio.create_task(
        engine.reset_user_computer("user-1", release_port_block=pool.release_user_block)
    )
    await asyncio.sleep(0)
    assert not reset_entered.is_set()
    publish.set()
    old_ports = await creating
    assert (await resetting).success
    assert published == []
    assert pool.list_user_block("user-1") == []

    reset_entered.clear()
    finish_reset = asyncio.Event()

    async def paused_reset(_user_id: str, _client: object) -> ResetResult:
        reset_entered.set()
        await finish_reset.wait()
        published.clear()
        return ResetResult(success=True)

    monkeypatch.setattr(
        "blade_agent.host._engine_computer.reset_docker_user_computer", paused_reset
    )
    resetting = asyncio.create_task(
        engine.reset_user_computer("user-1", release_port_block=pool.release_user_block)
    )
    await reset_entered.wait()
    created = asyncio.Event()

    async def create_after_reset() -> list[int]:
        async with user_port_lifecycle_lock(engine._workspace, "user-1"):
            bindings = await asyncio.to_thread(pool.ensure_user_block, "user-1", set(), renew=True)
            ports = [binding.host_port for binding in bindings]
            published.extend(ports)
            created.set()
            return ports

    creating = asyncio.create_task(create_after_reset())
    await asyncio.sleep(0)
    assert not created.is_set()
    finish_reset.set()
    assert (await resetting).success
    new_ports = await creating
    assert new_ports == old_ports
    assert published == new_ports
    assert [binding.host_port for binding in pool.list_user_block("user-1")] == new_ports


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_restart_user_sandbox_recreates_with_new_image_and_keeps_workspace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    preserved = engine._session_manager.local_user_home("user-1") / "notes.txt"
    preserved.parent.mkdir(parents=True)
    preserved.write_text("keep", encoding="utf-8")
    client = SimpleNamespace(close=Mock())
    async def ensure_container(_sandbox_type: str) -> None:
        assert not persistent_container_lock("user-1").locked()

    provider = SimpleNamespace(
        _ensure_container=AsyncMock(side_effect=ensure_container),
        disconnect=AsyncMock(),
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_container_image",
        Mock(return_value="registry.example/sandbox:v1.0.0"),
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.resolve_newest_local_sandbox_image",
        Mock(return_value=("registry.example/sandbox:v2.0.0", (2, 0, 0))),
    )
    restart = AsyncMock(return_value=RestartResult(success=True, removed_containers=1))
    monkeypatch.setattr("blade_agent.host._engine_computer.restart_docker_user_computer", restart)
    build_provider = Mock(return_value=provider)
    monkeypatch.setattr(engine, "_build_user_sandbox_provider", build_provider)
    monkeypatch.setattr(
        engine,
        "_validate_persistent_user_home_mount",
        AsyncMock(),
    )

    result = await engine.restart_user_sandbox("user-1")

    assert result == RestartResult(success=True, removed_containers=1)
    restart.assert_awaited_once()
    assert restart.await_args.args == ("user-1", client)
    assert restart.await_args.kwargs == {
        "recreate": True,
        "lock": persistent_container_lock("user-1"),
    }
    build_provider.assert_called_once()
    assert build_provider.call_args.kwargs["image"] == "registry.example/sandbox:v2.0.0"
    provider._ensure_container.assert_awaited_once_with("default")
    provider.disconnect.assert_awaited_once()
    # 进程级共享客户端不属于调用方，关掉它会让后续所有 Docker 调用失效
    client.close.assert_not_called()
    assert preserved.read_text(encoding="utf-8") == "keep"


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_restart_user_sandbox_resolves_home_before_docker_changes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    monkeypatch.setattr(
        engine,
        "ensure_user_home_async",
        AsyncMock(side_effect=RuntimeError("home unavailable")),
    )
    get_client = Mock()
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client", get_client
    )

    with pytest.raises(RuntimeError, match="home unavailable"):
        await engine.restart_user_sandbox("user-1")

    get_client.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_restart_user_sandbox_rejects_home_drift_before_restart(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    client = SimpleNamespace(close=Mock())
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_container_image",
        Mock(return_value="registry.example/sandbox:v1.0.0"),
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.resolve_newest_local_sandbox_image",
        Mock(return_value=None),
    )
    monkeypatch.setattr(
        engine,
        "_validate_persistent_user_home_mount",
        AsyncMock(side_effect=RuntimeError("mount drift")),
    )
    restart = AsyncMock()
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.restart_docker_user_computer",
        restart,
    )

    with pytest.raises(RuntimeError, match="mount drift"):
        await engine.restart_user_sandbox("user-1")

    restart.assert_not_awaited()
    # 进程级共享客户端不属于调用方，关掉它会让后续所有 Docker 调用失效
    client.close.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_restart_user_sandbox_honors_pinned_configured_image(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    monkeypatch.setattr(engine._config, "sandbox_image", "registry.example/sandbox:v2.0.0")
    client = SimpleNamespace(close=Mock())
    provider = SimpleNamespace(_ensure_container=AsyncMock(), disconnect=AsyncMock())
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_container_image",
        Mock(return_value="registry.example/sandbox:v1.0.0"),
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.resolve_newest_local_sandbox_image",
        Mock(return_value=None),
    )
    restart = AsyncMock(return_value=RestartResult(success=True, removed_containers=1))
    monkeypatch.setattr("blade_agent.host._engine_computer.restart_docker_user_computer", restart)
    build_provider = Mock(return_value=provider)
    monkeypatch.setattr(engine, "_build_user_sandbox_provider", build_provider)
    monkeypatch.setattr(
        engine,
        "_validate_persistent_user_home_mount",
        AsyncMock(),
    )

    await engine.restart_user_sandbox("user-1")

    restart.assert_awaited_once()
    assert restart.await_args.args == ("user-1", client)
    assert restart.await_args.kwargs == {
        "recreate": True,
        "lock": persistent_container_lock("user-1"),
    }
    assert build_provider.call_args.kwargs["image"] == "registry.example/sandbox:v2.0.0"


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_restart_user_sandbox_switches_to_configured_image_repository(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = _make_engine(tmp_path)
    monkeypatch.setattr(engine._config, "sandbox_image", "new-registry.example/sandbox:v1.0.0")
    client = SimpleNamespace(close=Mock())
    provider = SimpleNamespace(_ensure_container=AsyncMock(), disconnect=AsyncMock())
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.get_process_docker_client",
        lambda: client,
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.read_persistent_container_image",
        Mock(return_value="old-registry.example/sandbox:v9.0.0"),
    )
    monkeypatch.setattr(
        "blade_agent.host._engine_computer.resolve_newest_local_sandbox_image",
        Mock(return_value=("new-registry.example/sandbox:v2.0.0", (2, 0, 0))),
    )
    restart = AsyncMock(return_value=RestartResult(success=True, removed_containers=1))
    monkeypatch.setattr("blade_agent.host._engine_computer.restart_docker_user_computer", restart)
    build_provider = Mock(return_value=provider)
    monkeypatch.setattr(engine, "_build_user_sandbox_provider", build_provider)
    monkeypatch.setattr(
        engine,
        "_validate_persistent_user_home_mount",
        AsyncMock(),
    )

    await engine.restart_user_sandbox("user-1")

    assert restart.await_args.kwargs["recreate"] is True
    assert build_provider.call_args.kwargs["image"] == "new-registry.example/sandbox:v2.0.0"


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
