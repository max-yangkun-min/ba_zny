"""Runtime selection and binding helpers for software-factory projects."""

from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import dataclass, replace
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from fastapi import HTTPException

from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.host.sessions import is_daemon_backed

from ..deps import (
    get_agent_board_store,
    get_daemon_registry,
    get_daemon_store,
    get_engine,
    get_session_runtime_index,
    get_user_db,
)
from ..runtime_selection import parse_native_runtime_selection

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ProjectRuntime:
    runtime_type: str
    home_path: str
    user_id: str = ""
    daemon_id: str | None = None
    agent_runtime_id: str | None = None
    provider_thread_id: str | None = None
    daemon_os: str | None = None
    host_home: Path | None = None
    browse_roots: tuple[str, ...] = ()
    runtime_session_id: str | None = None
    runtime_generation: int | None = None


async def _sandbox_runtime(user_id: str) -> ProjectRuntime:
    host_home = await get_engine().ensure_user_home_async(user_id)
    return ProjectRuntime(
        runtime_type="sandbox",
        home_path="/root",
        user_id=user_id,
        host_home=host_home.resolve(),
    )


def _daemon_runtime(user_id: str, daemon_id: str) -> ProjectRuntime:
    instance = get_daemon_store().get_instance(daemon_id)
    if instance is None or instance.user_id != user_id:
        raise HTTPException(404, "daemon 实例不存在")
    connection = get_daemon_registry().get(daemon_id)
    if connection is None:
        raise HTTPException(409, f"daemon「{instance.label}」当前离线，请先启动")
    home_path = (connection.user_home or "").strip()
    if not home_path:
        raise HTTPException(409, "daemon 未报告用户 Home 路径，请升级并重新连接 daemon")
    path_type = (
        PureWindowsPath
        if (instance.os or "").lower().startswith("windows")
        else PurePosixPath
    )
    browse_roots = [(connection.workspace or home_path).strip()]
    for value in connection.allowed_paths:
        path = value.strip()
        if path == "~":
            path = home_path
        elif path.startswith("~/"):
            path = str(path_type(home_path) / path[2:])
        browse_roots.append(path)
    return ProjectRuntime(
        runtime_type="daemon",
        home_path=home_path,
        user_id=user_id,
        daemon_id=daemon_id,
        daemon_os=instance.os,
        browse_roots=tuple(browse_roots),
    )


async def default_project_runtime(user_id: str) -> ProjectRuntime:
    preference = get_user_db().get_preference(user_id, "runtime.default")
    if preference and preference.startswith("dmi_"):
        return _daemon_runtime(user_id, preference)
    native_selection = parse_native_runtime_selection(preference)
    if native_selection is not None:
        daemon_id, agent_runtime_id = native_selection
        runtime = _daemon_runtime(user_id, daemon_id)
        return ProjectRuntime(
            **{
                **runtime.__dict__,
                "runtime_type": "native",
                "agent_runtime_id": agent_runtime_id,
            }
        )
    return await _sandbox_runtime(user_id)


async def project_runtime(
    project_id: int,
    user_id: str,
    *,
    project: AgentBoardProject | None = None,
) -> ProjectRuntime:
    """Resolve a project's runtime.

    ``project`` 是调用方已经查到的同一行——传进来就跳过成员校验那次 JOIN。
    `git/status` 这类被前端持续轮询的接口，一次请求里本来会把
    `get_for_member`（projects ⋈ members）重复执行三四次，全是同一行。
    """
    store = get_agent_board_store()
    if project is None:
        project = store.get_for_member(project_id, user_id)
    if project is None:
        raise HTTPException(404, "项目不存在")
    binding = store.get_runtime(project_id)
    if binding is None:
        raise HTTPException(500, "项目运行环境绑定不存在")
    if is_daemon_backed(binding.runtime_type) and binding.daemon_id:
        return _daemon_runtime(user_id, binding.daemon_id)
    return await _sandbox_runtime(user_id)


async def session_runtime(session_id: str, user_id: str) -> ProjectRuntime:
    # ``get`` raises RuntimeLifecycleError for closing, which the app maps to
    # 503. Do not turn a closing daemon session into a sandbox fallback.
    binding = get_session_runtime_index().get(session_id)
    if (
        binding is not None
        and is_daemon_backed(binding.runtime_type)
        and binding.daemon_id
    ):
        runtime = _daemon_runtime(user_id, binding.daemon_id)
        return await scope_daemon_session(ProjectRuntime(
            **{
                **runtime.__dict__,
                "runtime_type": binding.runtime_type,
                "agent_runtime_id": binding.agent_runtime_id,
                "provider_thread_id": binding.provider_thread_id,
            }
        ), session_id)
    return await _sandbox_runtime(user_id)


