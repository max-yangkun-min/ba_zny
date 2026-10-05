"""Analytics callbacks on another worker retain the isolated batch sandbox."""

from __future__ import annotations

import asyncio
import copy
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import docker.errors
import pytest

from blade_agent.host.container_paths import container_workspace_path
from blade_agent.host.sandbox.docker import SandboxCreateError
from blade_agent.server import deps, headless_validators
from blade_agent.server.routes import internal_runner
from test_sandbox_engine import _make_engine


pytestmark = pytest.mark.usefixtures("offline_model_metadata")


def _prepare(tmp_path):
    owner = _make_engine(tmp_path)
    session_id = "ops-analytics-batch"
    output = owner.session_manager.workspace / ".operations-analytics" / session_id
    provider = owner.create_temporary_sandbox_provider(output, session_id)
    owner._execution_runtime.register_sandbox_provider(session_id, provider)
    owner.session_manager.create_session(
        session_id, "Operations", user_id="alice", is_headless=True,
        workspace_path=str(output), materialize_workspace=False,
    )
    headless_validators.save(owner.session_manager, session_id, {
        "type": "operations_analytics", "params": {
            "output_dir": str(output), "container_dir": container_workspace_path(session_id),
        },
    })
    return owner, session_id, provider


def _container(provider):
    return SimpleNamespace(
        id="batch-container", short_id="batch", status="running",
        name=provider._build_container_name("default"),
        labels={"blade.session_id": provider._session_id, "blade.persistent": "false", "blade.sandbox_type": "default"},
        attrs={"Mounts": [
            {"Destination": str(Path(provider.CONTAINER_SESSION_DIR).parent), "Source": str(provider.root.parent), "RW": True},
            {"Destination": "/root", "Source": str(provider.root / ".root"), "RW": True},
        ], "NetworkSettings": {"Ports": {"9225/tcp": [{"HostPort": "32123", "HostIp": "127.0.0.1"}]}}},
        reload=Mock(), remove=Mock(),
    )


def _attach(monkeypatch, providers, container):
    current = [container]

    def get(name):
        assert name == container.name
        if not current:
            raise docker.errors.NotFound("already removed")
        return current[0]

    def list_containers(*, all, filters):
        assert all
        assert filters == {"label": [f"blade.session_id={providers[0]._session_id}", "blade.persistent=false"]}
        return current[:]

    container.remove.side_effect = lambda **_kw: current.clear()
    client = SimpleNamespace(containers=SimpleNamespace(get=get, list=list_containers))
    monkeypatch.setattr("blade_agent.host.sandbox.docker_runtime.current_container_id", lambda: None)
    for provider in providers:
        monkeypatch.setattr(provider, "_get_client", lambda: client)
        monkeypatch.setattr(provider, "_ping_runner_daemon", AsyncMock())
    return current


@pytest.mark.asyncio
async def test_independent_engine_builds_same_temporary_run_spec_and_binding(tmp_path, monkeypatch):
    owner, session_id, original = _prepare(tmp_path)
    worker = _make_engine(tmp_path)
    selected = worker._execution_runtime.runtime_for_session(session_id).sandbox.provider
    assert selected is not original
    assert selected._is_persistent is False
    assert selected.root == original.root
    assert selected._user_home_host_path is None
    assert selected._build_container_name("default") == original._build_container_name("default")
    monkeypatch.setattr(worker, "_pre_chat_resource_sync", AsyncMock())
    monkeypatch.setattr(internal_runner, "_registry_token", AsyncMock(return_value=None))
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: None))
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=lambda _: "test-token"))
    container = _container(selected)
    _attach(monkeypatch, [selected, original], container)
    get_binding = AsyncMock(side_effect=AssertionError("cold run-spec prepared a sandbox"))
    monkeypatch.setattr(selected, "get_runner_binding", get_binding)
    lookup = internal_runner.RunLookup(session_id=session_id, user_id="alice", input=internal_runner.ChatInput(
        message="分析", headless=True, output_schema={"type": "object"},
    ))
    spec = await internal_runner.get_run_spec(lookup, None, worker)
    assert spec["cwd"] == selected.CONTAINER_SESSION_DIR
    assert spec["container_id"] is None
    assert spec["sandbox_spec"]["persistent"] is False
    assert spec["sandbox_spec"]["name"] == container.name
    assert {m["target"]: m["source"] for m in spec["sandbox_spec"]["mounts"]}["/root"] == str(original.root / ".root")
    get_binding.assert_not_awaited()
    assert spec["submit_result_validator"]["params"]["output_dir"] == str(original.root)
    # A third worker has neither an override nor a cached container.
    cold = _make_engine(tmp_path)
    cold_provider = cold._execution_runtime.runtime_for_session(session_id).sandbox.provider
    _attach(monkeypatch, [cold_provider], container)
    assert cold_provider._containers == {}
    assert (await cold_provider.read_runner_binding()).container_id == container.id
    # Owner never ran a tool locally, but still owns removal of its batch.
    assert original._containers == {}
    await original.stop()
    await cold_provider.stop()
    container.remove.assert_called_once_with(force=True)
    assert owner._execution_runtime._runtimes == {}


