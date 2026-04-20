"""Command execution tools backed by ``CommandRunner``."""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from blade_agent.core.events import emit
from blade_agent.core.protocols.execution import CommandRunner
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

from ._path_resolution import _resolve_user_path
from ._util import activation_scope

logger = logging.getLogger(__name__)


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


def _coerce_timeout_ms(value: Any, *, default: int = 120_000) -> float:
    if value is None:
        return default / 1000
    timeout_ms = int(value)
    if timeout_ms <= 0:
        timeout_ms = default
    return timeout_ms / 1000


def _coerce_env(value: Any) -> Mapping[str, str] | None:
    if value is None:
        return None
    if not isinstance(value, dict):
        raise TypeError("env 必须是对象")
    return {str(key): str(item) for key, item in value.items()}


def _resolve_cwd(value: Any, context: ToolCallContext, *, sandbox_enabled: bool = False) -> str:
    raw = str(value or context.cwd or ".")
    return str(
        _resolve_user_path(
            raw,
            user_workspace=context.cwd,
            sandbox_enabled=sandbox_enabled,
        )
    )


def _cwd_differs(resolved_cwd: str, context_cwd: str) -> bool:
    """Return True when the resolved cwd differs from the session workspace root."""
    try:
        return Path(resolved_cwd).resolve() != Path(context_cwd).resolve()
    except (OSError, ValueError):
        return resolved_cwd != context_cwd


def _coerce_description(value: Any) -> str:
    description = str(value or "").strip()
    if not description:
        raise ValueError("description 参数必填")
    return description


