"""Persistent workspace switching for standalone sessions."""

from __future__ import annotations

import asyncio
import json
import ntpath
import shlex
from collections.abc import Callable, Mapping
from contextlib import nullcontext
from pathlib import Path, PurePosixPath
from typing import Any

from blade_agent.core.protocols.execution import CommandRunner
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host._async_io import run_sync_cancellation_safe
from blade_agent.host.execution.workspace_lease import WorkspaceLeaseRegistry
from blade_agent.host.sessions.manager import SessionManager
from blade_agent.host.paths import resolve_tool_path


def _error(message: str) -> ToolResult:
    return ToolResult(
        output=json.dumps({"error": message}, ensure_ascii=False),
        is_error=True,
    )


def _is_windows_path(path: str) -> bool:
    drive, _ = ntpath.splitdrive(path)
    return bool(drive) or path.startswith("\\\\")


def _powershell_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _is_descendant_path(path: str, parent: str, *, windows: bool) -> bool:
    if windows:
        normalized_path = ntpath.normcase(ntpath.normpath(path))
        normalized_parent = ntpath.normcase(ntpath.normpath(parent))
        try:
            return (
                normalized_path != normalized_parent
                and ntpath.commonpath([normalized_path, normalized_parent])
                == normalized_parent
            )
        except ValueError:
            return False
    candidate = PurePosixPath(path)
    root = PurePosixPath(parent)
    return candidate != root and root in candidate.parents


