"""Browser extension session listing and controls; inputs use the shared SDK."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse

from blade_agent.server.auth_setup import authenticate_request
from blade_agent.server.deps import (
    get_engine,
    get_session_message_queue,
)
from blade_agent.server.session_message_queue import PAUSE_REASON_USER_STOP
router = APIRouter(prefix="/api/browser-extension", tags=["browser-extension-chat"])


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
    await get_session_message_queue().pause_if_active(
        session_id, reason=PAUSE_REASON_USER_STOP
    )
    state = await engine.runner.state(session_id)
    stopped = state.running and state.ticket is not None
    if stopped:
        await engine.runner.stop(state.ticket)
    return JSONResponse({"ok": True, "stopped": stopped})