async def scope_daemon_session(runtime: ProjectRuntime, session_id: str) -> ProjectRuntime:
    """Capture one epoch for the whole operation; never upgrade a stale copy."""
    if runtime.runtime_session_id is not None:
        if runtime.runtime_session_id != session_id:
            raise HTTPException(409, "会话运行来源不一致")
        return runtime
    binding = get_session_runtime_index().get(session_id)
    if binding is None or binding.daemon_id != runtime.daemon_id:
        raise HTTPException(409, "会话运行环境正在关闭或未绑定")
    scoped = replace(runtime, runtime_session_id=session_id, runtime_generation=binding.runtime_generation)
    await daemon_request(scoped, "session_runtime_fence", {"action": "open"}, timeout=35)
    return scoped


async def bind_session_runtime(
    session_id: str,
    runtime: ProjectRuntime,
) -> None:
    workspace_path: str | None = None
    if is_daemon_backed(runtime.runtime_type) and runtime.daemon_id:
        response = await get_daemon_registry().send_request(
            runtime.daemon_id,
            "init_session",
            {"session_id": session_id},
            timeout=10,
        )
        if not response.get("ok"):
            raise HTTPException(
                502, str(response.get("error") or "daemon 初始化会话失败")
            )
        result = response.get("result")
        if not isinstance(result, dict) or not result.get("workspace_path"):
            raise HTTPException(502, "daemon 未返回会话工作目录")
        workspace_path = str(result["workspace_path"])
        get_engine().session_manager.index.update_workspace_path(
            session_id, workspace_path
        )
    bind_session_runtime_record(
        session_id,
        runtime,
        blade_home=workspace_path,
    )


def bind_session_runtime_record(
    session_id: str,
    runtime: ProjectRuntime,
    *,
    blade_home: str | None = None,
) -> None:
    """Persist a runtime binding without creating a standalone workspace."""
    get_session_runtime_index().bind(
        session_id=session_id,
        runtime_type=runtime.runtime_type,
        daemon_id=runtime.daemon_id,
        agent_runtime_id=runtime.agent_runtime_id,
        provider_thread_id=runtime.provider_thread_id,
        blade_home=blade_home,
    )


async def daemon_request(
    runtime: ProjectRuntime,
    method: str,
    params: dict[str, Any],
    *,
    timeout: float = 120,
) -> Any:
    if not is_daemon_backed(runtime.runtime_type) or not runtime.daemon_id:
        raise RuntimeError("daemon request requires daemon runtime")
    response = await get_daemon_registry().send_request(
        runtime.daemon_id,
        method,
        {
            **params,
            **({"runtime_session_id": runtime.runtime_session_id,
                "runtime_generation": runtime.runtime_generation}
               if runtime.runtime_session_id is not None else {}),
        },
        timeout=timeout,
    )
    if not response.get("ok"):
        raise HTTPException(400, str(response.get("error") or f"daemon {method} 失败"))
    return response.get("result")


async def daemon_execute_command(
    runtime: ProjectRuntime,
    *,
    command: str,
    cwd: str,
    timeout: float,
    env: dict[str, str] | None = None,
    max_output_bytes: int | None = None,
) -> Any:
    """Execute one daemon command through the cancellable execution protocol."""
    execution_id = uuid.uuid4().hex
    prepared = False
    try:
        await daemon_request(
            runtime,
            "prepare_execution",
            {"execution_id": execution_id},
            timeout=10,
        )
        prepared = True
        return await daemon_request(
            runtime,
            "execute_command",
            {
                "execution_id": execution_id,
                "command": command,
                "cwd": cwd,
                "timeout_sec": int(timeout),
                "env": env,
                **({"max_output_bytes": max_output_bytes} if max_output_bytes is not None else {}),
            },
            timeout=timeout + 10,
        )
    except asyncio.CancelledError:
        try:
            await asyncio.wait_for(
                daemon_request(
                    runtime,
                    "cancel_execution",
                    {
                        "execution_id": execution_id,
                        "prepare_pending": not prepared,
                    },
                    timeout=1,
                ),
                timeout=1,
            )
        except Exception:
            logger.warning(
                "cancel daemon route execution failed: daemon=%s execution=%s",
                runtime.daemon_id,
                execution_id,
                exc_info=True,
            )
        raise
