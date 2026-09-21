"""Integration tests for skill tool sandbox execution path.

Tests the full chain:
SkillKernel → LangChainToolAdapter → LocalExecutionRuntime

技能调用已迁移到 Blade CLI（blade skill run → SkillUseService → SkillKernel），
这里直接经 SkillKernel 内核方法验证沙盒执行链路。
Fake providers simulate container execution by running the langchain_runner
locally with path remapping.
"""

from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.core.runtime.types import ToolCallContext, ToolResult
from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.skills import SkillMeta, SkillRegistry
from blade_agent.host.tool_host import SkillKernel
from tests._helpers import make_skill_disk_path
from tests._helpers.fake_sandbox import fake_runtime_provider


class FakeDockerProvider:
    """Fake Docker sandbox provider for integration testing.

    Implements DepsInstallProvider so supports_deps_install() returns True.
    Runs the real langchain_runner locally with container→host path remapping.
    """

    CONTAINER_SESSION_DIR = "/root/智能助手工作空间/test-session"

    def __init__(self, root: Path) -> None:
        self._root = root
        self.execute_calls: list[dict[str, Any]] = []
        self.install_calls: list[dict[str, Any]] = []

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
                "env": dict(env or {}),
            }
        )
        # Rewrite container paths → host paths in the request JSON, then run locally
        parts = shlex.split(command)
        container_request = parts[-1]
        host_request_path = self._root / container_request.removeprefix(
            f"{self.CONTAINER_SESSION_DIR}/"
        )

        request_data = json.loads(host_request_path.read_text(encoding="utf-8"))
        original_tool_path = request_data["tool_path"]
        if original_tool_path.startswith("/opt/blade/skills/"):
            rel = original_tool_path.removeprefix("/opt/blade/skills/")
            request_data["tool_path"] = str(self._root / "skills" / rel)
        elif original_tool_path.startswith("/root/.agents/skills/"):
            rel = original_tool_path.removeprefix("/root/.agents/skills/")
            request_data["tool_path"] = str(self._root / "global-skills" / rel)
        elif original_tool_path.startswith(f"{self.CONTAINER_SESSION_DIR}/"):
            rel = original_tool_path.removeprefix(f"{self.CONTAINER_SESSION_DIR}/")
            request_data["tool_path"] = str(self._root / rel)
        host_request_path.write_text(
            json.dumps(request_data, ensure_ascii=False),
            encoding="utf-8",
        )

        host_runner = self._root / ".agent" / "runner" / "langchain_runner.py"
        proc = subprocess.run(
            [sys.executable, str(host_runner), str(host_request_path)],
            capture_output=True,
            cwd=str(self._root),
            env={**dict(os.environ), **dict(env or {})},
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


def _write_skill(
    skills_dir: Path,
    dir_name: str | Path,
    *,
    sandbox_type: str = "default",
    with_requirements: bool = False,
) -> Path:
    """Create a test skill directory with SKILL.md and tools.py."""
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {dir_name}\ndescription: 测试技能\n"
        f"sandbox:\n  type: {sandbox_type}\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(
        "from langchain_core.tools import tool\n\n"
        '@tool("add")\n'
        "def add(a: int, b: int) -> int:\n"
        '    """Add two integers."""\n'
        "    return a + b\n",
        encoding="utf-8",
    )
    if with_requirements:
        (skill_dir / "requirements.txt").write_text("requests>=2.0\n", encoding="utf-8")
    return skill_dir


def _context(cwd: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id="test-session",
        loop_name="root",
        cwd=str(cwd),
        event_handler=None,
    )


def _session_context(session_id: str, cwd: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(cwd),
        event_handler=None,
    )


async def _run_skill_tool(
    kernel: SkillKernel,
    skill_id: str,
    tool_name: str,
    args: dict[str, Any],
    context: ToolCallContext,
) -> ToolResult:
    """模拟 blade skill run 的内核路径：解析 skill → 调用 _invoke_skill_tool。"""
    session_workspace = kernel._session_workspace(context)
    session_skill_root = kernel._session_skill_root(context, session_workspace)
    meta = await kernel._resolve_skill_async(skill_id, session_skill_root, context)
    assert meta is not None, f"skill not found: {skill_id}"
    return await kernel._invoke_skill_tool(
        meta=meta,
        skill_dir=Path(meta.md_path).parent,
        requested_skill_id=skill_id,
        tool_local_name=tool_name,
        tool_args=args,
        context=context,
    )


