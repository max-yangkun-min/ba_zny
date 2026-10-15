"""SandboxServiceProvider — cwd/env 包装、exec 输出收集、超时行为、文件操作透传。

用一个 duck-typed 假 BladeSandboxGrpcClient，不连真实 blade-sandbox——跟
test_daemon_provider.py 的假 Registry 是同一种测试策略。
"""

from __future__ import annotations

import asyncio
import tarfile
import io
from pathlib import Path
from dataclasses import dataclass, field
from collections.abc import Mapping
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.sandbox import sandbox_service_provider as ssp_module
from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider
from blade_agent.host.sandbox.sandbox import Sandbox
from blade_agent.host.execution.local import LocalExecutionRuntime


def test_runtime_provider_factory_reports_missing_bss_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Missing BSS configuration should produce its actionable error."""
    from blade_agent.host._engine_runtime import EngineRuntimeMixin
    from blade_agent.host.sandbox.docker import SandboxCreateError

    monkeypatch.delenv("BLADE_SERVICE_SANDBOX_URL", raising=False)
    with pytest.raises(SandboxCreateError, match="BLADE_SERVICE_SANDBOX_URL 未配置"):
        EngineRuntimeMixin._build_sandbox_service_provider(
            object(), "user-1"
        )


def test_runtime_provider_factory_requires_os_home(monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.host._engine_runtime import EngineRuntimeMixin, UserHomeUnavailableError

    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "localhost:9090")
    monkeypatch.setenv("BLADE_SANDBOX_SERVICE_TOKEN", "test-token")
    monkeypatch.delenv("BLADE_SERVICE_OS_URL", raising=False)
    with pytest.raises(UserHomeUnavailableError, match="BLADE_SERVICE_OS_URL"):
        EngineRuntimeMixin._build_sandbox_service_provider(object(), "ba-local")


def test_runtime_provider_factory_allows_anonymous_without_os(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from blade_agent.host._engine_runtime import EngineRuntimeMixin

    class Runtime(EngineRuntimeMixin):
        _workspace = tmp_path

        def _sandbox_port_bindings_resolver(self, _user_id: str):
            return None

    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "localhost:9090")
    monkeypatch.setenv("BLADE_SANDBOX_SERVICE_TOKEN", "test-token")
    monkeypatch.delenv("BLADE_SERVICE_OS_URL", raising=False)
    monkeypatch.setattr(
        "blade_agent.host.sandbox._blade_sandbox_client.BladeSandboxGrpcClient",
        lambda *args: SimpleNamespace(target=args[0]),
    )
    monkeypatch.setattr(
        "blade_agent.host.sandbox.sandbox_service_provider.SandboxServiceProvider",
        lambda client, **kwargs: SimpleNamespace(client=client, **kwargs),
    )

    runtime = Runtime()
    provider = runtime._build_sandbox_service_provider("anonymous-123e4567-e89b-42d3-a456-426614174000")

    assert provider.sandbox_user_id == "anonymous-123e4567-e89b-42d3-a456-426614174000"


@pytest.fixture(autouse=True)
def _isolate_from_real_host_state(monkeypatch: pytest.MonkeyPatch) -> None:
    """这个文件测的是 SandboxServiceProvider 的纯逻辑（cwd/env 包装、超时、文件
    操作透传），用假 client 不连真实 blade-sandbox——但 `_ensure_container` 现在
    真机联调之后还会做三件"仅增值/仅基础设施补全"的副作用：推内置 skill、装
    blade CLI 资产、注入启动 browserd，这三步都会去读本机真实的
    builtin/skills、builtin/clis/blade-cli/dist/blade、browserd/dist 这些路径。
    不隔离的话，这批本该只测"包装逻辑对不对"的用例会意外依赖"这台开发机上有没有
    构建过这些产物"，CI 或者一台干净检出的机器上会因为这些产物不存在而用完全
    不同的原因挂掉（RuntimeError: blade CLI 二进制不存在），噪音会盖过真正想测
    的东西。这里让三步全部短路成 no-op，跟"这个 provider 从来没配过内置 skill/
    CLI/browserd"的真实降级行为一致，不是伪造一个不存在的分支。
    """
    monkeypatch.setattr(ssp_module, "builtin_skills_root", lambda: None)
    monkeypatch.setattr(ssp_module, "resolve_blade_cli_binary", lambda: None)

    async def _noop_cli_assets(provider: object, container_id: str) -> None:
        return None

    monkeypatch.setattr(ssp_module, "ensure_sandbox_cli_assets", _noop_cli_assets)

    async def _noop_browserd(self: object, container_id: str, *, sandbox_type: str = "default") -> None:
        return None

    async def _noop_browserd_alive(
        self: object, container_id: str, *, sandbox_type: str = "default", force: bool = False
    ) -> None:
        return None

    monkeypatch.setattr(ssp_module.GrpcBrowserdController, "ensure", _noop_browserd)
    monkeypatch.setattr(ssp_module.GrpcBrowserdController, "ensure_alive", _noop_browserd_alive)



@dataclass
class FakeBladeSandboxGrpcClient:
    """记录调用、按需返回预设的 exec/file 响应。"""

    ensure_running_calls: list[dict[str, Any]] = field(default_factory=list)
    exec_start_calls: list[tuple[str, list[str], bool, dict[str, str]]] = field(default_factory=list)
    exec_signal_calls: list[tuple[str, str]] = field(default_factory=list)
    exec_started: asyncio.Event = field(default_factory=asyncio.Event)
    run_command_calls: list[dict[str, Any]] = field(default_factory=list)
    reset_calls: list[dict[str, Any]] = field(default_factory=list)
    restart_calls: list[dict[str, Any]] = field(default_factory=list)
    upgrade_calls: list[dict[str, Any]] = field(default_factory=list)

    container_id: str = "c1"
    attach_chunks: list[SimpleNamespace] | None = None
    attach_delay: float = 0.0
    file_store: dict[str, bytes] | None = None
    list_entries: list[SimpleNamespace] | None = None
    reset_success: bool = True
    restart_success: bool = True
    upgrade_success: bool = True
    # 默认 daemon 不可用——跟没配 DaemonSocketHostDir 时的真实行为一致，让原有
    # 那批测 Start+Attach 兜底路径的用例不用改就继续覆盖那条路径。
    run_command_response: SimpleNamespace | None = None
    close_calls: int = 0
    session_pushes: list[tuple[str, str, bytes, str]] = field(default_factory=list)
    mkdir_calls: list[tuple[str, str]] = field(default_factory=list)

    def __post_init__(self) -> None:
        if self.file_store is None:
            self.file_store = {}
        if self.list_entries is None:
            self.list_entries = []

    async def ensure_running(self, **kwargs: Any) -> SimpleNamespace:
        self.ensure_running_calls.append(kwargs)
        return SimpleNamespace(container_id=self.container_id, browserd_host_port=0)


    async def file_mkdir(self, container_id: str, path: str) -> None:
        self.mkdir_calls.append((container_id, path))

    async def reconcile_session_skills(
        self, user_id: str, session_id: str, fingerprint: str
    ) -> SimpleNamespace:
        return SimpleNamespace(needs_push=True)

    async def push_session_skills(
        self, user_id: str, session_id: str, tar_data: bytes, fingerprint: str
    ) -> SimpleNamespace:
        self.session_pushes.append((user_id, session_id, tar_data, fingerprint))
        return SimpleNamespace(applied=True)

    async def exec_start(
        self, container_id: str, cmd: list[str], *, terminal: bool = False,
        env: Mapping[str, str] | None = None,
    ) -> str:
        self.exec_start_calls.append((container_id, cmd, terminal, dict(env or {})))
        self.exec_started.set()
        return "exec-1"

    async def exec_signal(self, exec_id: str, signal: str) -> None:
        self.exec_signal_calls.append((exec_id, signal))

    async def exec_attach(self, exec_id: str):
        chunks = self.attach_chunks or []
        for chunk in chunks:
            if self.attach_delay:
                await asyncio.sleep(self.attach_delay)
            yield chunk

    async def run_command(
        self,
        container_id: str,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: dict[str, str] | None = None,
    ) -> SimpleNamespace:
        self.run_command_calls.append(
            {"container_id": container_id, "command": command, "cwd": cwd, "timeout": timeout, "env": env}
        )
        if self.run_command_response is not None:
            return self.run_command_response
        return SimpleNamespace(daemon_available=False, output="", exit_code=0, timed_out=False)

    async def file_read(
        self, container_id: str, path: str, *, max_bytes: int | None = None
    ) -> bytes:
        data = self.file_store.get(path, b"")
        if max_bytes is not None and len(data) > max_bytes:
            raise ValueError("文件超过读取大小上限")
        return data

    async def file_write(self, container_id: str, path: str, data: bytes) -> int:
        self.file_store[path] = data
        return len(data)

    async def file_list(self, container_id: str, path: str) -> list[SimpleNamespace]:
        return self.list_entries

    async def reset(self, user_id: str, *, confirmed: bool, sandbox_type: str = "") -> SimpleNamespace:
        self.reset_calls.append({"user_id": user_id, "confirmed": confirmed})
        return SimpleNamespace(success=self.reset_success)

    async def restart(self, user_id: str, *, sandbox_type: str = "") -> SimpleNamespace:
        self.restart_calls.append({"user_id": user_id})
        return SimpleNamespace(success=self.restart_success)

    async def upgrade(self, user_id: str, target_image_tag: str, *, sandbox_type: str = "") -> SimpleNamespace:
        self.upgrade_calls.append({"user_id": user_id, "target_image_tag": target_image_tag})
        return SimpleNamespace(success=self.upgrade_success)

    async def close(self) -> None:
        self.close_calls += 1


def _chunk(*, stdout: bytes = b"", stderr: bytes = b"", closed: bool = False, exit_code: int = 0) -> SimpleNamespace:
    return SimpleNamespace(stdout=stdout, stderr=stderr, closed=closed, exit_code=exit_code)


def test_session_mcp_binary_uses_bss_container_home(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    state = tmp_path / "user-home" / ".blade" / "runtime" / "session-1"
    skill = state / "skills" / "demo" / "video"
    skill.mkdir(parents=True)
    provider = SandboxServiceProvider(
        FakeBladeSandboxGrpcClient(), user_id="demo", session_id="session-1"
    )
    runtime = LocalExecutionRuntime(
        workspace, provider=provider, runtime_state_root=state
    )

    _, container_path = runtime.container_skill_location(skill)
    assert container_path == "/root/.blade/runtime/session-1/skills/demo/video"
    assert str(state) not in container_path
    with pytest.raises(ValueError):
        provider.runtime_state_path(Path("../other-session/secret"))


@pytest.mark.asyncio
async def test_start_rechecks_running_container() -> None:
    client = FakeBladeSandboxGrpcClient()
    provider = SandboxServiceProvider(client, user_id="u1", image_tag="sandbox:test")

    await provider.start()
    await provider.start()  # 空闲回收可能已停容器，再次使用必须重新确保运行

    assert len(client.ensure_running_calls) == 2
    assert provider.id == "c1"


@pytest.mark.asyncio
async def test_recreated_container_replaces_cached_id() -> None:
    client = FakeBladeSandboxGrpcClient()
    provider = SandboxServiceProvider(client, user_id="u1")
    await provider.start()
    client.container_id = "c2"
    await provider.start()
    assert provider.id == "c2"
    assert client.ensure_running_calls[-1]["sandbox_type"] == "default"


@pytest.mark.asyncio
async def test_skill_sandbox_type_is_sent_to_bss_and_used_for_exec() -> None:
    class TypedClient(FakeBladeSandboxGrpcClient):
        async def ensure_running(self, **kwargs: Any) -> SimpleNamespace:
            self.ensure_running_calls.append(kwargs)
            return SimpleNamespace(container_id="c-" + kwargs["sandbox_type"], browserd_host_port=0)

    client = TypedClient(attach_chunks=[SimpleNamespace(stdout=b"", stderr=b"", closed=True, exit_code=0)])
    provider = SandboxServiceProvider(client, user_id="u1")
    await provider.execute_command("true", cwd="/root", timeout=5, sandbox_type="python")
    assert client.ensure_running_calls[-1]["sandbox_type"] == "python"
    assert client.exec_start_calls[-1][0] == "c-python"
    await provider.execute_command("true", cwd="/root", timeout=5, sandbox_type="default")
    assert client.exec_start_calls[-1][0] == "c-default"


@pytest.mark.asyncio
async def test_skill_dependency_install_uses_requested_sandbox_type() -> None:
    class TypedClient(FakeBladeSandboxGrpcClient):
        async def ensure_running(self, **kwargs: Any) -> SimpleNamespace:
            self.ensure_running_calls.append(kwargs)
            return SimpleNamespace(container_id="c-" + kwargs["sandbox_type"], browserd_host_port=0)

    client = TypedClient(attach_chunks=[SimpleNamespace(stdout=b"", stderr=b"", closed=True, exit_code=0)])
    provider = SandboxServiceProvider(client, user_id="u1")
    await provider.install_requirements(cache_key="skill-deps", sandbox_type="python", inline_packages=["example-package"])
    assert all(call[0] == "c-python" for call in client.exec_start_calls)
    assert all(call["sandbox_type"] == "python" for call in client.ensure_running_calls)


@pytest.mark.asyncio
async def test_background_provider_stages_wrapper_in_shared_session_home(tmp_path: Path) -> None:
    runtime = tmp_path / ".blade" / "runtime" / "s1"
    (runtime / "skills").mkdir(parents=True)
    client = FakeBladeSandboxGrpcClient(
        attach_chunks=[SimpleNamespace(stdout=b"", stderr=b"", closed=True, exit_code=0)]
    )
    provider = SandboxServiceProvider(
        client, user_id="u1", session_id="s1", session_skill_root=runtime / "skills"
    )
    await provider.start_background(
        "task-1", "printf ready", cwd="/root", run_nonce="nonce-1"
    )
    assert (runtime / "supervisor" / "bg_wrapper.sh").is_file()
    assert (runtime / "bg_logs" / "task-1" / "cmd.sh").is_file()
    assert client.exec_start_calls[-1][0] == "c1"


@pytest.mark.asyncio
async def test_background_provider_reports_missing_cwd_from_bss(tmp_path: Path) -> None:
    runtime = tmp_path / ".blade" / "runtime" / "s1"
    skills = runtime / "skills"
    skills.mkdir(parents=True)
    client = FakeBladeSandboxGrpcClient(
        run_command_response=SimpleNamespace(
            daemon_available=True,
            output="后台任务启动失败：工作目录不存在: /root/missing",
            exit_code=125,
            timed_out=False,
        )
    )
    provider = SandboxServiceProvider(
        client, user_id="u1", session_id="s1", session_skill_root=skills
    )

    with pytest.raises(RuntimeError, match="exit_code=125.*工作目录不存在"):
        await provider.start_background(
            "task-missing-cwd", "sleep 30", cwd="/root/missing", run_nonce="nonce"
        )

    command = client.run_command_calls[-1]["command"]
    assert "工作目录不存在" in command


@pytest.mark.asyncio
async def test_background_control_recovers_container_after_ba_restart() -> None:
    client = FakeBladeSandboxGrpcClient(
        run_command_response=SimpleNamespace(
            daemon_available=True, output="123\tbg_wrapper.sh task-1\n",
            exit_code=0, timed_out=False,
        )
    )
    provider = SandboxServiceProvider(client, user_id="u1")
    result = await provider.probe_background_identities({123: "bg_wrapper.sh"})
    assert result[123].name == "MATCH"
    assert client.run_command_calls[-1]["container_id"] == "blade-user-u1-default"

    assert await provider.signal_background_group(123, sig="TERM")
    assert client.run_command_calls[-1]["container_id"] == "blade-user-u1-default"
    assert client.ensure_running_calls == []


@pytest.mark.asyncio
async def test_project_paths_keep_their_runtime_identity(tmp_path: Path) -> None:
    client = FakeBladeSandboxGrpcClient()
    host_root = tmp_path / "projects" / "project-a"
    runtime_root = "/root/projects/project-a"
    provider = SandboxServiceProvider(
        client, user_id="u1", session_id="s1",
        workspace_root=host_root, workspace_path=runtime_root,
    )
    sandbox = Sandbox(provider, session_id="s1")

    assert sandbox.container_session_dir == runtime_root
    assert sandbox._provider_path(runtime_root) == runtime_root
    assert sandbox._provider_path(str(host_root / "index.html")) == f"{runtime_root}/index.html"
    assert sandbox._provider_path("index.html") == f"{runtime_root}/index.html"
    assert sandbox._mutation_result_path("index.html", f"{runtime_root}/index.html") == (
        f"{runtime_root}/index.html", False,
    )
    await provider.start()
    assert client.mkdir_calls == [("c1", runtime_root)]


@pytest.mark.asyncio
async def test_session_skills_are_pushed_and_changes_are_resynced(tmp_path: Path) -> None:
    skill = tmp_path / "pocketbase" / "SKILL.md"
    skill.parent.mkdir()
    skill.write_text("first")
    client = FakeBladeSandboxGrpcClient()
    provider = SandboxServiceProvider(
        client, user_id="u1", session_id="s1", session_skill_root=tmp_path
    )

    await provider.start()
    await provider.start()
    assert len(client.session_pushes) == 1
    with tarfile.open(fileobj=io.BytesIO(client.session_pushes[0][2])) as archive:
        assert archive.extractfile("pocketbase/SKILL.md").read() == b"first"

    skill.write_text("updated")
    await provider.start()
    assert len(client.session_pushes) == 2


@pytest.mark.asyncio
async def test_disconnect_closes_the_grpc_client() -> None:
    """真机测出来之前这里是 no-op 的 bug：_build_sandbox_service_provider 每次都
    新建一份专属 client，不是跨 provider 共享——no-op 会导致每个 session 的 warmup
    都泄漏一个再也用不到的 gRPC channel。"""
    client = FakeBladeSandboxGrpcClient()
    provider = SandboxServiceProvider(client, user_id="u1")

    await provider.disconnect()

    assert client.close_calls == 1


@pytest.mark.asyncio
@pytest.mark.process
async def test_bss_daemon_preserves_call_path_after_login_profile(tmp_path: Path) -> None:
    import os
    import subprocess

    bin_dir = tmp_path / "bin with space"
    bin_dir.mkdir()
    tool = bin_dir / "path-audit"
    tool.write_text("#!/bin/sh\nprintf PATH_RESTORED")
    tool.chmod(0o700)
    client = FakeBladeSandboxGrpcClient()

    async def command(_container, script, *, cwd, timeout, env):
        assert "private-value" not in script and str(bin_dir) not in script
        result = await asyncio.to_thread(
            subprocess.run, ["/bin/sh", "-c", "PATH=/usr/bin:/bin; " + script],
            cwd=tmp_path, env={**os.environ, **env}, capture_output=True, text=True, timeout=timeout,
        )
        return SimpleNamespace(daemon_available=True, output=result.stdout, exit_code=result.returncode, timed_out=False)

    client.run_command = command
    provider = SandboxServiceProvider(client, user_id="u1")
    env = {"PATH": f"{bin_dir}:/usr/bin:/bin", "PRIVATE_TOKEN": "private-value"}
    result = await provider._exec_on("container", 'test -z "${BLADE_INTERNAL_EXEC_PATH+x}" && path-audit', cwd="/tmp", timeout=5, env=env)
    assert result.exit_code == 0 and result.output == "PATH_RESTORED"
    assert len(env) == 2


@pytest.mark.asyncio
async def test_execute_command_wraps_cwd_and_env() -> None:
    client = FakeBladeSandboxGrpcClient(
        attach_chunks=[_chunk(stdout=b"hello\n", closed=True, exit_code=0)]
    )
    provider = SandboxServiceProvider(client, user_id="u1")

    result = await provider.execute_command(
        "echo hello", cwd="/root/workdir", timeout=5, env={"FOO": "bar baz"}
    )

    assert result.output == "hello\n"
    assert result.exit_code == 0
    assert not result.timed_out
    _, cmd, terminal, native_env = client.exec_start_calls[0]
    assert cmd[0] == "/bin/sh" and cmd[1] == "-c"
    script = cmd[2]
    assert "cd /root/workdir" in script
    assert "bar baz" not in script
    assert native_env == {"FOO": "bar baz"}
    assert not terminal


@pytest.mark.asyncio
async def test_execute_command_rejects_invalid_env_key() -> None:
    """非法环境变量名必须在发送到 BSS 前拒绝。"""
    client = FakeBladeSandboxGrpcClient()
    provider = SandboxServiceProvider(client, user_id="u1")

    with pytest.raises(ValueError):
        await provider.execute_command(
            "echo hello", cwd="/root", timeout=5, env={"FOO; rm -rf /": "x"}
        )
    assert client.exec_start_calls == []  # 校验应该在拼命令之前就拦下，不能已经派发了


@pytest.mark.asyncio
async def test_execute_command_collects_multiple_chunks() -> None:
    client = FakeBladeSandboxGrpcClient(
        attach_chunks=[
            _chunk(stdout=b"line1\n"),
            _chunk(stderr=b"warn\n"),
            _chunk(stdout=b"line2\n", closed=True, exit_code=3),
        ]
    )
    provider = SandboxServiceProvider(client, user_id="u1")

    result = await provider.execute_command("run", cwd="/root", timeout=5)

    assert result.output == "line1\nwarn\nline2\n"
    assert result.exit_code == 3


@pytest.mark.asyncio
async def test_execute_command_times_out_and_sends_sigkill() -> None:
    client = FakeBladeSandboxGrpcClient(
        attach_chunks=[_chunk(stdout=b"still running\n")],  # 永远不 closed
        attach_delay=10,  # 比超时长，确保触发超时分支
    )
    provider = SandboxServiceProvider(client, user_id="u1")

    result = await provider.execute_command("sleep 100", cwd="/root", timeout=0.05)

    assert result.timed_out is True
    assert client.exec_signal_calls == [("exec-1", "SIGKILL")]


@pytest.mark.asyncio
async def test_execute_command_sends_sigkill_when_task_is_cancelled() -> None:
    """真机排查发现的真实缺口：之前只在 TimeoutError 分支发 SIGKILL，外部任务
    取消（比如用户点了"停止"）不会走那个分支——asyncio.CancelledError 不是
    TimeoutError，命令会在容器里裸奔到底，跟"停止"的用户预期完全对不上。"""
    client = FakeBladeSandboxGrpcClient(
        attach_chunks=[_chunk(stdout=b"still running\n")],  # 永远不 closed
        attach_delay=10,  # 远大于测试会等待的时间，确保是外部取消而不是自然完成/超时
    )
    provider = SandboxServiceProvider(client, user_id="u1")

    task = asyncio.create_task(
        provider.execute_command("sleep 100", cwd="/root", timeout=60)
    )
    await asyncio.wait_for(client.exec_started.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert client.exec_signal_calls == [("exec-1", "SIGKILL")]


@pytest.mark.asyncio
async def test_execute_stream_sends_sigkill_when_task_is_cancelled() -> None:
    client = FakeBladeSandboxGrpcClient(
        attach_chunks=[_chunk(stdout=b"still running\n")],
        attach_delay=10,
    )
    provider = SandboxServiceProvider(client, user_id="u1")

    async def consume() -> None:
        async for _chunk_ in provider.execute_stream("sleep 100", cwd="/root", timeout=60):
            pass

    task = asyncio.create_task(consume())
    await asyncio.wait_for(client.exec_started.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert client.exec_signal_calls == [("exec-1", "SIGKILL")]


@pytest.mark.asyncio
async def test_execute_stream_yields_stdout_stderr_and_end() -> None:
    client = FakeBladeSandboxGrpcClient(
        attach_chunks=[
            _chunk(stdout=b"out\n"),
            _chunk(stderr=b"err\n"),
            _chunk(closed=True, exit_code=7),
        ]
    )
    provider = SandboxServiceProvider(client, user_id="u1")

    chunks = [c async for c in provider.execute_stream("run", cwd="/root", timeout=5)]

    kinds = [(c.kind, c.data, c.exit_code) for c in chunks]
    assert kinds == [
        ("stdout", "out\n", None),
        ("stderr", "err\n", None),
        ("end", "", 7),
    ]


@pytest.mark.asyncio
async def test_write_file_then_read_file_round_trips() -> None:
    client = FakeBladeSandboxGrpcClient()
    provider = SandboxServiceProvider(client, user_id="u1")

    await provider.write_file("/root/a.txt", "内容")
    content = await provider.read_file("/root/a.txt")

    assert content == "内容"


@pytest.mark.asyncio
async def test_read_file_bytes_preserves_binary_image_and_checks_limit() -> None:
    image = b"\x89PNG\r\n\x1a\n\x00\xff\x80"
    client = FakeBladeSandboxGrpcClient(file_store={"/root/image.png": image})
    provider = SandboxServiceProvider(client, user_id="u1")
    sandbox = Sandbox(provider)

    assert await sandbox.read_bytes("/root/image.png") == image
    with pytest.raises(ValueError, match="上限"):
        await sandbox.read_bytes("/root/image.png", max_bytes=len(image) - 1)


@pytest.mark.asyncio
async def test_list_directory_resolves_relative_path_against_root() -> None:
    client = FakeBladeSandboxGrpcClient(
        list_entries=[SimpleNamespace(name="a.txt", is_dir=False, size_bytes=10)]
    )
    provider = SandboxServiceProvider(client, user_id="u1")

    entries = await provider.list_directory("subdir")

    assert entries[0].name == "a.txt"
    assert entries[0].size == 10


@pytest.mark.asyncio
async def test_execute_command_uses_daemon_fast_path_when_available() -> None:
    """daemon 可用时应该走 run_command，完全不碰 Start+Attach——这是本次补的
    daemon 快路径（真机测出来 daemon.execute_command ~7ms vs docker exec ~50ms，
    约 7 倍差距，原来 SandboxServiceProvider 完全没用上这条路径）。
    """
    client = FakeBladeSandboxGrpcClient(
        run_command_response=SimpleNamespace(
            daemon_available=True, output="hello\n", exit_code=0, timed_out=False
        )
    )
    provider = SandboxServiceProvider(client, user_id="u1")

    result = await provider.execute_command(
        "echo hello", cwd="/root/workdir", timeout=5, env={"FOO": "bar"}
    )

    assert result.output == "hello\n"
    assert result.exit_code == 0
    assert not result.timed_out
    assert len(client.run_command_calls) == 1
    assert client.exec_start_calls == []  # 完全没走 Start+Attach 兜底
    call = client.run_command_calls[0]
    assert "mkdir -p" in call["command"] and "cd " in call["command"] and "echo hello" in call["command"]
    assert call["env"] == {"FOO": "bar"}


@pytest.mark.asyncio
async def test_execute_stream_uses_daemon_fast_path_when_available() -> None:
    client = FakeBladeSandboxGrpcClient(
        run_command_response=SimpleNamespace(
            daemon_available=True, output="hi\n", exit_code=0, timed_out=False
        )
    )
    provider = SandboxServiceProvider(client, user_id="u1")

    chunks = [
        chunk
        async for chunk in provider.execute_stream("printf hi", cwd="/root", timeout=5)
    ]

    assert [c.kind for c in chunks] == ["stdout", "end"]
    assert chunks[0].data == "hi\n"
    assert chunks[1].exit_code == 0
    assert client.exec_start_calls == []


@pytest.mark.asyncio
async def test_execute_command_falls_back_when_daemon_unavailable() -> None:
    """daemon_available=False 时要退化到 Start+Attach，不能把这个当错误处理。"""
    client = FakeBladeSandboxGrpcClient(
        attach_chunks=[_chunk(stdout=b"hello\n", closed=True, exit_code=0)],
    )
    provider = SandboxServiceProvider(client, user_id="u1")

    result = await provider.execute_command("echo hello", cwd="/root", timeout=5)

    assert result.output == "hello\n"
    assert result.exit_code == 0
    assert len(client.run_command_calls) == 1  # 先试过 daemon
    assert len(client.exec_start_calls) == 1  # 确认退化到了 Start+Attach


@pytest.mark.asyncio
async def test_reset_clears_cached_container_id_on_success() -> None:
    client = FakeBladeSandboxGrpcClient()
    provider = SandboxServiceProvider(client, user_id="u1")
    await provider.start()
    assert provider.id == "c1"

    ok = await provider.reset(confirmed=True)

    assert ok is True
    assert client.reset_calls == [{"user_id": "u1", "confirmed": True}]
    assert provider.id != "c1"  # 缓存的 container_id 被清空，下次会重新 ensure_running


@pytest.mark.asyncio
async def test_reset_keeps_cached_container_id_on_failure() -> None:
    client = FakeBladeSandboxGrpcClient(reset_success=False)
    provider = SandboxServiceProvider(client, user_id="u1")
    await provider.start()

    ok = await provider.reset(confirmed=True)

    assert ok is False
    assert provider.id == "c1"  # 失败不清空，不然下次会误以为要重建

@pytest.mark.asyncio
async def test_default_sandbox_registers_development_ports() -> None:
    client = FakeBladeSandboxGrpcClient()
    provider = SandboxServiceProvider(
        client,
        user_id="ba-local",
        sandbox_user_id="oauth-sub",
        port_bindings_resolver=lambda: [(21000, 21000), (21001, 21001)],
    )
    await provider._ensure_container()
    assert client.ensure_running_calls[-1]["user_id"] == "oauth-sub"
    assert client.ensure_running_calls[-1]["app_ports"] == [21000, 21001]


@pytest.mark.asyncio
async def test_global_asset_publication_does_not_ensure_container(tmp_path, monkeypatch) -> None:
    calls = []
    provider = SandboxServiceProvider(SimpleNamespace(), user_id="alice")
    monkeypatch.setattr(ssp_module, "builtin_skills_root", lambda: tmp_path)
    monkeypatch.setattr(ssp_module, "resolve_blade_cli_binary", lambda: tmp_path / "blade")

    async def publish_builtin(*args):
        calls.append("skills")

    async def publish_cli(*args):
        calls.append("cli")

    async def ensure(*args):
        pytest.fail("Publishing global assets started a container")

    monkeypatch.setattr(ssp_module, "push_builtin_skills_if_needed", publish_builtin)
    monkeypatch.setattr(ssp_module, "push_blade_cli_if_needed", publish_cli)
    monkeypatch.setattr(provider, "_ensure_container", ensure)
    await provider.publish_assets()
    assert calls == ["skills", "cli"]

@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["running", "created", "absent"], ids=["running", "stopped", "absent"])
async def test_browser_and_port_queries_use_read_only_lookup(monkeypatch, state) -> None:
    from blade_agent.host.sandbox._docker_browserd import BrowserdDormant

    lookups = []
    commands = []

    async def lookup(**kwargs):
        lookups.append(kwargs)
        if state == "absent":
            return None
        return SimpleNamespace(status=state, container_id="sandbox-1", browserd_host_port=9223)

    provider = SandboxServiceProvider(SimpleNamespace(lookup=lookup), user_id="alice")

    async def ensure(*args, **kwargs):
        pytest.fail("Browser/port query woke a sandbox")

    async def execute(container_id, command, **kwargs):
        commands.append((container_id, command))
        return SimpleNamespace(output="listeners", exit_code=0, timed_out=False)

    async def endpoint(container_id, port):
        return SimpleNamespace(container_id=container_id, host_port=port)

    monkeypatch.setattr(provider, "_ensure_container", ensure)
    monkeypatch.setattr(provider, "_exec_on", execute)
    monkeypatch.setattr(provider._browserd, "resolve_endpoint", endpoint)
    if state == "running":
        assert (await provider.resolve_browserd_endpoint()).host_port == 9223
        status, result = await provider.probe_existing_container("listeners", cwd=".")
        assert status == "running" and result.output == "listeners"
        assert commands == [("sandbox-1", "listeners")]
    else:
        with pytest.raises(BrowserdDormant):
            await provider.resolve_browserd_endpoint()
        assert await provider.probe_existing_container("listeners", cwd=".") == ("stopped", None)
        assert commands == []
    assert lookups == [{"user_id": "alice", "sandbox_type": "default"}] * 2
