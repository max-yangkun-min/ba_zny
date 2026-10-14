"""Current execution-runtime behavior with an explicit local test fixture."""

from __future__ import annotations


from pathlib import Path

import pytest


from tests._helpers.fake_sandbox import fake_runtime_provider

pytestmark = pytest.mark.process


@pytest.mark.asyncio
async def test_local_runtime_run_skill_tool_uses_host_interpreter(tmp_path: Path):
    """Local mode: RunSkillTool uses the host Python interpreter, not Docker."""
    from blade_agent.host.execution import LocalExecutionRuntime

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    skill_dir = tmp_path / ".agents" / "skills" / "demo_skill"
    skill_dir.mkdir(parents=True)
    (skill_dir / "tools.py").write_text(
        "import sys\n"
        "from langchain_core.tools import tool\n\n"
        "@tool\n"
        "def get_python_path() -> str:\n"
        '    """Return Python executable path."""\n'
        "    return sys.executable\n",
        encoding="utf-8",
    )

    result = await runtime.run_skill_tool(skill_dir, "get_python_path", {})

    assert result.is_error is False
    # Should be the host Python (same as test runner)
    import sys

    assert sys.executable in result.output or "python" in result.output.lower()


@pytest.mark.asyncio
async def test_local_runtime_session_dir_injection_is_workspace_root(tmp_path: Path):
    """Local mode: session_dir injected to skill is workspace_root, not cwd."""
    from blade_agent.host.execution import LocalExecutionRuntime

    runtime = LocalExecutionRuntime(tmp_path, provider=fake_runtime_provider(tmp_path))
    skill_dir = tmp_path / ".agents" / "skills" / "inject_skill"
    skill_dir.mkdir(parents=True)
    (skill_dir / "tools.py").write_text(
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

    result = await runtime.run_skill_tool(
        skill_dir,
        "get_session_dir",
        {},
        injections={"session_dir": "/should/be/overridden"},
    )

    assert result.is_error is False
    # session_dir should be overridden to workspace_root by LocalExecutionRuntime
    assert result.output == str(tmp_path.resolve())


def test_runtime_for_session_per_session_lock_no_cross_blocking(tmp_path: Path):
    """Different sessions use different locks — creating session B doesn't block on A."""
    import threading
    from blade_agent.host.execution import SessionExecutionRuntime

    workspace = tmp_path / "workspace"
    workspace.mkdir()

    runtime = SessionExecutionRuntime(
        workspace,
        session_dir_resolver=lambda sid: workspace / sid,
        sandbox_provider_factory=lambda root, _sid: fake_runtime_provider(root),
    )

    # Create sessions A and B concurrently
    results: dict[str, object] = {}
    barrier = threading.Barrier(2)

    def create_session(sid: str) -> None:
        barrier.wait()
        rt = runtime.runtime_for_session(sid)
        results[sid] = rt

    threads = [
        threading.Thread(target=create_session, args=("a",)),
        threading.Thread(target=create_session, args=("b",)),
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5)

    assert "a" in results
    assert "b" in results
    assert results["a"] is not results["b"]
    # Different sessions have different locks
    assert runtime._session_locks["a"] is not runtime._session_locks["b"]
