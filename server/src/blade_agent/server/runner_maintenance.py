"""Retained business operations invoked only while Go owns the history lock."""
from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request

from . import deps, service_auth

router = APIRouter(prefix="/internal/runner", include_in_schema=False,
                   dependencies=[Depends(service_auth.require_service_auth)])


_replay_tasks: dict[str, asyncio.Task[Any]] = {}

@router.post("/session-maintenance")
async def session_maintenance(payload: dict[str, Any], request: Request) -> dict[str, Any]:
    engine = deps.get_engine()
    sid = payload.get("session_id")
    if not isinstance(sid, str) or not sid or "/" in sid or "\\" in sid or sid in {".", ".."}:
        raise HTTPException(422, "Invalid session")
    operation = payload.get("operation")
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
        if operation == "replay-preview":
            # Retained playback owns matching and the mode decision. Keep the
            # synchronous history/state reads off the event loop.
            def preview() -> dict[str, Any]:
                from blade_agent.host.orchestrator.replay import get_next_replay_slice, extract_message_text
                session = engine.get_session(sid)
                state = dict(getattr(session, "replay_state", None) or {})
                if state.get("status") != "replay":
                    return {"replay": False}
                if payload.get("decision") == "continue_replay":
                    return {"replay": False, "replay_state": engine.update_replay_session(sid, status="autonomous", reason="mismatch") if payload.get("apply") else None}
                if get_next_replay_slice(engine.session_manager, state) is None:
                    return {"replay": False, "replay_state": engine.update_replay_session(sid, status="autonomous", reason="completed") if payload.get("apply") else None}
                message = payload.get("message")
                mismatch = engine.get_replay_mismatch_payload(sid, extract_message_text(message), user_message=message)
                return {"replay": True, "mismatch": mismatch if payload.get("decision") != "keep_replay" else None}
            return await asyncio.to_thread(preview)
        if operation == "replay-stop":
            task = _replay_tasks.get(sid)
            if task is not None:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            return {"stopped": task is not None}
        if operation == "replay":
            from .log_subscription import make_replay_event_handler
            observer = make_replay_event_handler(sid)
            task = asyncio.create_task(engine._run_replay_owned(sid, payload.get("message"), event_handler=observer, input_metadata=payload.get("input_metadata")))
            _replay_tasks[sid] = task
            async def disconnect() -> None:
                while not task.done():
                    event = await request.receive()
                    if event["type"] == "http.disconnect":
                        task.cancel()
                        return
            watcher = asyncio.create_task(disconnect())
            try:
                return {"replay_state": await task}
            except asyncio.CancelledError:
                return {"interrupted": True}
            except Exception:
                from blade_agent.core.events import Event
                await asyncio.to_thread(engine.session_manager.index.update_status, sid, "failed")
                observer.on_event(Event(type="chat:end", session_id=sid, payload={"status": "failed"}))
                raise
            finally:
                watcher.cancel()
                await asyncio.gather(watcher, return_exceptions=True)
                if _replay_tasks.get(sid) is task:
                    _replay_tasks.pop(sid, None)
                await observer.close()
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
