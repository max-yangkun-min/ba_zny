"""Command execution tools backed by ``CommandRunner``."""

from __future__ import annotations

import asyncio
import json
import logging
import shlex
import os
from collections.abc import Awaitable, Callable, Mapping
from typing import Any

from blade_agent.core.events import emit
from blade_agent.core.protocols.execution import CommandRunner, EnvResolver, ExecuteResult
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.paths import ResolvedWorkspacePath, resolve_tool_path
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

from ._util import activation_scope, json_error
from .tool_patches import apply_bash_patches

logger = logging.getLogger(__name__)
BLADE_TOOL_DESCRIPTION_ENV = "BLADE_TOOL_DESCRIPTION"

_ENFORCE_NO_SPACE_PATHS = os.getenv("BLADE_ENFORCE_NO_SPACE_PATHS", "1").lower() not in {
    "0",
    "false",
    "no",
    "off",
}
_MKDIR_SPACE_ERROR = "该平台禁止文件目录包含空格。"
_SHELL_CONTROL_TOKENS = frozenset({";", "&&", "||", "|"})
_MAX_STREAMED_RESULT_BYTES = 100 * 1024


def enforce_no_space_paths() -> bool:
    """Expose the existing process policy for a frozen runner request."""
    return _ENFORCE_NO_SPACE_PATHS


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


def _resolve_cwd(
    value: Any,
    context: ToolCallContext,
) -> ResolvedWorkspacePath:
    raw = str(value or context.cwd or ".")
    return resolve_tool_path(
        raw,
        user_workspace=context.workspace_root or context.cwd,
        runtime_home=context.runtime_home,
        path_namespace=context.path_namespace,
    )


def _coerce_description(value: Any) -> str:
    description = str(value or "").strip()
    if not description:
        # 只报"必填"不给下一步动作时，弱一点的模型实测会在连续几次重试里持续漏填
        # 这个字段（尤其是同一轮里紧跟着上一条已经成功的调用后再发一条），命令本身
        # 没问题却白白重试好几次——点名具体该怎么改，帮它一次就改对。
        raise ValueError("description 参数必填：这次调用漏填了 description 字段，"
                          "补上一句话说明这条命令要做什么（command 和其它参数不用变），重新调用")
    return description


def _contains_unquoted_background_operator(command: str) -> bool:
    in_single = False
    in_double = False
    escaped = False
    index = 0
    while index < len(command):
        char = command[index]
        if escaped:
            escaped = False
            index += 1
            continue
        if char == "\\" and not in_single:
            escaped = True
            index += 1
            continue
        if char == "'" and not in_double:
            in_single = not in_single
            index += 1
            continue
        if char == '"' and not in_single:
            in_double = not in_double
            index += 1
            continue
        if char != "&" or in_single or in_double:
            index += 1
            continue
        previous_char = command[index - 1] if index > 0 else ""
        next_char = command[index + 1] if index + 1 < len(command) else ""
        if next_char in {"&", ">"}:
            index += 2
            continue
        if previous_char in {"|", ">", "<"}:
            index += 1
            continue
        return True
    return False


def _has_mkdir_path_with_space(command: str) -> bool:
    if not _ENFORCE_NO_SPACE_PATHS:
        return False
    try:
        tokens = shlex.split(command)
    except ValueError:
        return False
    index = 0
    expect_command = True
    while index < len(tokens):
        token = tokens[index]
        if token in _SHELL_CONTROL_TOKENS:
            expect_command = True
            index += 1
            continue
        if expect_command:
            if token == "mkdir" or token.endswith("/mkdir"):
                if _mkdir_args_have_space(tokens[index + 1 :]):
                    return True
            expect_command = False
        index += 1
    return False


def _mkdir_args_have_space(tokens: list[str]) -> bool:
    skip_next = False
    for token in tokens:
        if token in _SHELL_CONTROL_TOKENS:
            return False
        if skip_next:
            skip_next = False
            continue
        if token == "--":
            continue
        if token == "-m":
            skip_next = True
            continue
        if token.startswith("-"):
            continue
        if any(char.isspace() for char in token):
            return True
    return False


def _tool_description_env(description: str) -> dict[str, str]:
    text = description.strip()
    if not text:
        return {}
    return {BLADE_TOOL_DESCRIPTION_ENV: text}


def _can_stream_tool_result(context: ToolCallContext) -> bool:
    return context.event_handler is not None and bool(context.tool_call_id)


