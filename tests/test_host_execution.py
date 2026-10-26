from __future__ import annotations

import asyncio
import json
import shlex
from collections.abc import Mapping
from pathlib import Path
import sys
import pytest

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.host.execution import LocalExecutionRuntime, SessionExecutionRuntime
from blade_agent.host.sandbox.sandbox import Sandbox
from tests._helpers import make_skill_disk_path
from tests._helpers.fake_sandbox import fake_runtime_provider


def _global_skill_output(skill_id: str) -> str:
    return (
        f"{skill_id}\n"
        "---\n"
        f"name: {skill_id}\n"
        "description: Blade CLI 用法\n"
        "---\n"
        "# Blade CLI\n"
        "\0"
    )


class _CachedPromptProvider:
    def __init__(
        self,
        root: Path,
        counters: dict[str, int],
        *,
        agents_cache_key: str | None = "test-sandbox-image",
    ) -> None:
        self.root = root
        self.CONTAINER_SESSION_DIR = str(root)
        self._counters = counters
        self._agents_cache_key = agents_cache_key

    async def read_baked_agents_md(self) -> str | None:
        self._counters["agents"] = self._counters.get("agents", 0) + 1
        await asyncio.sleep(0.01)
        return "baked AGENTS"

    def cached_agents_md(self) -> str | None:
        return None

    def baked_agents_md_cache_key(self) -> str | None:
        return self._agents_cache_key

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        del cwd, timeout, env, sandbox_type
        if "for s in" in command:
            self._counters["skills"] = self._counters.get("skills", 0) + 1
            await asyncio.sleep(0.01)
            return ExecuteResult(
                output=_global_skill_output(f"skill-{self.root.name}"), exit_code=0
            )
        return ExecuteResult(output="", exit_code=0)

    async def stop(self) -> None:
        return None

    async def disconnect(self) -> None:
        return None

    async def install_requirements(self, **kwargs: object) -> None:
        del kwargs


class _BlockingPromptProvider(_CachedPromptProvider):
    def __init__(
        self,
        root: Path,
        counters: dict[str, int],
        started: asyncio.Event,
        release: asyncio.Event,
    ) -> None:
        super().__init__(root, counters)
        self._started = started
        self._release = release

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        del cwd, timeout, env, sandbox_type
        if "for s in" in command:
            self._counters["skills"] = self._counters.get("skills", 0) + 1
            self._started.set()
            await self._release.wait()
            return ExecuteResult(
                output=_global_skill_output(f"skill-{self.root.name}"), exit_code=0
            )
        return ExecuteResult(output="", exit_code=0)


class _BlockingAgentsProvider(_CachedPromptProvider):
    def __init__(
        self,
        root: Path,
        counters: dict[str, int],
        started: asyncio.Event,
        release: asyncio.Event,
        *,
        agents_cache_key: str | None,
    ) -> None:
        super().__init__(root, counters, agents_cache_key=agents_cache_key)
        self._started = started
        self._release = release

    async def read_baked_agents_md(self) -> str | None:
        self._counters["agents"] = self._counters.get("agents", 0) + 1
        if self.root.name == "session-a":
            self._started.set()
            await self._release.wait()
        return f"baked AGENTS {self.root.name}"


@pytest.mark.asyncio
async def test_local_execution_runtime_runs_commands_and_file_ops(
    tmp_path: Path,
) -> None:
    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))

    result = await runtime.run_command("printf hello")
    write = await runtime.write_file("notes.txt", "alpha\nbeta\n")
    read = await runtime.read_file("notes.txt", offset=1, limit=1)
    edited = await runtime.edit_file("notes.txt", "beta", "gamma")
    matches = await runtime.grep("gamma")

    assert result.output == "hello"
    assert Path(write.path).read_text(encoding="utf-8") == "alpha\ngamma\n"
    assert read.content == "beta\n"
    assert edited.path.endswith("notes.txt")
    assert matches[0].line == "gamma"


