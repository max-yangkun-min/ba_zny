"""Admission-only reads retain identity/authentication and real history fencing."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import multiprocessing
from pathlib import Path
import struct
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException
import pytest

from blade_agent.host._engine_computer import EngineComputerMixin
from blade_agent.host.sandbox._daemon_client import SandboxDaemonError
from blade_agent.host.sandbox._docker_persistent import persistent_container_lock
from blade_agent.host.sandbox._docker_reaper import _reap_containers
from blade_agent.host.sandbox.docker import DockerSandboxProvider, SandboxConfig, SandboxCreateError
from blade_agent.host.sandbox.port_lifecycle_lock import user_port_lifecycle_lock
from blade_agent.host.sessions import SessionManager
from blade_agent.host.sessions.image_migration import try_history_guard
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner


@asynccontextmanager
async def daemon_endpoint(*, authenticated=True):
    seen = []

    async def ping(reader, writer):
        request = json.loads(await reader.readline())
        seen.append(request)
        reply = {"id": request["id"], "ok": authenticated and request["token"] == "test-container-token"}
        data = json.dumps(reply).encode()
        writer.write(struct.pack(">I", len(data)) + data)
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    server = await asyncio.start_server(ping, "127.0.0.1", 0)
    async with server:
        yield str(server.sockets[0].getsockname()[1]), seen


def provider_at(root, *, session="s1", persistent=True):
    return DockerSandboxProvider(
        root, session_id=session, user_id="alice", is_persistent=persistent,
        port_lock_root=root, daemon_token_resolver=lambda _: "test-container-token",
        config=SandboxConfig(daemon_enabled=False),
    )


def docker_container(port):
    return SimpleNamespace(
        id="prepared-container", short_id="prepared", name="prepared-container-name", status="running",
        labels={"blade.user_id": "alice", "blade.session_id": "old-unrelated-session",
                "blade.persistent": "true", "blade.sandbox_type": "default"},
        attrs={"NetworkSettings": {"Ports": {"9225/tcp": [{"HostIp": "127.0.0.1", "HostPort": port}]}},
               "HostConfig": {}},
        reload=Mock(), stop=Mock(), remove=Mock(),
    )


def attach_docker(provider, container):
    provider._docker_client = SimpleNamespace(
        containers=SimpleNamespace(get=Mock(return_value=container)), info=lambda: {},
    )
    return provider._docker_client.containers.get


def preparation_worker(root, port, entered, release, finished):
    """Real cached prepare methods and flock; only Docker reload waits."""
    async def run():
        providers = []
        for n in range(8):
            provider = provider_at(Path(root), session=f"prep-{n}")
            container = docker_container(port)
            container.attrs["HostConfig"] = provider._desired_host_resources({})
            attach_docker(provider, container)
            provider._containers["default"] = container
            # These are already healthy prepared browser/app daemons. Their
            # unmodified provider methods still execute the normal TTL checks.
            provider._browserd_alive_until = {container.id: time.monotonic() + 60}
            provider._appmirrord_alive_until = {container.id: time.monotonic() + 60}
            if n == 0:
                first = True

                def reload():
                    nonlocal first
                    if first:
                        first = False
                        entered.set()
                        assert release.wait(10), "test did not release Docker reload"

                container.reload = reload
            providers.append(provider)
        await asyncio.wait_for(asyncio.gather(*(p.get_runner_binding() for p in providers)), 15)
        finished.put(len(providers))

    asyncio.run(run())


@pytest.mark.asyncio
@pytest.mark.process
async def test_admitted_persistent_read_passes_remote_preparation_backlog(tmp_path, monkeypatch):
    ctx = multiprocessing.get_context("spawn")
    entered, release, finished = ctx.Event(), ctx.Event(), ctx.Queue()
    tasks = []
    manager = SessionManager(tmp_path)
    manager.index.create("s1", "admitted", user_id="alice")
    async with daemon_endpoint() as (port, seen):
        worker = ctx.Process(target=preparation_worker, args=(str(tmp_path), port, entered, release, finished))
        worker.start()
        try:
            assert await asyncio.to_thread(entered.wait, 10)
            provider = provider_at(tmp_path)
            container = docker_container(port)
            get = attach_docker(provider, container)
            runtime = Mock(return_value=SimpleNamespace(sandbox=SimpleNamespace(provider=provider)))
            engine = SimpleNamespace(get_session=manager.index.get,
                                     _execution_runtime=SimpleNamespace(runtime_for_session=runtime))
            monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: None))
            with try_history_guard(manager.history_dir("s1") / "session.jsonl") as owned:
                assert owned
                binding = await asyncio.wait_for(internal_runner.get_execution_binding(
                    internal_runner.RunLookup(session_id="s1", user_id="alice"), engine=engine), 2)
                assert binding["container_id"] == "prepared-container"
                assert len(seen) == 1 and seen[0]["method"] == "ping"
                get.assert_called_once_with(provider._build_container_name("default"))
                assert not release.is_set() and worker.is_alive()

                # Generic persistent reads and temporary admission reads retain
                # the original lifecycle locks, even while this writer is held.
                generic = asyncio.create_task(provider.read_runner_binding())
                temporary = provider_at(tmp_path, persistent=False)
                temp_get = attach_docker(temporary, docker_container(port))
                temporary_read = asyncio.create_task(temporary.read_runner_binding(admitted=True))
                tasks.extend([generic, temporary_read])
                with pytest.raises(TimeoutError):
                    await asyncio.wait_for(asyncio.shield(generic), 0.1)
                assert not temporary_read.done()
                temp_get.assert_not_called()
                assert get.call_count == 1
                # This second read also passes the process-local lifecycle lock
                # now held by the generic read waiting on the remote flock.
                again = await asyncio.wait_for(provider.read_runner_binding(admitted=True), 2)
                assert again.container_id == binding["container_id"]
                assert get.call_count == 2 and not release.is_set()
                release.set()
                assert (await asyncio.wait_for(generic, 5)).container_id == "prepared-container"
                # Temporary identity validation is still enforced after locking.
                with pytest.raises(SandboxDaemonError, match="身份不匹配"):
                    await asyncio.wait_for(temporary_read, 5)
            assert await asyncio.to_thread(finished.get, True, 5) == 8
            await asyncio.to_thread(worker.join, 5)
            assert worker.exitcode == 0
        finally:
            release.set()
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if worker.is_alive():
                worker.terminate()
                await asyncio.to_thread(worker.join, 3)
            finished.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("admitted", [False, True], ids=["generic", "admitted"])
@pytest.mark.parametrize("failure", ["lookup", "reload", "stopped", "authentication", "none"])
async def test_binding_read_keeps_fresh_identity_running_and_authenticated_ping(tmp_path, admitted, failure):
    async with daemon_endpoint(authenticated=failure != "authentication") as (port, seen):
        provider = provider_at(tmp_path)
        container = docker_container(port)
        get = attach_docker(provider, container)
        # A cached provider value must never hide a fresh lookup failure.
        provider._containers["default"] = docker_container("1")
        if failure == "lookup":
            get.side_effect = OSError("synthetic missing container")
        elif failure == "reload":
            container.reload.side_effect = OSError("synthetic stale container")
        elif failure == "stopped":
            container.status = "exited"
        if failure == "none":
            result = await provider.read_runner_binding(admitted=admitted)
            assert result.sandbox_address == f"127.0.0.1:{port}"
            assert result.container_id == container.id
        else:
            with pytest.raises(SandboxDaemonError):
                await provider.read_runner_binding(admitted=admitted)
        get.assert_called_once_with(provider._build_container_name("default"))
        assert len(seen) == (1 if failure in {"none", "authentication"} else 0)


@pytest.mark.asyncio
async def test_execution_binding_rejects_other_owner_before_provider(monkeypatch):
    runtime = Mock(side_effect=AssertionError("must not resolve another user's provider"))
    index = Mock(side_effect=AssertionError("must not read another user's runtime binding"))
    engine = SimpleNamespace(get_session=lambda _: SimpleNamespace(user_id="bob"),
                             _execution_runtime=SimpleNamespace(runtime_for_session=runtime))
    monkeypatch.setattr(deps, "get_session_runtime_index", index)
    with pytest.raises(HTTPException) as error:
        await internal_runner.get_execution_binding(internal_runner.RunLookup(session_id="s1", user_id="alice"), engine=engine)
    assert error.value.status_code == 404
    runtime.assert_not_called()
    index.assert_not_called()


class IndexedComputer(EngineComputerMixin):
    def __init__(self, root):
        self._workspace = root
        self._config = SimpleNamespace(sandbox_image="sandbox:v1.0.0", sandbox_max_pipe_capture_bytes=1024)
        self._sandbox_limits = None
        self._session_manager = SessionManager(root)
        self._execution_runtime = SimpleNamespace(drop_session_async=AsyncMock())
        self.stop = AsyncMock()

    async def ensure_user_home_async(self, user):
        return self._workspace / "home"


def mutation_worker(root, results):
    async def run():
        root_path = Path(root)
        engine = IndexedComputer(root_path)
        container = docker_container("1")
        fake_docker = SimpleNamespace(containers=SimpleNamespace(list=Mock(return_value=[container])))
        with (patch("blade_agent.host._engine_computer.get_process_docker_client", lambda: fake_docker),
              patch("blade_agent.host._engine_computer.resolve_newest_local_sandbox_image", lambda *_: ("sandbox:v2.0.0", (2, 0, 0))),
              patch("blade_agent.host._engine_computer.read_persistent_container_version", lambda *_: "v1.0.0")):
            reset = await engine.reset_user_computer("alice")
            restart = await engine.restart_user_sandbox("alice")
            upgrade = await engine.upgrade_user_computer("alice")
        for result in (reset, restart, upgrade):
            assert not result.success and "会话仍在停止" in result.error_msg
        await _reap_containers([container], timeout_sec=1, grace_period_sec=0,
                               read_last_active_func=AsyncMock(return_value=0), on_reap=None,
                               port_lock_root=root_path, history_paths_for_user=engine._user_session_history_paths)
        provider = provider_at(root_path)
        provider._history_paths_for_user = engine._user_session_history_paths
        async with persistent_container_lock("alice"), user_port_lifecycle_lock(root_path, "alice"):
            with pytest.raises(SandboxCreateError, match="会话仍在使用"):
                await provider._replace_stale_persistent_container(container, "default", container.id, "name")
        container.stop.assert_not_called()
        container.remove.assert_not_called()
        engine._execution_runtime.drop_session_async.assert_not_awaited()
        # The idle user's unrelated session guard was released on contention.
        with try_history_guard(engine._session_manager.history_dir("s0") / "session.jsonl") as free:
            assert free
        results.put({"reset": "blocked", "restart": "blocked", "upgrade": "blocked", "reap": "blocked", "replacement": "blocked"})

    asyncio.run(run())


@pytest.mark.asyncio
@pytest.mark.process
async def test_actual_indexed_history_writer_blocks_remote_persistent_mutators(tmp_path):
    manager = SessionManager(tmp_path)
    index = manager.index
    index.create("s0", "idle", user_id="alice")
    index.create("s1", "owned", user_id="alice")
    index.create("unrelated", "different tenant", user_id="bob")
    ctx = multiprocessing.get_context("spawn")
    results = ctx.Queue()
    worker = ctx.Process(target=mutation_worker, args=(str(tmp_path), results))
    with try_history_guard(manager.history_dir("s1") / "session.jsonl") as owned:
        assert owned
        worker.start()
        try:
            result = await asyncio.to_thread(results.get, True, 10)
            assert result == {"reset": "blocked", "restart": "blocked", "upgrade": "blocked", "reap": "blocked", "replacement": "blocked"}
            await asyncio.to_thread(worker.join, 3)
            assert worker.exitcode == 0
        finally:
            if worker.is_alive():
                worker.terminate()
                await asyncio.to_thread(worker.join, 3)
            results.close()
