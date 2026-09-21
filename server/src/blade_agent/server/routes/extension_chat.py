"""Browser extension chat REST adapter."""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from blade_agent.server.auth_setup import authenticate_request
from blade_agent.server.bridge import create_socket_bridge, status_room
from blade_agent.server.search_index_runtime import schedule_search_index_rebuild_async
from blade_agent.server.deps import (
    get_background_sessions,
    get_engine,
    get_registry_pat_for_user_async,
    get_session_message_queue,
    resolve_session_model,
    get_socketio_server,
    validate_model_selection,
)
from blade_agent.server.session_message_queue import PAUSE_REASON_USER_STOP
router = APIRouter(prefix="/api/browser-extension", tags=["browser-extension-chat"])
log = logging.getLogger(__name__)


class ExtensionChatSendRequest(BaseModel):
    message: Any
    mode: str | None = "executing"
    model: str | None = None
    browser_safety_context: str | None = None
    resume_browser: bool = False
    # 网页内直接回答 AskUserQuestion（高风险确认/澄清）时携带，语义与 Socket.IO chat:send
    # 的 askuser_answer 完全一致：{tool_call_id, selections, custom, note?}，由 engine.chat 续答挂起的问题。
    askuser_answer: dict[str, Any] | None = None


def _is_browser_extension_session(session: Any) -> bool:
    env = getattr(session, "session_env", None) or {}
    if env.get("BLADE_SESSION_SOURCE") == "browser_extension":
        return True
    try:
        info = get_engine().session_manager.index.get_extra_info(session.id)
    except Exception:
        return False
    extra = info.extra if info is not None else {}
    return isinstance(extra, dict) and extra.get("source") == "browser_extension"


def _status_to_string(status_value: Any) -> str:
    return str(getattr(status_value, "value", status_value) or "created")


def _safe_browser_extension_session_dict(session: Any, user_id: str) -> dict[str, Any]:
    payload = {
        "id": str(getattr(session, "id", "")),
        "intent": str(getattr(session, "intent", "") or "浏览器助手"),
        "status": _status_to_string(getattr(session, "status", None)),
        "created_at": getattr(session, "created_at", None),
        "updated_at": getattr(session, "updated_at", None) or getattr(session, "created_at", None),
        "user_id": getattr(session, "user_id", None) if getattr(session, "user_id", None) == user_id else None,
        "viewer_role": "owner" if getattr(session, "user_id", None) == user_id else "viewer",
    }
    env = getattr(session, "session_env", None) or {}
    source_page = {
        "title": env.get("BLADE_BROWSER_PAGE_TITLE") or "",
        "url": env.get("BLADE_BROWSER_PAGE_URL") or "",
        "domain": env.get("BLADE_BROWSER_PAGE_DOMAIN") or "",
        "tab_id": env.get("BLADE_BROWSER_TAB_ID") or None,
    }
    try:
        info = get_engine().session_manager.index.get_extra_info(session.id)
    except Exception:
        info = None
    extra = info.extra if info is not None and isinstance(info.extra, dict) else {}
    raw_browser_extra = extra.get("browser_extension")
    browser_extra = raw_browser_extra if isinstance(raw_browser_extra, dict) else {}
    source_page["title"] = source_page["title"] or str(browser_extra.get("page_title") or "")
    source_page["url"] = source_page["url"] or str(browser_extra.get("page_url") or "")
    source_page["domain"] = source_page["domain"] or str(browser_extra.get("page_domain") or "")
    source_page["tab_id"] = source_page["tab_id"] or browser_extra.get("tab_id")
    payload["source"] = "browser_extension"
    payload["source_page"] = source_page
    return payload


def _list_user_sessions_page(engine: Any, user_id: str, *, limit: int, offset: int) -> list[Any]:
    return list(engine.list_sessions(user_id=user_id, limit=limit, offset=offset))


@router.get("/sessions")
async def list_extension_sessions(
    request: Request,
    limit: int = Query(20, ge=1),
    offset: int = Query(0, ge=0),
) -> JSONResponse:
    auth = await authenticate_request(request, allow_query_token=True)
    engine = get_engine()
    sessions: list[Any] = []
    scan_offset = 0
    scan_limit = max(limit + offset, 50)
    while len(sessions) < offset + limit:
        batch = _list_user_sessions_page(engine, auth.user_id, limit=scan_limit, offset=scan_offset)
        if not batch:
            break
        sessions.extend(session for session in batch if _is_browser_extension_session(session))
        if len(batch) < scan_limit:
            break
        scan_offset += scan_limit
    page = sessions[offset : offset + limit]
    return JSONResponse(
        {
            "items": [_safe_browser_extension_session_dict(session, auth.user_id) for session in page],
            "total": len(sessions),
            "limit": limit,
            "offset": offset,
        }
    )


