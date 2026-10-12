"""Trusted P3 container wiring; no real container acceptance is implied."""
import asyncio
import json
import struct
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from blade_agent.host.sandbox import docker as docker_module
from blade_agent.host.sandbox import docker_container_create as create_module
from blade_agent.host.sandbox._daemon_client import SandboxDaemonError
from blade_agent.host.sandbox.container_spec import RUNNER_DAEMON_PORT, runner_daemon_publish_host
from blade_agent.host.sandbox.docker import DockerSandboxProvider, SandboxConfig, SandboxCreateError
from test_sandbox_docker_provider import _FakeClient


def make_provider(tmp_path):
    return DockerSandboxProvider(tmp_path, session_id="s1", user_id="alice", daemon_token_resolver=lambda cid: "token-for-" + cid,
                                 config=SandboxConfig(daemon_enabled=False))


def container(port="31234"):
    return SimpleNamespace(id="full-container-id", short_id="full-contain", labels={"blade.sandbox_type": "default"},
        attrs={"NetworkSettings": {"Ports": {"9225/tcp": [{"HostIp": "127.0.0.1", "HostPort": port}]}},
               "HostConfig": {"PortBindings": {"9225/tcp": [{"HostIp": "127.0.0.1", "HostPort": port}]}}}, reload=Mock())


@pytest.mark.asyncio
async def test_start_injects_container_token_only_into_daemon_process(tmp_path):
    provider = make_provider(tmp_path)
    target = container()
    target.exec_run = Mock(return_value=SimpleNamespace(exit_code=0, output=b""))
    await provider._start_daemon_process(target)
    args = target.exec_run.call_args.kwargs
    assert args["environment"] == {"BLADE_SANDBOX_DAEMON_TOKEN": "token-for-full-container-id"}
    assert "--tcp 0.0.0.0:9225" in args["cmd"][2]
    # The runner daemon only needs its TCP channel; a unix socket on the bind
    # mount is a stale, unremovable leftover on Docker Desktop/OrbStack.
    assert "--sock" not in args["cmd"][2]
    assert "token-for" not in args["cmd"][2]
    target.labels["blade.sandbox_type"] = "skill"
    await provider._start_daemon_process(target)
    args = target.exec_run.call_args.kwargs
    assert "environment" not in args and "--tcp" not in args["cmd"][2]


@pytest.mark.asyncio
async def test_existing_daemon_is_not_restarted_by_new_server_worker(tmp_path, monkeypatch):
    provider = make_provider(tmp_path)
    target = container()
    monkeypatch.setattr(provider, "_ping_runner_daemon", AsyncMock())
    start = AsyncMock()
    monkeypatch.setattr(provider, "_start_daemon_process", start)
    await provider._ensure_daemon_started(target)
    start.assert_not_awaited()
    # A TCP failure alone cannot kill a daemon still serving another runner.
    monkeypatch.setattr(provider, "_ping_runner_daemon", AsyncMock(side_effect=OSError("route unavailable")))
    unix = SimpleNamespace(ping=AsyncMock(), close=AsyncMock())
    monkeypatch.setattr(provider, "_new_daemon_client", lambda _: unix)
    with pytest.raises(SandboxDaemonError, match="live sandbox"):
        await provider._ensure_daemon_started(target)
    start.assert_not_awaited()
    unix.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_wake_starts_dead_daemon_and_waits_for_authenticated_ping(tmp_path, monkeypatch):
    provider = make_provider(tmp_path)
    target = container()
    ping = AsyncMock(side_effect=[ConnectionRefusedError(), ConnectionRefusedError(), None])
    monkeypatch.setattr(provider, "_ping_runner_daemon", ping)
    unix = SimpleNamespace(ping=AsyncMock(side_effect=ConnectionRefusedError()), close=AsyncMock())
    monkeypatch.setattr(provider, "_new_daemon_client", lambda _: unix)
    start = AsyncMock()
    monkeypatch.setattr(provider, "_start_daemon_process", start)
    await provider._ensure_daemon_started(target)
    start.assert_awaited_once_with(target)
    assert ping.await_count == 3


@pytest.mark.asyncio
async def test_live_binding_refreshes_container_identity_and_endpoint(tmp_path, monkeypatch):
    provider = make_provider(tmp_path)
    one, two = container("31001"), container("31002")
    two.id = "replacement-container-id"
    monkeypatch.setattr(provider, "_ensure_container", AsyncMock(side_effect=[one, two]))
    monkeypatch.setattr(provider, "_ping_runner_daemon", AsyncMock())
    first = await provider.get_runner_binding()
    resumed = await provider.get_runner_binding()
    assert (first.container_id, first.sandbox_address) == ("full-container-id", "127.0.0.1:31001")
    assert (resumed.container_id, resumed.sandbox_address) == ("replacement-container-id", "127.0.0.1:31002")
    assert one.reload.call_count == two.reload.call_count == 1
    two.attrs["NetworkSettings"]["Ports"] = {}
    with pytest.raises(SandboxDaemonError, match="stop the old container"):
        provider._runner_binding(two)
    two.attrs["HostConfig"]["PortBindings"] = {}
    assert provider._needs_runner_daemon_port_rebuild(two)
    assert not provider._needs_runner_daemon_port_rebuild(two, "skill")