@pytest.mark.parametrize("damage", ["missing", "other-output", "other-container", "symlink"])
def test_temporary_recognition_rejects_invalid_existing_descriptor(tmp_path, damage):
    owner, session_id, provider = _prepare(tmp_path)
    marker = owner.session_manager.blade_meta_dir(session_id) / "headless-validator.json"
    if damage == "missing":
        marker.unlink()
    elif damage == "symlink":
        root = provider.root
        moved = root.with_name("other-batch")
        root.rename(moved)
        root.symlink_to(moved, target_is_directory=True)
    else:
        value = headless_validators.load(owner.session_manager, session_id)
        value["params"]["output_dir" if damage == "other-output" else "container_dir"] += "-other"
        headless_validators.save(owner.session_manager, session_id, value)
    worker = _make_engine(tmp_path)
    with pytest.raises(RuntimeError, match="临时工作区配置无效"):
        worker._execution_runtime.runtime_for_session(session_id)


@pytest.mark.parametrize("headless", [False, True])
def test_prefix_alone_keeps_ordinary_persistent_session(tmp_path, headless):
    worker = _make_engine(tmp_path)
    session_id = "ops-analytics-ordinary"
    worker.session_manager.create_session(session_id, "Ordinary", user_id="alice", is_headless=headless)
    selected = worker._execution_runtime.runtime_for_session(session_id).sandbox.provider
    assert selected._is_persistent is True
    assert selected._user_home_host_path == worker.session_manager.local_user_home("alice")


def test_native_provider_keeps_priority_over_analytics_marker(tmp_path, monkeypatch):
    owner, session_id, _provider = _prepare(tmp_path)
    native = object()
    monkeypatch.setattr(owner, "_try_create_daemon_provider", lambda *_args: native)
    assert owner._create_sandbox_provider(session_id=session_id) is native


@pytest.mark.asyncio
@pytest.mark.parametrize("damage", ["persistent", "session", "type", "name", "workspace", "home", "missing"])
async def test_fresh_binding_and_cleanup_reject_other_container(tmp_path, monkeypatch, damage):
    _owner, _session_id, provider = _prepare(tmp_path)
    container = _container(provider)
    current = _attach(monkeypatch, [provider], container)
    if damage == "persistent":
        container.labels["blade.persistent"] = "true"
    elif damage == "session":
        container.labels["blade.session_id"] = "other"
    elif damage == "type":
        container.labels["blade.sandbox_type"] = "skill"
    elif damage == "name":
        container.name += "-other"
    elif damage in {"workspace", "home"}:
        container.attrs = copy.deepcopy(container.attrs)
        container.attrs["Mounts"][0 if damage == "workspace" else 1]["Source"] += "-other"
    else:
        current.clear()
    with pytest.raises((SandboxCreateError, RuntimeError)):
        await provider.read_runner_binding()
    if damage != "missing":
        with pytest.raises(SandboxCreateError):
            await provider.stop()
    else:
        await provider.stop()
    container.remove.assert_not_called()