async def _run_command_with_tool_result_stream(
    command_runner: CommandRunner,
    command: str,
    *,
    cwd: str,
    timeout: float,
    env: Mapping[str, str] | None,
    context: ToolCallContext,
) -> ExecuteResult:
    """Run a foreground command and emit UI-only tool result deltas."""
    parts: list[str] = []
    total_bytes = 0
    truncated = False
    exit_code: int | None = None
    timed_out = False

    async for chunk in command_runner.run_command_stream(
        command,
        cwd=cwd,
        timeout=timeout,
        env=env,
    ):
        if chunk.kind in {"stdout", "stderr"}:
            emit(
                context.event_handler,
                "tool:result:delta",
                context.session_id,
                loop_name=context.loop_name,
                tool_call_id=context.tool_call_id,
                content=chunk.data,
                stream=chunk.kind,
            )
            encoded = chunk.data.encode("utf-8", errors="replace")
            if not truncated:
                remaining = _MAX_STREAMED_RESULT_BYTES - total_bytes
                if len(encoded) > remaining:
                    parts.append(encoded[:remaining].decode("utf-8", errors="replace"))
                    truncated = True
                else:
                    parts.append(chunk.data)
                total_bytes += len(encoded)
        elif chunk.kind == "end":
            exit_code = chunk.exit_code
            timed_out = chunk.timed_out

    output = "".join(parts)
    if truncated:
        output += "\n... (truncated)"
    if timed_out and exit_code is None:
        exit_code = -1
    return ExecuteResult(
        output=output,
        exit_code=exit_code,
        truncated=truncated,
        timed_out=timed_out,
    )


