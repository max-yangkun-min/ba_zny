"""Preparation for child sessions, using the parent's workspace and tool boundary."""

from __future__ import annotations

import asyncio
import hashlib
import json
import shlex
from pathlib import PurePosixPath
from typing import Any, Literal

from fastapi import HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host._async_io import run_sync_cancellation_safe
from blade_agent.host.agent_board.git_runner import SandboxGitRunner
from blade_agent.host.solutions import BuiltinSolutionRef, CreateWithSolutionPackage

SUBAGENT_TOOLS = {"builtin:spawn_agent", "builtin:send_message", "builtin:interrupt_agent", "builtin:wait"}
SUBAGENT_BLOCKED_TOOLS = (SUBAGENT_TOOLS - {"builtin:wait"}) | {"builtin:AskUserQuestion", "fork:Agent"}

_TEXT = {"type": "string"}
_TARGET = {"session_id": _TEXT, "name": _TEXT}


def subagent_tool_specs(*, agents: bool, commands: bool) -> list[ToolSpec]:
    def tool(name: str, description: str, fields: dict[str, Any], *required: str) -> ToolSpec:
        return ToolSpec(f"builtin:{name}", name, description, {
            "type": "object", "properties": fields, "required": list(required), "additionalProperties": False,
        })

    tools = [
        tool("spawn_agent", "按业务名称创建持久子智能体并提交任务。重试请使用原 request_id。", {
            "name": _TEXT, "task": _TEXT, "role": _TEXT, "model": _TEXT, "request_id": _TEXT,
            "isolation": {"type": "string", "enum": ["shared", "worktree"], "default": "shared"},
            "history_policy": {"type": "string", "enum": ["minimal", "recent_summary"], "default": "minimal"},
        }, "name", "task", "request_id"),
        tool("send_message", "向直属子智能体补充指令。按 session_id 或 name 二选一寻址。", {
            **_TARGET, "message": _TEXT, "request_id": _TEXT,
        }, "message", "request_id"),
        tool("interrupt_agent", "停止直属子智能体当前执行并取消尚未开始的消息。", _TARGET),
    ] if agents else []
    targets = []
    if agents:
        targets.append({
            "type": "object", "properties": {
                **_TARGET, "kind": {"type": "string", "enum": ["agent"]},
                "execution_id": _TEXT, "request_id": _TEXT,
            }, "required": ["kind"], "additionalProperties": False,
        })
    if commands:
        targets.append({
            "type": "object", "properties": {
                "kind": {"type": "string", "enum": ["command"]}, "task_id": _TEXT, "nonce": _TEXT,
            }, "required": ["kind", "task_id"], "additionalProperties": False,
        })
    if targets:
        tools.append(tool("wait", "等待子智能体执行或后台命令。超时后仍可继续处理其他工作。", {
            "targets": {"type": "array", "minItems": 1, "maxItems": 32,
                        "items": targets[0] if len(targets) == 1 else {"oneOf": targets}},
            "timeout_seconds": {"type": "number", "minimum": 0, "maximum": 60},
        }, "targets"))
    return tools


