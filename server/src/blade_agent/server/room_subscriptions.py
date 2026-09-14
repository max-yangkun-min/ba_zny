"""Which worker holds a live subscriber for a cooperative room.

Room events go through Socket.IO's in-process rooms, so a member whose socket
lives on another uvicorn worker never sees them. This registry records where a
room's subscribers are, so the broadcasting worker can forward the event to the
others.

See ``docs/specs/260913-cross-worker-room-fanout/design.md``.

Two shapes of state live here:

* **Persistent** — ``room_subscriptions`` rows in the shared database. Needed
  because workers share no memory; the row is how one worker learns that
  another has subscribers.
* **In-process** — the per-``sid`` room membership and the per-``(room, user)``
  reference count. These are deliberately *not* in the database: they only
  describe this worker's own sockets, and they exist because two pieces of
  Socket.IO behaviour make the information otherwise unavailable.

Why the in-process bookkeeping is required
------------------------------------------

*Socket.IO forgets room membership before our handler runs.* ``basic_disconnect``
removes the sid from every room and then deletes the sid, so by the time a
``disconnect`` handler is invoked there is no way to ask which rooms the
connection had joined. Deregistration needs exactly that, so the mapping is
kept here.

*A user can hold several tabs on one worker.* Closing one tab must not
deregister the room while another tab is still watching — and that other tab
would never recover, because it does not resubscribe on its own. So
deregistration is reference counted per ``(room_id, user_id)``. This mirrors
``chatRoomRefCounts`` on the client (``web/apps/web/src/agent/sockets/event-bridge.ts``),
which exists for the same reason.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

import sqlalchemy as sa
from sqlalchemy.orm import Session, sessionmaker

from blade_agent.host import db
from blade_agent.host.db_models import RoomSubscription

logger = logging.getLogger(__name__)

# How often a subscribed worker refreshes its heartbeat.
HEARTBEAT_INTERVAL = timedelta(seconds=30)

# A row older than this is treated as a worker that is no longer there. Three
# missed heartbeats: enough to survive a GC pause or one network hiccup without
# dropping deliveries, short enough that a crashed worker stops being a
# delivery target (invariant I4 in the design).
HEARTBEAT_TTL = timedelta(seconds=90)


@dataclass(frozen=True, slots=True)
class RoomSubscriber:
    room_id: str
    user_id: str
    service_url: str
    heartbeat_at: str


def _now() -> datetime:
    return datetime.now(timezone.utc)


class RoomSubscriptionRegistry:
    """Shared, persistent half: who is watching which room, on which worker."""

    def __init__(self, db_path: str | Path) -> None:
        self._sessionmaker: sessionmaker[Session] = db.get_sessionmaker(db_path)
        self._lock = threading.Lock()

    def register(self, *, room_id: str, user_id: str, service_url: str) -> None:
        """Record (or refresh) that this worker holds a subscriber for the room."""
        now = _now().isoformat()
        with self._lock, self._sessionmaker() as session:
            insert = db.dialect_insert(session)(RoomSubscription).values(
                room_id=room_id,
                user_id=user_id,
                service_url=service_url,
                heartbeat_at=now,
                created_at=now,
            )
            session.execute(
                insert.on_conflict_do_update(
                    index_elements=["room_id", "user_id", "service_url"],
                    set_={"heartbeat_at": now},
                )
            )
            session.commit()

    def heartbeat(self, *, room_id: str, user_id: str, service_url: str) -> None:
        """Refresh the liveness stamp for one subscription row.

        A no-op when the row is already gone: another tab on this worker may
        have deregistered it, or the janitor may have reaped it. Reviving it
        here would resurrect a subscription nobody holds.
        """
        now = _now().isoformat()
        with self._lock, self._sessionmaker() as session:
            session.execute(
                sa.update(RoomSubscription)
                .where(
                    RoomSubscription.room_id == room_id,
                    RoomSubscription.user_id == user_id,
                    RoomSubscription.service_url == service_url,
                )
                .values(heartbeat_at=now)
            )
            session.commit()

    def unregister(self, *, room_id: str, user_id: str, service_url: str) -> None:
        with self._lock, self._sessionmaker() as session:
            session.execute(
                sa.delete(RoomSubscription).where(
                    RoomSubscription.room_id == room_id,
                    RoomSubscription.user_id == user_id,
                    RoomSubscription.service_url == service_url,
                )
            )
            session.commit()

    def list_active(self, room_id: str) -> list[RoomSubscriber]:
        """Every live subscriber of the room, across all workers.

        Expired rows are filtered out rather than trusted: a crashed worker
        cannot clean up after itself, and delivering to a dead address would
        just burn a connection timeout on every event.
        """
        cutoff = (_now() - HEARTBEAT_TTL).isoformat()
        with self._lock, self._sessionmaker() as session:
            rows = (
                session.query(RoomSubscription)
                .filter(
                    RoomSubscription.room_id == room_id,
                    RoomSubscription.heartbeat_at >= cutoff,
                )
                .all()
            )
            return [
                RoomSubscriber(
                    room_id=str(row.room_id),
                    user_id=str(row.user_id),
                    service_url=str(row.service_url),
                    heartbeat_at=str(row.heartbeat_at),
                )
                for row in rows
            ]

    def service_urls_for_room(self, room_id: str) -> set[str]:
        return {row.service_url for row in self.list_active(room_id)}

    def purge_expired(self) -> int:
        """Delete rows whose worker stopped heartbeating. Returns rows removed."""
        cutoff = (_now() - HEARTBEAT_TTL).isoformat()
        with self._lock, self._sessionmaker() as session:
            result = session.execute(
                sa.delete(RoomSubscription).where(RoomSubscription.heartbeat_at < cutoff)
            )
            session.commit()
            return db.rowcount(result)

    def purge_service(self, service_url: str) -> int:
        """Drop every row pointing at one worker.

        Used when a worker is known to be gone. Returns rows removed.
        """
        with self._lock, self._sessionmaker() as session:
            result = session.execute(
                sa.delete(RoomSubscription).where(
                    RoomSubscription.service_url == service_url
                )
            )
            session.commit()
            return db.rowcount(result)


class LocalRoomSubscriptions:
    """In-process half: this worker's own subscriptions.

    Keeps the per-``sid`` room membership (Socket.IO forgets it before our
    ``disconnect`` handler runs) and the per-``(room, user)`` reference count
    (a user may hold several tabs on this worker).
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # sid -> rooms it joined on this worker.
        self._sid_rooms: dict[str, set[str]] = {}
        # (room_id, user_id) -> how many of this worker's sockets hold it.
        self._refcounts: dict[tuple[str, str], int] = {}

    def track(self, *, sid: str, room_id: str, user_id: str) -> bool:
        """Note that ``sid`` subscribed to the room.

        Returns True when this is the first subscriber for ``(room, user)`` on
        this worker — the caller should then register in the shared table and
        start heartbeating. A repeat subscribe from the same sid is idempotent.
        """
        key = (room_id, user_id)
        with self._lock:
            rooms = self._sid_rooms.setdefault(sid, set())
            if room_id in rooms:
                return False
            rooms.add(room_id)
            count = self._refcounts.get(key, 0)
            self._refcounts[key] = count + 1
            return count == 0

    def release(
        self, *, sid: str, room_id: str, user_id: str
    ) -> bool:
        """Note that ``sid`` left the room.

        Returns True when that was the last subscriber for ``(room, user)`` on
        this worker — the caller should then deregister from the shared table.
        """
        key = (room_id, user_id)
        with self._lock:
            rooms = self._sid_rooms.get(sid)
            if rooms is not None:
                rooms.discard(room_id)
                if not rooms:
                    self._sid_rooms.pop(sid, None)
            count = self._refcounts.get(key, 0)
            if count <= 1:
                self._refcounts.pop(key, None)
                return True
            self._refcounts[key] = count - 1
            return False

    def rooms_for_sid(self, sid: str, user_id: str) -> list[str]:
        """Rooms to deregister when ``sid`` goes away.

        Only returns rooms where this sid was the last holder on this worker;
        rooms another tab is still watching must stay registered.
        """
        with self._lock:
            rooms = sorted(self._sid_rooms.get(sid, ()))
        return [
            room_id
            for room_id in rooms
            if self._refcounts.get((room_id, user_id), 0) <= 1
        ]

    def release_sid(self, *, sid: str, user_id: str) -> list[str]:
        """Forget ``sid`` entirely; return the rooms that should be deregistered."""
        rooms = self.rooms_for_sid(sid, user_id)
        for room_id in rooms:
            self.release(sid=sid, room_id=room_id, user_id=user_id)
        with self._lock:
            self._sid_rooms.pop(sid, None)
        return rooms

    def forget_sid(self, sid: str) -> None:
        """Drop the sid's bookkeeping without touching reference counts.

        Used when the shared row is already gone (for example the janitor
        reaped it) so there is nothing left to deregister.
        """
        with self._lock:
            self._sid_rooms.pop(sid, None)

    def subscribed_rooms(self, sid: str) -> set[str]:
        with self._lock:
            return set(self._sid_rooms.get(sid, ()))

    def tracked_keys(self) -> Iterable[tuple[str, str]]:
        with self._lock:
            return tuple(self._refcounts.keys())
