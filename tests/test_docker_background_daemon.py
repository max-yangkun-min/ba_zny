from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from blade_agent.host.execution.bg_state import Probe
from blade_agent.host.sandbox import docker_bg
from blade_agent.host.sandbox._daemon_client import SandboxDaemonError
from blade_agent.host.sandbox.docker import DockerSandboxProvider, SandboxCommError, SandboxConfig

NONCE = "c" * 32


@pytest.fixture
def control(tmp_path, monkeypatch):
    provider = DockerSandboxProvider(
        root=tmp_path, image="unused", session_id="bg-daemon",
        config=SandboxConfig(daemon_enabled=True),
    )
    monkeypatch.setattr(docker_bg, "sys", SimpleNamespace(platform="linux"))
    api = SimpleNamespace(exec_create=Mock(return_value={"Id": "exec"}), exec_start=Mock())
    container = SimpleNamespace(
        id="container", client=SimpleNamespace(api=api), exec_run=Mock(return_value=(0, b"")),
    )
    provider._containers["default"] = container
    provider._containers["special"] = container
    monkeypatch.setattr(provider, "_ensure_container", AsyncMock(return_value=container))
    client = SimpleNamespace(
        ping=AsyncMock(), close=AsyncMock(),
        execute_command=AsyncMock(return_value={"exit_code": 0, "output": ""}),
    )
    factory = Mock(return_value=client)
    monkeypatch.setattr(provider, "_new_daemon_client", factory)
    # Any accidental use of the shared client/daemon bootstrap fails immediately.
    monkeypatch.setattr(provider, "_maybe_get_daemon_client", AsyncMock(side_effect=AssertionError))
    return provider, container, client, factory


async def run_operation(provider, operation, sandbox_type="default"):
    if operation == "start":
        return await provider.start_background(
            "bg-test", "echo hello", cwd="project with spaces", run_nonce=NONCE,
            env={"CUSTOM": "value"}, sandbox_type=sandbox_type,
        )
    if operation == "probe":
        return await provider.probe_background_identities(
            {123: f"bg-test {NONCE}"}, sandbox_type=sandbox_type,
        )
    return await provider.signal_background_group(123, sandbox_type=sandbox_type)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["start", "probe", "signal"])
async def test_ready_daemon_uses_short_control_connection(control, operation):
    provider, container, client, factory = control
    client.execute_command.return_value["output"] = f"123\tsh wrapper bg-test {NONCE}\n"
    result = await run_operation(provider, operation)
    if operation == "probe":
        assert result == {123: Probe.MATCH}
    elif operation == "signal":
        assert result is True
    factory.assert_called_once_with(container.id)
    client.close.assert_awaited_once()
    container.exec_run.assert_not_called()
    container.client.api.exec_create.assert_not_called()
    options = client.execute_command.call_args.kwargs
    assert options["cwd"] == provider.CONTAINER_SESSION_DIR
    if operation == "start":
        assert options["env"]["CUSTOM"] == "value"
        assert options["env"]["BLADE_BG_ROOT"] == provider._background_container_root()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["start", "probe", "signal"])
@pytest.mark.parametrize("failure", ["transport", "timeout", "bad_result", "exit"])
async def test_dispatched_failures_never_replay_through_docker(control, operation, failure):
    provider, container, client, _ = control
    if failure == "transport":
        client.execute_command.side_effect = SandboxDaemonError("disconnected after execution")
    elif failure == "timeout":
        client.execute_command.return_value["timed_out"] = True
    elif failure == "bad_result":
        client.execute_command.return_value = {}
    else:
        client.execute_command.return_value["exit_code"] = 1
    if operation == "start":
        with pytest.raises(SandboxCommError):
            await run_operation(provider, operation)
    else:
        result = await run_operation(provider, operation)
        assert result == ({123: Probe.UNKNOWN} if operation == "probe" else False)
    container.exec_run.assert_not_called()
    container.client.api.exec_create.assert_not_called()
    client.close.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["disabled", "non_default", "unavailable"])
async def test_predispatch_fallback_retains_original_transport(control, reason):
    provider, container, client, factory = control
    if reason == "disabled":
        provider._config.daemon_enabled = False
    elif reason == "unavailable":
        client.ping.side_effect = SandboxDaemonError("not running")
    sandbox_type = "special" if reason == "non_default" else "default"
    for operation in ["start", "probe", "signal"]:
        await run_operation(provider, operation, sandbox_type)
    assert container.client.api.exec_create.call_count == 1
    assert container.exec_run.call_count == 2
    client.execute_command.assert_not_awaited()
    if reason != "unavailable":
        factory.assert_not_called()


@pytest.mark.asyncio
async def test_cancelled_dispatch_closes_connection_without_replay(control):
    provider, container, client, _ = control
    client.execute_command.side_effect = asyncio.CancelledError
    with pytest.raises(asyncio.CancelledError):
        await run_operation(provider, "start")
    client.close.assert_awaited_once()
    container.client.api.exec_create.assert_not_called()


