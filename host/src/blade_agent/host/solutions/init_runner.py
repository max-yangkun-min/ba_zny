"""Run optional solution init scripts."""

from __future__ import annotations

import asyncio
import shlex
import shutil
from dataclasses import dataclass
from pathlib import Path

from blade_agent.core.protocols.execution import CommandRunner


@dataclass(slots=True)
class SolutionInitFailed(RuntimeError):
    exit_code: int | None
    stdout_tail: str
    stderr_tail: str
    timed_out: bool = False

    def __str__(self) -> str:
        status = "timed out" if self.timed_out else f"exit_code={self.exit_code}"
        return (
            f"solution init failed ({status}); "
            f"stdout_tail={self.stdout_tail!r}; stderr_tail={self.stderr_tail!r}"
        )

    @property
    def user_message(self) -> str:
        return (
            "方案的启动准备未完成，暂时不能使用。"
            "请联系方案作者检查初始化配置后重新发布。"
        )


def _stage_solution(solution_dir: Path, staged_solution_dir: Path) -> None:
    """把方案目录复制到运行时可见的暂存目录（同步，调用方负责开线程）。"""
    if staged_solution_dir.exists():
        shutil.rmtree(staged_solution_dir)
    staged_solution_dir.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(
        solution_dir,
        staged_solution_dir,
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
    )


async def run(
    *,
    init_script: Path,
    workspace_dir: Path,
    solution_dir: Path,
    staged_solution_dir: Path,
    staged_solution_runtime_dir: str,
    command_runner: CommandRunner,
    cwd: str | None = None,
    timeout_seconds: int = 120,
    stage_solution: bool = True,
) -> None:
    if not init_script.is_file():
        return

    if stage_solution:
        # 整棵方案目录的删除 + 复制，代价随方案大小增长，必须离开事件循环。
        await asyncio.to_thread(_stage_solution, solution_dir, staged_solution_dir)
    try:
        init_relative_path = init_script.relative_to(solution_dir)
    except ValueError:
        init_relative_path = Path("init") / init_script.name
    runtime_solution_dir = staged_solution_runtime_dir.replace("\\", "/").rstrip("/")
    command_path = f"{runtime_solution_dir}/{init_relative_path.as_posix()}"

    result = await command_runner.run_command(
        f"bash {shlex.quote(command_path)}",
        cwd=(cwd if cwd is not None else str(workspace_dir)),
        env={
            "WORKSPACE_DIR": ".",
            "SOLUTION_DIR": runtime_solution_dir,
        },
        timeout=timeout_seconds,
    )
    if result.exit_code != 0 or result.timed_out:
        raise SolutionInitFailed(
            exit_code=result.exit_code,
            stdout_tail=result.output[-2000:],
            stderr_tail="",
            timed_out=result.timed_out,
        )