@pytest.mark.asyncio
async def test_local_execution_runtime_runs_skill_tool(tmp_path: Path) -> None:
    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    skill_dir = (
        runtime._runtime_state_root / "skills" / make_skill_disk_path("demo", "skill")
    )
    skill_dir.mkdir(parents=True)
    (skill_dir / "tools.py").write_text(
        """
from langchain_core.tools import tool


@tool
def add(a: int, b: int) -> int:
    \"\"\"Add two integers.\"\"\"
    return a + b
""".strip()
        + "\n",
        encoding="utf-8",
    )

    result = await runtime.run_skill_tool(skill_dir, "add", {"a": 2, "b": 3})

    assert result.is_error is False
    assert result.output == "5"


@pytest.mark.asyncio
async def test_local_execution_runtime_runs_package_style_skill_tool(
    tmp_path: Path,
) -> None:
    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    skill_dir = (
        runtime._runtime_state_root / "skills" / make_skill_disk_path("demo", "skill")
    )
    tools_dir = skill_dir / "tools"
    tools_dir.mkdir(parents=True)
    (tools_dir / "__init__.py").write_text(
        """
from langchain_core.tools import tool


@tool
def add(a: int, b: int) -> int:
    \"\"\"Add two integers.\"\"\"
    return a + b
""".strip()
        + "\n",
        encoding="utf-8",
    )

    result = await runtime.run_skill_tool(skill_dir, "add", {"a": 7, "b": 8})

    assert result.is_error is False
    assert result.output == "15"


@pytest.mark.asyncio
async def test_local_execution_runtime_accepts_background_cwd_outside_workspace(
    tmp_path: Path,
) -> None:
    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    outside = tmp_path.parent / f"{tmp_path.name}-outside"
    outside.mkdir()

    try:
        task_id = await runtime.run_background("echo ok", cwd=str(outside))
        assert task_id.startswith("bg-")
    finally:
        await runtime.stop_all_backgrounds()
        outside.rmdir()


@pytest.mark.asyncio
async def test_session_execution_runtime_isolates_workspace_per_session(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    session_a = workspace / "session-a"
    session_b = workspace / "session-b"
    session_a.mkdir(parents=True)
    session_b.mkdir(parents=True)

    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
        sandbox_provider_factory=lambda root, _sid: fake_runtime_provider(root),
    )

    await runtime.write_file(str(session_a / "notes.txt"), "alpha")
    await runtime.write_file(str(session_b / "notes.txt"), "beta")

    assert (session_a / "notes.txt").read_text(encoding="utf-8") == "alpha"
    assert (session_b / "notes.txt").read_text(encoding="utf-8") == "beta"
    assert (
        runtime.runtime_for_session("session-a").workspace_root == session_a.resolve()
    )
    assert (
        runtime.runtime_for_session("session-b").workspace_root == session_b.resolve()
    )
    assert runtime.background_manager_for_session(
        "session-a"
    ) is not runtime.background_manager_for_session("session-b")


@pytest.mark.asyncio
async def test_session_runtime_reuses_baked_agents_md_across_concurrent_sessions(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    counters: dict[str, int] = {}
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
        sandbox_provider_factory=lambda root, _sid: _CachedPromptProvider(
            root, counters
        ),
    )

    results = await asyncio.gather(
        *[
            runtime.sandbox_agents_md_for_session(f"session-{index}")
            for index in range(12)
        ]
    )

    assert results == ["baked AGENTS"] * 12
    assert counters["agents"] == 1


@pytest.mark.asyncio
async def test_session_runtime_does_not_share_baked_agents_md_between_cache_keys(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    counters: dict[str, int] = {}
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
        sandbox_provider_factory=lambda root, sid: _CachedPromptProvider(
            root,
            counters,
            agents_cache_key=f"image-{sid}",
        ),
    )

    results = await asyncio.gather(
        runtime.sandbox_agents_md_for_session("session-a"),
        runtime.sandbox_agents_md_for_session("session-b"),
    )

    assert results == ["baked AGENTS", "baked AGENTS"]
    assert counters["agents"] == 2


@pytest.mark.asyncio
async def test_session_runtime_agents_md_reads_different_keys_without_global_blocking(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    counters: dict[str, int] = {}
    started = asyncio.Event()
    release = asyncio.Event()
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
        sandbox_provider_factory=lambda root, sid: _BlockingAgentsProvider(
            root,
            counters,
            started,
            release,
            agents_cache_key=f"image-{sid}",
        ),
    )

    blocked = asyncio.create_task(runtime.sandbox_agents_md_for_session("session-a"))
    await asyncio.wait_for(started.wait(), timeout=1)
    other = await asyncio.wait_for(
        runtime.sandbox_agents_md_for_session("session-b"),
        timeout=1,
    )
    release.set()

    assert other == "baked AGENTS session-b"
    assert await asyncio.wait_for(blocked, timeout=1) == "baked AGENTS session-a"
    assert counters["agents"] == 2