@pytest.mark.asyncio
async def test_full_chain_run_skill_tool_docker(tmp_path: Path) -> None:
    """Full chain: SkillKernel → adapter → LocalExecutionRuntime (Docker)."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("math", "calc"))

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    result = await _run_skill_tool(
        kernel,
        "math/calc",
        "add",
        {"a": 7, "b": 3},
        _context(tmp_path),
    )

    payload = json.loads(result.output)
    assert result.is_error is False
    assert payload["result"] == 10
    assert payload["skill_id"] == "math/calc"
    assert payload["tool_name"] == "add"

    # Verify Docker path was used。解析 registry skill 前会先探测容器全局 skill
    # （会话 → 容器 → registry 的优先级），故按 python3 取真正的 skill 执行调用。
    skill_calls = [c for c in provider.execute_calls if "python3" in c["command"]]
    assert len(skill_calls) == 1
    assert skill_calls[0]["sandbox_type"] == "default"


@pytest.mark.asyncio
async def test_full_chain_run_container_global_skill_tool(tmp_path: Path) -> None:
    """Container-global skills only exist inside /root/.agents/skills and must run in Docker."""
    global_skill_dir = _write_skill(tmp_path / "global-skills", "global_calc")
    container_skill_dir = Path("/root/.agents/skills/global_calc")

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)

    result = await runtime.run_skill_tool(
        container_skill_dir,
        "add",
        {"a": 4, "b": 6},
        injections={
            "session_dir": str(tmp_path),
            "skill_state_dir": str(tmp_path / ".agents" / "skills" / "global_calc"),
        },
    )

    assert result.is_error is False
    assert json.loads(result.output) == 10
    assert global_skill_dir.exists()


@pytest.mark.asyncio
async def test_full_chain_run_skill_tool_custom_sandbox_type(tmp_path: Path) -> None:
    """Verify sandbox_type flows from SkillMeta through the full chain."""
    skills_dir = tmp_path / "skills"
    _write_skill(
        skills_dir, make_skill_disk_path("ds", "tool"), sandbox_type="data-science"
    )

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    await _run_skill_tool(
        kernel,
        "ds/tool",
        "add",
        {"a": 1, "b": 2},
        _context(tmp_path),
    )

    skill_calls = [c for c in provider.execute_calls if "python3" in c["command"]]
    assert skill_calls[0]["sandbox_type"] == "data-science"


@pytest.mark.asyncio
async def test_full_chain_deps_install_before_run(tmp_path: Path) -> None:
    """Verify install_requirements is called before skill execution."""
    skills_dir = tmp_path / "skills"
    _write_skill(
        skills_dir, make_skill_disk_path("deps", "tool"), with_requirements=True
    )

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    result = await _run_skill_tool(
        kernel,
        "deps/tool",
        "add",
        {"a": 5, "b": 5},
        _context(tmp_path),
    )

    assert result.is_error is False
    assert len(provider.install_calls) == 1
    call = provider.install_calls[0]
    assert call["cache_key"].startswith("session:tool:")
    assert call["requirements_path"].endswith("requirements.txt")
    assert call["sandbox_type"] == "default"


@pytest.mark.asyncio
async def test_deps_cache_key_changes_when_requirements_edited(tmp_path: Path) -> None:
    """Editing requirements.txt should invalidate the deps install cache."""
    skills_dir = tmp_path / "skills"
    _write_skill(
        skills_dir, make_skill_disk_path("deps", "editable"), with_requirements=True
    )

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")
    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    # First run
    await _run_skill_tool(
        kernel,
        "deps/editable",
        "add",
        {"a": 1, "b": 1},
        _context(tmp_path),
    )
    assert len(provider.install_calls) == 1
    key_before = provider.install_calls[0]["cache_key"]

    # Edit requirements.txt
    req_path = (
        tmp_path / ".agents" / "skills" / "deps" / "editable" / "requirements.txt"
    )
    req_path.write_text("requests>=2.0\nnumpy\n", encoding="utf-8")

    # Second run — cache_key should differ, triggering reinstall
    await _run_skill_tool(
        kernel,
        "deps/editable",
        "add",
        {"a": 1, "b": 1},
        _context(tmp_path),
    )
    assert len(provider.install_calls) == 2
    key_after = provider.install_calls[1]["cache_key"]

    assert key_before != key_after
    assert key_before.startswith("session:editable:")
    assert key_after.startswith("session:editable:")


@pytest.mark.asyncio
async def test_full_chain_deps_install_failure_returns_structured_error(
    tmp_path: Path,
) -> None:
    """Verify install_requirements failure produces a structured error, not an exception."""
    skills_dir = tmp_path / "skills"
    _write_skill(
        skills_dir, make_skill_disk_path("deps", "broken"), with_requirements=True
    )

    provider = FakeDockerProvider(tmp_path)

    async def failing_install(**kwargs: Any) -> None:
        raise RuntimeError("pip install failed: bad package")

    provider.install_requirements = failing_install  # type: ignore[assignment]

    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    result = await _run_skill_tool(
        kernel,
        "deps/broken",
        "add",
        {"a": 1, "b": 1},
        _context(tmp_path),
    )

    assert result.is_error is True
    error = json.loads(result.output)
    assert "依赖安装失败" in error["error"]
    assert "pip install failed" in error["error"]


@pytest.mark.asyncio
async def test_full_chain_session_dir_injection(tmp_path: Path) -> None:
    """Verify session_dir injected to runner is workspace_root, not context.cwd."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("inject", "test"))

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    # Use a subdirectory as cwd to verify it doesn't leak into session_dir
    subdir = tmp_path / "subdir"
    subdir.mkdir()

    await _run_skill_tool(
        kernel,
        "inject/test",
        "add",
        {"a": 1, "b": 1},
        _context(subdir),
    )

    # 真正的 skill 执行调用必须使用 container_session_dir 作为 cwd
    skill_calls = [c for c in provider.execute_calls if "python3" in c["command"]]
    assert skill_calls[0]["cwd"] == provider.CONTAINER_SESSION_DIR