class SpawnIntent(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    task: str = Field(min_length=1, max_length=65536)
    request_id: str = Field(min_length=1, max_length=128)
    role: str = Field(default="", max_length=128)
    model: str = Field(default="", max_length=128)
    isolation: Literal["shared", "worktree"] = "shared"
    history_policy: Literal["minimal", "recent_summary"] = "minimal"


async def prepare_subagent(engine: Any, parent: Any, intent: SpawnIntent) -> dict[str, Any]:
    if parent.parent_session_id is not None or parent.is_headless or (parent.replay_state or {}).get("status") == "replay":
        raise HTTPException(403, "当前会话不能创建子智能体")
    short_name = intent.name.strip()
    if not short_name or "/" in short_name or any(ord(char) < 32 for char in short_name):
        raise HTTPException(422, "名称必须是一个非空业务短名，不能包含斜线或控制字符")
    if not intent.task.strip() or not intent.request_id.strip():
        raise HTTPException(422, "task 与 request_id 不能为空")
    name = f"/root/{short_name}"
    intent = intent.model_copy(update={"name": name, "role": intent.role.strip(), "model": intent.model.strip()})
    # The ID includes the immutable requested intent. The request index locates
    # the existing row first, so mismatched retries fail even before enqueue.
    encoded = json.dumps([parent.id, intent.model_dump()], sort_keys=True, ensure_ascii=False)
    child_id = hashlib.sha256(encoded.encode()).hexdigest()[:32]
    manager = engine.session_manager

    def name_conflict(existing: Any) -> HTTPException:
        return HTTPException(409, {
            "message": f"{name} 已存在，请用 send_message 继续",
            "session_id": existing.id, "name": name,
        })

    def find_or_create() -> tuple[Any, bool]:
        child = manager.index.find_subagent(parent.id, parent.user_id, request_id=intent.request_id)
        if child is not None:
            if child.id != child_id:
                raise HTTPException(409, "同一 request_id 的子智能体创建参数有变化")
            return child, False
        existing = manager.index.find_subagent(parent.id, parent.user_id, name=name)
        if existing is not None:
            raise name_conflict(existing)
        snapshot = engine.get_session_solution_snapshot(parent.id)
        if (
            snapshot is not None and intent.role and intent.role != parent.biz_role_id
            and not isinstance(snapshot.solution_identity.source_ref, BuiltinSolutionRef)
        ):
            snapshot = CreateWithSolutionPackage(snapshot.solution, snapshot.solution_identity)
        try:
            engine.create_session(
                name, session_id=child_id, user_id=parent.user_id,
                solution_input=snapshot, biz_role_id=intent.role or parent.biz_role_id,
                model=intent.model or parent.model, workspace_path=parent.workspace_path,
                materialize_workspace=False, defer_solution_init=True, memory_enabled=False,
                disable_tools=parent.disable_tools,
                enabled_plugin_ids=tuple(sorted(manager.index.get_plugin_selection(parent.id) or ())),
                parent_session_id=parent.id, subagent_name=name, subagent_create_request_id=intent.request_id,
                subagent_isolation=intent.isolation, subagent_readonly=True,
            )
        except RuntimeError as exc:
            if not isinstance(exc.__cause__, IntegrityError):
                raise
            child = manager.index.find_subagent(parent.id, parent.user_id, request_id=intent.request_id)
            if child is None:
                existing = manager.index.find_subagent(parent.id, parent.user_id, name=name)
                if existing is not None:
                    raise name_conflict(existing) from exc
                raise
            if child.id != child_id:
                raise HTTPException(409, "同一 request_id 的子智能体创建参数有变化") from exc
            return child, False
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        return manager.index.get(child_id), True

    child, created = await run_sync_cancellation_safe(find_or_create)
    workspace = child.workspace_path
    branch = None
    if intent.isolation == "worktree":
        branch = f"blade/subagent/{child_id}"
        workspace = await prepare_worktree(engine, parent, child, branch)
    return {
        "session_id": child_id, "name": name, "workspace_path": workspace,
        "branch": branch, "created": created,
    }


async def prepare_worktree(engine: Any, parent: Any, child: Any, branch: str) -> str:
    home = await engine.ensure_user_home_async(parent.user_id)
    manager = engine.session_manager
    parent_path = await asyncio.to_thread(manager.sandbox_workspace_for_session, parent.id)
    try:
        async with engine.user_sandbox_commands(parent.user_id) as execute:
            git = SandboxGitRunner(execute, user_home=home)
            git_root = await git.run(parent_path, "rev-parse", "--show-toplevel", check=False)
            if not git_root or not await git.run(parent_path, "rev-parse", "--verify", "HEAD", check=False):
                raise HTTPException(409, "worktree 需要一个已有提交的 Git 工作区。可以初始化 Git 后重试，或换一个名称并用 shared")
            relative = PurePosixPath(git.path(parent_path)).relative_to(git_root)
            target = f"/root/.blade/worktrees/subagents/{child.id}"
            # Git serializes worktree creation for the deterministic branch.
            # A retry can adopt only the registered worktree for that branch.
            async def registered() -> bool:
                entries = await git.run(parent_path, "worktree", "list", "--porcelain")
                return any(
                    block.splitlines()[0] == f"worktree {target}" and f"branch refs/heads/{branch}" in block.splitlines()
                    for block in entries.split("\n\n") if block
                )
            for directory in ("/root/.blade", "/root/.blade/worktrees", "/root/.blade/worktrees/subagents", target):
                probe = await execute(f"test ! -L {shlex.quote(directory)}", "/root", 10.0)
                if probe.timed_out or probe.exit_code != 0:
                    raise HTTPException(409, "平台管理的 worktree 路径不可用")
            if not await registered():
                try:
                    await git.run(parent_path, "worktree", "add", "-b", branch, "--", target, "HEAD")
                except RuntimeError:
                    if not await registered():
                        raise
            workspace = str(PurePosixPath(target) / relative)
        updated = await asyncio.to_thread(manager.index.update_workspace_path, child.id, workspace)
        if updated is None:
            raise HTTPException(409, "子会话已删除")
        return workspace
    except (RuntimeError, ValueError) as exc:
        raise HTTPException(409, f"无法准备子智能体工作区：{exc}") from exc


async def remove_subagent_worktree(engine: Any, child: Any) -> None:
    if child.subagent_isolation != "worktree":
        return
    home = await engine.ensure_user_home_async(child.user_id)
    root = home / ".blade" / "worktrees" / "subagents" / child.id
    async with engine.user_sandbox_commands(child.user_id) as execute:
        git = SandboxGitRunner(execute, user_home=home)
        target = f"/root/.blade/worktrees/subagents/{child.id}"
        # A row can survive a failed worktree setup, or a previous removal can
        # have completed before the session delete was committed.
        quoted = shlex.quote(target)
        probe = await execute(f"test ! -e {quoted} && test ! -L {quoted}", "/root", 10.0)
        if not probe.timed_out and probe.exit_code == 0:
            return
        try:
            checkout = await git.run(root, "rev-parse", "--show-toplevel")
            common = await git.run(root, "rev-parse", "--path-format=absolute", "--git-common-dir")
            if checkout != target or not common or common == f"{target}/.git":
                raise ValueError("路径不是平台创建的 worktree")
            # Git refuses both untracked files and uncommitted changes by
            # default. Retain the branch and its commits.
            await git.run(home, "--git-dir", common, "worktree", "remove", "--", target)
        except (RuntimeError, ValueError) as exc:
            raise HTTPException(409, f"子智能体工作区已保留，请先处理未提交的工作：{target}。{exc}") from exc