@router.post("/sessions/{session_id}/send")
async def send_extension_chat(session_id: str, body: ExtensionChatSendRequest, request: Request) -> JSONResponse:
    auth = await authenticate_request(request, allow_query_token=True)
    message = body.message
    has_resume = isinstance(body.askuser_answer, dict) and bool(body.askuser_answer)
    if body.resume_browser and (
        has_resume or message is not None or not (body.browser_safety_context or "").strip()
    ):
        raise HTTPException(status_code=422, detail="browser resume requires context and no user message")
    # Explicit browser continuation has no fabricated user turn. AskUser answers
    # remain a separate resume path; ordinary messages must still be non-empty.
    if not has_resume and not body.resume_browser and message in ("", None, []):
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="message is required")

    engine = get_engine()
    session = engine.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
    if getattr(session, "user_id", None) != auth.user_id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied for session")
    if not _is_browser_extension_session(session):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Session is not a browser assistant session")

    bg = get_background_sessions()
    if session_id in bg and not bg[session_id].done():
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Session already has an active chat")

    model_override = body.model.strip() if isinstance(body.model, str) and body.model.strip() else None
    session_model = getattr(session, "model", None)
    should_update_model = False
    if model_override is not None:
        try:
            validated_model = await asyncio.to_thread(
                validate_model_selection,
                model_override,
                auth.user_id,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        should_update_model = validated_model != session_model
        if should_update_model:
            model_override = validated_model
    else:
        if isinstance(session_model, str) and session_model.strip():
            try:
                    model_override = await asyncio.to_thread(resolve_session_model, session_model, auth.user_id)
            except AssertionError:
                # Lightweight callers/tests may not initialize model dependencies;
                # the engine will use the persisted session model directly.
                model_override = None
                should_update_model = False
            except ValueError:
                # If no fallback is configured, let the engine report its normal error.
                model_override = None
                should_update_model = False
            if model_override is not None:
                should_update_model = model_override != session_model
    sio = get_socketio_server()
    if should_update_model:
        assert model_override is not None
        update_session_model = getattr(engine, "update_session_model", None)
        if callable(update_session_model):
            update_session_model(session_id, model_override)
            await sio.emit(
                "session:updated",
                {"session_id": session_id, "model": model_override},
                room=session_id,
            )

    registry_token = (
        await get_registry_pat_for_user_async(
            auth.user_id,
            bearer_token=auth.token,
        )
        or auth.token
    )
    # Runtime notes use the standard application Context contribution. They must
    # never be prefixed onto a user message or stored as a synthetic user turn.
    runtime_note = body.browser_safety_context if not has_resume else None

    resume_answer = body.askuser_answer if has_resume else None

    async def _run() -> None:
        bridge = create_socket_bridge(sio, engine, session_id)
        terminal_status: str | None = None
        try:
            if body.resume_browser:
                # bg already owns this continuation, so dispatch cannot overtake it.
                await get_session_message_queue().resume(session_id)
            await engine.chat(
                session_id,
                message,
                app_runtime_note=runtime_note,
                model_override=model_override,
                display_message=message,
                event_handler=bridge,
                registry_token=registry_token,
                askuser_answer=resume_answer,
            )
            terminal_payload = getattr(bridge, "last_chat_end_payload", None)
            if isinstance(terminal_payload, dict):
                terminal_status = terminal_payload.get("status")
        except asyncio.CancelledError:
            terminal_status = "interrupted"
            engine.stop(session_id)
            await schedule_search_index_rebuild_async(session_id)
            terminal = {"session_id": session_id, "status": "interrupted"}
            await sio.emit("chat:end", terminal, room=session_id)
            await sio.emit("chat:end", terminal, room=status_room(session_id))
            raise
        except Exception as exc:
            terminal_status = "failed"
            log.exception("browser extension chat failed session=%s", session_id)
            await sio.emit(
                "system:error",
                {"message": str(exc), "session_id": session_id},
                room=session_id,
            )
            await schedule_search_index_rebuild_async(session_id)
            terminal = {"session_id": session_id, "status": "failed"}
            await sio.emit("chat:end", terminal, room=session_id)
            await sio.emit("chat:end", terminal, room=status_room(session_id))
        finally:
            try:
                await engine.release_session_runtime_after_chat(session_id)
            finally:
                bg.pop(session_id, None)
                await get_session_message_queue().on_run_finished(
                    session_id, run_id=None, status=terminal_status,
                )

    bg[session_id] = asyncio.create_task(_run())
    return JSONResponse({"ok": True, "session_id": session_id, "status": "running"}, status_code=202)


@router.post("/sessions/{session_id}/stop")
async def stop_extension_chat(session_id: str, request: Request) -> JSONResponse:
    auth = await authenticate_request(request, allow_query_token=True)
    engine = get_engine()
    session = engine.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
    if getattr(session, "user_id", None) != auth.user_id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Access denied for session")
    if not _is_browser_extension_session(session):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Session is not a browser assistant session")
    # 主动停止同时暂停队列：停止之后的调度尝试一律不再领取下一条。
    await get_session_message_queue().pause_if_active(
        session_id, reason=PAUSE_REASON_USER_STOP
    )
    stopped = engine.stop(session_id)
    task = get_background_sessions().get(session_id)
    if task is not None and not task.done():
        task.cancel()
    return JSONResponse({"ok": True, "stopped": bool(stopped)})