class BashToolProvider:
    name = "bash"

    def __init__(
        self,
        command_runner: CommandRunner,
        *,
        on_bg_complete: Callable[[str, dict[str, Any]], None] | None = None,
        env_resolver: EnvResolver | None = None,
        background_handle_allocator: Callable[[str, str, str], str | None] | None = None,
        result_enricher: Callable[[ToolCallContext, str, dict[str, Any]], Awaitable[None]] | None = None,
    ) -> None:
        del background_handle_allocator
        self._command_runner = command_runner
        self._on_bg_complete = on_bg_complete
        self._env_resolver = env_resolver
        self._result_enricher = result_enricher

    def activate_session(self, session_id: str):
        return activation_scope(self._command_runner, session_id)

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
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "command": {
                            "type": "string",
                            "description": (
                                "要执行的前台命令。禁止使用 shell 后台操作符 &；"
                                "需要启动服务、监听日志、运行 watch/dev server 时必须改用 BgBash；"
                                "mkdir 创建目录时，目录名不允许包含空格"
                            ),
                        },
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
                    },
                    "required": ["description", "command"],
                },
            ),
            ToolSpec(
                name="BgBash",
                display_name="后台执行命令",
                description="在后台启动 shell 命令并立即返回 task_id。",
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "command": {
                            "type": "string",
                            "description": (
                                "要在后台执行的命令。不要在命令末尾添加 &；"
                                "BgBash 会自动后台运行并追踪状态和日志；"
                                "mkdir 创建目录时，目录名不允许包含空格"
                            ),
                        },
                        "cwd": {
                            "type": "string",
                            "description": "工作目录，默认使用当前会话目录",
                        },
                    },
                    "required": ["description", "command"],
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
            return json_error("command 参数必填")
        description = ""
        if local_name in {"Bash", "BgBash"}:
            try:
                description = _coerce_description(arguments.get("description"))
            except ValueError as exc:
                return json_error(str(exc))
        if _contains_unquoted_background_operator(command):
            if local_name == "Bash":
                return json_error(
                    "Bash 不允许使用 shell 后台操作符 `&`。需要后台运行时请改用 BgBash，"
                    "并移除命令末尾的 `&`；这样系统才能追踪状态和日志。"
                )
            if local_name == "BgBash":
                return json_error(
                    "BgBash 会自动在后台运行命令，不要在 command 中使用 `&`；"
                    "请移除 `&`，否则状态无法追踪。"
                )

        if context.mode == "planning":
            if arguments.get("env"):
                return json_error("规划模式下 `blade kb search` 不接受自定义环境变量")
            try:
                lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|<>()")
                lexer.whitespace_split = True
                argv = list(lexer)
            except ValueError:
                return json_error("规划模式下只能运行 `blade kb search`")
            shell_operators = {";", "&", "&&", "|", "||", "<", ">", "(", ")"}
            connection_flags = ("--api-url", "--api-token")
            if (
                argv[:3] != ["blade", "kb", "search"]
                or len(argv) < 4
                or any(token in shell_operators for token in argv)
                or any(
                    token == flag or token.startswith(f"{flag}=")
                    for token in argv[3:]
                    for flag in connection_flags
                )
            ):
                return json_error("规划模式下 Bash 只能运行只读的 `blade kb search`")
            # Rebuild from parsed argv so shell operators, substitutions and
            # redirections become inert argument text instead of executable syntax.
            command = shlex.join(["/usr/local/bin/blade", *argv[1:]])

        try:
            cwd = _resolve_cwd(arguments.get("cwd"), context)
            root_cwd = resolve_tool_path(
                context.cwd,
                user_workspace=context.workspace_root or context.cwd,
                runtime_home=context.runtime_home,
                path_namespace=context.path_namespace,
            )
            env = _coerce_env(arguments.get("env"))
        except (TypeError, ValueError) as exc:
            return json_error(str(exc))

        patched_command = apply_bash_patches(
            command, model=context.model, cwd=str(cwd.as_host_path()),
        )
        if patched_command != command:
            logger.warning("[PATH-PATCH] %s: %r -> %r", tool_name, command, patched_command)
            command = patched_command

        if _has_mkdir_path_with_space(command):
            return json_error(_MKDIR_SPACE_ERROR)

        # 前后台命令继承同一份会话环境；后台进程启动后持有当轮快照。
        session_env = (
            await asyncio.to_thread(self._env_resolver, context.session_id, None)
            if self._env_resolver is not None
            else {}
        )
        merged_env: dict[str, str] = {
            **session_env,
            **_tool_description_env(description),
            **dict(env or {}),
        }
        if context.mode == "planning":
            merged_env = {
                key: value
                for key, value in merged_env.items()
                if key
                in {
                    "BLADE_API_URL",
                    "BLADE_API_TOKEN",
                    "BLADE_SESSION_ID",
                    "NO_PROXY",
                    "no_proxy",
                }
            }

        if local_name == "Bash":
            # 合并顺序：用户配置的会话 env（global 桶 + runtime_env）在下，
            # LLM 通过 env 参数传入的值在上覆盖。宿主 os.environ 由 sandbox 层兜底。
            try:
                with activation_scope(self._command_runner, context.session_id):
                    timeout = _coerce_timeout_ms(arguments.get("timeout"))
                    if _can_stream_tool_result(context):
                        result = await _run_command_with_tool_result_stream(
                            self._command_runner,
                            command,
                            cwd=cwd.as_display(),
                            timeout=timeout,
                            env=merged_env or None,
                            context=context,
                        )
                    else:
                        result = await self._command_runner.run_command(
                            command,
                            cwd=cwd.as_display(),
                            timeout=timeout,
                            env=merged_env or None,
                        )
            except Exception as exc:
                logger.exception("Failed to execute foreground command: %s", command)
                return json_error(str(exc))
            display_cwd = cwd.as_display()
            display_root = root_cwd.as_display()
            if not (result.output or "").strip():
                logger.warning(
                    "Bash tool captured empty output: exit_code=%s timed_out=%s cwd=%r cmd=%r",
                    result.exit_code,
                    result.timed_out,
                    display_cwd,
                    command[:800],
                )
            payload: dict[str, Any] = {
                "command": command,
                "cwd": display_cwd,
                "exit_code": result.exit_code,
                "output": result.output,
                "truncated": result.truncated,
                "timed_out": result.timed_out,
            }
            if cwd.differs_from(root_cwd):
                payload["cwd_reset"] = display_root
                payload["cwd_reset_note"] = f"工作目录已恢复为 {display_root}"
            metadata: dict[str, Any] = {"exit_code": result.exit_code}
            current_workspace = (
                context.cwd_resolver()
                if context.cwd_resolver is not None
                else context.cwd
            )
            if current_workspace != context.cwd:
                metadata["workspace_changed"] = True
                metadata["workspace_path_changed"] = True
            if self._result_enricher is not None:
                try:
                    await self._result_enricher(context, command, payload)
                except Exception:
                    payload["mcp_app_error"] = "界面资源暂不可用，命令结果已保留"
            return ToolResult(
                output=json.dumps(payload, ensure_ascii=False),
                is_error=bool(result.timed_out or (result.exit_code not in (0, None))),
                metadata=metadata,
            )

        if local_name == "BgBash":
            try:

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
                        cwd=cwd.as_display(),
                        task_id=None,
                        description=description,
                        env=merged_env or None,
                        on_complete=_emit_completed,
                    )
            except Exception as exc:
                logger.exception("Failed to execute background command: %s", command)
                return json_error(str(exc))
            emit(
                context.event_handler,
                "bg:started",
                context.session_id,
                loop_name=context.loop_name,
                task_id=task_id,
                command=command,
                description=description,
            )
            display_cwd = cwd.as_display()
            display_root = root_cwd.as_display()
            bg_payload: dict[str, Any] = {
                "task_id": task_id,
                "status": "running",
                "description": description,
                "cwd": display_cwd,
            }
            if cwd.differs_from(root_cwd):
                bg_payload["cwd_reset"] = display_root
                bg_payload["cwd_reset_note"] = f"工作目录已恢复为 {display_root}"
            return ToolResult(
                output=json.dumps(bg_payload, ensure_ascii=False),
                metadata={"task_id": task_id},
            )

        return json_error(f"未知工具: {tool_name}")
