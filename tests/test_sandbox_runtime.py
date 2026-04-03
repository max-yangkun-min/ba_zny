"""Sandbox runtime regression tests.

This file focuses on sandbox abstractions and mock-based runtime behavior:
- protocol/runtime_checkable compatibility
- Docker provider lifecycle and exec behavior with mocked Docker objects
- heartbeat, deps cache, orphan-reap branch logic
- interactive session bookkeeping and Engine integration

It intentionally does not cover:
- LocalSandboxProvider file/edit/grep behavior (see ``test_sandbox_local.py``)
- real Docker daemon scenarios (see ``test_sandbox_docker_integration.py``)
- langchain runner black-box behavior (see ``test_langchain_runner.py``)
- skill tool + sandbox metadata integration (see
  ``test_skill_tool_sandbox_integration.py``)
"""

from __future__ import annotations

import asyncio
import sys
import threading
import time
from pathlib import Path
from typing import Any, cast
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from blade_agent.core.sandbox import (
    DockerSandboxProvider,
    InteractiveSession,
    LocalSandboxProvider,
    Sandbox,
    SandboxCommError,
    SandboxConfig,
    SandboxCreateError,
    SandboxError,
    SandboxExecChunk,
)
from blade_agent.core.sandbox.docker_sandbox import (
    LABEL_LAST_ACTIVE,
    LABEL_SESSION,
    LABEL_TYPE,
    WORKSPACE_MOUNT_PATH,
    _read_last_active,
)
from blade_agent.core.sandbox.protocol import (
    DepsInstallProvider,
    EditResult,
    ExecuteResult,
    GrepMatch,
    InteractiveProvider,
    LsEntry,
    ReadResult,
    SandboxProvider,
    SandboxProviderFactory,
    StreamingProvider,
    WriteResult,
)


# ---------------------------------------------------------------------------
# Helpers — Docker provider
# ---------------------------------------------------------------------------


def _make_provider(tmp_path: Path, **kwargs: Any) -> DockerSandboxProvider:
    return DockerSandboxProvider(root=tmp_path, image_prefix="test-img", **kwargs)


def _mock_container(
    container_id: str = "ctr-001",
    status: str = "running",
) -> MagicMock:
    c = MagicMock()
    c.id = container_id
    c.short_id = container_id[:10]
    c.status = status
    c.client.api = MagicMock()
    c.put_archive = MagicMock()
    c.reload = MagicMock()
    c.remove = MagicMock()
    c.labels = {
        LABEL_SESSION: "test-session",
        LABEL_TYPE: "default",
        LABEL_LAST_ACTIVE: str(time.time()),
    }
    return c


def _mock_reap_container(
    *,
    container_id: str = "ctr-001",
    status: str = "running",
    session_id: str = "sess-1",
    sandbox_type: str = "default",
    label_last_active: float | None = None,
    heartbeat_value: float | None = None,
    heartbeat_error: Exception | None = None,
) -> MagicMock:
    """创建一个 mock 容器（用于 reap_orphans 测试，支持更多参数）。"""
    c = MagicMock()
    c.id = container_id
    c.short_id = container_id[:10]
    c.status = status
    c.labels = {
        LABEL_SESSION: session_id,
        LABEL_TYPE: sandbox_type,
    }
    if label_last_active is not None:
        c.labels[LABEL_LAST_ACTIVE] = str(label_last_active)

    def _exec_run(cmd, **kwargs):
        if heartbeat_error is not None:
            raise heartbeat_error
        if heartbeat_value is not None:
            return (0, str(heartbeat_value).encode())
        return (1, b"")  # 文件不存在

    c.exec_run = _exec_run
    c.remove = MagicMock()
    return c


def _patch_stream_ok(provider: DockerSandboxProvider, output: str = "hello\n") -> None:
    async def _fake(container, command, *, workdir, timeout, **kw):
        yield SandboxExecChunk(kind="stdout", data=output)
        yield SandboxExecChunk(kind="end", exit_code=0)

    provider._exec_stream_internal = _fake  # type: ignore[method-assign]


def _patch_stream_exit(
    provider: DockerSandboxProvider, exit_code: int, output: str = "",
) -> None:
    async def _fake(container, command, *, workdir, timeout, **kw):
        if output:
            yield SandboxExecChunk(kind="stdout", data=output)
        yield SandboxExecChunk(kind="end", exit_code=exit_code)

    provider._exec_stream_internal = _fake  # type: ignore[method-assign]


def _patch_stream_fail(provider: DockerSandboxProvider, exit_code: int = 1) -> None:
    async def _fake(container, command, *, workdir, timeout, **kw):
        yield SandboxExecChunk(kind="stderr", data="error\n")
        yield SandboxExecChunk(kind="end", exit_code=exit_code)

    provider._exec_stream_internal = _fake  # type: ignore[method-assign]


async def _sync_to_thread(fn, *args, **kwargs):
    """Mock _to_thread: 直接同步调用。"""
    return fn(*args, **kwargs)


# ---------------------------------------------------------------------------
# Helpers — Interactive session (FakeSocket)
# ---------------------------------------------------------------------------


class FakeSocket:
    """模拟长驻命令的 tty socket。"""

    def __init__(self) -> None:
        self._data_queue: list[bytes] = []
        self._notify = threading.Event()
        self._closed = False

    def push(self, data: bytes) -> None:
        self._data_queue.append(data)
        self._notify.set()

    def close_remote(self) -> None:
        self._closed = True
        self._notify.set()

    def recv(self, bufsize: int) -> bytes:
        while not self._data_queue and not self._closed:
            self._notify.wait(timeout=0.1)
        if self._data_queue:
            return self._data_queue.pop(0)
        return b""

    def sendall(self, data: bytes) -> None:
        pass

    def close(self) -> None:
        self._closed = True
        self._notify.set()


def _setup_interactive(
    provider: DockerSandboxProvider,
    container: MagicMock,
    fake_sock: FakeSocket,
) -> None:
    """给 provider 和 container 注入 mock，准备 exec_interactive 调用。"""
    provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
    container.client.api.exec_create = MagicMock(return_value={"Id": "exec-abc"})
    mock_wrapper = MagicMock()
    mock_wrapper._sock = fake_sock
    container.client.api.exec_start = MagicMock(return_value=mock_wrapper)
    container.client.api.exec_inspect = MagicMock(return_value={"ExitCode": 0})