@pytest.mark.asyncio
async def test_cancellation_waits_for_uncached_provider_cleanup(tmp_path, monkeypatch):
    from blade_agent.server import operations_analytics_runner as module
    from server.tests.test_operations_analytics_runner import _Engine, _Store

    engine, store = _Engine(tmp_path), _Store(tmp_path)
    entered, release = asyncio.Event(), asyncio.Event()
    create = engine.create_temporary_sandbox_provider

    def provider_for(*args):
        provider = create(*args)

        async def stop():
            entered.set()
            await release.wait()
            provider.stopped = True

        provider.stop = stop
        return provider

    monkeypatch.setattr(engine, "create_temporary_sandbox_provider", provider_for)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _: "prompt")
    task = asyncio.create_task(module.OperationsAnalyticsRunner(engine, store)("cleanup", "alice"))
    await asyncio.wait_for(entered.wait(), 3)
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done() and engine.created_root.exists()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert engine._execution_runtime.provider.stopped
    assert not engine.created_root.exists()


@pytest.mark.asyncio
async def test_concurrent_temporary_cleanup_is_idempotent(tmp_path, monkeypatch):
    _owner, _session_id, first = _prepare(tmp_path)
    second = _make_engine(tmp_path)._create_sandbox_provider(session_id=first._session_id)
    container = _container(first)
    _attach(monkeypatch, [first, second], container)
    barrier, lock = threading.Barrier(2), threading.Lock()
    removed = False

    def find(**_kwargs):
        barrier.wait(timeout=3)
        return [container]

    def remove(**_kwargs):
        nonlocal removed
        with lock:
            if removed:
                raise docker.errors.NotFound("already removed")
            removed = True

    first._get_client().containers.list = find
    container.remove.side_effect = remove
    await asyncio.gather(first.stop(), second.stop())
    assert removed and first._containers == second._containers == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("different_owner", [False, True])
async def test_temporary_name_conflict_adoption_validates_identity(tmp_path, monkeypatch, different_owner):
    _owner, _session_id, provider = _prepare(tmp_path)
    container = _container(provider)
    _attach(monkeypatch, [provider], container)
    if different_owner:
        container.labels["blade.session_id"] = "another-session"
    conflict = SandboxCreateError("create failed")
    conflict.__cause__ = docker.errors.APIError("Conflict")
    monkeypatch.setattr(provider, "_create_container", AsyncMock(side_effect=conflict))
    call = provider._create_persistent_container_with_retry("default", container.name, port_locked=True)
    if different_owner:
        with pytest.raises(SandboxCreateError, match="身份不匹配"):
            await call
    else:
        assert await call == (container, False)


@pytest.mark.asyncio
@pytest.mark.parametrize("sandbox_type", ["default", "skill"])
@pytest.mark.parametrize("mounted_home", [False, True], ids=["batch-home", "explicit-home"])
async def test_temporary_validation_matches_real_container_creation(tmp_path, monkeypatch, sandbox_type, mounted_home):
    from blade_agent.host.sandbox.docker import DockerSandboxProvider
    from test_sandbox_docker_provider import _FakeClient

    home = tmp_path / "home"
    root = (home / "智能助手工作空间" if mounted_home else tmp_path / ".operations-analytics") / "batch"
    root.mkdir(parents=True)
    provider = DockerSandboxProvider(root, session_id="batch", is_persistent=False,
                                     user_home_host_path=home if mounted_home else None)
    client = _FakeClient()
    monkeypatch.setattr(provider, "_get_client", lambda: client)
    monkeypatch.setattr("blade_agent.host.sandbox.docker.current_container_id", lambda: None)
    monkeypatch.setattr("blade_agent.host.sandbox.docker_runtime.current_container_id", lambda: None)
    monkeypatch.setattr(provider, "_ensure_appmirrord", AsyncMock())
    await provider._create_container(sandbox_type)
    configured = client.containers.run_calls[0]
    container = client.containers.created[0]
    container.name, container.labels = configured["name"], configured["labels"]
    container.attrs["Mounts"] = [
        {"Source": source, "Destination": config["bind"], "RW": config["mode"] == "rw"}
        for source, config in configured["volumes"].items()
    ]
    provider._validate_temporary_container(container, sandbox_type)
    bg = configured["volumes"][str(provider.background_host_root())] if not mounted_home else None
    if bg is not None:
        assert bg["bind"] == provider._background_container_root()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["container", "output"])