@pytest.mark.asyncio
@pytest.mark.process
async def test_session_execution_runtime_drop_session_stops_background_tasks(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    session_dir = workspace / "session-a"
    session_dir.mkdir(parents=True)
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
        sandbox_provider_factory=lambda root, _sid: fake_runtime_provider(root),
    )
    manager = runtime.background_manager_for_session("session-a")

    task_id = await runtime.run_background(
        f'"{sys.executable}" -c "import time; time.sleep(10)"',
        cwd=str(session_dir),
    )
    try:
        assert manager is not None
        assert (await manager.get_status(task_id))["status"] in {"starting", "running"}

        await runtime.drop_session_async("session-a")

        assert (await manager.get_status(task_id))["status"] == "cancelled"
        assert await manager.has_running() is False
        assert runtime.background_manager_for_session("session-a") is not manager
    finally:
        await runtime.drop_session_async("session-a")


@pytest.mark.asyncio
@pytest.mark.process
async def test_session_execution_runtime_uses_session_local_background_ids(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    session_a = workspace / "session-a"
    session_b = workspace / "session-b"
    session_a.mkdir(parents=True)
    session_b.mkdir(parents=True)
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
        sandbox_provider_factory=lambda root, _sid: fake_runtime_provider(root),
    )

    task_a = await runtime.run_background(
        f'"{sys.executable}" -c "import time; time.sleep(10)"',
        cwd=str(session_a),
    )
    task_b = await runtime.run_background(
        f'"{sys.executable}" -c "import time; time.sleep(10)"',
        cwd=str(session_b),
    )

    try:
        assert task_a.startswith("bg-")
        assert task_b.startswith("bg-")
        assert task_a != task_b
        manager_a = runtime.background_manager_for_session("session-a")
        manager_b = runtime.background_manager_for_session("session-b")
        status_a = await manager_a.get_status(task_a)
        status_b = await manager_b.get_status(task_b)
        assert status_a is not None
        assert status_b is not None
        assert status_a["id"] == task_a
        assert status_b["id"] == task_b
    finally:
        await runtime.drop_session_async("session-a")
        await runtime.drop_session_async("session-b")


@pytest.mark.asyncio
@pytest.mark.process
async def test_session_execution_runtime_scopes_background_lookup_to_active_session(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    session_a = workspace / "session-a"
    session_b = workspace / "session-b"
    session_a.mkdir(parents=True)
    session_b.mkdir(parents=True)
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
        sandbox_provider_factory=lambda root, _sid: fake_runtime_provider(root),
    )

    task_a = await runtime.run_background(
        f'"{sys.executable}" -c "import time; time.sleep(10)"',
        cwd=str(session_a),
    )
    task_b = await runtime.run_background(
        f'"{sys.executable}" -c "import time; time.sleep(10)"',
        cwd=str(session_b),
    )

    try:
        assert task_a.startswith("bg-")
        assert task_b.startswith("bg-")
        assert task_a != task_b

        with runtime.activate_session("session-b"):
            assert await runtime.get_background_status(task_a) is None
            status_b = await runtime.get_background_status(task_b)
            stop_result = await runtime.stop_background(task_b)

        manager_a = runtime.background_manager_for_session("session-a")
        manager_b = runtime.background_manager_for_session("session-b")
        status_a_after_stop = await manager_a.get_status(task_a)
        status_b_after_stop = await manager_b.get_status(task_b)
        assert status_b is not None
        assert (
            status_b["command"]
            == f'"{sys.executable}" -c "import time; time.sleep(10)"'
        )
        assert task_b in stop_result
        assert status_a_after_stop is not None
        assert status_b_after_stop is not None
        assert status_a_after_stop["status"] == "running"
        assert status_b_after_stop["status"] == "cancelled"
    finally:
        await runtime.drop_session_async("session-a")
        await runtime.drop_session_async("session-b")


