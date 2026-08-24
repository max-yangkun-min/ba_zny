"""ResourceRuntime:引擎持有的唯一入口,把 store / sync / hooks / workflow 装配在一起。

引擎只暴露这个对象;路由、orchestrator、工具提供者都通过它,不再有散落在 mixin 上的方法。
"""

from __future__ import annotations

import asyncio
import json
import logging
import shlex
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from blade_agent.core.hooks import HookRunner, LlmRequestHook
from blade_agent.core.protocols.execution import CommandRunner, FileSystem
from blade_agent.core.runtime.types import ToolCallContext, ToolResult

from .hooks import SandboxHookExecutor, discover_hook_files
from .limits import LIMITS
from .store import ResourceStore
from .sync import AccountSync
from .workflow import HARNESS_FILENAME, HARNESS_SOURCE, WorkflowRun, WorkflowRuns, discover_workflows

logger = logging.getLogger(__name__)

SpawnFork = Callable[..., Awaitable[ToolResult]]


class ResourceRuntime:
    def __init__(
        self,
        *,
        runtime_state_dir: Callable[[str], Path],
        runtime_state_display_path: Callable[[str], Path],
        execution_runtime: Any,
        token_for: Callable[[str], Awaitable[str | None]],
        env_for: Callable[[str], dict[str, str]],
        spawn_fork: Callable[[Any], Awaitable[ToolResult]],
        invalidate_skills: Callable[[Path], None] | None = None,
        on_change: Callable[[str, str, str, str], Awaitable[None]] | None = None,
        is_daemon_session: Callable[[str], bool] | None = None,
    ) -> None:
        self._runtime_state_dir = runtime_state_dir
        self._display_path = runtime_state_display_path
        self._execution_runtime = execution_runtime
        self._is_daemon_session = is_daemon_session or (lambda session_id: False)
        self._token_for = token_for
        self._env_for = env_for
        self._spawn_fork = spawn_fork
        self._invalidate_skills = invalidate_skills
        self.runs = WorkflowRuns()

        async def _changed(session_id: str, kind: str, name: str, action: str) -> None:
            if self._invalidate_skills is not None:
                self._invalidate_skills(self.store_for(session_id).skill_root())
            if on_change is not None:
                await on_change(session_id, kind, name, action)

        self.sync = AccountSync(self.store_for, token_for, on_change=_changed)

    # ------------------------------------------------------------ 存储

    def store_for(self, session_id: str) -> ResourceStore:
        root = self._runtime_state_dir(session_id)
        # 用户会话:<home>/.blade/runtime/<sid> → 缓存放 <home>/.blade/registry-cache
        blade_dir = root.parent.parent if root.parent.name == "runtime" else root.parent
        return ResourceStore(root, blade_dir / "registry-cache")

    def list_workflows(self, session_id: str) -> list[dict[str, Any]]:
        return [
            {"name": w.name, "display_name": w.display_name, "description": w.description, "kind": w.kind}
            for w in discover_workflows(self.store_for(session_id))
        ]

    # ------------------------------------------------------------ hooks

    def hook_runner_for(
        self,
        session_id: str,
        cwd: str,
        llm_request_hooks: list[LlmRequestHook] | None = None,
    ) -> HookRunner | None:
        """已安装 hook + 会话运行时执行器;拿不到运行时 → 只保留 llm hooks(不回退本地进程)。"""
        paths = discover_hook_files(self.store_for(session_id))
        executor = None
        if paths and isinstance(self._execution_runtime, CommandRunner):
            executor = SandboxHookExecutor(self._execution_runtime, cwd, self._env_for(session_id))
        elif paths:
            logger.warning("会话 %s 无可用运行时,%d 个 hook 本轮不执行", session_id, len(paths))
            paths = []
        if not paths and not llm_request_hooks:
            return None
        return HookRunner(
            paths,
            llm_request_hooks=llm_request_hooks,
            command_executor=executor,
            event_budget_seconds=LIMITS.hook_event_budget_seconds,
            # 安装包是外部内容:只放行 command(在会话运行时里执行);python 类型
            # 会在本进程 import 执行,对外部内容开放等于任意代码执行。
            allowed_entry_types=frozenset({"command"}),
        )

    # ------------------------------------------------------------ workflow

    async def run_workflow(self, name: str, context: ToolCallContext) -> ToolResult:
        session_id = context.session_id
        if self._is_daemon_session(session_id):
            # harness 的 cd 目标是沙盒容器约定路径(见 _display_path/CONTAINER_AGENT_HOME),
            # daemon 会话跑在用户自己电脑上没有这个挂载——物化到 daemon 是后续工作(设计 §3.6),
            # 现在明确拒绝好过留一个 "cd: No such file or directory" 的内部路径泄漏。
            return ToolResult(output="工作流暂不支持在本地电脑(daemon)会话里运行,请在沙盒会话里使用", is_error=True)
        store = self.store_for(session_id)
        info = next((w for w in discover_workflows(store) if w.name == name), None)
        if info is None:
            # 可能刚在 Hub 装上还没同步:强制同步一次再找
            await self.sync.run_now(session_id)
            info = next((w for w in discover_workflows(store) if w.name == name), None)
        if info is None:
            names = ", ".join(w.name for w in discover_workflows(store)) or "(无)"
            return ToolResult(output=f"工作流「{name}」未安装。已安装: {names}", is_error=True)
        runtime = self._execution_runtime
        if not isinstance(runtime, CommandRunner):
            return ToolResult(output="当前运行时不支持执行工作流", is_error=True)

        # harness 随运行写入工作流目录(与 bh 编译器词表锁步)
        (info.path / HARNESS_FILENAME).write_text(HARNESS_SOURCE, "utf-8")
        display_dir = self._display_path(session_id) / "workflows" / name
        run = self.runs.start(session_id, name, context.tool_call_id)
        run.context = context  # fork 回调复用同一工具调用上下文
        env = {
            **self._env_for(session_id),
            "BLADE_WORKFLOW_RUN_ID": run.run_id,
            "PYTHONPATH": str(display_dir),
        }
        command = f"cd {shlex.quote(str(display_dir))} && python3 main.py"
        try:
            result = await runtime.run_command(
                command, cwd=context.cwd, timeout=LIMITS.workflow_timeout_seconds, env=env
            )
        except asyncio.CancelledError:
            await run.finalize("cancelled")
            self.runs.finish(run)
            raise
        except Exception as exc:  # noqa: BLE001 — 运行时异常也要走 finalize
            await run.finalize("error")
            self.runs.finish(run)
            return ToolResult(output=f"工作流「{name}」执行异常: {exc}", is_error=True)
        status = "done" if result.exit_code == 0 else "error"
        await run.finalize(status)
        self.runs.finish(run)
        output = (result.output or "").strip()
        tail = output[-4000:]
        if result.exit_code != 0:
            return ToolResult(output=f"工作流「{name}」失败 (exit {result.exit_code})。\n{tail}", is_error=True)
        return ToolResult(output=f"工作流「{name}」已完成。\n{tail}", metadata={"workflow_run_id": run.run_id})

    async def run_workflow_agent(
        self,
        run_id: str,
        *,
        session_id: str,
        prompt: str,
        description: str,
        skill: str | None,
        max_turns: int,
    ) -> ToolResult:
        """``blade agent run`` 回调:以本次工作流的工具调用为锚点派一个子智能体。

        run_id 只有 48 位随机性,但不能只靠猜不中当防线:调用方的 session_id(路由已
        验证过 owner)必须与 run 归属的 session 一致,否则一个用户名下的另一个会话
        (或任何拿到别处 run_id 的会话)就能借这个回调在别的会话上下文里派子智能体。
        """
        from blade_agent.host.tool_host.fork import ForkRequest

        run = self.runs.get(run_id)
        if run is None or run.session_id != session_id:
            return ToolResult(output="工作流运行不存在或已结束", is_error=True)
        if run.forks_started >= LIMITS.workflow_forks_total:
            return ToolResult(output=f"工作流子智能体累计超过 {LIMITS.workflow_forks_total}", is_error=True)
        context = run.context
        assert context is not None  # run_workflow 起跑时已回填,走到这里必有
        request = ForkRequest(
            description=description or "工作流步骤",
            prompt=prompt,
            context=context,
            tool_registry=context.tool_registry,
            max_turns=max(1, min(max_turns, 300)),
            parent_tool_call_id=run.tool_call_id,
            # 工作流步骤是无人值守的:AskUserQuestion 会把子智能体挂成 paused,
            # 而 harness 只认"完成/失败",暂停会被当成功继续跑——直接不给这个工具。
            exclude_tools=frozenset({"fork:Agent", "workflow:run", "builtin:AskUserQuestion"}),
            skill_id=skill or None,
        )
        run.forks_started += 1
        async with run.semaphore:
            # 取号期间 run 可能已被 finalize(取消/超时):cancel 够不着还在等号的
            # 回调,靠这里复查终态退出,不然它们会在 run 结束后继续派子智能体。
            if run.status != "running":
                return ToolResult(output="工作流已结束,步骤取消", is_error=True)
            task = asyncio.create_task(self._spawn_fork(request), name=f"workflow-fork:{run_id}")
            run.register_fork(task)
            result = await task
        if result.pause:
            # 兜底:即便有别的暂停途径,也不能把 paused 当成功回给 harness
            return ToolResult(output="工作流步骤不支持交互暂停,已按失败处理", is_error=True)
        return result

    async def cancel_session(self, session_id: str) -> None:
        await self.runs.cancel_session(session_id)
        await self.sync.cancel(session_id)


def workflow_dir_display(display_root: Path, name: str) -> str:
    return str(display_root / "workflows" / name)


__all__ = ["ResourceRuntime", "WorkflowRun", "json", "FileSystem"]
