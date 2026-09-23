from __future__ import annotations

import asyncio
import os
import shutil
from types import SimpleNamespace
from pathlib import Path

import pytest

from blade_agent.host.execution.bg_state import Probe
from blade_agent.host.sandbox import docker_bg as docker_bg_module
from blade_agent.host.sandbox import docker_exec as docker_exec_module

from blade_agent.host.sandbox._docker_async_exec import (
    AsyncDockerExecUnavailable,
    DockerExecContainerStopped,
    DockerExecOutput,
    decode_multiplexed_frames,
)


def _frame(stream: int, data: bytes) -> bytes:
    return bytes([stream, 0, 0, 0]) + len(data).to_bytes(4, "big") + data


def test_decode_multiplexed_frames_keeps_partial_tail() -> None:
    first = _frame(1, b"hello")
    second = _frame(2, b"error")
    buffer = bytearray(first + second[:10])

    assert decode_multiplexed_frames(buffer) == [
        DockerExecOutput(stream="stdout", data=b"hello")
    ]
    assert buffer == bytearray(second[:10])

    buffer.extend(second[10:])
    assert decode_multiplexed_frames(buffer) == [
        DockerExecOutput(stream="stderr", data=b"error")
    ]
    assert buffer == bytearray()


def test_decode_multiplexed_frames_handles_empty_and_unknown_stream() -> None:
    buffer = bytearray(_frame(1, b"") + _frame(9, b"data"))

    assert decode_multiplexed_frames(buffer) == [
        DockerExecOutput(stream="stdout", data=b"data")
    ]
    assert buffer == bytearray()


@pytest.mark.asyncio
async def test_stopped_container_exec_create_rechecks_health_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    class Provider(docker_exec_module.DockerExecMixin):
        CONTAINER_SESSION_DIR = "/workspace"
        _bg_logs_root = tmp_path
        _health_cache = {"stopped": (0.0, True)}
        ensure_calls = 0

        async def _ensure_container(self, _sandbox_type: str) -> object:
            self.ensure_calls += 1
            return stopped if "stopped" in self._health_cache else running

        async def _persist_heartbeat(self, _container: object) -> None:
            return None

    class FakeAsyncExec:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def create(self, container_id: str, **_kwargs: object) -> str:
            if container_id == "stopped":
                raise DockerExecContainerStopped("Container is not running")
            return "exec-ok"

        async def stream(self):
            if False:
                yield

        async def inspect_exit_code(self) -> int:
            return 0

    class FakeApi:
        def exec_create(self, *_args: object, **_kwargs: object) -> None:
            raise AssertionError("确定未启动时不应先尝试 SDK fallback")

    stopped = SimpleNamespace(id="stopped", short_id="stopped", client=SimpleNamespace(api=FakeApi()))
    running = SimpleNamespace(id="running", short_id="running", client=SimpleNamespace(api=FakeApi()))
    monkeypatch.setattr(docker_exec_module, "AsyncDockerExec", FakeAsyncExec)
    provider = Provider()

    chunks = [
        chunk async for chunk in provider._execute_stream_with_docker(
            "echo once", cwd=".", timeout=5,
        )
    ]

    assert provider.ensure_calls == 2
    assert "stopped" not in provider._health_cache
    assert chunks[-1].kind == "end"
    assert chunks[-1].exit_code == 0


