"""工作流运行时:发现、harness 源码、WorkflowRun 一等对象(设计 §3.4)。

单一执行路径:``run_workflow`` 工具前台阻塞 → 沙盒里 ``python3 main.py``。
main.py 通过 ``blade agent run`` / ``blade workflow sh`` 回调本服务;每次执行是一个
``WorkflowRun``,登记自己的 fork 任务,任何退出路径都在 ``finalize`` 里 cancel-and-await。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from blade_agent.core.runtime.types import ToolCallContext

from .limits import LIMITS
from .fetch import read_manifest_bytes
from .store import ResourceStore

logger = logging.getLogger(__name__)

HARNESS_FILENAME = "blade_workflow.py"

# 随每次运行推进工作流目录,与 bh 编译器词表锁步(wf.agent / wf.sh / wf.log / wf.run)。
HARNESS_SOURCE = r'''
"""Blade workflow harness——由平台随运行写入,请勿修改。"""
import asyncio
import contextlib
import json
import os
import subprocess
import sys


class WorkflowAgentError(RuntimeError):
    def __init__(self, message, output=""):
        super().__init__(message)
        self.output = output


def log(message):
    print(f"[workflow] {message}", flush=True)


def _cli():
    return os.environ.get("BLADE_CLI", "blade")


async def agent(prompt, *, description="", skill="", max_turns=60):
    argv = [_cli(), "agent", "run", "--description", description, "--max-turns", str(max_turns)]
    if skill:
        argv += ["--skill", skill]
    proc = await asyncio.create_subprocess_exec(
        *argv, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    out, err = await proc.communicate(prompt.encode("utf-8"))
    if proc.returncode != 0:
        raise WorkflowAgentError(f"agent 步骤失败 (exit {proc.returncode}): {err.decode('utf-8', 'replace')[-2000:]}")
    return out.decode("utf-8", "replace").strip()


def _cap_env(value):
    # 按 UTF-8 编码字节封顶(不是字符数——中文 1 字符 3 字节),否则单个 env 条目
    # 可超过 Linux exec 的单串上限,/bin/sh 直接 E2BIG 起不来
    return str(value).encode("utf-8")[:65536].decode("utf-8", "ignore")


async def sh(command, *, env=None, timeout=300):
    payload = {"command": command, "env": {k: _cap_env(v) for k, v in (env or {}).items()}, "timeout": timeout}
    proc = await asyncio.create_subprocess_exec(
        _cli(), "workflow", "sh", stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    out, err = await proc.communicate(json.dumps(payload).encode("utf-8"))
    if proc.returncode != 0:
        raise WorkflowAgentError(f"sh 步骤传输失败 (exit {proc.returncode}): {err.decode('utf-8', 'replace')[-2000:]}")
    try:
        result = json.loads(out.decode("utf-8", "replace"))
    except ValueError:
        raise WorkflowAgentError("sh 步骤返回不可解析")
    stdout = result.get("stdout", "")
    if result.get("timed_out"):
        raise WorkflowAgentError(f"sh 步骤超时({timeout}s): {command}", output=stdout)
    if result.get("exit_code", 1) != 0:
        raise WorkflowAgentError(
            f"sh 步骤失败 (exit {result.get('exit_code')}): {result.get('stderr') or stdout}", output=stdout
        )
    shown = stdout if len(stdout) <= 300 else stdout[:300] + f"…(共{len(stdout)}字)"
    log(f"  └ 输出: {shown or '(空)'}")
    return stdout.strip()


def run(main_coro):
    try:
        return asyncio.run(main_coro)
    except WorkflowAgentError as exc:
        print(f"[workflow] 失败: {exc}", file=sys.stderr, flush=True)
        sys.exit(1)
'''.lstrip()


_LOG_PREFIX = "[workflow] "
_STEP_RE = re.compile(r"^步骤 (?P<id>\S+?):(?P<desc>.*)$", re.DOTALL)
_PARALLEL_SUFFIX_RE = re.compile(r"\(并行 \d+ 分支\)$")
_CHOICE_SUFFIX = "(条件判断)"
_AGENT_SUFFIX = "(子智能体)"


def parse_workflow_log_line(line: str) -> dict | None:
    """把 harness/编译器打到 stdout 的一行,解析成一个工作流事件 payload 片段。

    与 bh ``flow.py::_emit`` 的 wf.log 词表锁步——每个顶层步骤起跑打
    ``[workflow] 步骤 <id>:<desc>``,choice 带 ``(条件判断)`` 后缀、parallel 带
    ``(并行 N 分支)`` 后缀;其余 ``[workflow] …`` 行(如 sh 的 ``  └ 输出``、失败提示)
    归成 log。解析宽松:词表若变,最坏是步骤退化成 log,不会抛。

    返回 ``{"event": "step", ...}`` / ``{"event": "log", "text": ...}``;
    非 ``[workflow]`` 前缀的行(用户程序自己的输出)返回 None,不上报。
    """
    if not line.startswith(_LOG_PREFIX):
        return None
    body = line[len(_LOG_PREFIX) :]
    m = _STEP_RE.match(body)
    if not m:
        return {"event": "log", "text": body}
    step_id, desc = m.group("id"), m.group("desc")
    kind = "step"
    if desc.endswith(_AGENT_SUFFIX):
        kind, desc = "agent", desc[: -len(_AGENT_SUFFIX)]
    elif desc.endswith(_CHOICE_SUFFIX):
        kind, desc = "choice", desc[: -len(_CHOICE_SUFFIX)]
    elif _PARALLEL_SUFFIX_RE.search(desc):
        kind, desc = "parallel", _PARALLEL_SUFFIX_RE.sub("", desc)
    return {"event": "step", "step_id": step_id, "desc": desc.rstrip(), "kind": kind}


def read_flow_inputs(workflow_dir: Path) -> list[dict]:
    """读 flow.json 顶层 inputs 声明(有界、no-follow);缺失/坏文件按无声明处理。"""
    try:
        raw = read_manifest_bytes(workflow_dir / "flow.json", LIMITS.workflow_manifest_bytes)
    except OSError:
        return []
    if raw is None:
        return []
    try:
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        return []
    inputs = data.get("inputs") if isinstance(data, dict) else None
    if not isinstance(inputs, list):
        return []
    return [item for item in inputs if isinstance(item, dict) and isinstance(item.get("name"), str)]


@dataclass(frozen=True, slots=True)
class WorkflowInfo:
    name: str
    display_name: str
    description: str
    kind: str
    path: Path


def discover_workflows(store: ResourceStore) -> list[WorkflowInfo]:
    out: list[WorkflowInfo] = []
    for item in store.list("workflows"):
        manifest_path = item.path / "workflow.json"
        try:
            # no-follow 有界读:软链到 /dev/zero 这类宿主伪文件时普通读法无 EOF
            raw = read_manifest_bytes(manifest_path, LIMITS.workflow_manifest_bytes)
            if raw is None:
                logger.warning("workflow %s 的 workflow.json 缺失/超限/非普通文件,跳过", item.name)
                continue
            manifest = json.loads(raw.decode("utf-8"))
        except (OSError, ValueError, RecursionError) as exc:
            # 深嵌套合法 JSON 打穿解析器也按坏包跳过,与 hooks 侧一致
            logger.warning("workflow %s 的 workflow.json 不可读,跳过: %s", item.name, exc)
            continue
        if not isinstance(manifest, dict):
            # 合法 JSON 但顶层不是对象(如 []):跟不可读一样跳过,不能让一个坏包
            # 把列表端点和所有 workflow:run 的发现一起炸掉
            logger.warning("workflow %s 的 workflow.json 顶层不是对象,跳过", item.name)
            continue
        if not (item.path / "main.py").is_file():
            logger.warning("workflow %s 缺少 main.py,跳过", item.name)
            continue
        out.append(
            WorkflowInfo(
                name=item.name,
                display_name=str(manifest.get("display_name") or manifest.get("displayName") or item.name),
                description=str(manifest.get("description") or ""),
                kind=str(manifest.get("kind") or "code"),
                path=item.path,
            )
        )
    return out


@dataclass
class WorkflowRun:
    session_id: str
    name: str
    tool_call_id: str | None
    run_id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    forks: set[asyncio.Task[Any]] = field(default_factory=set)
    forks_started: int = 0
    semaphore: asyncio.Semaphore = field(default_factory=lambda: asyncio.Semaphore(LIMITS.workflow_forks_concurrent))
    status: str = "running"
    context: ToolCallContext | None = None  # run_workflow 起跑后立刻回填,agents:run 回调复用
    task: "asyncio.Task[Any] | None" = None  # 承载 run_workflow 本体的任务,会话删除要先取消并等它收尾

    def register_fork(self, task: asyncio.Task[Any]) -> None:
        self.forks.add(task)
        task.add_done_callback(self.forks.discard)

    async def finalize(self, status: str) -> None:
        """任何退出路径都走这里:先写终态再 cancel-and-await 在飞的 fork。

        终态必须先落——还卡在信号量上等许可的回调没进 forks,cancel 够不着它们;
        它们取到号后靠复查 status 自行退出(见 run_workflow_agent)。
        """
        self.status = status
        pending = [t for t in self.forks if not t.done()]
        for t in pending:
            t.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)


class WorkflowRuns:
    """run_id → WorkflowRun;fork 回调路由按 run 登记,与会话解耦。"""

    def __init__(self) -> None:
        self._runs: dict[str, WorkflowRun] = {}

    def start(self, session_id: str, name: str, tool_call_id: str | None) -> WorkflowRun:
        run = WorkflowRun(session_id=session_id, name=name, tool_call_id=tool_call_id)
        self._runs[run.run_id] = run
        return run

    def get(self, run_id: str) -> WorkflowRun | None:
        return self._runs.get(run_id)

    def finish(self, run: WorkflowRun) -> None:
        self._runs.pop(run.run_id, None)

    def for_session(self, session_id: str) -> list[WorkflowRun]:
        return [r for r in self._runs.values() if r.session_id == session_id]

    async def cancel_session(self, session_id: str) -> None:
        for run in self.for_session(session_id):
            # 先取消并等 run_workflow 本体走完自己的取消收尾(含不可取消的复制线程/
            # run_command)——只结账 run 记录不等协程,会话清理会跟还在跑的工作流赛跑
            t = run.task
            if t is not None and not t.done() and t is not asyncio.current_task():
                t.cancel()
                while not t.done():
                    with contextlib.suppress(asyncio.CancelledError):
                        await asyncio.wait({t})
            await run.finalize("cancelled")
            self.finish(run)
