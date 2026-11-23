"""Authorize Daemon capture events and publish them to their session."""

import asyncio
from typing import Any, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from . import deps, service_auth

router = APIRouter(include_in_schema=False, dependencies=[Depends(service_auth.require_service_auth)])


class CaptureEvent(BaseModel, extra="allow"):
    type: Literal["daemon:capture_frame", "daemon:capture_stopped"]
    session_id: str


class CaptureDelivery(BaseModel):
    daemon_id: str
    user_id: str
    event: CaptureEvent


@router.post("/internal/daemon-capture")
async def deliver_capture(body: CaptureDelivery) -> dict[str, Any]:
    session_id = body.event.session_id.strip()
    if session_id and await asyncio.to_thread(
        deps.get_session_computer_store().allows_session_event,
        session_id, body.daemon_id, body.user_id,
    ):
        await deps.get_socketio_server().emit(
            body.event.type, body.event.model_dump(), room=session_id
        )
    return {}