class WorkspaceToolProvider:
    name = "workspace"

    def __init__(
        self,
        command_runner: CommandRunner,
        session_manager: SessionManager,
        *,
        workspace_leases: WorkspaceLeaseRegistry | None = None,
        runtime_binding_resolver: Callable[[str], str] | None = None,
        env_resolver: Callable[[str, str | None], Mapping[str, str]] | None = None,
    ) -> None:
        self._command_runner = command_runner
        self._session_manager = session_manager
        self._workspace_leases = workspace_leases
        self._runtime_binding_resolver = runtime_binding_resolver
        self._env_resolver = env_resolver

    def activate_session(self, session_id: str):
        activate = getattr(self._command_runner, "activate_session", None)
        return activate(session_id) if callable(activate) else nullcontext()

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="CD",
                display_name="永久切换工作目录",
                description=(
                    "永久改变当前独立 Session 的整个工作目录。这是会同时影响后续聊天、"
                    "文件树、预览和项目创建的重操作，只有用户明确要求永久切换目录时才调用。"
                    "已经属于 Project 或聊天分组的 Session 不允许切换；临时查看其他目录请使用 Bash 内 cd。"
                    "必须显式填写是否复制当前目录的全部文件。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": "当前 runtime 中已存在的目标目录绝对路径。",
                        },
                        "copy_current_files": {
                            "type": "boolean",
                            "description": (
                                "是否在切换前复制当前 Workspace 的全部用户文件和隐藏文件；"
                                "必须显式填写 true 或 false。"
                            ),
                        },
                    },
                    "required": ["path", "copy_current_files"],
                    "additionalProperties": False,
                },
            )
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        return await self._call_tool(tool_name, arguments, context=context, defer_history=False)

    async def call_for_runner(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        """Prepare a CD result; the owning runner writes its history record."""
        return await self._call_tool(tool_name, arguments, context=context, defer_history=True)

    async def _call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
        defer_history: bool,
    ) -> ToolResult:
        if tool_name.removeprefix(f"{self.name}:") != "CD":
            return _error(f"未知工具: {tool_name}")
        if context.loop_name != "root":
            return _error("只有主智能体可以永久切换整个会话的工作目录")
        raw_path = arguments.get("path")
        copy_files = arguments.get("copy_current_files")
        if not isinstance(raw_path, str) or not raw_path.strip():
            return _error("path 参数必填")
        if not isinstance(copy_files, bool):
            return _error("copy_current_files 必须显式填写 true 或 false")

        requested = raw_path.strip()
        path_parts = PurePosixPath(requested.replace("\\", "/")).parts
        if ".blade" in path_parts:
            return _error("不能把平台状态目录 ~/.blade 设为工作目录")
        if self._session_manager.project_workspace_path(context.session_id) is not None:
            return _error(
                "当前会话已属于项目，不能切换项目工作目录；请创建或导入另一个项目。"
            )

        session = await asyncio.to_thread(self._session_manager.index.get, context.session_id)
        if session is not None and session.chat_group_id is not None:
            return _error("当前会话使用分组共享目录；请先移出分组再永久切换目录。临时访问其他目录可在 Bash 中使用 cd。")

        if "$" in requested or requested == "~" or requested.startswith(("~/", "~\\")):
            path_env = (
                await asyncio.to_thread(self._env_resolver, context.session_id, None)
                if self._env_resolver is not None
                else None
            )
            requested = resolve_tool_path(
                requested,
                user_workspace=context.workspace_root or context.cwd,
                runtime_home=context.runtime_home,
                path_namespace=context.path_namespace,
                path_env=path_env,
            ).as_display()
        windows = _is_windows_path(requested)
        normalized_result = await self._command_runner.run_command(
            "(Get-Location).Path" if windows else "pwd -P",
            cwd=requested,
            timeout=10,
        )
        if normalized_result.exit_code != 0:
            return _error("目标目录不存在或无法访问")
        normalized = normalized_result.output.strip().splitlines()
        if not normalized:
            return _error("无法解析目标目录")
        target = normalized[-1].strip()
        if ".blade" in PurePosixPath(target.replace("\\", "/")).parts:
            return _error("不能把平台状态目录 ~/.blade 设为工作目录")

        old_display = self._session_manager.workspace_display_path(context.session_id)
        if target == old_display:
            return ToolResult(
                output=json.dumps(
                    {
                        "workspace_path": target,
                        "changed": False,
                        "files_copied": 0,
                    },
                    ensure_ascii=False,
                )
            )

        if copy_files:
            source_result = await self._command_runner.run_command(
                "(Get-Location).Path" if windows else "pwd -P",
                cwd=context.cwd,
                timeout=10,
            )
            source_lines = source_result.output.strip().splitlines()
            if source_result.exit_code != 0 or not source_lines:
                return _error("无法解析当前工作目录，未复制也未切换")
            source = source_lines[-1].strip()
            if _is_descendant_path(target, source, windows=windows):
                return _error(
                    "复制文件时不能把当前工作目录的子目录设为目标；"
                    "请选择同级或其他目录"
                )

        if copy_files and self._workspace_leases is not None:
            runtime_binding = (
                self._runtime_binding_resolver(context.session_id)
                if self._runtime_binding_resolver is not None
                else "sandbox"
            )
            async with self._workspace_leases.try_hold(
                Path(target),
                runtime_binding=runtime_binding,
            ) as acquired:
                if not acquired:
                    return _error(
                        "目标目录正在被另一个会话使用，未复制也未切换；"
                        "请等待该会话完成后重试"
                    )
                return await self._copy_and_switch(
                    target=target,
                    old_display=old_display,
                    copy_files=copy_files,
                    windows=windows,
                    context=context,
                    defer_history=defer_history,
                )
        return await self._copy_and_switch(
            target=target,
            old_display=old_display,
            copy_files=copy_files,
            windows=windows,
            context=context,
            defer_history=defer_history,
        )

    async def _copy_and_switch(
        self,
        *,
        target: str,
        old_display: str,
        copy_files: bool,
        windows: bool,
        context: ToolCallContext,
        defer_history: bool = False,
    ) -> ToolResult:
        copied_names: list[str] = []
        if copy_files:
            scan = await self._command_runner.run_command(
                (
                    "Get-ChildItem -Force | ForEach-Object { $_.Name }"
                    if windows
                    else "find . -mindepth 1 -maxdepth 1 -print"
                ),
                cwd=context.cwd,
                timeout=30,
            )
            if scan.exit_code != 0:
                return _error("无法读取当前工作目录，未切换")
            for raw in scan.output.splitlines():
                name = raw if windows else raw.removeprefix("./")
                if name and name != ".blade":
                    copied_names.append(name)
            for name in copied_names:
                destination = (
                    ntpath.join(target, name) if windows else f"{target}/{name}"
                )
                conflict = await self._command_runner.run_command(
                    (
                        f"if (Test-Path -LiteralPath "
                        f"{_powershell_quote(destination)}) {{ exit 1 }}"
                        if windows
                        else f"test ! -e {shlex.quote(destination)}"
                    ),
                    cwd=context.cwd,
                    timeout=10,
                )
                if conflict.exit_code != 0:
                    return _error(f"目标目录已存在同名路径：{name}，未复制也未切换")

            if windows:
                commands = []
                for name in copied_names:
                    source = ntpath.join(context.cwd, name)
                    destination = ntpath.join(target, name)
                    commands.append(
                        "Copy-Item -LiteralPath "
                        f"{_powershell_quote(source)} -Destination "
                        f"{_powershell_quote(destination)} -Recurse -Force"
                    )
                command = "; ".join(commands)
            else:
                exclude = "--exclude='./.blade' " if old_display == "/root" else ""
                pipeline = (
                    f"tar {exclude}-cf - . | tar -xf - -C {shlex.quote(target)}"
                )
                command = f"bash -o pipefail -c {shlex.quote(pipeline)}"
            if copied_names:
                copied = await self._command_runner.run_command(
                    command,
                    cwd=context.cwd,
                    timeout=120,
                )
                if copied.exit_code != 0:
                    await self._rollback_copy(target, copied_names, context.cwd)
                    return _error("复制文件失败，已回滚本次复制，工作目录未切换")

        data = {
            "from": old_display,
            "to": target,
            "copy_current_files": copy_files,
            "source": "tool:CD",
            "tool_call_id": context.tool_call_id,
            "files_copied": len(copied_names),
        }
        if not defer_history:
            def persist_change() -> None:
                session = self._session_manager.index.get(context.session_id)
                old_persisted_path = session.workspace_path if session is not None else None
                try:
                    self._session_manager.update_workspace_path(context.session_id, target)
                    self._session_manager.history_store(context.session_id).append({
                        "kind": "workspace_change",
                        "loop_name": context.loop_name,
                        "data": data,
                    })
                except Exception:
                    self._session_manager.index.update_workspace_path(
                        context.session_id, old_persisted_path
                    )
                    raise
            try:
                await run_sync_cancellation_safe(persist_change)
            except Exception as exc:
                if copy_files:
                    await self._rollback_copy(target, copied_names, context.cwd)
                return _error(str(exc))
        return ToolResult(
            output=json.dumps(
                {
                    "workspace_path": target,
                    "changed": True,
                    "files_copied": len(copied_names),
                    "message": (
                        f"工作目录已从 {old_display} 切换到 {target}。"
                        "后续工作将在新目录进行。"
                    ),
                },
                ensure_ascii=False,
            ),
            metadata={
                "workspace_changed": True,
                "workspace_path_changed": True,
                "workspace_change": data,
            },
        )

    async def _rollback_copy(self, target: str, names: list[str], cwd: str) -> None:
        if not names:
            return
        if _is_windows_path(target):
            targets = ", ".join(
                _powershell_quote(ntpath.join(target, name)) for name in names
            )
            await self._command_runner.run_command(
                f"Remove-Item -LiteralPath {targets} -Recurse -Force "
                "-ErrorAction SilentlyContinue",
                cwd=cwd,
                timeout=60,
            )
            return
        quoted = " ".join(shlex.quote(f"{target}/{name}") for name in names)
        await self._command_runner.run_command(
            f"rm -rf -- {quoted}",
            cwd=cwd,
            timeout=60,
        )