@pytest.mark.asyncio
async def test_daemon_prepare_failure_recovers_stopped_container(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    class FailingDaemon:
        async def execute_command(self, *_args: object, **_kwargs: object) -> None:
            raise docker_exec_module.SandboxDaemonPrepareFailed("daemon socket closed")

    class Provider(docker_exec_module.DockerExecMixin):
        CONTAINER_SESSION_DIR = "/workspace"
        _bg_logs_root = tmp_path
        _max_output_bytes = 1024
        _health_cache = {"stopped": (0.0, True)}
        dropped: list[str] = []

        async def _maybe_get_daemon_client(self) -> FailingDaemon:
            return FailingDaemon()

        async def _ensure_container(self, _sandbox_type: str) -> object:
            return stopped if "stopped" in self._health_cache else running

        async def _drop_daemon_client(self, container_id: str) -> None:
            self.dropped.append(container_id)

        async def _persist_heartbeat(self, _container: object) -> None:
            return None

    class FakeAsyncExec:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def create(self, container_id: str, **_kwargs: object) -> str:
            if container_id == "stopped":
                raise AssertionError("健康缓存未失效")
            return "exec-ok"

        async def stream(self):
            if False:
                yield

        async def inspect_exit_code(self) -> int:
            return 0

    class FakeApi:
        pass

    stopped = SimpleNamespace(id="stopped", client=SimpleNamespace(api=FakeApi()))
    running = SimpleNamespace(id="running", client=SimpleNamespace(api=FakeApi()))
    monkeypatch.setattr(docker_exec_module, "AsyncDockerExec", FakeAsyncExec)
    provider = Provider()

    result = await provider.execute_command("echo once", cwd=".", timeout=5)

    assert result.exit_code == 0
    assert provider.dropped == ["stopped"]
    assert "stopped" not in provider._health_cache


def test_foreground_control_line_is_captured_across_chunks(tmp_path: Path) -> None:
    execution = docker_exec_module._ForegroundExecution(
        execution_id=".foreground-test",
        execution_dir=tmp_path,
        container=object(),
        control_prefix=b"trusted-prefix:",
        control_buffer=bytearray(),
    )

    assert (
        docker_exec_module._consume_foreground_stdout(execution, b"trusted-")
        == b""
    )
    assert (
        docker_exec_module._consume_foreground_stdout(
            execution,
            b"prefix:4242\nuser output",
        )
        == b"user output"
    )
    assert execution.trusted_pgid == 4242


@pytest.mark.asyncio
@pytest.mark.skipif(shutil.which("setsid") is None, reason="需要 Unix setsid")
async def test_foreground_wrapper_honors_cancel_before_command(
    tmp_path: Path,
) -> None:
    execution_id = ".foreground-wrapper-cancel"
    execution_dir = tmp_path / execution_id
    execution_dir.mkdir()
    marker = tmp_path / "must-not-run"
    (execution_dir / "cmd.sh").write_text(
        f"touch {marker}",
        encoding="utf-8",
    )
    (execution_dir / "cancel").touch()
    wrapper = Path(docker_exec_module.__file__).with_name("_fg_wrapper.sh")

    process = await asyncio.create_subprocess_exec(
        str(wrapper),
        execution_id,
        str(tmp_path),
        env={**os.environ, "BLADE_BG_ROOT": str(tmp_path)},
    )
    exit_code = await asyncio.wait_for(process.wait(), timeout=1)

    assert exit_code == 143
    assert (execution_dir / "exitcode").read_text().strip() == "143"
    assert not marker.exists()


@pytest.mark.asyncio
@pytest.mark.skipif(shutil.which("setsid") is None, reason="需要 Unix setsid")
async def test_foreground_wrapper_honors_cancel_after_command_starts_without_stream_reader(
    tmp_path: Path,
) -> None:
    execution_id = ".foreground-wrapper-running-cancel"
    execution_dir = tmp_path / execution_id
    execution_dir.mkdir()
    marker = tmp_path / "running-output"
    (execution_dir / "cmd.sh").write_text(
        f'while :; do printf x >> "{marker}"; sleep 0.02; done',
        encoding="utf-8",
    )
    wrapper = Path(docker_exec_module.__file__).with_name("_fg_wrapper.sh")

    process = await asyncio.create_subprocess_exec(
        str(wrapper),
        execution_id,
        str(tmp_path),
        "-c",
        "trusted-prefix:",
        stdout=asyncio.subprocess.PIPE,
        env={**os.environ, "BLADE_BG_ROOT": str(tmp_path)},
    )
    for _ in range(50):
        if marker.exists() and marker.stat().st_size > 0:
            break
        await asyncio.sleep(0.02)
    assert marker.exists()

    (execution_dir / "cancel").touch()
    exit_code = await asyncio.wait_for(process.wait(), timeout=2)
    size_after_cancel = marker.stat().st_size
    await asyncio.sleep(0.15)

    assert exit_code != 0
    assert marker.stat().st_size == size_after_cancel
    assert (execution_dir / "exitcode").exists()


@pytest.mark.asyncio
@pytest.mark.skipif(shutil.which("setsid") is None, reason="需要 Unix setsid")
async def test_foreground_wrapper_does_not_expose_control_prefix_to_command(
    tmp_path: Path,
) -> None:
    execution_id = ".foreground-wrapper-control"
    execution_dir = tmp_path / execution_id
    execution_dir.mkdir()
    result = tmp_path / "control-env-result"
    (execution_dir / "cmd.sh").write_text(
        f'printf %s "${{BLADE_FOREGROUND_CONTROL_PREFIX-unset}}" > "{result}"',
        encoding="utf-8",
    )
    wrapper = Path(docker_exec_module.__file__).with_name("_fg_wrapper.sh")

    process = await asyncio.create_subprocess_exec(
        str(wrapper),
        execution_id,
        str(tmp_path),
        "-c",
        "trusted-prefix:",
        stdout=asyncio.subprocess.PIPE,
        env={
            **os.environ,
            "BLADE_BG_ROOT": str(tmp_path),
        },
    )
    stdout, _ = await asyncio.wait_for(process.communicate(), timeout=1)

    assert process.returncode == 0
    assert stdout.startswith(b"trusted-prefix:")
    assert result.read_text() == "unset"


@pytest.mark.asyncio
@pytest.mark.skipif(shutil.which("setsid") is None, reason="需要 Unix setsid")
async def test_foreground_wrapper_uses_non_login_shell(
    tmp_path: Path,
) -> None:
    execution_id = ".foreground-wrapper-shell"
    execution_dir = tmp_path / execution_id
    execution_dir.mkdir()
    result = tmp_path / "env-result"
    home = tmp_path / "home"
    home.mkdir()
    (home / ".bash_profile").write_text(
        "export BLADE_ENV_PROBE=profile\n",
        encoding="utf-8",
    )
    (execution_dir / "cmd.sh").write_text(
        f'printf %s "$BLADE_ENV_PROBE" > "{result}"',
        encoding="utf-8",
    )
    wrapper = Path(docker_exec_module.__file__).with_name("_fg_wrapper.sh")

    process = await asyncio.create_subprocess_exec(
        str(wrapper),
        execution_id,
        str(tmp_path),
        "-c",
        env={
            **os.environ,
            "BLADE_BG_ROOT": str(tmp_path),
            "BLADE_ENV_PROBE": "caller",
            "HOME": str(home),
        },
    )
    exit_code = await asyncio.wait_for(process.wait(), timeout=1)

    assert exit_code == 0
    assert result.read_text() == "caller"


@pytest.mark.asyncio
async def test_async_exec_keeps_persisting_heartbeat(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    heartbeat_ready = asyncio.Event()
    heartbeat_count = 0
    created_env: dict[str, str] = {}

    class Provider(docker_exec_module.DockerExecMixin):
        _bg_logs_root = tmp_path
        _config = SimpleNamespace(
            pip_index_url="https://pypi.example.com/simple",
            npm_config_registry="https://npm.example.com/",
        )

        async def _persist_heartbeat(self, _container: object) -> None:
            nonlocal heartbeat_count
            heartbeat_count += 1
            if heartbeat_count >= 2:
                heartbeat_ready.set()

    class FakeAsyncExec:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def create(self, *_args: object, **kwargs: object) -> None:
            created_env.update(kwargs["env"])
            return None

        async def stream(self):
            await asyncio.wait_for(heartbeat_ready.wait(), timeout=1)
            yield DockerExecOutput(stream="stdout", data=b"ok")

        async def inspect_exit_code(self) -> int:
            return 0

    monkeypatch.setattr(docker_exec_module, "AsyncDockerExec", FakeAsyncExec)
    monkeypatch.setattr(docker_exec_module, "_HEARTBEAT_DEBOUNCE_SECS", 0.001)
    provider = Provider()
    container = SimpleNamespace(id="container-1", short_id="short", client=SimpleNamespace(api=object()))

    chunks = [
        chunk
        async for chunk in provider._exec_stream_internal(
            container,
            "echo ok",
            workdir="/workspace",
            timeout=1,
        )
    ]

    assert heartbeat_count >= 2
    assert created_env["PIP_INDEX_URL"] == "https://pypi.example.com/simple"
    assert created_env["NPM_CONFIG_REGISTRY"] == "https://npm.example.com/"
    assert chunks[-1].kind == "end"


@pytest.mark.asyncio
async def test_definitive_exec_create_failure_cleans_foreground_state(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    class Provider(docker_exec_module.DockerExecMixin):
        CONTAINER_SESSION_DIR = "/workspace"
        _bg_logs_root = tmp_path
        container: object

        async def _ensure_container(self, _sandbox_type: str) -> object:
            return self.container

        async def _persist_heartbeat(self, _container: object) -> None:
            return None

    class FakeAsyncExec:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def create(self, *_args: object, **_kwargs: object) -> None:
            raise AsyncDockerExecUnavailable("container no longer exists")

    class FailingApi:
        def exec_create(self, *_args: object, **_kwargs: object) -> None:
            raise RuntimeError("container no longer exists")

    class FakeContainer:
        id = "container-removed"
        short_id = "removed"
        client = SimpleNamespace(api=FailingApi())

    monkeypatch.setattr(docker_exec_module, "AsyncDockerExec", FakeAsyncExec)
    provider = Provider()
    provider.container = FakeContainer()

    with pytest.raises(Exception, match="container no longer exists"):
        async for _chunk in provider.execute_stream(
            "echo must-not-run",
            cwd=".",
            timeout=5,
        ):
            pass

    assert not list(tmp_path.glob(".foreground-*"))
    assert not getattr(provider, "_foreground_cleanup_tasks", set())


@pytest.mark.asyncio
async def test_definitive_exec_start_failure_cleans_foreground_state(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import docker.errors

    class Provider(docker_exec_module.DockerExecMixin):
        CONTAINER_SESSION_DIR = "/workspace"
        _bg_logs_root = tmp_path
        container: object

        async def _ensure_container(self, _sandbox_type: str) -> object:
            return self.container

        async def _persist_heartbeat(self, _container: object) -> None:
            return None

    class FakeAsyncExec:
        start_may_have_succeeded = False

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def create(self, *_args: object, **_kwargs: object) -> str:
            return "async-exec-created"

        async def stream(self):
            raise AsyncDockerExecUnavailable("container removed before start")
            yield

    class FailingApi:
        def exec_create(self, *_args: object, **_kwargs: object) -> dict[str, str]:
            return {"Id": "sdk-exec-created"}

        def exec_start(self, *_args: object, **_kwargs: object) -> None:
            raise docker.errors.APIError("container removed before start")

    class FakeContainer:
        id = "container-removed"
        short_id = "removed"
        client = SimpleNamespace(api=FailingApi())

    monkeypatch.setattr(docker_exec_module, "AsyncDockerExec", FakeAsyncExec)
    provider = Provider()
    provider.container = FakeContainer()

    with pytest.raises(Exception, match="container removed before start"):
        async for _chunk in provider.execute_stream(
            "echo must-not-run",
            cwd=".",
            timeout=5,
        ):
            pass

    assert not list(tmp_path.glob(".foreground-*"))
    assert not getattr(provider, "_foreground_cleanup_tasks", set())


@pytest.mark.asyncio
async def test_ambiguous_async_exec_start_is_not_retried(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    sdk_create_calls = 0
    inspect_running = True

    class Provider(docker_exec_module.DockerExecMixin):
        CONTAINER_SESSION_DIR = "/workspace"
        _bg_logs_root = tmp_path
        container: object

        async def _ensure_container(self, _sandbox_type: str) -> object:
            return self.container

        async def _persist_heartbeat(self, _container: object) -> None:
            return None

    class FakeAsyncExec:
        start_may_have_succeeded = True

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def create(self, *_args: object, **_kwargs: object) -> str:
            return "async-exec-created"

        async def stream(self):
            raise AsyncDockerExecUnavailable("connection lost after start request")
            yield

    class FailingIfRetriedApi:
        def exec_create(self, *_args: object, **_kwargs: object) -> dict[str, str]:
            nonlocal sdk_create_calls
            sdk_create_calls += 1
            return {"Id": "duplicate-exec"}

        def exec_inspect(self, _exec_id: str) -> dict[str, object]:
            return {
                "Running": inspect_running,
                "ExitCode": None if inspect_running else 143,
            }

    class FakeContainer:
        id = "container-1"
        short_id = "short"
        client = SimpleNamespace(api=FailingIfRetriedApi())

        def exec_run(self, *, cmd: list[str], workdir: str):
            del cmd, workdir
            return 1, b""

    monkeypatch.setattr(docker_exec_module, "AsyncDockerExec", FakeAsyncExec)
    provider = Provider()
    provider.container = FakeContainer()

    with pytest.raises(Exception, match="拒绝重试"):
        async for _chunk in provider.execute_stream(
            "echo must-run-once",
            cwd=".",
            timeout=5,
        ):
            pass

    assert sdk_create_calls == 0
    execution_dirs = list(tmp_path.glob(".foreground-*"))
    assert len(execution_dirs) == 1
    assert (execution_dirs[0] / "cancel").exists()

    inspect_running = False
    for _ in range(20):
        if not execution_dirs[0].exists():
            break
        await asyncio.sleep(0.05)
    assert not execution_dirs[0].exists()


@pytest.mark.asyncio
async def test_completed_wrapper_timeout_does_not_signal_reused_process_group(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    kill_calls: list[list[str]] = []

    class Provider(docker_exec_module.DockerExecMixin):
        CONTAINER_SESSION_DIR = "/workspace"
        _bg_logs_root = tmp_path
        container: object

        async def _ensure_container(self, _sandbox_type: str) -> object:
            return self.container

        async def _persist_heartbeat(self, _container: object) -> None:
            return None

    class FakeAsyncExec:
        start_may_have_succeeded = True

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def create(self, *_args: object, **kwargs: object) -> str:
            self.control_prefix = kwargs["command"][4].encode()
            return "exec-timeout"

        async def stream(self):
            yield DockerExecOutput(
                stream="stdout",
                data=self.control_prefix + b"5151\n",
            )

        async def inspect_exit_code(self) -> int:
            return 124

    class FakeContainer:
        id = "container-1"
        short_id = "short"
        client = SimpleNamespace(api=object())

        def exec_run(self, *, cmd: list[str], workdir: str):
            del workdir
            kill_calls.append(cmd)
            return 0, b""

    monkeypatch.setattr(docker_exec_module, "AsyncDockerExec", FakeAsyncExec)
    provider = Provider()
    provider.container = FakeContainer()

    chunks = [
        chunk
        async for chunk in provider.execute_stream(
            "sleep 300",
            cwd=".",
            timeout=1,
        )
    ]

    assert chunks[-1].kind == "end"
    assert chunks[-1].exit_code == 124
    assert chunks[-1].timed_out is True
    assert kill_calls == []
    assert not list(tmp_path.glob(".foreground-*"))


@pytest.mark.asyncio
async def test_async_exec_cancellation_kills_foreground_process_group(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    stream_started = asyncio.Event()
    release_stream = asyncio.Event()
    kill_calls: list[list[str]] = []

    class Provider(docker_exec_module.DockerExecMixin):
        CONTAINER_SESSION_DIR = "/workspace"
        _bg_logs_root = tmp_path
        container: object

        async def _ensure_container(self, _sandbox_type: str) -> object:
            return self.container

        async def _persist_heartbeat(self, _container: object) -> None:
            return None

    class FakeAsyncExec:
        start_may_have_succeeded = True

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def create(self, *_args: object, **kwargs: object) -> str:
            command = kwargs["command"]
            execution_id = command[1]
            execution_dir = tmp_path / execution_id
            execution_dir.mkdir(parents=True, exist_ok=True)
            (execution_dir / "pgid").write_text("4242", encoding="utf-8")
            self.control_prefix = command[4].encode()
            return "exec-1"

        async def stream(self):
            yield DockerExecOutput(
                stream="stdout",
                data=self.control_prefix + b"3131\n",
            )
            stream_started.set()
            await release_stream.wait()
            if False:
                yield DockerExecOutput(stream="stdout", data=b"")

        async def inspect_exit_code(self) -> int:
            return 0

    class FakeContainer:
        id = "container-1"
        short_id = "short"
        client = SimpleNamespace(api=object())

        def exec_run(self, *, cmd: list[str], workdir: str):
            del workdir
            kill_calls.append(cmd)
            return 0, b""

    monkeypatch.setattr(docker_exec_module, "AsyncDockerExec", FakeAsyncExec)
    provider = Provider()
    provider.container = FakeContainer()

    async def consume() -> None:
        async for _chunk in provider.execute_stream(
            "sleep 300",
            cwd=".",
            timeout=300,
        ):
            pass

    task = asyncio.create_task(consume())
    await asyncio.wait_for(stream_started.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert len(kill_calls) == 1
    assert "kill -TERM" in kill_calls[0][2]
    assert "kill -KILL" in kill_calls[0][2]
    assert kill_calls[0][-1] == "3131"
    assert not list(tmp_path.glob(".foreground-*"))


@pytest.mark.asyncio
async def test_async_exec_cancellation_ignores_writable_markers_until_engine_finishes(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    stream_started = asyncio.Event()
    execution_ready = asyncio.Event()
    execution_id = ""
    kill_calls: list[list[str]] = []
    inspect_running = True

    class Provider(docker_exec_module.DockerExecMixin):
        CONTAINER_SESSION_DIR = "/workspace"
        _bg_logs_root = tmp_path
        container: object

        async def _ensure_container(self, _sandbox_type: str) -> object:
            return self.container

        async def _persist_heartbeat(self, _container: object) -> None:
            return None

    class FakeAsyncExec:
        start_may_have_succeeded = True

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def create(self, *_args: object, **kwargs: object) -> str:
            nonlocal execution_id
            execution_id = kwargs["command"][1]
            execution_ready.set()
            return "exec-late"

        async def stream(self):
            stream_started.set()
            await asyncio.Event().wait()
            if False:
                yield DockerExecOutput(stream="stdout", data=b"")

        async def inspect_exit_code(self) -> int:
            return 0

    class FakeApi:
        def exec_inspect(self, _exec_id: str) -> dict[str, object]:
            return {
                "Running": inspect_running,
                "ExitCode": None if inspect_running else 143,
            }

    class FakeContainer:
        id = "container-1"
        short_id = "short"
        client = SimpleNamespace(api=FakeApi())

        def exec_run(self, *, cmd: list[str], workdir: str):
            del workdir
            kill_calls.append(cmd)
            return 1, b"wrapper not found yet"

    monkeypatch.setattr(docker_exec_module, "AsyncDockerExec", FakeAsyncExec)
    provider = Provider()
    provider.container = FakeContainer()

    async def consume() -> None:
        async for _chunk in provider.execute_stream(
            "sleep 300",
            cwd=".",
            timeout=300,
        ):
            pass

    task = asyncio.create_task(consume())
    await asyncio.wait_for(execution_ready.wait(), timeout=1)
    await asyncio.wait_for(stream_started.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    execution_dir = tmp_path / execution_id
    assert (execution_dir / "cancel").exists()
    assert kill_calls
    assert kill_calls[0][-1] == execution_id

    (execution_dir / "pgid").write_text("4343", encoding="utf-8")
    await asyncio.sleep(0.2)

    assert kill_calls
    assert execution_dir.exists()
    assert (execution_dir / "cancel").exists()

    (execution_dir / "exitcode").write_text("0", encoding="utf-8")
    await asyncio.sleep(0.2)

    assert execution_dir.exists()

    inspect_running = False
    for _ in range(20):
        if not execution_dir.exists():
            break
        await asyncio.sleep(0.05)

    assert not execution_dir.exists()


@pytest.mark.asyncio
async def test_foreground_cancel_uses_engine_exec_target_after_control_dir_removed(
    tmp_path: Path,
) -> None:
    cancel_calls: list[list[str]] = []

    class Provider(docker_exec_module.DockerExecMixin):
        CONTAINER_SESSION_DIR = "/workspace"

    class FakeContainer:
        short_id = "short"
        client = SimpleNamespace(api=object())

        def exec_run(self, *, cmd: list[str], workdir: str):
            del workdir
            cancel_calls.append(cmd)
            return 0, b""

    execution_dir = tmp_path / ".foreground-removed"
    execution_dir.mkdir()
    execution = docker_exec_module._ForegroundExecution(
        execution_id=".foreground-removed",
        execution_dir=execution_dir,
        container=FakeContainer(),
        control_prefix=b"trusted-prefix:",
        control_buffer=bytearray(),
        docker_exec_id="trusted-docker-exec-id",
        start_may_have_succeeded=True,
    )
    execution_dir.rmdir()

    terminated = await Provider()._terminate_foreground_execution(
        execution,
        wait_for_target=False,
    )

    assert terminated is True
    assert execution.terminated is True
    assert cancel_calls
    assert cancel_calls[0][-1] == execution.execution_id
    assert "_fg_wrapper.sh" in cancel_calls[0][2]


@pytest.mark.asyncio
async def test_foreground_cleanup_finishes_when_docker_exec_is_not_found(
    tmp_path: Path,
) -> None:
    import docker.errors

    class MissingApi:
        def exec_inspect(self, _exec_id: str) -> None:
            raise docker.errors.NotFound("exec was removed")

    execution = docker_exec_module._ForegroundExecution(
        execution_id=".foreground-missing",
        execution_dir=tmp_path,
        container=SimpleNamespace(client=SimpleNamespace(api=MissingApi())),
        control_prefix=b"trusted-prefix:",
        control_buffer=bytearray(),
        docker_exec_id="missing-exec-id",
        start_may_have_succeeded=True,
    )

    class Provider(docker_exec_module.DockerExecMixin):
        pass

    finished = await Provider()._docker_foreground_execution_finished(execution)

    assert finished is True
    assert execution.wrapper_finished is True


@pytest.mark.asyncio
async def test_streaming_command_prefers_sandbox_daemon() -> None:
    calls: list[dict[str, object]] = []

    class FakeDaemon:
        async def execute_command(
            self,
            command: str,
            **kwargs: object,
        ) -> dict[str, object]:
            calls.append({"command": command, **kwargs})
            return {"output": "ok\n", "exit_code": 0, "timed_out": False}

    class Provider(docker_exec_module.DockerExecMixin):
        CONTAINER_SESSION_DIR = "/root/文档/paseo"
        _config = SimpleNamespace(
            pip_index_url="https://pypi.example.com/simple",
            npm_config_registry="https://npm.example.com/",
        )

        async def _maybe_get_daemon_client(self) -> FakeDaemon:
            return FakeDaemon()

        async def _ensure_container(self, _sandbox_type: str) -> object:
            raise AssertionError("daemon 可用时不应调用 Docker exec")

    chunks = [
        chunk
        async for chunk in Provider().execute_stream(
            "pwd",
            cwd="/root/文档/paseo",
            timeout=5,
            env={"NPM_CONFIG_REGISTRY": "https://caller.example.com/"},
        )
    ]

    assert calls == [
        {
            "command": "pwd",
            "cwd": "/root/文档/paseo",
            "timeout": 5,
            "env": {
                "PIP_INDEX_URL": "https://pypi.example.com/simple",
                "PIP_TRUSTED_HOST": "",
                "NPM_CONFIG_REGISTRY": "https://caller.example.com/",
            },
        }
    ]
    assert [(chunk.kind, chunk.data, chunk.exit_code) for chunk in chunks] == [
        ("stdout", "ok\n", None),
        ("end", "", 0),
    ]


@pytest.mark.asyncio
async def test_daemon_command_refreshes_session_env_after_container_ensure() -> None:
    events: list[object] = []

    class FakeDaemon:
        async def execute_command(self, command: str, **kwargs: object) -> dict[str, object]:
            events.append(("execute", kwargs["env"]))
            return {"output": "ok", "exit_code": 0, "timed_out": False}

    class Provider(docker_exec_module.DockerExecMixin):
        _max_output_bytes = 1024
        _config = SimpleNamespace(pip_index_url="", npm_config_registry="")

        async def _maybe_get_daemon_client(self) -> FakeDaemon:
            events.append("ensure-container")
            return FakeDaemon()

        async def _refresh_appmirrord_session_token_env(self, env, sandbox_type):
            events.append("refresh-token")
            return {**dict(env or {}), "BLADE_APPMIRRORD_SESSION_TOKEN": "fresh"}

    result = await Provider().execute_command(
        "computer launch app", cwd="/work", timeout=5, env={"KEEP": "yes"}
    )

    assert result.exit_code == 0
    assert events == [
        "ensure-container",
        "refresh-token",
        (
            "execute",
            {"KEEP": "yes", "BLADE_APPMIRRORD_SESSION_TOKEN": "fresh"},
        ),
    ]


@pytest.mark.asyncio
async def test_daemon_command_failure_is_not_replayed_with_docker_exec() -> None:
    class FailingDaemon:
        async def execute_command(
            self,
            _command: str,
            **_kwargs: object,
        ) -> dict[str, object]:
            raise docker_exec_module.SandboxDaemonError("invalid daemon cwd")

    class Provider(docker_exec_module.DockerExecMixin):
        async def _maybe_get_daemon_client(self) -> FailingDaemon:
            return FailingDaemon()

        async def _ensure_container(self, _sandbox_type: str) -> object:
            raise AssertionError("已派发到 daemon 的命令不能通过 Docker exec 重放")

    chunks = [
        chunk
        async for chunk in Provider().execute_stream(
            "touch side-effect",
            cwd="/missing",
            timeout=5,
        )
    ]

    assert [(chunk.kind, chunk.data, chunk.exit_code) for chunk in chunks] == [
        (
            "stdout",
            "sandbox daemon execute failed: invalid daemon cwd",
            None,
        ),
        ("end", "", 1),
    ]


# --- probing after a restart -------------------------------------------------


class _AdoptContainer:
    def __init__(self, name: str, status: str = "running") -> None:
        self.name = name
        self.status = status
        self.exec_calls: list[list[str]] = []

    def exec_run(self, cmd, workdir=None):
        del workdir
        self.exec_calls.append(cmd)
        return 0, b""


def _adopt_provider(container: _AdoptContainer | None, *, raises: bool = False):
    class Provider(docker_bg_module.DockerBackgroundMixin):
        CONTAINER_SESSION_DIR = "/workspace"

        def __init__(self) -> None:
            self._containers = {}
            self._user_id = "u-1"
            self.lookups = 0

        def _build_container_name(self, sandbox_type: str) -> str:
            return f"blade-user-u-1-{sandbox_type}"

        def _get_client(self):
            provider = self

            class _Containers:
                def get(self, name: str):
                    provider.lookups += 1
                    if raises:
                        raise RuntimeError("docker unreachable")
                    if container is None:
                        raise RuntimeError("no such container")
                    assert name == "blade-user-u-1-default"
                    return container

            return SimpleNamespace(containers=_Containers())

    return Provider()


@pytest.mark.asyncio
async def test_probe_adopts_persistent_container_after_restart() -> None:
    """The cache is per-process; the tasks are not.

    Reading `_containers` directly made every probe answer UNKNOWN after a
    restart, which left tasks pinned at `running` because UNKNOWN may never
    decide a terminal state.
    """
    container = _AdoptContainer("blade-user-u-1-default")
    provider = _adopt_provider(container)

    result = await provider.probe_background_identities({123: "bg-1 nonce"})

    assert provider.lookups == 1
    assert result == {123: Probe.MISMATCH}  # exec returned no cmdline
    assert provider._containers["default"] is container


@pytest.mark.asyncio
async def test_probe_reports_unknown_when_container_cannot_be_resolved() -> None:
    """A daemon we cannot reach must not read as "the process is gone"."""
    provider = _adopt_provider(None, raises=True)

    result = await provider.probe_background_identities({123: "bg-1 nonce"})

    assert result == {123: Probe.UNKNOWN}


@pytest.mark.asyncio
async def test_stopped_container_means_the_process_group_is_definitively_gone() -> None:
    """A stopped container is evidence, not uncertainty.

    Everything inside it has been torn down, so answering UNKNOWN would leave
    those tasks stuck at `running` forever — UNKNOWN may never decide a
    terminal state.
    """
    provider = _adopt_provider(_AdoptContainer("blade-user-u-1-default", status="exited"))

    result = await provider.probe_background_identities({123: "bg-1 nonce"})

    assert result == {123: Probe.MISMATCH}
    assert "default" not in provider._containers


@pytest.mark.asyncio
async def test_signal_refuses_when_the_container_is_not_running() -> None:
    provider = _adopt_provider(_AdoptContainer("blade-user-u-1-default", status="exited"))

    assert await provider.signal_background_group(321, sig="TERM") is False


@pytest.mark.asyncio
async def test_signal_adopts_persistent_container_after_restart() -> None:
    container = _AdoptContainer("blade-user-u-1-default")
    provider = _adopt_provider(container)

    assert await provider.signal_background_group(321, sig="TERM") is True
    assert container.exec_calls == [["kill", "-TERM", "--", "-321"]]


@pytest.mark.asyncio
async def test_adopt_never_creates_a_container() -> None:
    """A fresh container cannot hold the process group being asked about."""
    provider = _adopt_provider(None)

    assert await provider._adopt_container("default") is Probe.UNKNOWN


@pytest.mark.asyncio
@pytest.mark.parametrize("streaming", [False, True], ids=["command", "stream"])
@pytest.mark.parametrize("sandbox_type", ["default", "special"])
async def test_daemon_routing_preserves_requested_sandbox(streaming, sandbox_type):
    calls = []

    class FakeDaemon:
        async def execute_command(self, command, **kwargs):
            calls.append(("daemon", "default", command, kwargs))
            return {"output": "from-default", "exit_code": 0}

    class Provider(docker_exec_module.DockerExecMixin):
        _max_output_bytes = 1024

        async def _maybe_get_daemon_client(self):
            calls.append(("get-daemon",))
            return FakeDaemon()

        async def _execute_stream_with_docker(self, command, **kwargs):
            calls.append(("docker", kwargs["sandbox_type"], command, kwargs))
            yield docker_exec_module.SandboxExecChunk(kind="stdout", data="from-special")
            yield docker_exec_module.SandboxExecChunk(kind="end", exit_code=0)

    provider = Provider()
    kwargs = {
        "cwd": "/work",
        "timeout": 5,
        "env": {"TEST_TARGET": "yes"},
        "sandbox_type": sandbox_type,
    }
    if streaming:
        chunks = [
            chunk async for chunk in provider.execute_stream("target-command", **kwargs)
        ]
        output = "".join(chunk.data for chunk in chunks)
    else:
        output = (await provider.execute_command("target-command", **kwargs)).output

    assert output == f"from-{sandbox_type}"
    if sandbox_type == "default":
        assert calls[0] == ("get-daemon",)
        assert calls[1][:3] == ("daemon", "default", "target-command")
    else:
        assert calls == [("docker", "special", "target-command", kwargs)]
