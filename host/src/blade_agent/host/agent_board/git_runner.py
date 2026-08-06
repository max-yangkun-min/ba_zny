"""Where the platform runs its own Git maintenance commands."""

from __future__ import annotations

import asyncio
import shlex
import subprocess
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Protocol

from blade_agent.core.protocols.execution import ExecuteResult

# 平台侧的仓库维护操作一律不执行仓库自带的钩子：钩子由项目内容决定，
# 不该由平台代它运行（`worktree add` 也会触发 post-checkout）。
_NO_HOOKS = ("-c", "core.hooksPath=/dev/null")
_TIMEOUT_SECONDS = 120.0
_TIMEOUT_MESSAGE = "Git 操作超时，请稍后重试"

SandboxExecute = Callable[[str, str, float], Awaitable[ExecuteResult]]


class GitRunner(Protocol):
    """Run git for the platform, wherever the user's repository is reachable."""

    def path(self, value: Path) -> str:
        """Render a host path the way this runner's git will read it."""

    async def run(self, cwd: Path, *args: str, check: bool = True) -> str: ...


class LocalGitRunner:
    """Run git in the server process, against host paths.

    留给没有容器沙盒可借的场景：测试，以及 daemon/本地运行时。这些场景里服务端和
    智能体看到的是同一个文件系统，不存在路径视角问题。
    """

    def path(self, value: Path) -> str:
        return str(value)

    async def run(self, cwd: Path, *args: str, check: bool = True) -> str:
        return await asyncio.to_thread(self._run_blocking, cwd, args, check)

    def _run_blocking(self, cwd: Path, args: tuple[str, ...], check: bool) -> str:
        try:
            result = subprocess.run(
                ["git", "-C", str(cwd), *_NO_HOOKS, *args],
                capture_output=True,
                text=True,
                timeout=_TIMEOUT_SECONDS,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            # 超时按普通 Git 失败处理，调用方的错误分支才能接住并做清理。
            raise RuntimeError(_TIMEOUT_MESSAGE) from exc
        if check and result.returncode != 0:
            detail = result.stderr.strip() or result.stdout.strip() or "Git 操作失败"
            raise RuntimeError(detail)
        return result.stdout.strip() if result.returncode == 0 else ""


class SandboxGitRunner:
    """Run git inside the user's sandbox, where the repository is already mounted.

    这么做有两个理由：

    仓库内容是不可信输入，服务端进程不该执行它。`core.hooksPath=/dev/null` 只挡得住
    hook，挡不住 `.git/config` 里的 `core.fsmonitor` 和 `filter.*.clean/smudge`——而
    `.git/config` 是智能体在沙盒里可以随便写的。

    另一个是路径：服务端看到的是宿主机路径，沙盒把同一份数据挂在 `/root` 下。Git 会
    把执行时的绝对路径写进 worktree 元数据，在沙盒里跑就跟智能体看到的是同一套路径。
    """

    def __init__(self, execute: SandboxExecute, *, user_home: Path) -> None:
        self._execute = execute
        self._user_home = user_home.resolve()

    def path(self, value: Path) -> str:
        resolved = value.resolve()
        try:
            relative = resolved.relative_to(self._user_home)
        except ValueError:
            return str(resolved)
        return "/root" if relative == Path(".") else f"/root/{relative.as_posix()}"

    async def run(self, cwd: Path, *args: str, check: bool = True) -> str:
        command = shlex.join(["git", *_NO_HOOKS, *args])
        result = await self._execute(command, self.path(cwd), _TIMEOUT_SECONDS)
        if result.timed_out:
            raise RuntimeError(_TIMEOUT_MESSAGE)
        output = _drop_advice(result.output)
        if result.exit_code == 0:
            return output
        if check:
            raise RuntimeError(output or "Git 操作失败")
        return ""


def _drop_advice(output: str) -> str:
    """Strip Git's warning/hint chatter.

    沙盒执行只回传合并后的 stdout+stderr，而调用方要拿输出当路径或提交号解析。
    Git 的提示行有固定前缀，正常输出（`status --porcelain` 的状态码、`diff --stat`
    的文件名）不会撞上。
    """
    lines = [
        line
        for line in output.splitlines()
        if not line.startswith(("warning:", "hint:"))
    ]
    return "\n".join(lines).strip()
