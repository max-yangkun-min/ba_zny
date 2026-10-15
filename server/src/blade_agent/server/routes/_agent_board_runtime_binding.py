"""Resolve sandbox workspaces for software-factory projects."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from fastapi import HTTPException

from blade_agent.host.agent_board.models import AgentBoardProject

from ..deps import (
    get_agent_board_store,
    get_engine,
)

@dataclass(frozen=True)
class ProjectRuntime:
    home_path: str
    user_id: str = ""
    host_home: Path | None = None


async def _sandbox_runtime(user_id: str) -> ProjectRuntime:
    host_home = await get_engine().ensure_user_home_async(user_id)
    return ProjectRuntime(
        home_path="/root",
        user_id=user_id,
        host_home=host_home.resolve(),
    )


async def default_project_runtime(user_id: str) -> ProjectRuntime:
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
    return await _sandbox_runtime(user_id)


async def session_runtime(session_id: str, user_id: str) -> ProjectRuntime:
    return await _sandbox_runtime(user_id)
