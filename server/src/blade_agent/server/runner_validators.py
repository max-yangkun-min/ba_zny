"""Authoritative validator descriptions for runner-only queries."""
from __future__ import annotations

import asyncio
from typing import Any

from . import deps, headless_validators


def load(engine: Any, session_id: str) -> dict[str, Any] | None:
    descriptor = headless_validators.load(engine.session_manager, session_id)
    if descriptor is not None:
        return descriptor
    # Board workspace/generation already lives in its business database; do not
    # serialize the local Git closure or duplicate mutable workspace metadata.
    store = deps.get_agent_board_store_optional()
    if store is None:
        return None
    task = store.get_task_by_session(session_id)
    if task is None:
        return None
    run = store.get_active_task_run(task.id, task.project_id)
    if run is None or run.session_id != session_id:
        raise ValueError("看板任务运行记录已失效")
    return {"type": "agent_board_task", "params": {"run_id": run.id}}


async def validate(engine: Any, session_id: str, user_id: str, arguments: dict[str, Any]) -> str | None:
    descriptor = await asyncio.to_thread(load, engine, session_id)
    if descriptor is None:
        return None
    if descriptor["type"] != "agent_board_task":
        return await asyncio.to_thread(headless_validators.validate, arguments, descriptor)

    from blade_agent.host.agent_board.task_workspace import TaskWorkspace, validate_task_handoff
    from .routes._agent_board_runtime_binding import session_runtime
    from .routes._agent_board_task_runs import _task_git

    def workspace() -> TaskWorkspace:
        store = deps.get_agent_board_store()
        task = store.get_task_by_session(session_id)
        run = store.get_active_task_run(task.id, task.project_id) if task else None
        if run is None or run.id != descriptor["params"]["run_id"] or run.session_id != session_id:
            raise ValueError("看板任务运行记录已失效")
        return TaskWorkspace.from_json(run.execution_json)

    current = await asyncio.to_thread(workspace)
    runtime = await session_runtime(session_id, user_id)
    async with _task_git(runtime) as git:
        return await validate_task_handoff(current, git=git, user_home=runtime.host_home)
