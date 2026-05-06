from __future__ import annotations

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
    runner = FakeCommandRunner(ExecuteResult(output="ok", exit_code=0))

    await run(
        init_script=init_script,
        workspace_dir=workspace_dir,
        solution_dir=solution_dir,
        command_runner=runner,
        timeout_seconds=7,
    )

    assert runner.calls == [
        {
            "command": "bash .agent/solution/init/run.sh",
            "cwd": str(workspace_dir),
            "timeout": 7,
            "env": {
                "WORKSPACE_DIR": ".",
                "SOLUTION_DIR": ".agent/solution",
            },
        }
    ]
    assert (workspace_dir / ".agent" / "solution" / "init" / "run.sh").is_file()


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
            command_runner=runner,
        )

    assert exc_info.value.exit_code == 2
    assert exc_info.value.stdout_tail == "x" * 2000