async def _wait_for_reader(provider: DockerSandboxProvider, timeout: float = 5.0) -> None:
    """等待所有后台 task 完成。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if all(t.done() for t in provider._background_tasks):
            return
        await asyncio.sleep(0.05)


# ---------------------------------------------------------------------------
# Helpers — Engine fixture
# ---------------------------------------------------------------------------


@pytest.fixture
def engine_env(tmp_path: Path):
    """创建 Engine 所需的 workspace + skills 目录并 patch check_llm_startup。"""
    import blade_agent.core.engine as engine_module
    from blade_agent.core.config import EngineConfig
    from blade_agent.core.engine import Engine

    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    with patch.object(engine_module, "check_llm_startup", lambda p: None):
        yield workspace, skills, Engine, EngineConfig


# ===================================================================
# Protocol 定义和类型检查
# ===================================================================


class TestProtocolDefinitions:

    def test_local_provider_satisfies_runtime_checkable_protocol(self, tmp_path: Path) -> None:
        provider = LocalSandboxProvider(tmp_path)
        assert isinstance(provider, SandboxProvider)

    def test_class_missing_protocol_method_fails_runtime_checkable(self) -> None:
        class MissingStop:
            @property
            def id(self) -> str:
                return "missing-stop"

            @property
            def root(self) -> Path:
                return Path(".")

            async def execute_command(self, command: str, **kwargs) -> ExecuteResult:
                return ExecuteResult(output=command)

            async def read_file(self, path: str) -> str:
                return path

            async def write_file(self, path: str, content: str) -> None:
                return None

            async def list_directory(self, path: str = ".") -> list[LsEntry]:
                return [LsEntry(name=path, is_dir=True, size=0)]

            async def start(self) -> None:
                return None

        assert not isinstance(MissingStop(), SandboxProvider)

    def test_result_dataclasses_construct_and_expose_fields(self) -> None:
        execute = ExecuteResult(output="hello", exit_code=0, truncated=True, timed_out=False)
        read = ReadResult(content="a\nb\n", checksum="abc123", total_lines=2)
        write = WriteResult(chars_written=5, path="/tmp/file.txt")
        edit = EditResult(path="/tmp/file.txt")
        ls_entry = LsEntry(name="folder", is_dir=True, size=0)
        grep = GrepMatch(path="src/main.py", line_number=9, line="print('x')")

        assert execute.output == "hello"
        assert execute.exit_code == 0
        assert execute.truncated is True
        assert execute.timed_out is False
        assert read.content == "a\nb\n"
        assert read.checksum == "abc123"
        assert read.total_lines == 2
        assert write.chars_written == 5
        assert write.path == "/tmp/file.txt"
        assert edit.path == "/tmp/file.txt"
        assert ls_entry.name == "folder"
        assert ls_entry.is_dir is True
        assert ls_entry.size == 0
        assert grep.path == "src/main.py"
        assert grep.line_number == 9
        assert grep.line == "print('x')"

    def test_sandbox_provider_factory_type_compatibility(self, tmp_path: Path) -> None:
        def factory(root: Path) -> SandboxProvider:
            return LocalSandboxProvider(root)

        typed_factory = cast(SandboxProviderFactory, factory)
        provider = typed_factory(tmp_path / "session")

        assert isinstance(provider, SandboxProvider)
        assert provider.root == (tmp_path / "session").resolve()

    def test_docker_provider_satisfies_all_protocols(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        assert isinstance(provider, SandboxProvider)
        assert isinstance(provider, StreamingProvider)
        assert isinstance(provider, InteractiveProvider)
        assert isinstance(provider, DepsInstallProvider)

    def test_local_provider_does_not_satisfy_extended_protocols(self, tmp_path: Path) -> None:
        provider = LocalSandboxProvider(root=tmp_path)
        assert isinstance(provider, SandboxProvider)
        assert not isinstance(provider, StreamingProvider)
        assert not isinstance(provider, InteractiveProvider)
        assert not isinstance(provider, DepsInstallProvider)

    def test_sandbox_capability_checks(self, tmp_path: Path) -> None:
        docker_sandbox = Sandbox(_make_provider(tmp_path))
        assert docker_sandbox.supports_streaming() is True
        assert docker_sandbox.supports_interactive() is True
        assert docker_sandbox.supports_deps_install() is True

        local_sandbox = Sandbox(LocalSandboxProvider(root=tmp_path))
        assert local_sandbox.supports_streaming() is False
        assert local_sandbox.supports_interactive() is False
        assert local_sandbox.supports_deps_install() is False


# ===================================================================
# 错误类型导出和层次
# ===================================================================


class TestErrorTypes:

    def test_error_hierarchy(self) -> None:
        assert issubclass(SandboxCreateError, SandboxError)
        assert issubclass(SandboxCommError, SandboxError)
        assert issubclass(SandboxError, Exception)

    def test_sandbox_config_defaults(self) -> None:
        config = SandboxConfig()
        assert config.image_prefix == "blade-sandbox"
        assert config.session_cleanup_timeout_sec == 1800
        assert config.orphan_grace_period_sec == 300


# ===================================================================
# DockerSandboxProvider 文件 I/O 委托
# ===================================================================


class TestFileIODelegation:

    @pytest.mark.asyncio
    async def test_read_file_delegates(self, tmp_path: Path) -> None:
        (tmp_path / "readme.txt").write_text("hello", encoding="utf-8")
        provider = _make_provider(tmp_path)
        content = await provider.read_file("readme.txt")
        assert content == "hello"

    @pytest.mark.asyncio
    async def test_write_file_delegates(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        await provider.write_file("out.txt", "world")
        assert (tmp_path / "out.txt").read_text() == "world"

    @pytest.mark.asyncio
    async def test_list_directory_delegates(self, tmp_path: Path) -> None:
        (tmp_path / "a.py").write_text("", encoding="utf-8")
        (tmp_path / "subdir").mkdir()
        provider = _make_provider(tmp_path)
        entries = await provider.list_directory(".")
        names = {e.name for e in entries}
        assert "a.py" in names
        assert "subdir" in names


# ===================================================================
# start / stop / _ensure_container
# ===================================================================


class TestContainerLifecycle:

    @pytest.mark.asyncio
    async def test_no_container_on_start(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        await provider.start()
        assert provider._containers == {}

    @pytest.mark.asyncio
    async def test_lazy_create_on_execute(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("lazy-ctr")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
        _patch_stream_ok(provider)

        await provider.execute_command("echo hi", cwd=".", timeout=10)
        provider._ensure_container.assert_called_once_with("default")

    @pytest.mark.asyncio
    async def test_multi_type_containers(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        calls: list[str] = []

        async def _tracking_ensure(sandbox_type: str = "default"):
            calls.append(sandbox_type)
            return _mock_container(f"ctr-{sandbox_type}")

        provider._ensure_container = _tracking_ensure  # type: ignore[method-assign]
        _patch_stream_ok(provider)

        await provider.execute_command("echo a", cwd=".", timeout=10, sandbox_type="a")
        await provider.execute_command("echo b", cwd=".", timeout=10, sandbox_type="b")
        assert calls == ["a", "b"]

    @pytest.mark.asyncio
    async def test_stop_removes_all_containers(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        ctr_a = _mock_container("ctr-a")
        ctr_b = _mock_container("ctr-b")
        provider._containers = {"default": ctr_a, "gpu": ctr_b}

        await provider.stop()

        ctr_a.remove.assert_called_once_with(force=True)
        ctr_b.remove.assert_called_once_with(force=True)
        assert provider._containers == {}

    @pytest.mark.asyncio
    async def test_container_killed_externally_triggers_rebuild(self, tmp_path: Path) -> None:
        import docker.errors

        provider = _make_provider(tmp_path)
        old_container = _mock_container("old-ctr")
        new_container = _mock_container("new-ctr")
        old_container.reload.side_effect = docker.errors.NotFound("gone")
        provider._containers["default"] = old_container
        provider._container_ids["default"] = "old-ctr"
        provider._create_container = AsyncMock(return_value=new_container)  # type: ignore[method-assign]

        result = await provider._ensure_container("default")

        assert result.id == "new-ctr"
        assert provider._containers["default"].id == "new-ctr"
        assert provider._container_ids["default"] == "new-ctr"

    @pytest.mark.asyncio
    async def test_container_rebuild_clears_deps_cache(self, tmp_path: Path) -> None:
        import docker.errors

        provider = _make_provider(tmp_path)
        old_container = _mock_container("old-ctr")
        old_container.reload.side_effect = docker.errors.NotFound("gone")
        provider._containers["default"] = old_container
        provider._container_ids["default"] = "old-ctr"
        provider._deps_installed.add(("old-ctr", "default", "builtin:demo"))
        new_container = _mock_container("new-ctr")
        provider._create_container = AsyncMock(return_value=new_container)  # type: ignore[method-assign]

        await provider._ensure_container("default")
        assert ("old-ctr", "default", "builtin:demo") not in provider._deps_installed


# ===================================================================
# execute_command mock 测试
# ===================================================================


class TestExecuteCommand:

    @pytest.mark.asyncio
    async def test_execute_returns_output(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        provider._ensure_container = AsyncMock(return_value=_mock_container())  # type: ignore[method-assign]
        _patch_stream_ok(provider, output="hello world\n")

        result = await provider.execute_command("echo hello world", cwd=".", timeout=10)
        assert result.output == "hello world\n"
        assert result.exit_code == 0

    @pytest.mark.asyncio
    async def test_execute_nonzero_exit(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        provider._ensure_container = AsyncMock(return_value=_mock_container())  # type: ignore[method-assign]
        _patch_stream_exit(provider, exit_code=42, output="fail\n")

        result = await provider.execute_command("exit 42", cwd=".", timeout=10)
        assert result.exit_code == 42

    @pytest.mark.asyncio
    async def test_execute_truncates_large_output(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path, max_output_bytes=20)
        provider._ensure_container = AsyncMock(return_value=_mock_container())  # type: ignore[method-assign]
        _patch_stream_ok(provider, output="a" * 100)

        result = await provider.execute_command("echo lots", cwd=".", timeout=10)
        assert result.truncated is True
        assert result.output.endswith("... (truncated)")


# ===================================================================
# heartbeat 行为
# ===================================================================


class TestHeartbeat:

    @pytest.mark.asyncio
    async def test_heartbeat_updates_on_nonzero_exit(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container()
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]

        heartbeat_calls: list[Any] = []

        async def _tracking_persist(ctr: Any) -> None:
            heartbeat_calls.append(ctr)

        provider._persist_heartbeat = _tracking_persist  # type: ignore[method-assign]

        async def _stream_with_heartbeat(ctr, command, *, workdir, timeout, **kw):
            yield SandboxExecChunk(kind="stdout", data="err\n")
            await _tracking_persist(ctr)
            yield SandboxExecChunk(kind="end", exit_code=42)

        provider._exec_stream_internal = _stream_with_heartbeat  # type: ignore[method-assign]

        result = await provider.execute_command("exit 42", cwd=".", timeout=10)
        assert result.exit_code == 42
        assert len(heartbeat_calls) >= 1


# ===================================================================
# install_requirements 详细测试
# ===================================================================


class TestDepsInstall:

    @pytest.mark.asyncio
    async def test_inline_packages_install(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-001")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]

        calls: list[tuple[str, dict[str, Any]]] = []

        async def _capture(ctr, command, *, workdir, timeout, **kw):
            calls.append((command, kw))
            yield SandboxExecChunk(kind="stdout", data="ok\n")
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _capture  # type: ignore[method-assign]

        await provider.install_requirements(
            cache_key="builtin:my_skill", sandbox_type="default",
            inline_packages=["requests", "pandas"],
        )
        assert len(calls) == 2
        assert "requests" in calls[0][0]
        assert "pandas" in calls[1][0]
        for cmd, kw in calls:
            assert "pip install --no-cache-dir" in cmd
            assert kw["env"] == provider._CLEAN_INSTALL_ENV

    @pytest.mark.asyncio
    async def test_cache_key_skips_reinstall(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-001")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
        call_count = 0

        async def _counting(ctr, command, *, workdir, timeout, **kw):
            nonlocal call_count
            call_count += 1
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _counting  # type: ignore[method-assign]

        await provider.install_requirements(cache_key="builtin:my_skill", inline_packages=["requests"])
        assert call_count == 1
        await provider.install_requirements(cache_key="builtin:my_skill", inline_packages=["requests"])
        assert call_count == 1  # 缓存命中

    @pytest.mark.asyncio
    async def test_different_cache_keys_no_sharing(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-001")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
        call_count = 0

        async def _counting(ctr, command, *, workdir, timeout, **kw):
            nonlocal call_count
            call_count += 1
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _counting  # type: ignore[method-assign]

        await provider.install_requirements(cache_key="builtin:my_skill", inline_packages=["requests"])
        await provider.install_requirements(cache_key="session:my_skill", inline_packages=["requests"])
        assert call_count == 2

    @pytest.mark.asyncio
    async def test_container_rebuild_clears_deps_cache(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        ctr_v1 = _mock_container("ctr-v1")
        provider._ensure_container = AsyncMock(return_value=ctr_v1)  # type: ignore[method-assign]
        _patch_stream_ok(provider)

        await provider.install_requirements(cache_key="builtin:my_skill", inline_packages=["requests"])
        assert ("ctr-v1", "default", "builtin:my_skill") in provider._deps_installed

        ctr_v2 = _mock_container("ctr-v2")
        provider._ensure_container = AsyncMock(return_value=ctr_v2)  # type: ignore[method-assign]
        call_count = 0

        async def _counting(ctr, command, *, workdir, timeout, **kw):
            nonlocal call_count
            call_count += 1
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _counting  # type: ignore[method-assign]
        provider._deps_installed = {
            (cid, t, d) for cid, t, d in provider._deps_installed if cid == "ctr-v2"
        }

        await provider.install_requirements(cache_key="builtin:my_skill", inline_packages=["requests"])
        assert call_count == 1
        assert ("ctr-v2", "default", "builtin:my_skill") in provider._deps_installed

    @pytest.mark.asyncio
    async def test_deps_installed_tuple_structure(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-xyz")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
        _patch_stream_ok(provider)

        await provider.install_requirements(
            cache_key="builtin:my_skill", sandbox_type="python-data",
            inline_packages=["numpy"],
        )
        assert len(provider._deps_installed) == 1
        entry = next(iter(provider._deps_installed))
        assert entry == ("ctr-xyz", "python-data", "builtin:my_skill")

    @pytest.mark.asyncio
    async def test_requirements_path_install(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-001")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
        calls: list[str] = []

        async def _capture(ctr, command, *, workdir, timeout, **kw):
            calls.append(command)
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _capture  # type: ignore[method-assign]

        await provider.install_requirements(
            cache_key="test", requirements_path="/workspace/requirements.txt",
        )
        assert len(calls) == 1
        assert "-r" in calls[0]
        assert "/workspace/requirements.txt" in calls[0]

    @pytest.mark.asyncio
    async def test_pyproject_path_copies_to_tmp(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-001")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
        calls: list[str] = []

        async def _capture(ctr, command, *, workdir, timeout, **kw):
            calls.append(command)
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _capture  # type: ignore[method-assign]

        await provider.install_requirements(
            cache_key="test",
            pyproject_path="/opt/blade/skills/my_skill/pyproject.toml",
        )
        assert len(calls) == 2
        assert calls[0].startswith("cp -r")
        assert "/opt/blade/skills/my_skill" in calls[0]
        assert "/tmp/_blade_deps_" in calls[0]
        assert "pip install --no-cache-dir" in calls[1]
        assert "/tmp/_blade_deps_" in calls[1]

    @pytest.mark.asyncio
    async def test_pip_install_failure_raises(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-001")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
        _patch_stream_fail(provider, exit_code=1)

        with pytest.raises(SandboxError, match="pip install.*失败"):
            await provider.install_requirements(
                cache_key="test", inline_packages=["nonexistent-package-xyz"],
            )
        assert len(provider._deps_installed) == 0

    @pytest.mark.asyncio
    async def test_proxy_env_unset_in_pip_commands(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-001")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
        calls: list[tuple[str, dict[str, Any]]] = []

        async def _capture(ctr, command, *, workdir, timeout, **kw):
            calls.append((command, kw))
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _capture  # type: ignore[method-assign]

        await provider.install_requirements(cache_key="test", inline_packages=["requests"])
        cmd, kw = calls[0]
        assert "pip install --no-cache-dir requests" in cmd
        assert kw["env"] == provider._CLEAN_INSTALL_ENV

    @pytest.mark.asyncio
    async def test_mixed_sources_install_order(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-001")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
        commands: list[str] = []

        async def _capture(ctr, command, *, workdir, timeout, **kw):
            commands.append(command)
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _capture  # type: ignore[method-assign]

        await provider.install_requirements(
            cache_key="test",
            requirements_path="/workspace/requirements.txt",
            pyproject_path="/workspace/sub/pyproject.toml",
            inline_packages=["extra-pkg"],
        )
        # requirements → 1, pyproject → cp + pip = 2, inline → 1
        assert len(commands) == 4
        assert "-r" in commands[0]
        assert "cp -r" in commands[1]
        assert "pip install" in commands[2]
        assert "extra-pkg" in commands[3]

    @pytest.mark.asyncio
    async def test_different_sandbox_types_independent_cache(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-001")
        provider._ensure_container = AsyncMock(return_value=container)  # type: ignore[method-assign]
        call_count = 0

        async def _counting(ctr, command, *, workdir, timeout, **kw):
            nonlocal call_count
            call_count += 1
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _counting  # type: ignore[method-assign]

        await provider.install_requirements(
            cache_key="builtin:my_skill", sandbox_type="default", inline_packages=["requests"],
        )
        await provider.install_requirements(
            cache_key="builtin:my_skill", sandbox_type="python-data", inline_packages=["requests"],
        )
        assert call_count == 2


# ===================================================================
# deps cache_key 隔离
# ===================================================================


class TestDepsCacheKeyIsolation:

    @pytest.mark.asyncio
    async def test_same_dir_different_cache_key_not_shared(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        ctr = _mock_container("ctr-iso")
        provider._ensure_container = AsyncMock(return_value=ctr)  # type: ignore[method-assign]
        install_calls: list[str] = []

        async def _tracking(container, command, *, workdir, timeout, **kw):
            install_calls.append(command)
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _tracking  # type: ignore[method-assign]

        await provider.install_requirements(cache_key="builtin:demo", inline_packages=["requests"])
        assert ("ctr-iso", "default", "builtin:demo") in provider._deps_installed
        await provider.install_requirements(cache_key="session:demo", inline_packages=["requests"])
        assert ("ctr-iso", "default", "session:demo") in provider._deps_installed
        assert len(install_calls) == 2

    @pytest.mark.asyncio
    async def test_different_sandbox_type_not_shared(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        ensure_calls: list[str] = []

        async def _tracking_ensure(sandbox_type: str = "default"):
            ensure_calls.append(sandbox_type)
            return _mock_container(f"ctr-{sandbox_type}")

        provider._ensure_container = _tracking_ensure  # type: ignore[method-assign]

        async def _noop(container, command, *, workdir, timeout, **kw):
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _noop  # type: ignore[method-assign]

        await provider.install_requirements(
            cache_key="builtin:demo", sandbox_type="python-data", inline_packages=["pandas"],
        )
        assert ensure_calls == ["python-data"]
        assert ("ctr-python-data", "python-data", "builtin:demo") in provider._deps_installed
        assert ("ctr-default", "default", "builtin:demo") not in provider._deps_installed

    @pytest.mark.asyncio
    async def test_same_name_skill_different_source_independent_deps(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        ctr = _mock_container("ctr-skill-iso")
        provider._ensure_container = AsyncMock(return_value=ctr)  # type: ignore[method-assign]
        install_cmds: list[str] = []

        async def _tracking(container, command, *, workdir, timeout, **kw):
            install_cmds.append(command)
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _tracking  # type: ignore[method-assign]

        await provider.install_requirements(
            cache_key="builtin:demo", sandbox_type="python-data", inline_packages=["numpy"],
        )
        await provider.install_requirements(
            cache_key="session:demo", sandbox_type="python-data", inline_packages=["pandas"],
        )
        assert len(install_cmds) == 2

        # 再次安装 builtin:demo → 缓存命中
        install_cmds.clear()
        await provider.install_requirements(
            cache_key="builtin:demo", sandbox_type="python-data", inline_packages=["numpy"],
        )
        assert len(install_cmds) == 0


# ===================================================================
# 流式 delta 事件
# ===================================================================


class TestStreamingDeltaEvents:

    @pytest.mark.asyncio
    async def test_sandbox_execute_emits_delta_with_route_keys(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        provider._ensure_container = AsyncMock(return_value=_mock_container())  # type: ignore[method-assign]
        _patch_stream_ok(provider, output="out\n")
        collected: list[dict[str, Any]] = []

        class FakeHandler:
            def on_event(self, event: Any) -> None:
                collected.append({"type": event.type, **event.payload})

        sandbox = Sandbox(provider, event_handler=FakeHandler(), session_id="test-sid")
        await sandbox.execute(
            "echo out", cwd=".", timeout=10,
            event_metadata={"tool_call_id": "tc-123", "loop_name": "root"},
        )

        delta_events = [e for e in collected if e["type"] == "sandbox:exec:delta"]
        assert len(delta_events) >= 1
        for ev in delta_events:
            assert ev["tool_call_id"] == "tc-123"
            assert ev["loop_name"] == "root"

    @pytest.mark.asyncio
    async def test_final_result_contains_full_output(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        provider._ensure_container = AsyncMock(return_value=_mock_container())  # type: ignore[method-assign]

        async def _multi_chunk(container, command, *, workdir, timeout, **kw):
            yield SandboxExecChunk(kind="stdout", data="line1\n")
            yield SandboxExecChunk(kind="stdout", data="line2\n")
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider._exec_stream_internal = _multi_chunk  # type: ignore[method-assign]
        delta_data: list[str] = []

        class FakeHandler:
            def on_event(self, event: Any) -> None:
                if event.type == "sandbox:exec:delta":
                    delta_data.append(event.payload.get("data", ""))

        sandbox = Sandbox(provider, event_handler=FakeHandler(), session_id="s")
        result = await sandbox.execute(
            "echo", cwd=".", timeout=10,
            event_metadata={"tool_call_id": "t", "loop_name": "r"},
        )
        assert "".join(delta_data) == result.output

    @pytest.mark.asyncio
    async def test_multi_tool_block_routing_isolation(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        provider._ensure_container = AsyncMock(return_value=_mock_container())  # type: ignore[method-assign]
        _patch_stream_ok(provider, output="data\n")
        collected: list[dict[str, Any]] = []

        class FakeHandler:
            def on_event(self, event: Any) -> None:
                if event.type == "sandbox:exec:delta":
                    collected.append(event.payload)

        sandbox = Sandbox(provider, event_handler=FakeHandler(), session_id="s")
        await sandbox.execute("echo a", cwd=".", timeout=10, event_metadata={"tool_call_id": "tc-A", "loop_name": "root"})
        await sandbox.execute("echo b", cwd=".", timeout=10, event_metadata={"tool_call_id": "tc-B", "loop_name": "root"})

        ids_a = {e["tool_call_id"] for e in collected if e.get("tool_call_id") == "tc-A"}
        ids_b = {e["tool_call_id"] for e in collected if e.get("tool_call_id") == "tc-B"}
        assert ids_a == {"tc-A"}
        assert ids_b == {"tc-B"}


# ===================================================================
# LocalSandboxProvider 行为
# ===================================================================


class TestLocalSandboxProvider:

    @pytest.mark.asyncio
    async def test_sandbox_type_ignored(self, tmp_path: Path) -> None:
        provider = LocalSandboxProvider(root=tmp_path)
        result = await provider.execute_command("echo ok", cwd=".", timeout=5, sandbox_type="gpu")
        assert result.exit_code == 0
        assert "ok" in result.output

    @pytest.mark.asyncio
    async def test_execute_stream_fallback(self, tmp_path: Path) -> None:
        sandbox = Sandbox(LocalSandboxProvider(root=tmp_path))
        chunks: list[SandboxExecChunk] = []

        async for chunk in sandbox.execute_stream("echo fallback", cwd=".", timeout=5):
            chunks.append(chunk)

        assert len(chunks) == 2
        assert chunks[0].kind == "stdout"
        assert "fallback" in chunks[0].data
        assert chunks[1].kind == "end"
        assert chunks[1].exit_code == 0

    @pytest.mark.asyncio
    async def test_exec_interactive_raises(self, tmp_path: Path) -> None:
        sandbox = Sandbox(LocalSandboxProvider(root=tmp_path))
        with pytest.raises(NotImplementedError):
            await sandbox.exec_interactive("cat")

    @pytest.mark.asyncio
    async def test_install_requirements_raises(self, tmp_path: Path) -> None:
        sandbox = Sandbox(LocalSandboxProvider(root=tmp_path))
        with pytest.raises(NotImplementedError):
            await sandbox.install_requirements(cache_key="test", inline_packages=["x"])


# ===================================================================
# Interactive session (mock Docker)
# ===================================================================


class TestInteractiveSession:

    @pytest.mark.asyncio
    async def test_idle_heartbeat_called_while_command_alive(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-interactive")
        fake_sock = FakeSocket()
        _setup_interactive(provider, container, fake_sock)

        persist_timestamps: list[float] = []

        async def _tracking_persist(ctr: Any) -> None:
            persist_timestamps.append(time.monotonic())

        provider._persist_heartbeat = _tracking_persist  # type: ignore[method-assign]

        await provider.exec_interactive("cat", timeout=30)
        await asyncio.sleep(0.2)
        assert len(persist_timestamps) >= 1
        heartbeat_running = any(not t.done() for t in provider._background_tasks)
        assert heartbeat_running

        fake_sock.close_remote()
        await _wait_for_reader(provider)

    @pytest.mark.asyncio
    async def test_heartbeat_stops_after_session_ends(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-interactive")
        fake_sock = FakeSocket()
        _setup_interactive(provider, container, fake_sock)

        persist_calls: list[float] = []

        async def _tracking_persist(ctr: Any) -> None:
            persist_calls.append(time.monotonic())

        provider._persist_heartbeat = _tracking_persist  # type: ignore[method-assign]

        await provider.exec_interactive("cat", timeout=30)
        await asyncio.sleep(0.2)
        count_before_close = len(persist_calls)
        assert count_before_close >= 1

        fake_sock.close_remote()
        await _wait_for_reader(provider)
        await asyncio.sleep(0.3)

        count_after_close = len(persist_calls)
        assert count_after_close - count_before_close <= 1
        assert all(t.done() for t in provider._background_tasks)

    @pytest.mark.asyncio
    async def test_heartbeat_multiple_rounds(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-interactive")
        fake_sock = FakeSocket()
        _setup_interactive(provider, container, fake_sock)

        persist_calls: list[float] = []

        async def _fast_persist(ctr: Any) -> None:
            persist_calls.append(time.monotonic())

        provider._persist_heartbeat = _fast_persist  # type: ignore[method-assign]

        session = await provider.exec_interactive("cat", timeout=30)
        heartbeat_tasks = [t for t in provider._background_tasks if t is not session._reader_task]
        assert len(heartbeat_tasks) == 1
        hb_task = heartbeat_tasks[0]

        await asyncio.sleep(0.2)
        assert not hb_task.done()
        assert len(persist_calls) >= 1

        fake_sock.close_remote()
        await _wait_for_reader(provider)
        await asyncio.sleep(0.3)
        assert hb_task.done()

    @pytest.mark.asyncio
    async def test_cwd_maps_to_container_path(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-interactive")
        fake_sock = FakeSocket()
        _setup_interactive(provider, container, fake_sock)
        provider._persist_heartbeat = AsyncMock()  # type: ignore[method-assign]

        await provider.exec_interactive("bash", cwd="subdir")
        _, kwargs = container.client.api.exec_create.call_args
        assert kwargs["workdir"] == f"{WORKSPACE_MOUNT_PATH}/subdir"

        fake_sock.close_remote()
        await _wait_for_reader(provider)

    @pytest.mark.asyncio
    async def test_cwd_dot_maps_to_workspace(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-interactive")
        fake_sock = FakeSocket()
        _setup_interactive(provider, container, fake_sock)
        provider._persist_heartbeat = AsyncMock()  # type: ignore[method-assign]

        await provider.exec_interactive("bash", cwd=".")
        _, kwargs = container.client.api.exec_create.call_args
        assert kwargs["workdir"] == WORKSPACE_MOUNT_PATH

        fake_sock.close_remote()
        await _wait_for_reader(provider)

    @pytest.mark.asyncio
    async def test_cwd_none_maps_to_workspace(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-interactive")
        fake_sock = FakeSocket()
        _setup_interactive(provider, container, fake_sock)
        provider._persist_heartbeat = AsyncMock()  # type: ignore[method-assign]

        await provider.exec_interactive("bash")
        _, kwargs = container.client.api.exec_create.call_args
        assert kwargs["workdir"] == WORKSPACE_MOUNT_PATH

        fake_sock.close_remote()
        await _wait_for_reader(provider)

    @pytest.mark.asyncio
    async def test_send_stdin_and_receive(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-interactive")
        fake_sock = FakeSocket()
        _setup_interactive(provider, container, fake_sock)
        provider._persist_heartbeat = AsyncMock()  # type: ignore[method-assign]

        session = await provider.exec_interactive("cat", timeout=5)
        fake_sock.push(b"hello world\n")

        chunk = await asyncio.wait_for(session.__anext__(), timeout=2)
        assert chunk.kind == "stdout"
        assert "hello world" in chunk.data

        fake_sock.close_remote()
        end_seen = False
        for _ in range(20):
            try:
                chunk = await asyncio.wait_for(session.__anext__(), timeout=1)
                if chunk.kind == "end":
                    end_seen = True
                    break
            except StopAsyncIteration:
                break
        assert end_seen
        await _wait_for_reader(provider)

    @pytest.mark.asyncio
    async def test_uses_default_container(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-interactive")
        fake_sock = FakeSocket()
        _setup_interactive(provider, container, fake_sock)
        provider._persist_heartbeat = AsyncMock()  # type: ignore[method-assign]

        await provider.exec_interactive("cat")
        provider._ensure_container.assert_called_once_with("default")

        fake_sock.close_remote()
        await _wait_for_reader(provider)

    @pytest.mark.asyncio
    async def test_background_tasks_tracked(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        container = _mock_container("ctr-interactive")
        fake_sock = FakeSocket()
        _setup_interactive(provider, container, fake_sock)
        provider._persist_heartbeat = AsyncMock()  # type: ignore[method-assign]

        await provider.exec_interactive("cat", timeout=5)
        assert len(provider._background_tasks) >= 2

        fake_sock.close_remote()
        await _wait_for_reader(provider)
        await asyncio.sleep(0.1)
        active = [t for t in provider._background_tasks if not t.done()]
        assert len(active) == 0


# ===================================================================
# reap_orphans — _read_last_active 单元测试
# ===================================================================


class TestReadLastActive:

    @pytest.mark.asyncio
    async def test_from_heartbeat(self) -> None:
        now = time.time()
        ctr = _mock_reap_container(
            status="running", label_last_active=now - 7200, heartbeat_value=now - 60,
        )
        result = await _read_last_active(ctr, grace_period_sec=300)
        assert result is not None
        assert abs(result - (now - 60)) < 1

    @pytest.mark.asyncio
    async def test_no_heartbeat_in_grace(self) -> None:
        now = time.time()
        ctr = _mock_reap_container(status="running", label_last_active=now - 120)
        result = await _read_last_active(ctr, grace_period_sec=300)
        assert result is not None
        assert abs(result - now) < 2

    @pytest.mark.asyncio
    async def test_no_heartbeat_past_grace(self) -> None:
        now = time.time()
        label_ts = now - 600
        ctr = _mock_reap_container(status="running", label_last_active=label_ts)
        result = await _read_last_active(ctr, grace_period_sec=300)
        assert result is not None
        assert abs(result - label_ts) < 1

    @pytest.mark.asyncio
    async def test_transient_error(self) -> None:
        import docker.errors
        now = time.time()
        ctr = _mock_reap_container(
            status="running", label_last_active=now - 7200,
            heartbeat_error=docker.errors.APIError("daemon busy"),
        )
        result = await _read_last_active(ctr, grace_period_sec=300)
        assert result is None

    @pytest.mark.asyncio
    async def test_exited_container(self) -> None:
        now = time.time()
        label_ts = now - 7200
        ctr = _mock_reap_container(status="exited", label_last_active=label_ts)
        result = await _read_last_active(ctr, grace_period_sec=300)
        assert result is not None
        assert abs(result - label_ts) < 1

    @pytest.mark.asyncio
    async def test_no_label(self) -> None:
        ctr = _mock_reap_container(status="exited", label_last_active=None)
        result = await _read_last_active(ctr, grace_period_sec=300)
        assert result == 0.0


# ===================================================================
# reap_orphans 集成测试
# ===================================================================


class TestReapOrphans:

    @pytest.mark.asyncio
    async def test_expired_container(self) -> None:
        now = time.time()
        ctr = _mock_reap_container(label_last_active=now - 7200, status="exited")
        mock_client = MagicMock()
        mock_client.containers.list.return_value = [ctr]

        with patch("docker.from_env", return_value=mock_client):
            await DockerSandboxProvider.reap_orphans(timeout_sec=1800)
        ctr.remove.assert_called_once_with(force=True)

    @pytest.mark.asyncio
    async def test_keeps_recent_container(self) -> None:
        now = time.time()
        ctr = _mock_reap_container(label_last_active=now - 300, status="exited")
        mock_client = MagicMock()
        mock_client.containers.list.return_value = [ctr]

        with patch("docker.from_env", return_value=mock_client):
            await DockerSandboxProvider.reap_orphans(timeout_sec=1800)
        ctr.remove.assert_not_called()

    @pytest.mark.asyncio
    async def test_running_in_grace_period(self) -> None:
        now = time.time()
        ctr = _mock_reap_container(label_last_active=now - 120, status="running")
        mock_client = MagicMock()
        mock_client.containers.list.return_value = [ctr]

        with patch("docker.from_env", return_value=mock_client):
            await DockerSandboxProvider.reap_orphans(grace_period_sec=300, timeout_sec=1800)
        ctr.remove.assert_not_called()

    @pytest.mark.asyncio
    async def test_running_past_grace_no_heartbeat_expired(self) -> None:
        now = time.time()
        ctr = _mock_reap_container(label_last_active=now - 2100, status="running")
        mock_client = MagicMock()
        mock_client.containers.list.return_value = [ctr]

        with patch("docker.from_env", return_value=mock_client):
            await DockerSandboxProvider.reap_orphans(grace_period_sec=300, timeout_sec=1800)
        ctr.remove.assert_called_once_with(force=True)

    @pytest.mark.asyncio
    async def test_transient_error_skips(self) -> None:
        import docker.errors
        now = time.time()
        ctr = _mock_reap_container(
            label_last_active=now - 7200, status="running",
            heartbeat_error=docker.errors.APIError("daemon busy"),
        )
        mock_client = MagicMock()
        mock_client.containers.list.return_value = [ctr]

        with patch("docker.from_env", return_value=mock_client):
            await DockerSandboxProvider.reap_orphans(timeout_sec=1800)
        ctr.remove.assert_not_called()

    @pytest.mark.asyncio
    async def test_with_recent_heartbeat(self) -> None:
        now = time.time()
        ctr = _mock_reap_container(
            label_last_active=now - 7200, status="running", heartbeat_value=now - 60,
        )
        mock_client = MagicMock()
        mock_client.containers.list.return_value = [ctr]

        with patch("docker.from_env", return_value=mock_client):
            await DockerSandboxProvider.reap_orphans(timeout_sec=1800)
        ctr.remove.assert_not_called()

    @pytest.mark.asyncio
    async def test_with_old_heartbeat(self) -> None:
        now = time.time()
        ctr = _mock_reap_container(
            label_last_active=now - 7200, status="running", heartbeat_value=now - 3600,
        )
        mock_client = MagicMock()
        mock_client.containers.list.return_value = [ctr]

        with patch("docker.from_env", return_value=mock_client):
            await DockerSandboxProvider.reap_orphans(timeout_sec=1800)
        ctr.remove.assert_called_once_with(force=True)

    @pytest.mark.asyncio
    async def test_multiple_containers(self) -> None:
        now = time.time()
        expired = _mock_reap_container(
            container_id="expired", label_last_active=now - 7200, status="exited",
        )
        recent = _mock_reap_container(
            container_id="recent", label_last_active=now - 300, status="running",
            heartbeat_value=now - 60,
        )
        mock_client = MagicMock()
        mock_client.containers.list.return_value = [expired, recent]

        with patch("docker.from_env", return_value=mock_client):
            await DockerSandboxProvider.reap_orphans(timeout_sec=1800)
        expired.remove.assert_called_once_with(force=True)
        recent.remove.assert_not_called()

    @pytest.mark.asyncio
    async def test_docker_unavailable(self) -> None:
        with patch("docker.from_env", side_effect=Exception("daemon not running")):
            await DockerSandboxProvider.reap_orphans(timeout_sec=1800)

    @pytest.mark.asyncio
    async def test_full_flow_with_transient(self) -> None:
        import docker
        import docker.errors

        now = time.time()
        expired = _mock_container("expired-ctr", status="running")
        expired.exec_run = MagicMock(return_value=(0, str(now - 7200).encode()))
        active = _mock_container("active-ctr", status="running")
        active.exec_run = MagicMock(return_value=(0, str(now - 10).encode()))
        transient = _mock_container("transient-ctr", status="running")
        transient.exec_run = MagicMock(side_effect=docker.errors.APIError("oops"))

        mock_client = MagicMock()
        mock_client.containers.list.return_value = [expired, active, transient]

        with patch.object(docker, "from_env", return_value=mock_client), \
             patch("blade_agent.core.sandbox.docker_sandbox._to_thread", new=_sync_to_thread):
            await DockerSandboxProvider.reap_orphans(timeout_sec=1800, grace_period_sec=300)

        expired.remove.assert_called_once_with(force=True)
        active.remove.assert_not_called()
        transient.remove.assert_not_called()


# ===================================================================
# Engine 集成
# ===================================================================


class TestEngineIntegration:

    @pytest.mark.asyncio
    async def test_uses_local_provider_when_sandbox_disabled(self, engine_env) -> None:
        workspace, skills, Engine, EngineConfig = engine_env
        engine = Engine(skills, workspace, EngineConfig(model="test", sandbox_enabled=False))
        session_id = engine.create_session()

        sandbox = await engine._get_or_create_sandbox(session_id)
        assert isinstance(sandbox.provider, LocalSandboxProvider)

    @pytest.mark.asyncio
    async def test_uses_docker_provider_when_enabled(self, engine_env) -> None:
        workspace, skills, Engine, EngineConfig = engine_env
        engine = Engine(skills, workspace, EngineConfig(model="test", sandbox_enabled=True))
        session_id = engine.create_session()

        sandbox = await engine._get_or_create_sandbox(session_id)
        assert isinstance(sandbox.provider, DockerSandboxProvider)

    @pytest.mark.asyncio
    async def test_set_event_handler_does_not_update_existing_sandbox(self, engine_env) -> None:
        """set_event_handler 不应传播到已有 sandbox，避免跨 session 事件串房。"""
        workspace, skills, Engine, EngineConfig = engine_env
        engine = Engine(skills, workspace, EngineConfig(model="test", sandbox_enabled=True))
        session_id = engine.create_session()
        sandbox = await engine._get_or_create_sandbox(session_id)
        original_handler = sandbox._event_handler

        class Handler:
            def on_event(self, event) -> None:
                pass

        handler = Handler()
        engine.set_event_handler(handler)

        # sandbox 保持创建时的 handler，不被全局 set_event_handler 覆盖
        assert sandbox._event_handler is original_handler
        assert engine._event_handler is handler

    @pytest.mark.asyncio
    async def test_send_interactive_stdin_returns_false_without_session(self, engine_env) -> None:
        workspace, skills, Engine, EngineConfig = engine_env
        engine = Engine(skills, workspace, EngineConfig(model="test", sandbox_enabled=False))
        assert await engine.send_interactive_stdin("missing", "hi") is False

    @pytest.mark.asyncio
    async def test_send_interactive_stdin_delegates_to_registered_session(self, engine_env) -> None:
        workspace, skills, Engine, EngineConfig = engine_env
        engine = Engine(skills, workspace, EngineConfig(model="test", sandbox_enabled=False))

        received: list[str] = []

        class FakeInteractiveSession(InteractiveSession):
            async def send_stdin(self, data: str) -> None:
                received.append(data)

        session = FakeInteractiveSession()
        await engine._register_interactive_session("sid", session)

        assert await engine.send_interactive_stdin("sid", "hello") is True
        assert received == ["hello"]

    @pytest.mark.asyncio
    async def test_send_stdin_returns_false_for_closed_session(self, engine_env) -> None:
        workspace, skills, Engine, EngineConfig = engine_env
        engine = Engine(skills, workspace, EngineConfig(model="test"))

        session = InteractiveSession()
        session._closed = True
        await engine._register_interactive_session("sid", session)

        result = await engine.send_interactive_stdin("sid", "hello")
        assert result is False
        assert "sid" not in engine._interactive_sessions

    @pytest.mark.asyncio
    async def test_unregister_interactive_session_identity_check(self, engine_env) -> None:
        """unregister 仅当传入的 session 与当前注册的相同时才移除。"""
        workspace, skills, Engine, EngineConfig = engine_env
        engine = Engine(skills, workspace, EngineConfig(model="test"))

        old_session = InteractiveSession()
        new_session = InteractiveSession()

        await engine._register_interactive_session("sid", old_session)
        # 新 session 替换旧 session
        await engine._register_interactive_session("sid", new_session)
        assert engine._interactive_sessions["sid"] is new_session

        # 旧 session 的 unregister 不应影响新 session
        await engine._unregister_interactive_session("sid", old_session)
        assert "sid" in engine._interactive_sessions
        assert engine._interactive_sessions["sid"] is new_session

        # 新 session 自己 unregister 才能移除
        await engine._unregister_interactive_session("sid", new_session)
        assert "sid" not in engine._interactive_sessions

    @pytest.mark.asyncio
    async def test_delete_session_cancels_interactive_tasks(self, engine_env) -> None:
        workspace, skills, Engine, EngineConfig = engine_env
        engine = Engine(skills, workspace, EngineConfig(model="test"))
        sid = engine.create_session()

        session = InteractiveSession()
        session._reader_task = asyncio.create_task(asyncio.sleep(60))
        session._forward_task = asyncio.create_task(asyncio.sleep(60))
        await engine._register_interactive_session(sid, session)

        deleted = await engine.delete_session(sid)
        assert deleted is True

        await asyncio.sleep(0)
        assert session._reader_task.cancelled()
        assert session._forward_task.cancelled()

    @pytest.mark.asyncio
    async def test_reap_sandbox_orphans_is_noop_when_disabled(self, engine_env) -> None:
        workspace, skills, Engine, EngineConfig = engine_env
        engine = Engine(skills, workspace, EngineConfig(model="test", sandbox_enabled=False))
        await engine.reap_sandbox_orphans()

    @pytest.mark.asyncio
    async def test_concurrent_delete_session(self, engine_env) -> None:
        workspace, skills, Engine, EngineConfig = engine_env
        engine = Engine(skills, workspace, EngineConfig(model="test"))
        sid = engine.create_session()

        results = await asyncio.gather(
            engine.delete_session(sid),
            engine.delete_session(sid),
            return_exceptions=True,
        )
        assert True in results
        assert all(isinstance(r, bool) for r in results)


# ===================================================================
# 非沙盒模式下 docker 包不被 import
# ===================================================================


class TestNoDockerImportWhenDisabled:

    def test_engine_import_does_not_trigger_docker_import(self) -> None:
        if "docker" in sys.modules:
            pytest.skip("docker already imported by earlier tests")

        import blade_agent.core.engine as engine_module
        from blade_agent.core.config import EngineConfig

        docker_modules_before = {k for k in sys.modules if k.startswith("docker")}

        with patch.object(engine_module, "check_llm_startup", lambda p: None):
            from blade_agent.core.engine import Engine

            workspace = Path("/tmp/test-no-docker-import")
            skills = Path("/tmp/test-no-docker-skills")
            workspace.mkdir(parents=True, exist_ok=True)
            skills.mkdir(parents=True, exist_ok=True)

            Engine(skills, workspace, EngineConfig(model="test", sandbox_enabled=False))

        docker_modules_after = {k for k in sys.modules if k.startswith("docker")}
        new_docker_modules = docker_modules_after - docker_modules_before
        assert not new_docker_modules, f"sandbox_enabled=False 时不应 import docker: {new_docker_modules}"


# ===================================================================
# Sandbox.execute 路径归一化与 sandbox_type 透传
# ===================================================================


class TestSandboxExecuteIntegration:

    @pytest.mark.asyncio
    async def test_execute_passes_sandbox_type(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        provider._ensure_container = AsyncMock(return_value=_mock_container())  # type: ignore[method-assign]
        captured_types: list[str] = []

        async def _tracking(cmd, *, cwd, timeout, env=None, sandbox_type="default"):
            captured_types.append(sandbox_type)
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider.execute_stream = _tracking  # type: ignore[method-assign]

        sandbox = Sandbox(provider)
        await sandbox.execute("echo", cwd=".", sandbox_type="gpu")
        assert captured_types == ["gpu"]

    @pytest.mark.asyncio
    async def test_normalize_path_for_cwd(self, tmp_path: Path) -> None:
        provider = _make_provider(tmp_path)
        provider._ensure_container = AsyncMock(return_value=_mock_container())  # type: ignore[method-assign]
        captured_cwds: list[str] = []

        async def _tracking(cmd, *, cwd, timeout, env=None, sandbox_type="default"):
            captured_cwds.append(cwd)
            yield SandboxExecChunk(kind="end", exit_code=0)

        provider.execute_stream = _tracking  # type: ignore[method-assign]

        sandbox = Sandbox(provider)
        await sandbox.execute("echo")
        assert captured_cwds[-1] == "."
        await sandbox.execute("echo", cwd=".")
        assert captured_cwds[-1] == "."


# ===================================================================
# Docker 集成测试（需真实 Docker daemon）
# ===================================================================

_docker_available = False
try:
    import docker as _docker_pkg
    _docker_pkg.from_env().ping()
    _docker_available = True
except Exception:
    pass

docker_integration = pytest.mark.skipif(
    not _docker_available,
    reason="Docker daemon not available",
)


@docker_integration
class TestDockerIntegrationLifecycle:

    @pytest.mark.asyncio
    async def test_full_lifecycle(self, tmp_path: Path) -> None:
        provider = DockerSandboxProvider(
            root=tmp_path, image_prefix="blade-sandbox", session_id="test-lifecycle",
        )
        await provider.start()
        try:
            result = await provider.execute_command("echo hello-lifecycle", cwd=".", timeout=30)
            assert result.exit_code == 0
            assert "hello-lifecycle" in result.output
            assert len(provider._containers) == 1
        finally:
            await provider.stop()
            assert provider._containers == {}

    @pytest.mark.asyncio
    async def test_stream_output(self, tmp_path: Path) -> None:
        provider = DockerSandboxProvider(
            root=tmp_path, image_prefix="blade-sandbox", session_id="test-stream",
        )
        await provider.start()
        try:
            chunks: list[SandboxExecChunk] = []
            async for chunk in provider.execute_stream("seq 1 10", cwd=".", timeout=30):
                chunks.append(chunk)

            stdout_data = "".join(c.data for c in chunks if c.kind == "stdout")
            end_chunks = [c for c in chunks if c.kind == "end"]
            assert end_chunks[-1].exit_code == 0
            for i in range(1, 11):
                assert str(i) in stdout_data
        finally:
            await provider.stop()

    @pytest.mark.asyncio
    async def test_interactive_session(self, tmp_path: Path) -> None:
        provider = DockerSandboxProvider(
            root=tmp_path, image_prefix="blade-sandbox", session_id="test-interactive",
        )
        await provider.start()
        try:
            session = await provider.exec_interactive("cat")
            await session.send_stdin("ping\n")

            collected: list[str] = []

            async def _collect():
                async for chunk in session:
                    collected.append(chunk.data)
                    if "ping" in chunk.data:
                        break

            try:
                await asyncio.wait_for(_collect(), timeout=5)
            except asyncio.TimeoutError:
                pass

            assert any("ping" in c for c in collected), f"Expected 'ping' in output, got: {collected}"
        finally:
            await provider.stop()

    @pytest.mark.asyncio
    async def test_delta_route_keys_present(self, tmp_path: Path) -> None:
        provider = DockerSandboxProvider(
            root=tmp_path, image_prefix="blade-sandbox", session_id="test-delta",
        )
        collected: list[dict[str, Any]] = []

        class FakeHandler:
            def on_event(self, event: Any) -> None:
                if event.type == "sandbox:exec:delta":
                    collected.append(event.payload)

        sandbox = Sandbox(provider, event_handler=FakeHandler(), session_id="test-delta")
        await provider.start()
        try:
            await sandbox.execute(
                "echo integration-test", cwd=".", timeout=30,
                event_metadata={"tool_call_id": "tc-int", "loop_name": "root"},
            )
            assert len(collected) >= 1
            for ev in collected:
                assert ev["tool_call_id"] == "tc-int"
                assert ev["loop_name"] == "root"
        finally:
            await provider.stop()

    @pytest.mark.asyncio
    async def test_residual_container_cleanup(self, tmp_path: Path) -> None:
        provider = DockerSandboxProvider(
            root=tmp_path, image_prefix="blade-sandbox", session_id="test-cleanup",
        )
        await provider.start()
        await provider.execute_command("echo setup", cwd=".", timeout=30)
        assert len(provider._containers) == 1

        await provider.stop()
        assert provider._containers == {}

        import docker
        client = docker.from_env()
        remaining = client.containers.list(
            filters={"label": f"{LABEL_SESSION}=test-cleanup"}, all=True,
        )
        assert len(remaining) == 0


@docker_integration
class TestDockerIntegrationDeps:

    @pytest.mark.asyncio
    async def test_install_inline_packages(self, tmp_path: Path) -> None:
        provider = DockerSandboxProvider(
            root=tmp_path, image_prefix="blade-sandbox", session_id="test-deps",
        )
        await provider.start()
        try:
            await provider.install_requirements(cache_key="test:deps", inline_packages=["six"])
            result = await provider.execute_command(
                "python -c 'import six; print(six.__version__)'", cwd=".", timeout=60,
            )
            assert result.exit_code == 0
        finally:
            await provider.stop()


@docker_integration
class TestDockerIntegrationOrphanReap:

    @pytest.mark.asyncio
    async def test_orphan_reap_live(self, tmp_path: Path) -> None:
        import docker

        provider = DockerSandboxProvider(
            root=tmp_path, image_prefix="blade-sandbox", session_id="test-orphan-reap",
        )
        await provider.start()
        await provider.execute_command("echo create", cwd=".", timeout=30)
        container_ids = list(provider._container_ids.values())
        assert len(container_ids) >= 1

        client = docker.from_env()
        for cid in container_ids:
            try:
                c = client.containers.get(cid)
                c.stop(timeout=1)
            except Exception:
                pass

        await DockerSandboxProvider.reap_orphans(timeout_sec=0, grace_period_sec=0)

        for cid in container_ids:
            with pytest.raises(docker.errors.NotFound):
                client.containers.get(cid)