@pytest.mark.process
@pytest.mark.asyncio
@pytest.mark.parametrize("startup_files", [False, True])
async def test_linux_daemon_detach_identity_stop_and_busy_foreground(
    control, tmp_path, monkeypatch, startup_files,
):
    """Run explicitly with the built Linux blade CLI on PATH; no network or Docker needed."""
    import contextlib
    import json
    import os
    import shlex
    import shutil
    import sys

    from blade_agent.host.sandbox._daemon_client import SandboxDaemonClient

    binary = shutil.which("blade")
    if sys.platform != "linux" or binary is None:
        pytest.skip("requires Linux and a built blade CLI on PATH")
    provider, container, _, _ = control
    provider.CONTAINER_SESSION_DIR = str(tmp_path)
    provider._bg_logs_root = tmp_path / "bg"
    monkeypatch.setattr(provider, "_background_container_root", lambda: str(provider._bg_logs_root))
    wrapper = provider._prepare_bg_wrapper_script()
    monkeypatch.setattr(docker_bg, "BG_WRAPPER_CONTAINER_PATH", str(wrapper))
    socket_path = tmp_path / "daemon.sock"
    monkeypatch.setattr(provider, "_new_daemon_client", lambda _: SandboxDaemonClient(socket_path))
    profile = tmp_path / ".bash_profile"
    profile_fifo = tmp_path / "profile-fifo"
    daemon_env = dict(os.environ)
    if startup_files:
        # BASH_ENV ensures the user's startup file is exercised even on systems
        # whose /etc/profile resets HOME. ENV also guards an accidental sh -i path.
        profile.write_text("printf 'profile-loaded\\n'\n")
        os.mkfifo(profile_fifo)
        daemon_env.update(BASH_ENV=str(profile), ENV=str(profile))
    daemon = await asyncio.create_subprocess_exec(
        binary, "daemon", "--sock", str(socket_path), "--workspace", str(tmp_path),
        "--home", str(tmp_path), env=daemon_env,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
    )
    foreground_client = SandboxDaemonClient(socket_path)
    provider._daemon_clients[container.id] = foreground_client
    foreground = None
    pgid = None

    async def wait_until(predicate):
        async with asyncio.timeout(5):
            while not predicate():
                await asyncio.sleep(0.01)

    try:
        await wait_until(socket_path.exists)
        await asyncio.wait_for(foreground_client.ping(), 1)
        ordinary = await foreground_client.execute_command(
            "printf user-command", cwd=str(tmp_path), timeout=2,
        )
        assert ordinary["output"].endswith("user-command")
        assert ("profile-loaded" in ordinary["output"]) == startup_files
        # FIFO read holds the actual shared RPC stream until explicitly released.
        fifo = tmp_path / "foreground-fifo"
        os.mkfifo(fifo)
        ready = tmp_path / "foreground-ready"
        foreground = asyncio.create_task(foreground_client.execute_command(
            f"touch {shlex.quote(str(ready))}; cat {shlex.quote(str(fifo))}",
            cwd=str(tmp_path), timeout=30,
        ))
        await wait_until(ready.exists)
        assert foreground_client.is_busy
        if startup_files:
            profile.write_text(
                "printf 'profile-pollution\\n'\n"
                f"exec /usr/bin/cat {shlex.quote(str(profile_fifo))}\n"
            )
            ordinary_client = SandboxDaemonClient(socket_path)
            try:
                ordinary = await ordinary_client.execute_command(
                    "printf unreachable", cwd=str(tmp_path), timeout=0.05,
                )
                assert ordinary["timed_out"] and "profile-pollution" in ordinary["output"]
                assert "unreachable" not in ordinary["output"]
            finally:
                await ordinary_client.close()
        # The user command blocks on its own FIFO; stdin must already be detached.
        bg_fifo = tmp_path / "background-fifo"
        os.mkfifo(bg_fifo)
        await asyncio.wait_for(provider.start_background(
            "bg-live", f"echo alive; cat {shlex.quote(str(bg_fifo))}",
            cwd=str(tmp_path), run_nonce=NONCE,
        ), 2)
        pgid_file = provider._background_pgid_path("bg-live")
        await wait_until(pgid_file.exists)
        pgid = int(pgid_file.read_text())
        assert os.getpgid(pgid) == os.getsid(pgid) == pgid
        # RPC is finished and its connection closed; the wrapper must remain alive.
        assert await asyncio.wait_for(provider.probe_background_identities(
            {pgid: f"bg-live {NONCE}"},
        ), 2) == {pgid: Probe.MATCH}
        assert await provider.probe_background_identities(
            {pgid: "bg-live wrong-nonce"},
        ) == {pgid: Probe.MISMATCH}
        assert not foreground.done()
        log_file = provider._background_log_path("bg-live")
        expected_log = "profile-pollution" if startup_files else "alive"
        await wait_until(lambda: log_file.exists() and expected_log in log_file.read_text())
        assert await asyncio.wait_for(provider.signal_background_group(pgid), 2)
        result_file = provider._background_dir("bg-live") / "result.json"
        await wait_until(result_file.exists)
        result = json.loads(result_file.read_text())
        assert result["run_nonce"] == NONCE and result["signal_forwarded"] is True
        assert expected_log in await provider.read_background_log("bg-live")
        assert not foreground.done()
        container.exec_run.assert_not_called()
        container.client.api.exec_create.assert_not_called()
        # Missing executable must fail before the detached launch, never Docker-replay.
        monkeypatch.setattr(docker_bg, "BG_WRAPPER_CONTAINER_PATH", str(tmp_path / "missing"))
        with pytest.raises(SandboxCommError):
            await provider.start_background("bg-missing", "true", cwd=str(tmp_path), run_nonce=NONCE)
    finally:
        if pgid is not None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(pgid, 9)
        if foreground is not None:
            foreground.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await foreground
        await foreground_client.close()
        daemon.terminate()
        await asyncio.wait_for(daemon.communicate(), 3)