@pytest.mark.asyncio
@pytest.mark.process
async def test_local_execution_runtime_auto_id_skips_explicit_background_id(
    tmp_path: Path,
) -> None:
    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))

    explicit_task = await runtime.run_background(
        f'"{sys.executable}" -c "import time; time.sleep(10)"',
        task_id="BG01",
    )
    auto_task = await runtime.run_background(
        f'"{sys.executable}" -c "import time; time.sleep(10)"',
    )

    try:
        assert explicit_task == "BG01"
        assert auto_task.startswith("bg-")
        assert auto_task != explicit_task
        assert await runtime._background_manager.get_status(explicit_task) is not None
        assert await runtime._background_manager.get_status(auto_task) is not None
    finally:
        await runtime.stop_all_backgrounds()


@pytest.mark.asyncio
@pytest.mark.process
async def test_background_id_collision_keeps_existing_task(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = fake_runtime_provider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    task_id = "bg-12345678"
    command = f'"{sys.executable}" -c "import time; time.sleep(10)"'
    await runtime.run_background(command, task_id=task_id)
    task_dir = provider._background_dir(task_id)
    artifact = task_dir / "artifacts" / "saved.txt"
    artifact.write_text("keep", encoding="utf-8")
    old_meta = (task_dir / "meta.json").read_text(encoding="utf-8")
    monkeypatch.setattr(runtime, "_next_bg_id", lambda: task_id)

    try:
        with pytest.raises(FileExistsError):
            await runtime.run_background(command)
        assert artifact.read_text(encoding="utf-8") == "keep"
        assert (task_dir / "meta.json").read_text(encoding="utf-8") == old_meta
        assert await runtime._background_manager.get_status(task_id) is not None
    finally:
        await runtime.stop_all_backgrounds()


@pytest.mark.asyncio
async def test_local_execution_runtime_random_bg_id(
    tmp_path: Path,
) -> None:
    provider = fake_runtime_provider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)

    task_id = await runtime.run_background(
        f'"{sys.executable}" -c "import time; time.sleep(0.1)"'
    )

    try:
        assert task_id.startswith("bg-")
        assert len(task_id) == 11
        assert await runtime._background_manager.get_status(task_id) is not None
    finally:
        await runtime.stop_all_backgrounds()


