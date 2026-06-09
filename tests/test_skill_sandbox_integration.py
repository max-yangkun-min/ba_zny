"""Integration tests for skill tool sandbox execution path.

Tests the full chain:
SkillToolProvider → LangChainToolAdapter → LocalExecutionRuntime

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
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.tool_host import SkillToolProvider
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
        self.execute_calls.append({
            "command": command,
            "cwd": cwd,
            "sandbox_type": sandbox_type,
            "env": dict(env or {}),
        })
        # Rewrite container paths → host paths in the request JSON, then run locally
        parts = shlex.split(command)
        container_request = parts[-1]
        host_request_path = self._root / container_request.removeprefix(f"{self.CONTAINER_SESSION_DIR}/")

        request_data = json.loads(host_request_path.read_text(encoding="utf-8"))
        original_tool_path = request_data["tool_path"]
        if original_tool_path.startswith("/opt/blade/skills/"):
            rel = original_tool_path.removeprefix("/opt/blade/skills/")
            request_data["tool_path"] = str(self._root / "skills" / rel)
        elif original_tool_path.startswith(f"{self.CONTAINER_SESSION_DIR}/"):
            rel = original_tool_path.removeprefix(f"{self.CONTAINER_SESSION_DIR}/")
            request_data["tool_path"] = str(self._root / rel)
        host_request_path.write_text(
            json.dumps(request_data, ensure_ascii=False), encoding="utf-8",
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
        self.install_calls.append({
            "cache_key": cache_key,
            "sandbox_type": sandbox_type,
            "requirements_path": requirements_path,
            "pyproject_path": pyproject_path,
        })


class MissingResultDockerProvider(FakeDockerProvider):
    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        del timeout
        self.execute_calls.append({
            "command": command,
            "cwd": cwd,
            "sandbox_type": sandbox_type,
            "env": dict(env or {}),
        })
        return ExecuteResult(
            output="PermissionError: [Errno 13] Permission denied while writing result file",
            exit_code=1,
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
        'from langchain_core.tools import tool\n\n'
        '@tool("add")\n'
        'def add(a: int, b: int) -> int:\n'
        '    """Add two integers."""\n'
        '    return a + b\n',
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


@pytest.mark.asyncio
async def test_full_chain_run_skill_tool_docker(tmp_path: Path) -> None:
    """Full chain: SkillToolProvider → adapter → LocalExecutionRuntime (Docker)."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("math", "calc"))

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    def runtime_resolver(session_id: str) -> LocalExecutionRuntime:
        return runtime

    skill_provider = SkillToolProvider(
        registry,
        runtime,
        runtime_resolver=runtime_resolver,
    )

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "math/calc", "tool_name": "add", "args": {"a": 7, "b": 3}},
        context=_context(tmp_path),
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
async def test_full_chain_run_skill_tool_custom_sandbox_type(tmp_path: Path) -> None:
    """Verify sandbox_type flows from SkillMeta through the full chain."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("ds", "tool"), sandbox_type="data-science")

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    skill_provider = SkillToolProvider(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "ds/tool", "tool_name": "add", "args": {"a": 1, "b": 2}},
        context=_context(tmp_path),
    )

    skill_calls = [c for c in provider.execute_calls if "python3" in c["command"]]
    assert skill_calls[0]["sandbox_type"] == "data-science"


@pytest.mark.asyncio
async def test_full_chain_deps_install_before_run(tmp_path: Path) -> None:
    """Verify install_requirements is called before skill execution."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("deps", "tool"), with_requirements=True)

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    skill_provider = SkillToolProvider(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "deps/tool", "tool_name": "add", "args": {"a": 5, "b": 5}},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert len(provider.install_calls) == 1
    call = provider.install_calls[0]
    assert call["cache_key"].startswith("builtin:tool:")
    assert call["requirements_path"].endswith("requirements.txt")
    assert call["sandbox_type"] == "default"


@pytest.mark.asyncio
async def test_deps_cache_key_changes_when_requirements_edited(tmp_path: Path) -> None:
    """Editing requirements.txt should invalidate the deps install cache."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("deps", "editable"), with_requirements=True)

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")
    skill_provider = SkillToolProvider(
        registry, runtime,
        runtime_resolver=lambda _: runtime,
    )

    # First run
    await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "deps/editable", "tool_name": "add", "args": {"a": 1, "b": 1}},
        context=_context(tmp_path),
    )
    assert len(provider.install_calls) == 1
    key_before = provider.install_calls[0]["cache_key"]

    # Edit requirements.txt
    req_path = skills_dir / make_skill_disk_path("deps", "editable") / "requirements.txt"
    req_path.write_text("requests>=2.0\nnumpy\n", encoding="utf-8")

    # Second run — cache_key should differ, triggering reinstall
    await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "deps/editable", "tool_name": "add", "args": {"a": 1, "b": 1}},
        context=_context(tmp_path),
    )
    assert len(provider.install_calls) == 2
    key_after = provider.install_calls[1]["cache_key"]

    assert key_before != key_after
    assert key_before.startswith("builtin:editable:")
    assert key_after.startswith("builtin:editable:")


@pytest.mark.asyncio
async def test_full_chain_deps_install_failure_returns_structured_error(tmp_path: Path) -> None:
    """Verify install_requirements failure produces a structured error, not an exception."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("deps", "broken"), with_requirements=True)

    provider = FakeDockerProvider(tmp_path)

    async def failing_install(**kwargs: Any) -> None:
        raise RuntimeError("pip install failed: bad package")

    provider.install_requirements = failing_install  # type: ignore[assignment]

    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    skill_provider = SkillToolProvider(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "deps/broken", "tool_name": "add", "args": {"a": 1, "b": 1}},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    error = json.loads(result.output)
    assert "依赖安装失败" in error["error"]
    assert "pip install failed" in error["error"]