# ---------------------------------------------------------------------------
# 本地模式测试：验证非 Docker 环境下行为正确
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_skill_lookup_independent_of_cwd_docker(tmp_path: Path) -> None:
    """Skill discovery works regardless of context.cwd — uses runtime_resolver."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("cwd", "test"))

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    # cwd is a completely unrelated directory
    unrelated = tmp_path / "somewhere" / "else"
    unrelated.mkdir(parents=True)

    result = await _run_skill_tool(
        kernel,
        "cwd/test",
        "add",
        {"a": 3, "b": 4},
        _context(unrelated),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    assert payload["result"] == 7


@pytest.mark.asyncio
async def test_skill_lookup_independent_of_cwd_local(tmp_path: Path) -> None:
    """Local mode: skill discovery works regardless of context.cwd when no runtime_resolver."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "cwd_local")

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    registry = SkillRegistry(skills_dir, registry_url="")
    kernel = SkillKernel(registry, runtime)

    # cwd 为无关目录
    unrelated = tmp_path / "random" / "path"
    unrelated.mkdir(parents=True)

    result = await _run_skill_tool(
        kernel,
        "cwd_local",
        "add",
        {"a": 10, "b": 20},
        _context(unrelated),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    assert payload["result"] == 30


@pytest.mark.asyncio
async def test_fake_sandbox_run_skill_tool(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "local_calc")

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    registry = SkillRegistry(skills_dir, registry_url="")

    kernel = SkillKernel(registry, runtime)

    result = await _run_skill_tool(
        kernel,
        "local_calc",
        "add",
        {"a": 100, "b": 200},
        _context(tmp_path),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    assert payload["result"] == 300

    assert runtime.sandbox.supports_deps_install()


@pytest.mark.asyncio
async def test_local_mode_skill_env_injection(tmp_path: Path) -> None:
    """Local mode: env_resolver 的值通过子进程 env 注入，skill 代码用 os.environ 读到。"""
    skills_dir = tmp_path / "skills"
    skill_dir = _write_skill(skills_dir, "env_reader")
    (skill_dir / "tools.py").write_text(
        "import os\n"
        "from langchain_core.tools import tool\n\n"
        '@tool("read_env")\n'
        "def read_env() -> str:\n"
        '    """Read an injected env var."""\n'
        '    return os.environ.get("API_KEY", "MISSING")\n',
        encoding="utf-8",
    )

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    registry = SkillRegistry(skills_dir, registry_url="")
    kernel = SkillKernel(
        registry,
        runtime,
        env_resolver=lambda session_id, skill_id: {"API_KEY": "skill-secret"},
    )

    result = await _run_skill_tool(
        kernel,
        "env_reader",
        "read_env",
        {},
        _context(tmp_path),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    assert payload["result"] == "skill-secret"


@pytest.mark.asyncio
async def test_local_mode_session_dir_is_workspace_root(tmp_path: Path) -> None:
    """Local mode: session_dir injected to runner equals workspace_root, not context.cwd."""
    skills_dir = tmp_path / "skills"
    skill_dir = _write_skill(skills_dir, "dir_test")

    # 用一个能记录 injections 的 tools.py，通过返回值验证 session_dir
    (skill_dir / "tools.py").write_text(
        "import os\n"
        "from typing import Annotated\n"
        "from langchain_core.tools import tool, InjectedToolArg\n\n"
        "@tool\n"
        "def get_session_dir(\n"
        "    session_dir: Annotated[str, InjectedToolArg],\n"
        ") -> str:\n"
        '    """Return injected session_dir."""\n'
        "    return session_dir\n",
        encoding="utf-8",
    )

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    registry = SkillRegistry(skills_dir, registry_url="")
    kernel = SkillKernel(registry, runtime)

    # cwd 设为子目录，验证不会泄漏
    subdir = tmp_path / "deep" / "subdir"
    subdir.mkdir(parents=True)

    result = await _run_skill_tool(
        kernel,
        "dir_test",
        "get_session_dir",
        {},
        _context(subdir),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    # session_dir 应该是 workspace_root（tmp_path），而不是 subdir
    assert payload["result"] == str(tmp_path)


@pytest.mark.asyncio
async def test_local_mode_injects_workspace_cwd_and_skill_state_dir(
    tmp_path: Path,
) -> None:
    sessions_root = tmp_path / "sessions"
    session_id = "session-local"
    user_workspace = sessions_root / session_id / "workspace"
    skill_root = user_workspace / ".agents" / "skills"
    skill_dir = _write_skill(skill_root, make_skill_disk_path("local", "state"))
    (skill_dir / "SKILL.md").write_text(
        "---\nname: local/state\ndescription: 测试技能\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(
        "import os\n"
        "from typing import Annotated\n"
        "from langchain_core.tools import InjectedToolArg, tool\n\n"
        '@tool("inspect_env")\n'
        "def inspect_env(\n"
        "    session_dir: Annotated[str, InjectedToolArg],\n"
        "    skill_state_dir: Annotated[str, InjectedToolArg],\n"
        ") -> dict:\n"
        '    """Return cwd/env/injected paths."""\n'
        "    return {\n"
        '        "cwd": os.getcwd(),\n'
        '        "session_dir": session_dir,\n'
        '        "skill_state_dir": skill_state_dir,\n'
        '        "session_dir_env": os.environ.get("SESSION_DIR"),\n'
        '        "skill_state_dir_env": os.environ.get("SKILL_STATE_DIR"),\n'
        "    }\n",
        encoding="utf-8",
    )

    runtime = LocalExecutionRuntime(
        user_workspace, provider=fake_runtime_provider(user_workspace)
    )
    registry = SkillRegistry(tmp_path / "builtin", registry_url="")
    kernel = SkillKernel(
        registry,
        runtime,
        session_workspace_resolver=lambda _: user_workspace,
        session_skill_root_resolver=lambda _: skill_root,
    )

    nested_cwd = user_workspace / "nested" / "cwd"
    nested_cwd.mkdir(parents=True, exist_ok=True)

    result = await _run_skill_tool(
        kernel,
        "local/state",
        "inspect_env",
        {},
        _session_context(session_id, nested_cwd),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    expected_state_dir = str(skill_dir)
    assert payload["result"] == {
        "cwd": str(user_workspace),
        "session_dir": str(user_workspace),
        "skill_state_dir": expected_state_dir,
        "session_dir_env": str(user_workspace),
        "skill_state_dir_env": expected_state_dir,
    }


@pytest.mark.asyncio
async def test_docker_mode_injects_container_skill_state_dir(tmp_path: Path) -> None:
    sessions_root = tmp_path / "sessions"
    session_id = "session-docker"
    user_workspace = sessions_root / session_id / "workspace"
    skill_root = user_workspace / ".agents" / "skills"
    skill_dir = _write_skill(skill_root, make_skill_disk_path("docker", "state"))
    (skill_dir / "SKILL.md").write_text(
        "---\nname: docker/state\ndescription: 测试技能\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(
        "import os\n"
        "from typing import Annotated\n"
        "from langchain_core.tools import InjectedToolArg, tool\n\n"
        '@tool("inspect_env")\n'
        "def inspect_env(\n"
        "    session_dir: Annotated[str, InjectedToolArg],\n"
        "    skill_state_dir: Annotated[str, InjectedToolArg],\n"
        ") -> dict:\n"
        '    """Return injected container paths."""\n'
        "    return {\n"
        '        "session_dir": session_dir,\n'
        '        "skill_state_dir": skill_state_dir,\n'
        '        "session_dir_env": os.environ.get("SESSION_DIR"),\n'
        '        "skill_state_dir_env": os.environ.get("SKILL_STATE_DIR"),\n'
        "    }\n",
        encoding="utf-8",
    )

    provider = FakeDockerProvider(user_workspace)
    runtime = LocalExecutionRuntime(user_workspace, provider=provider)
    registry = SkillRegistry(tmp_path / "builtin", registry_url="")
    kernel = SkillKernel(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
        session_workspace_resolver=lambda _: user_workspace,
        session_skill_root_resolver=lambda _: skill_root,
    )

    result = await _run_skill_tool(
        kernel,
        "docker/state",
        "inspect_env",
        {},
        _session_context(session_id, user_workspace / "subdir"),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    expected_state_dir = (
        "/root/智能助手工作空间/test-session/.agents/skills/docker/state"
    )
    assert payload["result"] == {
        "session_dir": "/root/智能助手工作空间/test-session",
        "skill_state_dir": expected_state_dir,
        "session_dir_env": "/root/智能助手工作空间/test-session",
        "skill_state_dir_env": expected_state_dir,
    }
    skill_calls = [c for c in provider.execute_calls if "python3" in c["command"]]
    assert skill_calls[0]["env"] == {
        "SESSION_DIR": "/root/智能助手工作空间/test-session",
        "SKILL_STATE_DIR": expected_state_dir,
    }


@pytest.mark.asyncio
async def test_fake_sandbox_with_requirements_runs_skill(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "deps_local", with_requirements=True)

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    registry = SkillRegistry(skills_dir, registry_url="")
    kernel = SkillKernel(registry, runtime)

    result = await _run_skill_tool(
        kernel,
        "deps_local",
        "add",
        {"a": 1, "b": 1},
        _context(tmp_path),
    )

    assert result.is_error is False
    assert runtime.sandbox.supports_deps_install()


class _CatRuntime:
    """只实现 run_command 的最小运行时，模拟容器内 cat SKILL.md。"""

    def __init__(self, content: str) -> None:
        self.content = content
        self.commands: list[str] = []

    async def run_command(self, command: str, *, timeout: float = 120) -> ExecuteResult:
        self.commands.append(command)
        return ExecuteResult(output=self.content, exit_code=0)


@pytest.mark.asyncio
async def test_read_skill_md_host_source_reads_server_file(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    skill_dir = _write_skill(skills_dir, "host_read")
    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    kernel = SkillKernel(SkillRegistry(skills_dir, registry_url=""), runtime)
    md_path = skill_dir / "SKILL.md"

    content = await kernel._read_skill_md(
        "test-session",
        SkillMeta(skill_id="host_read", md_path=str(md_path), source_kind="host"),
    )

    assert content == md_path.read_text(encoding="utf-8")


@pytest.mark.asyncio
async def test_read_skill_md_container_source_uses_runtime_exec(tmp_path: Path) -> None:
    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    cat_runtime = _CatRuntime("---\nname: in-container\n---\nbody\n")
    kernel = SkillKernel(
        SkillRegistry(tmp_path / "skills", registry_url=""),
        runtime,
        runtime_resolver=lambda _session_id: cat_runtime,
    )

    content = await kernel._read_skill_md(
        "test-session",
        SkillMeta(
            skill_id="in-container",
            md_path="/root/.agents/skills/in-container/SKILL.md",
            source_kind="container",
        ),
    )

    assert content == "---\nname: in-container\n---\nbody\n"
    assert cat_runtime.commands == [
        "cat /root/.agents/skills/in-container/SKILL.md"
    ]


@pytest.mark.asyncio
async def test_read_skill_md_container_source_without_runtime_returns_empty(
    tmp_path: Path,
) -> None:
    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    kernel = SkillKernel(SkillRegistry(tmp_path / "skills", registry_url=""), runtime)

    content = await kernel._read_skill_md(
        "test-session",
        SkillMeta(
            skill_id="in-container",
            md_path="/root/.agents/skills/in-container/SKILL.md",
            source_kind="container",
        ),
    )

    assert content == ""
