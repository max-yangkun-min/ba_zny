from __future__ import annotations

import logging
from typing import Any, TypeVar

from .socketio_bridge import BusinessSocket
from pydantic import BaseModel, ValidationError

log = logging.getLogger(__name__)

SocketPayloadT = TypeVar("SocketPayloadT", bound=BaseModel)


def socket_trace(enabled: bool, message: str, *args: object) -> None:
    if enabled:
        log.info(message, *args)


async def validate_socket_payload(
    sio: BusinessSocket,
    sid: str,
    model: type[SocketPayloadT],
    data: Any,
) -> SocketPayloadT | None:
    try:
        return model.model_validate(data)
    except ValidationError as exc:
        first_error = exc.errors()[0] if exc.errors() else {}
        message = first_error.get("msg") or "Invalid socket payload"
        await sio.emit(
            "system:error",
            {"code": "invalid_payload", "message": str(message)},
            to=sid,
        )
        return None