def test_session_execution_runtime_concurrent_same_session_single_runtime(
    tmp_path: Path,
) -> None:
    """Concurrent runtime_for_session for same session produces exactly one runtime."""
    import threading

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
        sandbox_provider_factory=lambda root, _sid: fake_runtime_provider(root),
    )

    results: list[LocalExecutionRuntime] = []
    barrier = threading.Barrier(4)

    def create() -> None:
        barrier.wait()
        results.append(runtime.runtime_for_session("same-session"))

    threads = [threading.Thread(target=create) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert len(results) == 4
    assert all(r is results[0] for r in results)


def test_session_execution_runtime_rejects_workspace_root_path_without_session_id(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda session_id: workspace / session_id,
        sandbox_provider_factory=lambda root, _sid: fake_runtime_provider(root),
    )

    with pytest.raises(ValueError, match="session directory under workspace_root"):
        runtime._session_id_from_path(str(workspace))


class FakeDockerProvider:
    """Fake sandbox provider that implements DepsInstallProvider for testing."""

    CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-session"

    def __init__(self, root: Path) -> None:
        self._root = root
        self.execute_calls: list[dict] = []
        self.install_calls: list[dict] = []

    @property
    def id(self) -> str:
        return "fake-docker"

    @property
    def root(self) -> Path:
        return self._root

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        self.execute_calls.append(
            {
                "command": command,
                "cwd": cwd,
                "sandbox_type": sandbox_type,
            }
        )
        parts = shlex.split(command)
        container_request = parts[-1]
        host_request_path = self._root / container_request.removeprefix(
            f"{self.CONTAINER_SESSION_DIR}/"
        )

        request_data = json.loads(host_request_path.read_text(encoding="utf-8"))
        original_tool_path = request_data["tool_path"]
        if original_tool_path.startswith("/opt/blade/skills/"):
            rel = original_tool_path.removeprefix("/opt/blade/skills/")
            request_data["tool_path"] = str(self._root / rel)
        elif original_tool_path.startswith(f"{self.CONTAINER_SESSION_DIR}/"):
            rel = original_tool_path.removeprefix(f"{self.CONTAINER_SESSION_DIR}/")
            request_data["tool_path"] = str(self._root / rel)
        host_request_path.write_text(
            json.dumps(request_data, ensure_ascii=False), encoding="utf-8"
        )

        import subprocess

        host_runner = self._root / ".agent" / "runner" / "langchain_runner.py"
        proc = subprocess.run(
            [sys.executable, str(host_runner), str(host_request_path)],
            capture_output=True,
            cwd=str(self._root),
        )
        return ExecuteResult(
            output=proc.stdout.decode("utf-8", errors="replace"),
            exit_code=proc.returncode,
        )

    async def read_file(self, path: str) -> str:
        return (self._root / path).read_text(encoding="utf-8")

    async def write_file(self, path: str, content: str) -> None:
        target = self._root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    async def list_directory(self, path: str = ".") -> list:
        return []

    async def start(self) -> None:
        pass

    async def stop(self) -> None:
        pass

    async def install_requirements(
        self,
        *,
        cache_key: str,
        sandbox_type: str = "default",
        requirements_path: str | None = None,
        pyproject_path: str | None = None,
        inline_packages: list[str] | None = None,
    ) -> None:
        self.install_calls.append(
            {
                "cache_key": cache_key,
                "sandbox_type": sandbox_type,
                "requirements_path": requirements_path,
                "pyproject_path": pyproject_path,
            }
        )


assert isinstance(FakeDockerProvider, type)


@pytest.mark.asyncio
async def test_container_mutations_return_host_paths_only_for_mounted_locations(
    tmp_path: Path,
) -> None:
    class RecordingContainerProvider:
        CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-session"

        def __init__(self, root: Path, *, user_home: Path | None = None) -> None:
            self.root = root
            self.content_by_path: dict[str, str] = {}
            self._user_home_host_path = user_home

        @property
        def id(self) -> str:
            return "recording-container"

        async def write_file(self, path: str, content: str) -> None:
            self.content_by_path[path] = content

        async def read_file(self, path: str) -> str:
            return self.content_by_path[path]

    provider = RecordingContainerProvider(tmp_path)
    sandbox = Sandbox(provider)  # type: ignore[arg-type]

    workspace_write = await sandbox.write("report.md", "before")
    workspace_edit = await sandbox.edit("report.md", "before", "after")
    external_write = await sandbox.write("/tmp/report.md", "outside")

    assert workspace_write.path == str(tmp_path / "report.md")
    assert workspace_write.host_accessible is True
    assert workspace_edit.path == str(tmp_path / "report.md")
    assert workspace_edit.host_accessible is True
    assert external_write.path == "/tmp/report.md"
    assert external_write.host_accessible is False

    unmapped_target = tmp_path.parent / f"{tmp_path.name}-unmapped-report.md"
    unmapped_target.write_text("outside", encoding="utf-8")
    (tmp_path / "linked-report.md").symlink_to(unmapped_target)
    try:
        linked_write = await sandbox.write("linked-report.md", "changed")
        assert linked_write.path.endswith("/linked-report.md")
        assert linked_write.host_accessible is False
    finally:
        unmapped_target.unlink()

    user_home = tmp_path / "user-home"
    workspace = user_home / "projects" / "demo"
    workspace.mkdir(parents=True)
    persistent_provider = RecordingContainerProvider(
        workspace,
        user_home=user_home,
    )
    persistent_provider.CONTAINER_SESSION_DIR = "/root/projects/demo"
    persistent_sandbox = Sandbox(persistent_provider)  # type: ignore[arg-type]

    home_write = await persistent_sandbox.write("/root/report.md", "home")
    host_home_write = await persistent_sandbox.write(
        str(user_home / "notes.md"),
        "notes",
    )

    assert home_write.path == str(user_home / "report.md")
    assert host_home_write.path == str(user_home / "notes.md")
    assert "/root/report.md" in persistent_provider.content_by_path
    assert "/root/notes.md" in persistent_provider.content_by_path

    outside_plan = tmp_path.parent / f"{tmp_path.name}-outside-plan.yaml"
    outside_plan.write_text("keep", encoding="utf-8")
    (tmp_path / "PLAN.yaml").symlink_to(outside_plan)
    try:
        with pytest.raises(ValueError, match="must stay within"):
            await sandbox.write_confined(
                "PLAN.yaml",
                "changed",
                root=provider.CONTAINER_SESSION_DIR,
            )
        assert outside_plan.read_text(encoding="utf-8") == "keep"
    finally:
        outside_plan.unlink()


@pytest.mark.asyncio
async def test_run_skill_tool_docker_mode(tmp_path: Path) -> None:
    """Verify that run_skill_tool routes through sandbox.execute() in Docker mode."""
    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)

    assert runtime.sandbox.supports_deps_install() is True

    skill_dir = (
        runtime._runtime_state_root / "skills" / make_skill_disk_path("demo", "skill")
    )
    skill_dir.mkdir(parents=True)
    (skill_dir / "tools.py").write_text(
        "from langchain_core.tools import tool\n\n"
        "@tool\n"
        "def add(a: int, b: int) -> int:\n"
        '    """Add two integers."""\n'
        "    return a + b\n",
        encoding="utf-8",
    )

    result = await runtime.run_skill_tool(
        skill_dir,
        "add",
        {"a": 10, "b": 20},
        injections={"session_dir": str(tmp_path), "_sandbox_type": "default"},
    )

    assert result.is_error is False
    assert result.output == "30"

    assert len(provider.execute_calls) == 1
    call = provider.execute_calls[0]
    assert "python3" in call["command"]
    assert (
        "/root/智能助手工作空间/test-session/.agent/runner/langchain_runner.py"
        in call["command"]
    )
    assert call["cwd"] == "/root/智能助手工作空间/test-session"
    assert call["sandbox_type"] == "default"

    runner_copy = tmp_path / ".agent" / "runner" / "langchain_runner.py"
    assert runner_copy.exists()