@pytest.mark.asyncio
async def test_tcp_probe_uses_actual_p3_framing(tmp_path):
    provider = make_provider(tmp_path)
    seen = []
    async def daemon(reader, writer):
        request = json.loads(await reader.readline())
        seen.append(request)
        response = json.dumps({"id": request["id"], "ok": True, "type": "result", "result": {}}).encode()
        writer.write(struct.pack(">I", len(response)) + response)
        await writer.drain()
        writer.close()
        await writer.wait_closed()
    server = await asyncio.start_server(daemon, "127.0.0.1", 0)
    async with server:
        await provider._ping_runner_daemon(container(str(server.sockets[0].getsockname()[1])))
    assert seen[0]["method"] == "ping"
    assert seen[0]["token"] == "token-for-full-container-id"


@pytest.mark.parametrize("address", ["0.0.0.0", "::", "8.8.8.8", "224.0.0.1"])
def test_publish_rejects_public_or_wildcard_address(monkeypatch, address):
    monkeypatch.setenv("BLADE_BROWSERD_PUBLISH_HOST", address)
    with pytest.raises(ValueError, match="internal"):
        runner_daemon_publish_host()


@pytest.mark.asyncio
async def test_container_create_publishes_only_default_internal_port_and_rejects_collision(tmp_path, monkeypatch):
    provider = make_provider(tmp_path)
    client = _FakeClient()
    provider._docker_client = client
    monkeypatch.setattr(docker_module, "current_container_id", lambda: None)
    monkeypatch.setattr(docker_module, "load_current_container_mounts", lambda _: ())
    monkeypatch.setattr(create_module, "install_agent_home", AsyncMock())
    for method in ("_install_sandbox_cli_assets", "_ensure_daemon_started", "_ensure_browserd", "_ensure_appmirrord"):
        monkeypatch.setattr(provider, method, AsyncMock())
    await provider._create_container("skill")
    await provider._create_container("default")
    skill, default = client.containers.run_calls
    assert f"{RUNNER_DAEMON_PORT}/tcp" not in skill.get("ports", {})
    assert default["ports"][f"{RUNNER_DAEMON_PORT}/tcp"] == ("127.0.0.1", None)
    assert "BLADE_SANDBOX_DAEMON_TOKEN" not in default["environment"]
    with pytest.raises(SandboxCreateError, match="执行通道冲突"):
        await provider._create_container("default", port_bindings=[(30001, RUNNER_DAEMON_PORT)])


@pytest.mark.asyncio
async def test_locked_binding_read_only_revalidates_authoritative_container(tmp_path, monkeypatch):
    provider = make_provider(tmp_path)
    replacement = container("31002")
    replacement.id = "replacement"
    replacement.status = "running"
    client = SimpleNamespace(containers=SimpleNamespace(get=Mock(return_value=replacement)))
    monkeypatch.setattr(provider, "_get_client", lambda: client)
    monkeypatch.setattr(provider, "_ensure_container", AsyncMock(side_effect=AssertionError("must not wake")))
    monkeypatch.setattr(provider, "_start_daemon_process", AsyncMock(side_effect=AssertionError("must not restart")))
    monkeypatch.setattr(provider, "_ping_runner_daemon", AsyncMock())
    binding = await provider.read_runner_binding()
    assert (binding.container_id, binding.sandbox_address) == ("replacement", "127.0.0.1:31002")
    replacement.status = "exited"
    with pytest.raises(SandboxDaemonError, match="not running"):
        await provider.read_runner_binding()


@pytest.mark.asyncio
@pytest.mark.process
async def test_two_ping_timeouts_never_kill_live_daemon_with_other_session_owned(tmp_path, monkeypatch):
    import subprocess
    from blade_agent.host.sessions.image_migration import try_history_guard
    provider = make_provider(tmp_path)
    provider._container_daemon_run_root = str(tmp_path / "daemon")
    (tmp_path / "daemon").mkdir()
    process = subprocess.Popen(["bash", "-c", 'exec -a "/usr/local/bin/blade daemon " sleep 30'])
    try:
        # Wait until the synthetic process has exec'd its daemon-shaped argv.
        for _ in range(100):
            if b"/usr/local/bin/blade daemon " in Path(f"/proc/{process.pid}/cmdline").read_bytes():
                break
            await asyncio.sleep(0.01)
        (tmp_path / "daemon" / "blade-daemon.pid").write_text(str(process.pid))
        target = container()
        captured = []
        def exec_run(*, cmd, workdir, **kwargs):
            captured.append(cmd[2])
            result = subprocess.run(cmd, cwd=tmp_path, capture_output=True)
            return SimpleNamespace(exit_code=result.returncode, output=result.stdout)
        target.exec_run = exec_run
        monkeypatch.setattr(provider, "_ping_runner_daemon", AsyncMock(side_effect=TimeoutError()))
        monkeypatch.setattr(provider, "_new_daemon_client", lambda _: SimpleNamespace(ping=AsyncMock(side_effect=TimeoutError()), close=AsyncMock()))
        with try_history_guard(tmp_path / "s1" / "session.jsonl"):
            with pytest.raises(SandboxDaemonError, match="exit_code=75"):
                await provider._ensure_daemon_started(target)
            assert process.poll() is None
        assert captured and all('kill -9' not in command and 'kill "$old_pid"' not in command for command in captured)
    finally:
        process.terminate()
        process.wait(timeout=3)
