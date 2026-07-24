from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.host.solutions import init_runner


class _FakeRunner:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ) -> ExecuteResult:
        self.calls.append(
            {
                "command": command,
                "cwd": cwd,
                "timeout": timeout,
                "env": dict(env or {}),
            },
        )
        return ExecuteResult(output="", exit_code=0, timed_out=False)


@pytest.mark.asyncio
async def test_solution_init_defaults_to_absolute_workspace_cwd(tmp_path: Path) -> None:
    workspace_dir = tmp_path / "session" / "workspace"
    workspace_dir.mkdir(parents=True)
    solution_dir = tmp_path / "solution"
    init_dir = solution_dir / "init"
    init_dir.mkdir(parents=True)
    init_script = init_dir / "run.sh"
    init_script.write_text("#!/usr/bin/env bash\necho init\n", encoding="utf-8")
    staged_solution_dir = tmp_path / "runtime" / "solution"

    runner = _FakeRunner()
    await init_runner.run(
        init_script=init_script,
        workspace_dir=workspace_dir,
        solution_dir=solution_dir,
        staged_solution_dir=staged_solution_dir,
        staged_solution_runtime_dir="/root/.blade/runtime/session-1/solution",
        command_runner=runner,
    )

    assert len(runner.calls) == 1
    assert runner.calls[0]["cwd"] == str(workspace_dir)
    assert runner.calls[0]["command"] == (
        "bash /root/.blade/runtime/session-1/solution/init/run.sh"
    )
    assert runner.calls[0]["env"] == {
        "WORKSPACE_DIR": ".",
        "SOLUTION_DIR": "/root/.blade/runtime/session-1/solution",
    }
    assert staged_solution_dir.joinpath("init/run.sh").is_file()
    assert not (workspace_dir / ".agent").exists()


@pytest.mark.asyncio
async def test_solution_init_supports_relative_cwd_override(tmp_path: Path) -> None:
    workspace_dir = tmp_path / "session" / "workspace"
    workspace_dir.mkdir(parents=True)
    solution_dir = tmp_path / "solution"
    init_dir = solution_dir / "init"
    init_dir.mkdir(parents=True)
    init_script = init_dir / "run.sh"
    init_script.write_text("#!/usr/bin/env bash\necho init\n", encoding="utf-8")
    staged_solution_dir = tmp_path / "runtime" / "solution"

    runner = _FakeRunner()
    await init_runner.run(
        init_script=init_script,
        workspace_dir=workspace_dir,
        solution_dir=solution_dir,
        staged_solution_dir=staged_solution_dir,
        staged_solution_runtime_dir="/root/.blade/runtime/session-1/solution",
        command_runner=runner,
        cwd=".",
    )

    assert len(runner.calls) == 1
    assert runner.calls[0]["cwd"] == "."