@pytest.mark.asyncio
async def test_run_skill_tool_docker_container_tool_path_builtin(
    tmp_path: Path,
) -> None:
    """Verify builtin skill keeps its actual container-global tools.py path."""
    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)

    skill_dir = Path("/root/.agents/skills/my/skill")

    container_path = runtime._container_tool_path(skill_dir)
    assert container_path == "/root/.agents/skills/my/skill/tools.py"


@pytest.mark.asyncio
async def test_run_skill_tool_docker_container_tool_path_package_entry(
    tmp_path: Path,
) -> None:
    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    skill_dir = (
        runtime._runtime_state_root / "skills" / make_skill_disk_path("my", "skill")
    )
    (skill_dir / "tools").mkdir(parents=True)
    (skill_dir / "tools" / "__init__.py").write_text("__all__ = []\n", encoding="utf-8")

    container_path = runtime._container_tool_path(skill_dir)

    assert container_path == (
        "/root/智能助手工作空间/test-session/.agent/skills/my/skill/tools/__init__.py"
    )


@pytest.mark.asyncio
async def test_run_skill_tool_docker_container_tool_path_session(
    tmp_path: Path,
) -> None:
    """Verify session skill gets /root/智能助手工作空间/<session>/.agents/skills/<org>/<skill>/tools.py path."""
    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)

    session_skill_dir = (
        tmp_path / ".agents" / "skills" / make_skill_disk_path("user", "skill")
    )
    session_skill_dir.mkdir(parents=True)

    container_path = runtime._container_tool_path(session_skill_dir)
    assert (
        container_path
        == "/root/智能助手工作空间/test-session/.agents/skills/user/skill/tools.py"
    )


@pytest.mark.asyncio
async def test_run_skill_tool_docker_sandbox_type_routing(tmp_path: Path) -> None:
    """Verify sandbox_type from injections is passed to sandbox.execute()."""
    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)

    skill_dir = runtime._runtime_state_root / "skills" / "typed_skill"
    skill_dir.mkdir(parents=True)
    (skill_dir / "tools.py").write_text(
        "from langchain_core.tools import tool\n\n"
        "@tool\n"
        "def noop() -> str:\n"
        '    """No-op."""\n'
        '    return "ok"\n',
        encoding="utf-8",
    )

    await runtime.run_skill_tool(
        skill_dir,
        "noop",
        {},
        injections={"session_dir": str(tmp_path), "_sandbox_type": "data-science"},
    )

    assert provider.execute_calls[0]["sandbox_type"] == "data-science"