@pytest.mark.asyncio
async def test_full_chain_list_skill_tools_docker(tmp_path: Path) -> None:
    """ListSkillTools should work through Docker describe action."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("list", "demo"))

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    skill_provider = SkillToolProvider(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    result = await skill_provider.call_tool(
        "ListSkillTools",
        {"skill_id": "list/demo"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    assert payload["skill_id"] == "list/demo"
    tools = payload["tools"]
    assert len(tools) >= 1
    assert tools[0]["name"] == "add"


@pytest.mark.asyncio
async def test_list_skill_tools_docker_failure_returns_structured_error(tmp_path: Path) -> None:
    """Docker describe failure should return a structured error instead of host fallback."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("list", "broken"), with_requirements=True)

    provider = FakeDockerProvider(tmp_path)

    async def failing_install(**kwargs: Any) -> None:
        raise RuntimeError("pip install failed: list path")

    provider.install_requirements = failing_install  # type: ignore[assignment]

    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    skill_provider = SkillToolProvider(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    result = await skill_provider.call_tool(
        "ListSkillTools",
        {"skill_id": "list/broken"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    error = json.loads(result.output)
    assert "技能工具读取失败" in error["error"]
    assert "依赖安装失败" in error["error"]
    assert "pip install failed" in error["error"]


@pytest.mark.asyncio
async def test_list_skill_tools_docker_missing_result_surfaces_exec_output(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("list", "missing-result"))

    provider = MissingResultDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    skill_provider = SkillToolProvider(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    result = await skill_provider.call_tool(
        "ListSkillTools",
        {"skill_id": "list/missing-result"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    error = json.loads(result.output)
    assert "技能工具读取失败" in error["error"]
    assert "沙盒未生成工具定义结果" in error["error"]
    assert "PermissionError" in error["error"]


@pytest.mark.asyncio
async def test_full_chain_session_dir_injection(tmp_path: Path) -> None:
    """Verify session_dir injected to runner is workspace_root, not context.cwd."""
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, make_skill_disk_path("inject", "test"))

    provider = FakeDockerProvider(tmp_path)
    runtime = LocalExecutionRuntime(tmp_path, provider=provider)
    registry = SkillRegistry(skills_dir, registry_url="")

    skill_provider = SkillToolProvider(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    # Use a subdirectory as cwd to verify it doesn't leak into session_dir
    subdir = tmp_path / "subdir"
    subdir.mkdir()

    await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "inject/test", "tool_name": "add", "args": {"a": 1, "b": 1}},
        context=_context(subdir),
    )

    # Check the request JSON that was sent to the runner
    # The runner was already invoked and files cleaned up, but we can verify
    # via the execute_command call that used container_session_dir
    assert provider.execute_calls[0]["cwd"] == provider.CONTAINER_SESSION_DIR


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

    skill_provider = SkillToolProvider(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
    )

    # cwd is a completely unrelated directory
    unrelated = tmp_path / "somewhere" / "else"
    unrelated.mkdir(parents=True)

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "cwd/test", "tool_name": "add", "args": {"a": 3, "b": 4}},
        context=_context(unrelated),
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
    skill_provider = SkillToolProvider(registry, runtime)

    # cwd 为无关目录
    unrelated = tmp_path / "random" / "path"
    unrelated.mkdir(parents=True)

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "cwd_local", "tool_name": "add", "args": {"a": 10, "b": 20}},
        context=_context(unrelated),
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

    skill_provider = SkillToolProvider(registry, runtime)

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "local_calc", "tool_name": "add", "args": {"a": 100, "b": 200}},
        context=_context(tmp_path),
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
        'import os\n'
        'from langchain_core.tools import tool\n\n'
        '@tool("read_env")\n'
        'def read_env() -> str:\n'
        '    """Read an injected env var."""\n'
        '    return os.environ.get("API_KEY", "MISSING")\n',
        encoding="utf-8",
    )

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    registry = SkillRegistry(skills_dir, registry_url="")
    skill_provider = SkillToolProvider(
        registry,
        runtime,
        env_resolver=lambda session_id, skill_id: {"API_KEY": "skill-secret"},
    )

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "env_reader", "tool_name": "read_env", "args": {}},
        context=_context(tmp_path),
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
        'import os\n'
        'from typing import Annotated\n'
        'from langchain_core.tools import tool, InjectedToolArg\n\n'
        '@tool\n'
        'def get_session_dir(\n'
        '    session_dir: Annotated[str, InjectedToolArg],\n'
        ') -> str:\n'
        '    """Return injected session_dir."""\n'
        '    return session_dir\n',
        encoding="utf-8",
    )

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    registry = SkillRegistry(skills_dir, registry_url="")
    skill_provider = SkillToolProvider(registry, runtime)

    # cwd 设为子目录，验证不会泄漏
    subdir = tmp_path / "deep" / "subdir"
    subdir.mkdir(parents=True)

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "dir_test", "tool_name": "get_session_dir", "args": {}},
        context=_context(subdir),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    # session_dir 应该是 workspace_root（tmp_path），而不是 subdir
    assert payload["result"] == str(tmp_path)


