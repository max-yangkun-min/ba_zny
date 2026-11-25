"""Retained business operations called by the Go gateway."""
from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Depends, HTTPException

from . import deps, service_auth

router = APIRouter(prefix="/internal/runner", include_in_schema=False,
                   dependencies=[Depends(service_auth.require_service_auth)])


@router.post("/session-maintenance")
async def session_maintenance(payload: dict[str, Any]) -> dict[str, Any]:
    operation = payload.get("operation")
    if operation == "search-refresh":
        ids = payload.get("session_ids")
        if not isinstance(ids, list) or not 1 <= len(ids) <= 200:
            raise HTTPException(422, "Invalid search refresh batch")
        runtime = deps.get_search_index_runtime()
        for session_id in ids:
            if isinstance(session_id, str) and session_id not in {"", ".", ".."} and "/" not in session_id and "\\" not in session_id:
                await runtime.request_async(session_id, conversation=True)
        return {}
    engine = deps.get_engine()
    sid = payload.get("session_id")
    if not isinstance(sid, str) or not sid or "/" in sid or "\\" in sid or sid in {".", ".."}:
        raise HTTPException(422, "Invalid session")
    try:
        if operation == "configuration":
            from .routes.session_configuration import upgrade_configuration_owned
            return {"result": await upgrade_configuration_owned(engine, payload)}
        if operation == "board-refresh":
            from .routes._agent_board_task_runs import refresh_board_task
            return await refresh_board_task(sid, bool(payload.get("ended")))
        if operation == "board-cleanup":
            from .routes._agent_board_task_runs import guarded_board_cleanup
            return await guarded_board_cleanup(payload)
        if operation == "snapshot":
            from blade_agent.host.orchestrator.chat_checkpoints import maybe_snapshot_skill_files
            session = await asyncio.to_thread(engine.get_session, sid)
            if session is None:
                raise ValueError("Session not found")
            workspace = await asyncio.to_thread(engine.session_manager.sandbox_workspace_for_session, sid)
            await maybe_snapshot_skill_files(session_manager=engine.session_manager, session_id=sid,
                session_info=session, user_workspace=workspace, key=payload.get("key") or None)
            return {}
        if operation == "storage-delete":
            from .routes.sessions import delete_session_owned

            session = await asyncio.to_thread(engine.get_session, sid)
            if session is None or not session.user_id or session.user_id != payload.get("user_id"):
                raise HTTPException(409, "会话已不存在或归属已变化")
            return await delete_session_owned(
                sid, user_id=session.user_id, delete_workspace=True,
                require_idle=True, storage_cleanup=True,
            )
        if operation == "delete":
            if sid.startswith("ops-analytics-"):
                from blade_agent.host.operations_analytics.runtime import prepare_session_delete
                session = await asyncio.to_thread(engine.get_session, sid)
                if session is None:
                    return {"deleted": False}
                expected_group = payload.get("expected_chat_group_id")
                if expected_group is not None and getattr(session, "chat_group_id", None) != expected_group:
                    raise ValueError("Session group changed")
                await prepare_session_delete(engine, sid, session)
            child_cleanup = payload.get("subagent_cleanup") is True
            if child_cleanup:
                from .routes._runner_subagents import remove_subagent_worktree

                child = await asyncio.to_thread(engine.get_session, sid)
                if child is None:
                    return {"deleted": False}
                if child.parent_session_id is None or not child.subagent_readonly:
                    raise HTTPException(409, "会话不是只读子智能体")
                await remove_subagent_worktree(engine, child)
            deleted = await engine._delete_session_owned(
                sid, expected_chat_group_id=payload.get("expected_chat_group_id"),
            )
            if deleted and child_cleanup:
                await deps.get_session_message_queue().delete_session_queue(sid)
            return {"deleted": deleted}
        if operation == "reset":
            def reset_skills() -> None:
                manager = engine.session_manager
                if payload.get("clear_skills", True):
                    path = manager.sandbox_skill_root(sid)
                    if payload.get("skills_path") and str(path) != payload["skills_path"]:
                        raise ValueError("Session skills path changed")
                    manager._remove_path(path)
                    path.mkdir(parents=True, exist_ok=True)
                    engine.skill_registry.invalidate_session_skills(path)
            await asyncio.to_thread(reset_skills)
            return {}
        if operation == "checkpoint":
            try:
                return await engine._prepare_checkpoint_owned(sid, payload)
            except ValueError as error:
                raise HTTPException(400, str(error)) from error
            except RuntimeError as error:
                raise HTTPException(500, str(error)) from error
        if operation == "checkpoint-finalize":
            await engine._finalize_checkpoint_owned(sid, payload.get("cleanup") or {})
            return {"ok": True}
        if operation == "purge":
            if await asyncio.to_thread(engine.get_session, sid) is not None:
                raise ValueError("Session must be deleted before purge")
            await asyncio.to_thread(engine._purge_deleted_session_files, sid, None)
            return {"deleted": True}
    except (RuntimeError, ValueError) as error:
        raise HTTPException(409, str(error)) from error
    raise HTTPException(422, "Unknown maintenance operation")
