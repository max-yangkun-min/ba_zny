"""Forward cooperative-room events to the other uvicorn workers.

Socket.IO's ``emit(room=...)`` only reaches sockets held by the current
process. In a single-container multi-worker deployment nginx spreads a room's
members across workers, so a message posted by one member never reaches a
member whose socket lives elsewhere. This module carries those events to the
other workers.

See ``docs/specs/260913-cross-worker-room-fanout/design.md``.

Shape follows ``daemon_forward.py``: an application-level forward with an
explicit "is this even needed" gate, so a single-worker deployment runs exactly
the code path it ran before.

What this deliberately does *not* do
------------------------------------

It does not retry, and it never raises. Room events are best-effort: the
message table is the single source of truth, and a client that missed a
broadcast still catches up from ``latest_seq``. Retrying a failed delivery
would only add load during the failure that caused it.

It also does not introduce a transport. The workers already talk to each other
over HTTP on loopback (see ``BLADE_AGENT_SERVICE_URL`` in the entrypoint); this
reuses that rather than adding a broker.
"""

from __future__ import annotations

import asyncio
import logging

import httpx
from pydantic import BaseModel, Field

from .http_admission import worker_count
from .internal_http import internal_async_client
from .session_service_routes import current_service_url_from_env

logger = logging.getLogger(__name__)

# Where a receiving worker accepts forwarded room events. nginx answers 404 for
# everything under /internal/ (docker/runtime/nginx.conf.template), so this is
# reachable only from inside the container.
FANOUT_PATH = "/internal/rooms/fanout"

# The only events the fanout endpoint will rebroadcast. The endpoint takes an
# event name and emits it to every socket in the room, so an unrestricted name
# would turn it into a way to push arbitrary events at a room's clients.
FORWARDED_ROOM_EVENTS = frozenset(
    {"room:message", "room:members_changed", "room:stage", "room:evicted"}
)

# Delivery is best-effort; keep this short so a dead worker cannot stall the
# request that triggered the broadcast.
_FANOUT_TIMEOUT_SECONDS = 5.0


def current_service_url() -> str:
    """This worker's own address; empty when routing is not configured."""
    return current_service_url_from_env() or ""


def fanout_enabled() -> bool:
    """Whether this process should fan room events out to other workers.

    False for a single-worker deployment: there is no other worker to reach, so
    subscribing costs nothing and emitting stays purely in-process. Keeping the
    path off (rather than emitting to a one-entry target set) is what makes
    "behaviour is unchanged without BLADE_AGENT_PYTHON_WORKERS" literally true.
    """
    return bool(current_service_url()) and worker_count() > 1


class RoomFanoutPayload(BaseModel):
    """接收端收到的转发请求。

    字段宽度都设了上界：这是容器内可达的端点，仍然不该能用超长字符串把日志或
    内存撑开。
    """

    room_id: str = Field(min_length=1, max_length=128)
    event: str = Field(min_length=1, max_length=64)
    payload: dict


def target_service_urls(room_id: str) -> set[str]:
    """Other workers holding a live subscriber for the room.

    The registry read is synchronous SQLAlchemy; callers offload it (see
    ``RoomFanout.publish``) so it never runs on the event loop.
    """
    from .deps import get_room_subscription_registry

    registry = get_room_subscription_registry()
    if registry is None:
        return set()
    urls = registry.service_urls_for_room(room_id)
    return urls - {current_service_url()}


class RoomFanout:
    """Delivers one room event to every other worker that has subscribers."""

    def __init__(self, timeout: float = _FANOUT_TIMEOUT_SECONDS) -> None:
        self._timeout = timeout

    async def publish(self, room_id: str, event: str, payload: dict) -> None:
        """Send the event to the other workers.

        Never raises: the caller is the message-write path, and a room event is
        best-effort. Failures are logged and dropped.
        """
        if not fanout_enabled():
            return
        if event not in FORWARDED_ROOM_EVENTS:
            # Programming error rather than a runtime condition: refuse loudly
            # in the log but still do not break the broadcast.
            logger.warning(
                "refusing to fan out an unlisted room event: event=%s room=%s",
                event,
                room_id,
            )
            return

        try:
            targets = await asyncio.to_thread(target_service_urls, room_id)
        except Exception:
            logger.warning(
                "room fanout could not resolve targets: room=%s", room_id, exc_info=True
            )
            return
        if not targets:
            return

        body = {"room_id": room_id, "event": event, "payload": payload}
        async with internal_async_client(timeout=self._timeout) as client:
            for url in sorted(targets):
                try:
                    response = await client.post(f"{url}{FANOUT_PATH}", json=body)
                except httpx.HTTPError as exc:
                    # Includes "connection refused" for a worker that died
                    # without cleaning up its rows.
                    logger.warning(
                        "room fanout delivery failed: room=%s event=%s target=%s error=%s",
                        room_id,
                        event,
                        url,
                        exc,
                    )
                    continue
                if response.status_code != 200:
                    logger.warning(
                        "room fanout rejected: room=%s event=%s target=%s status=%s",
                        room_id,
                        event,
                        url,
                        response.status_code,
                    )