async def test_guarded_delete_retains_identity_on_failure_and_retries(tmp_path, monkeypatch, failure):
    from fastapi import HTTPException
    from blade_agent.host.operations_analytics import runtime as runtime_module
    from blade_agent.server import runner_maintenance
    from blade_agent.server.operations_analytics_runner import cleanup_analytics_session

    engine, session_id, original = _prepare(tmp_path)
    original.root.mkdir(parents=True, exist_ok=True)
    cold = _make_engine(tmp_path)._create_sandbox_provider(session_id=session_id)
    container = _container(cold)
    current = _attach(monkeypatch, [cold], container)
    monkeypatch.setattr(engine, "create_temporary_sandbox_provider", Mock(return_value=cold))
    monkeypatch.setattr(runner_maintenance.deps, "get_engine", lambda: engine)
    removed = []
    async def delete_owned(sid, **_kwargs):
        assert not original.root.exists(), "output must disappear before session identity"
        removed.append(sid)
        return await asyncio.to_thread(engine.session_manager.index.delete, sid)
    monkeypatch.setattr(engine, "_delete_session_owned", delete_owned)
    async def maintain(sid, operation, payload):
        return await runner_maintenance.session_maintenance({"session_id": sid, "operation": operation, **payload}, None)
    monkeypatch.setattr(engine, "_runner", SimpleNamespace(maintain_session=maintain))
    if failure == "container":
        container.remove.side_effect = docker.errors.APIError("removal failed")
        error = HTTPException
    else:
        original_remove = runtime_module.shutil.rmtree
        monkeypatch.setattr(runtime_module.shutil, "rmtree", Mock(side_effect=OSError("output busy")))
        error = OSError
    with pytest.raises(error):
        await cleanup_analytics_session(engine, session_id)
    assert engine.get_session(session_id) is not None and original.root.exists()
    assert not removed
    if failure == "container":
        assert cold._containers and current
        container.remove.side_effect = lambda **_kwargs: current.clear()
    else:
        monkeypatch.setattr(runtime_module.shutil, "rmtree", original_remove)
    await cleanup_analytics_session(engine, session_id)
    assert engine.get_session(session_id) is None and not original.root.exists()
    assert removed == [session_id]
    calls = engine.create_temporary_sandbox_provider.call_count
    await cleanup_analytics_session(engine, session_id)
    assert engine.create_temporary_sandbox_provider.call_count == calls
    assert removed == [session_id]


@pytest.mark.asyncio
async def test_guarded_delete_rejects_invalid_analytics_identity(tmp_path, monkeypatch):
    from fastapi import HTTPException
    from blade_agent.server import runner_maintenance

    engine, session_id, provider = _prepare(tmp_path)
    marker = engine.session_manager.blade_meta_dir(session_id) / "headless-validator.json"
    marker.unlink()
    delete = AsyncMock()
    create = Mock()
    monkeypatch.setattr(engine, "_delete_session_owned", delete)
    monkeypatch.setattr(engine, "create_temporary_sandbox_provider", create)
    monkeypatch.setattr(runner_maintenance.deps, "get_engine", lambda: engine)
    with pytest.raises(HTTPException) as error:
        await runner_maintenance.session_maintenance({"operation": "delete", "session_id": session_id}, None)
    assert error.value.status_code == 409
    assert engine.get_session(session_id) is not None
    create.assert_not_called()
    delete.assert_not_awaited()