@pytest.mark.asyncio
async def test_local_mode_injects_workspace_cwd_and_skill_state_dir(tmp_path: Path) -> None:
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
        'import os\n'
        'from typing import Annotated\n'
        'from langchain_core.tools import InjectedToolArg, tool\n\n'
        '@tool("inspect_env")\n'
        'def inspect_env(\n'
        '    session_dir: Annotated[str, InjectedToolArg],\n'
        '    skill_state_dir: Annotated[str, InjectedToolArg],\n'
        ') -> dict:\n'
        '    """Return cwd/env/injected paths."""\n'
        '    return {\n'
        '        "cwd": os.getcwd(),\n'
        '        "session_dir": session_dir,\n'
        '        "skill_state_dir": skill_state_dir,\n'
        '        "session_dir_env": os.environ.get("SESSION_DIR"),\n'
        '        "skill_state_dir_env": os.environ.get("SKILL_STATE_DIR"),\n'
        '    }\n',
        encoding="utf-8",
    )

    runtime = LocalExecutionRuntime(user_workspace, provider=fake_runtime_provider(user_workspace))
    registry = SkillRegistry(tmp_path / "builtin", registry_url="")
    skill_provider = SkillToolProvider(
        registry,
        runtime,
        session_workspace_resolver=lambda _: user_workspace,
        session_skill_root_resolver=lambda _: skill_root,
    )

    nested_cwd = user_workspace / "nested" / "cwd"
    nested_cwd.mkdir(parents=True, exist_ok=True)

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "local/state", "tool_name": "inspect_env", "args": {}},
        context=_session_context(session_id, nested_cwd),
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
        'import os\n'
        'from typing import Annotated\n'
        'from langchain_core.tools import InjectedToolArg, tool\n\n'
        '@tool("inspect_env")\n'
        'def inspect_env(\n'
        '    session_dir: Annotated[str, InjectedToolArg],\n'
        '    skill_state_dir: Annotated[str, InjectedToolArg],\n'
        ') -> dict:\n'
        '    """Return injected container paths."""\n'
        '    return {\n'
        '        "session_dir": session_dir,\n'
        '        "skill_state_dir": skill_state_dir,\n'
        '        "session_dir_env": os.environ.get("SESSION_DIR"),\n'
        '        "skill_state_dir_env": os.environ.get("SKILL_STATE_DIR"),\n'
        '    }\n',
        encoding="utf-8",
    )

    provider = FakeDockerProvider(user_workspace)
    runtime = LocalExecutionRuntime(user_workspace, provider=provider)
    registry = SkillRegistry(tmp_path / "builtin", registry_url="")
    skill_provider = SkillToolProvider(
        registry,
        runtime,
        runtime_resolver=lambda _: runtime,
        session_workspace_resolver=lambda _: user_workspace,
        session_skill_root_resolver=lambda _: skill_root,
    )

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "docker/state", "tool_name": "inspect_env", "args": {}},
        context=_session_context(session_id, user_workspace / "subdir"),
    )

    assert result.is_error is False
    payload = json.loads(result.output)
    expected_state_dir = "/root/智能助手工作空间/test-session/.agents/skills/docker/state"
    assert payload["result"] == {
        "session_dir": "/root/智能助手工作空间/test-session",
        "skill_state_dir": expected_state_dir,
        "session_dir_env": "/root/智能助手工作空间/test-session",
        "skill_state_dir_env": expected_state_dir,
    }
    assert provider.execute_calls[0]["env"] == {
        "SESSION_DIR": "/root/智能助手工作空间/test-session",
        "SKILL_STATE_DIR": expected_state_dir,
    }


@pytest.mark.asyncio
async def test_fake_sandbox_with_requirements_runs_skill(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    _write_skill(skills_dir, "deps_local", with_requirements=True)

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    registry = SkillRegistry(skills_dir, registry_url="")
    skill_provider = SkillToolProvider(registry, runtime)

    result = await skill_provider.call_tool(
        "RunSkillTool",
        {"skill_id": "deps_local", "tool_name": "add", "args": {"a": 1, "b": 1}},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert runtime.sandbox.supports_deps_install()