class BashToolProvider:
    name = "bash"

    def __init__(
        self,
        command_runner: CommandRunner,
        *,
        on_bg_complete: Callable[[str, dict[str, Any]], None] | None = None,
        sandbox_enabled: bool = False,
        sandbox_workspace_path: str = "/workspace",
    ) -> None:
        self._command_runner = command_runner
        self._on_bg_complete = on_bg_complete
        self._sandbox_enabled = sandbox_enabled
        self._sandbox_workspace_path = sandbox_workspace_path.rstrip("/") or "/"

    def _display_cwd(self, resolved_cwd: str, session_root: str) -> str:
        """沙盒启用时，把宿主路径映射为容器内的 /workspace[/rel]，便于 UI 和 LLM 看。"""
        if not self._sandbox_enabled:
            return resolved_cwd
        try:
            rel = Path(os.path.realpath(resolved_cwd)).relative_to(Path(os.path.realpath(session_root)))
        except (ValueError, OSError):
            return resolved_cwd
        rel_str = rel.as_posix()
        if rel_str in ("", "."):
            return self._sandbox_workspace_path
        return f"{self._sandbox_workspace_path}/{rel_str}"

    async def _get_background_status(self, task_id: str) -> dict[str, Any] | None:
        getter = getattr(self._command_runner, "get_background_status", None)
        if not callable(getter):
            return None
        try:
            status = await getter(task_id)
        except Exception:
            logger.exception("Failed to read background status for task: %s", task_id)
            return None
        return status if isinstance(status, dict) else None

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="Bash",
                display_name="执行命令",
                description="执行 shell 命令并返回退出码与输出。",
                parameters={
                    "type": "object",
                    "properties": {
                        "command": {"type": "string", "description": "要执行的命令"},
                        "cwd": {
                            "type": "string",
                            "description": "工作目录，默认使用当前会话目录",
                        },
                        "timeout": {
                            "type": "integer",
                            "description": "超时时间（毫秒），默认 120000",
                            "default": 120000,
                        },
                        "env": {
                            "type": "object",
                            "description": "附加环境变量",
                            "additionalProperties": {"type": "string"},
                        },
                        "description": {
                            "type": "string",
                            "description": "命令用途的简短说明",
                        },
                    },
                    "required": ["command", "description"],
                },
            ),
            ToolSpec(
                name="BgBash",
                display_name="后台执行命令",
                description="在后台启动 shell 命令并立即返回 task_id。",
                parameters={
                    "type": "object",
                    "properties": {
                        "command": {"type": "string", "description": "要执行的命令"},
                        "cwd": {
                            "type": "string",
                            "description": "工作目录，默认使用当前会话目录",
                        },
                        "task_id": {
                            "type": "string",
                            "description": "可选的任务 ID",
                        },
                        "description": {
                            "type": "string",
                            "description": "命令用途的简短说明",
                        },
                    },
                    "required": ["command", "description"],
                },
            ),
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        local_name = tool_name.removeprefix(f"{self.name}:")
        command = str(arguments.get("command", "")).strip()
        if not command:
            return _json_error("command 参数必填")
        description = ""
        if local_name in {"Bash", "BgBash"}:
            try:
                description = _coerce_description(arguments.get("description"))
            except ValueError as exc:
                return _json_error(str(exc))

        try:
            cwd = _resolve_cwd(arguments.get("cwd"), context, sandbox_enabled=self._sandbox_enabled)
            env = _coerce_env(arguments.get("env"))
        except (TypeError, ValueError) as exc:
            return _json_error(str(exc))

        if local_name == "Bash":
            try:
                with activation_scope(self._command_runner, context.session_id):
                    result = await self._command_runner.run_command(
                        command,
                        cwd=cwd,
                        timeout=_coerce_timeout_ms(arguments.get("timeout")),
                        env=env,
                    )
            except Exception as exc:
                logger.exception("Failed to execute foreground command: %s", command)
                return _json_error(str(exc))
            display_cwd = self._display_cwd(cwd, context.cwd)
            display_root = self._display_cwd(context.cwd, context.cwd)
            payload: dict[str, Any] = {
                "command": command,
                "cwd": display_cwd,
                "exit_code": result.exit_code,
                "output": result.output,
                "truncated": result.truncated,
                "timed_out": result.timed_out,
            }
            if _cwd_differs(cwd, context.cwd):
                payload["cwd_reset"] = display_root
                payload["cwd_reset_note"] = (
                    f"工作目录已恢复为 {display_root}"
                )
            return ToolResult(
                output=json.dumps(payload, ensure_ascii=False),
                is_error=bool(result.timed_out or (result.exit_code not in (0, None))),
                metadata={"exit_code": result.exit_code},
            )

        if local_name == "BgBash":
            try:
                task_id_value = (
                    None
                    if arguments.get("task_id") in (None, "")
                    else str(arguments["task_id"])
                )
                def _emit_completed(status: dict[str, object]) -> None:
                    task_id = str(status.get("id") or status.get("task_id") or "").strip()
                    command_value = str(status.get("command") or command)
                    description_value = str(status.get("description") or description)
                    emit(
                        context.event_handler,
                        "bg:tasks_completed",
                        context.session_id,
                        loop_name=context.loop_name,
                        task_ids=[task_id] if task_id else [],
                        count=1,
                        task_id=task_id or None,
                        command=command_value,
                        description=description_value,
                        tasks=[status],
                    )
                    if context.on_background_task_completed is not None:
                        context.on_background_task_completed(
                            context.session_id,
                            dict(status),
                        )
                    elif self._on_bg_complete is not None:
                        self._on_bg_complete(context.session_id, dict(status))

                with activation_scope(self._command_runner, context.session_id):
                    task_id = await self._command_runner.run_background(
                        command,
                        cwd=cwd,
                        task_id=task_id_value,
                        description=description,
                        on_complete=_emit_completed,
                    )
            except Exception as exc:
                logger.exception("Failed to execute background command: %s", command)
                return _json_error(str(exc))
            emit(
                context.event_handler,
                "bg:started",
                context.session_id,
                loop_name=context.loop_name,
                task_id=task_id,
                command=command,
                description=description,
            )
            display_cwd = self._display_cwd(cwd, context.cwd)
            display_root = self._display_cwd(context.cwd, context.cwd)
            bg_payload: dict[str, Any] = {
                "task_id": task_id,
                "command": command,
                "cwd": display_cwd,
                "description": description,
            }
            background_status = await self._get_background_status(task_id)
            if background_status is not None and background_status.get("log_path") is not None:
                bg_payload["log_path"] = background_status["log_path"]
            if _cwd_differs(cwd, context.cwd):
                bg_payload["cwd_reset"] = display_root
                bg_payload["cwd_reset_note"] = (
                    f"工作目录已恢复为 {display_root}"
                )
            return ToolResult(
                output=json.dumps(bg_payload, ensure_ascii=False),
                metadata={"task_id": task_id},
            )

        return _json_error(f"未知工具: {tool_name}")