@pytest.mark.asyncio
async def test_drop_session_async_calls_sandbox_stop(tmp_path: Path) -> None:
    """drop_session_async should call sandbox.stop()."""
    workspace = tmp_path / "workspace"
    session_dir = workspace / "session-a"
    session_dir.mkdir(parents=True)

    provider = FakeDockerProvider(session_dir)
    stop_called = False
    original_stop = provider.stop

    async def tracking_stop() -> None:
        nonlocal stop_called
        stop_called = True
        await original_stop()

    provider.stop = tracking_stop  # type: ignore[assignment]

    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda sid: workspace / sid,
        sandbox_provider_factory=lambda root, sid: provider,
    )
    runtime.runtime_for_session("session-a")

    await runtime.drop_session_async("session-a")

    assert stop_called is True
    assert "session-a" not in runtime._runtimes


def test_drop_session_without_running_loop_stops_sandbox(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    session_dir = workspace / "session-a"
    session_dir.mkdir(parents=True)

    provider = fake_runtime_provider(session_dir)
    stop_called = False
    original_stop = provider.stop

    async def tracking_stop() -> None:
        nonlocal stop_called
        stop_called = True
        await original_stop()

    provider.stop = tracking_stop  # type: ignore[assignment]

    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda sid: workspace / sid,
        sandbox_provider_factory=lambda root, sid: provider,
    )
    runtime.runtime_for_session("session-a")

    runtime.drop_session("session-a")

    assert stop_called is True
    assert "session-a" not in runtime._runtimes


@pytest.mark.asyncio
async def test_drop_cached_runtime_disconnects_sandbox_client(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    session_dir = workspace / "session-a"
    session_dir.mkdir(parents=True)

    provider = fake_runtime_provider(session_dir)
    disconnect_called = False

    async def disconnect() -> None:
        nonlocal disconnect_called
        disconnect_called = True

    provider.disconnect = disconnect  # type: ignore[attr-defined]

    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda sid: workspace / sid,
        sandbox_provider_factory=lambda root, sid: provider,
    )
    runtime.runtime_for_session("session-a")

    runtime.drop_cached_runtime("session-a")
    await asyncio.sleep(0)

    assert disconnect_called is True
    assert "session-a" not in runtime._runtimes


def test_rebind_cached_runtime_preserves_runtime_and_background_tracker(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    original = workspace / "session-a"
    changed = workspace / "project"
    original.mkdir(parents=True)
    changed.mkdir()
    current_root = original
    current_display = "/root/智能助手工作空间/session-a"
    provider = fake_runtime_provider(original)

    def rebind_provider(root: Path, workspace_path: str) -> None:
        provider._root = root  # type: ignore[attr-defined]
        provider.CONTAINER_SESSION_DIR = workspace_path

    provider.rebind_workspace = rebind_provider  # type: ignore[attr-defined]
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda _sid: current_root,
        workspace_display_resolver=lambda _sid: current_display,
        sandbox_provider_factory=lambda _root, _sid: provider,
    )
    local_runtime = runtime.runtime_for_session("session-a")
    background_manager = local_runtime.background_manager

    current_root = changed
    current_display = "/root/projects/portal"
    rebound = runtime.rebind_cached_runtime("session-a")

    assert rebound is True
    assert runtime.runtime_for_session("session-a") is local_runtime
    assert local_runtime.background_manager is background_manager
    assert local_runtime.workspace_root == changed
    assert provider.root == changed
    assert provider.CONTAINER_SESSION_DIR == "/root/projects/portal"


