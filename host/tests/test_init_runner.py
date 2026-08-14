from __future__ import annotations

import contextlib
from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.host.solutions.init_runner import SolutionInitFailed, run


class FakeCommandRunner:
    def __init__(self, result: ExecuteResult) -> None:
        self.result = result
        self.calls: list[dict[str, object]] = []

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: dict[str, str] | None = None,
    ) -> ExecuteResult:
        self.calls.append({"command": command, "cwd": cwd, "timeout": timeout, "env": env})
        return self.result


@pytest.mark.asyncio
async def test_run_skips_missing_init_script(tmp_path: Path) -> None:
    runner = FakeCommandRunner(ExecuteResult(output="", exit_code=0))

    await run(
        init_script=tmp_path / "solution" / "init" / "run.sh",
        workspace_dir=tmp_path / "workspace",
        solution_dir=tmp_path / "solution",
        staged_solution_dir=tmp_path / "runtime" / "solution",
        staged_solution_runtime_dir="/root/.blade/runtime/session-1/solution",
        command_runner=runner,
    )

    assert runner.calls == []


@pytest.mark.asyncio
async def test_run_executes_script_with_expected_cwd_env_and_timeout(tmp_path: Path) -> None:
    solution_dir = tmp_path / "solution"
    init_script = solution_dir / "init" / "run.sh"
    init_script.parent.mkdir(parents=True)
    init_script.write_text("#!/usr/bin/env bash\n", encoding="utf-8")
    workspace_dir = tmp_path / "workspace"
    staged_solution_dir = tmp_path / "runtime" / "solution"
    runner = FakeCommandRunner(ExecuteResult(output="ok", exit_code=0))

    await run(
        init_script=init_script,
        workspace_dir=workspace_dir,
        solution_dir=solution_dir,
        staged_solution_dir=staged_solution_dir,
        staged_solution_runtime_dir="/root/.blade/runtime/session-1/solution",
        command_runner=runner,
        timeout_seconds=7,
    )

    assert runner.calls == [
        {
            "command": "bash /root/.blade/runtime/session-1/solution/init/run.sh",
            "cwd": str(workspace_dir),
            "timeout": 7,
            "env": {
                "WORKSPACE_DIR": ".",
                "SOLUTION_DIR": "/root/.blade/runtime/session-1/solution",
            },
        }
    ]
    assert staged_solution_dir.joinpath("init/run.sh").is_file()
    assert not (workspace_dir / ".agent").exists()


@pytest.mark.asyncio
async def test_run_raises_on_nonzero_exit_with_output_tail(tmp_path: Path) -> None:
    init_script = tmp_path / "solution" / "init" / "run.sh"
    init_script.parent.mkdir(parents=True)
    init_script.write_text("#!/usr/bin/env bash\n", encoding="utf-8")
    runner = FakeCommandRunner(ExecuteResult(output="x" * 2100, exit_code=2))

    with pytest.raises(SolutionInitFailed) as exc_info:
        await run(
            init_script=init_script,
            workspace_dir=tmp_path / "workspace",
            solution_dir=tmp_path / "solution",
            staged_solution_dir=tmp_path / "runtime" / "solution",
            staged_solution_runtime_dir="/root/.blade/runtime/session-1/solution",
            command_runner=runner,
        )

    assert exc_info.value.exit_code == 2
    assert exc_info.value.stdout_tail == "x" * 2000


def test_solution_init_failed_survives_context_manager_propagation() -> None:
    @contextlib.contextmanager
    def active_session():
        yield

    with pytest.raises(SolutionInitFailed) as exc_info:
        with active_session():
            raise SolutionInitFailed(
                exit_code=1,
                stdout_tail="install: cannot stat '/solution/bin/tool'",
                stderr_tail="",
            )

    assert exc_info.value.exit_code == 1
    assert "请联系方案作者" in exc_info.value.user_message