@pytest.mark.asyncio
async def test_release_idle_runtime_keeps_background_state(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    session_dir = workspace / "session-a"
    session_dir.mkdir(parents=True)

    provider = fake_runtime_provider(session_dir)
    disconnect_called = False

    async def disconnect() -> None:
        nonlocal disconnect_called
        disconnect_called = True

    provider.disconnect = disconnect  # type: ignore[attr-defined]

    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda sid: workspace / sid,
        sandbox_provider_factory=lambda root, sid: provider,
    )
    local_runtime = runtime.runtime_for_session("session-a")

    async def _running() -> bool:
        return True

    assert await runtime.has_running_backgrounds("session-a") is False
    local_runtime.background_manager.has_running = _running  # type: ignore[method-assign]
    assert await runtime.has_running_backgrounds("session-a") is True

    released = await runtime.release_idle_runtime_async("session-a")

    assert released is False
    assert disconnect_called is False
    assert "session-a" in runtime._runtimes


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [None, "lost", "cancelled", "succeeded", "failed"])
async def test_release_idle_runtime_disconnects_without_stopping_sandbox(
    tmp_path: Path, status: str | None,
) -> None:
    workspace = tmp_path / "workspace"
    session_dir = workspace / "session-a"
    session_dir.mkdir(parents=True)

    provider = fake_runtime_provider(session_dir)
    disconnect_called = False
    stop_called = False
    original_stop = provider.stop

    async def disconnect() -> None:
        nonlocal disconnect_called
        disconnect_called = True

    async def tracking_stop() -> None:
        nonlocal stop_called
        stop_called = True
        await original_stop()

    provider.disconnect = disconnect  # type: ignore[attr-defined]
    provider.stop = tracking_stop  # type: ignore[assignment]

    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda sid: workspace / sid,
        sandbox_provider_factory=lambda root, sid: provider,
    )
    local_runtime = runtime.runtime_for_session("session-a")
    local_runtime.background_manager.take_agent_notifications = (  # type: ignore[method-assign]
        lambda: [] if status is None else [{"status": status}]
    )

    released = await runtime.release_idle_runtime_async("session-a")

    can_release = status not in {"succeeded", "failed"}
    assert released is can_release
    assert disconnect_called is can_release
    assert stop_called is False
    assert ("session-a" not in runtime._runtimes) is can_release


@pytest.mark.asyncio
async def test_drop_session_async_nonexistent_session_is_noop(tmp_path: Path) -> None:
    """drop_session_async on unknown session should not raise."""
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True)
    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda sid: workspace / sid,
        sandbox_provider_factory=lambda root, _sid: fake_runtime_provider(root),
    )

    await runtime.drop_session_async("nonexistent")


@pytest.mark.asyncio
async def test_drop_session_async_concurrent_delete_no_error(tmp_path: Path) -> None:
    """Concurrent drop_session_async on same session should not raise."""
    workspace = tmp_path / "workspace"
    session_dir = workspace / "session-a"
    session_dir.mkdir(parents=True)

    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda sid: workspace / sid,
        sandbox_provider_factory=lambda root, _sid: fake_runtime_provider(root),
    )
    runtime.runtime_for_session("session-a")

    await asyncio.gather(
        runtime.drop_session_async("session-a"),
        runtime.drop_session_async("session-a"),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["command", "read", "skill", "background", "stream"])
async def test_session_runtime_placement_query_does_not_block_event_loop(tmp_path, monkeypatch, operation):
    import threading
    from types import SimpleNamespace

    loop_thread = threading.get_ident()
    started = threading.Event()
    release = threading.Event()
    visits = []
    runtime = SessionExecutionRuntime(tmp_path, session_dir_resolver=lambda sid: tmp_path / sid)

    async def result(*args, **kwargs):
        assert threading.get_ident() == loop_thread, "gRPC operations must stay on the event loop"
        return "done"

    async def stream(*args, **kwargs):
        yield await result()

    fake = SimpleNamespace(run_command=result, read_file=result, run_skill_tool=result,
                           get_background_status=result, run_command_stream=stream)

    def lookup(session_id):
        visits.append((session_id, runtime._active_session.get(), threading.get_ident()))
        started.set()
        assert release.wait(2), "slow placement blocked the event loop"
        return fake

    monkeypatch.setattr(runtime, "runtime_for_session", lookup)

    async def invoke():
        with runtime.activate_session("owner-session"):
            if operation == "command":
                return await runtime.run_command("true")
            if operation == "read":
                return await runtime.read_file("/root/file")
            if operation == "skill":
                return await runtime.run_skill_tool(tmp_path, "tool", {})
            if operation == "background":
                return await runtime.get_background_status("task")
            return [chunk async for chunk in runtime.run_command_stream("true")]

    task = asyncio.create_task(invoke())
    try:
        assert await asyncio.to_thread(started.wait, 1)
        release.set()
        assert await asyncio.wait_for(task, 2) == (["done"] if operation == "stream" else "done")
        assert visits and all(sid == active == "owner-session" and thread != loop_thread
                              for sid, active, thread in visits)
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
