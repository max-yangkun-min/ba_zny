"""Runner log subscription mechanism. Not registered by production Socket.IO.

The caller authorizes the session first and supplies the Go log reader/projector.
Neither importing this module nor constructing a subscription starts a worker.
"""

import asyncio
import json
from collections.abc import Awaitable, Callable
from typing import Any, Protocol

from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

Wire = dict[str, Any]
ReadLog = Callable[[str, int], Awaitable[list[Wire]]]
Project = Callable[[Wire], Awaitable[list[Wire]]]
Emit = Callable[[Wire], Awaitable[None]]


class EventStream(Protocol):
    async def position(self, session_id: str) -> str: ...

    async def read(self, session_id: str, position: str) -> list[tuple[str, Wire]]: ...


def _event_key(session_id: str) -> str:
    # Must match the Go runner's eventKey: the braces are a Redis Cluster hash tag.
    return f"sess:{{{session_id}}}:evt"


class RedisEventStream:
    """Capture an explicit stream ID; never use '$' after the log read."""

    def __init__(self, redis: Any) -> None:
        self.redis = redis

    async def position(self, session_id: str) -> str:
        rows = await self.redis.xrevrange(_event_key(session_id), count=1)
        return _text(rows[0][0]) if rows else "0-0"

    async def read(self, session_id: str, position: str) -> list[tuple[str, Wire]]:
        streams = await self.redis.xread(
            {_event_key(session_id): position}, count=200
        )
        # A cached tool result may be large. Decode the batch outside the
        # Python event-loop thread; the log/projector also remains in Go.
        return await asyncio.to_thread(_decode_streams, streams)


def _decode_streams(streams: Any) -> list[tuple[str, Wire]]:
    return [
        (_text(event_id), json.loads(fields.get(b"payload", fields.get("payload"))))
        for _, rows in streams
        for event_id, fields in rows
    ]


def _text(value: str | bytes) -> str:
    return value.decode() if isinstance(value, bytes) else value


class LogSubscription:
    """One authorized socket/session subscription, explicitly polled by its owner.

    read_log returns complete records after the cursor, including truncate at its
    new high watermark. It must do IO off the Python event loop (Go query or
    worker thread). Durable records already contain Go-projected events; project
    converts only temporary runner events. One record
    is sent as one envelope so multiple UI events share a single durable cursor.
    Redis records only wake catch-up: durable facts always come from the log.
    """

    def __init__(
        self,
        session_id: str,
        stream: EventStream,
        read_log: ReadLog,
        project: Project,
        emit: Emit,
        *,
        after_log_seq: int = 0,
    ) -> None:
        if after_log_seq < 0:
            raise ValueError("after_log_seq must be nonnegative")
        self.session_id = session_id
        self.stream = stream
        self.read_log = read_log
        self.project = project
        self.emit = emit
        self.log_seq = after_log_seq
        self.position: str | None = None
        self.delta_seq: dict[int, int] = {}
        self.closed_before = 0

    async def poll(self) -> bool:
        """Return False on Redis outage; caller owns retry scheduling and lifetime."""
        try:
            if self.position is None:
                # Register the real-time boundary before reading the log. On
                # recovery this also covers a run that ended without publishing.
                position = await self.stream.position(self.session_id)
                await self.emit({"type": "log:retract", "payload": {}})
                self.position = position
                self.delta_seq.clear()
            await self._catch_up()
            rows = await self.stream.read(self.session_id, self.position)
            # Read again after XREAD: appends during the first log read must be
            # delivered before temporary deltas from the corresponding step.
            await self._catch_up()
            for position, event in rows:
                if event.get("session_id") != self.session_id:
                    raise ValueError("event belongs to another session")
                if not event.get("log_seq"):
                    step, delta = event.get("step_log_seq"), event.get("delta_seq")
                    if event.get("kind") == "llm_reset" and isinstance(step, int):
                        self.delta_seq.pop(step, None)
                    if isinstance(step, int) and step <= self.closed_before:
                        self.position = position
                        continue
                    if isinstance(step, int) and isinstance(delta, int):
                        if step <= 0 or delta <= self.delta_seq.get(step, 0):
                            self.position = position
                            continue
                    events = await self.project(event)
                    if isinstance(step, int) and isinstance(delta, int):
                        await self.emit(
                            {
                                "type": "log:delta",
                                "step_log_seq": step,
                                "delta_seq": delta,
                                "payload": {"events": events},
                            }
                        )
                    else:
                        for wire in events:
                            await self.emit(
                                {
                                    **wire,
                                    **{
                                        key: event[key]
                                        for key in ("step_log_seq", "delta_seq")
                                        if key in event
                                    },
                                }
                            )
                    if isinstance(step, int) and isinstance(delta, int):
                        self.delta_seq[step] = delta
                self.position = position
            return True
        except (RedisConnectionError, RedisTimeoutError):
            self.position = None
            return False

    async def _catch_up(self) -> None:
        for record in await self.read_log(self.session_id, self.log_seq):
            seq = record.get("log_seq")
            if isinstance(seq, bool) or not isinstance(seq, int) or seq <= self.log_seq:
                raise ValueError("log reader must return increasing positive log_seq")
            events = (
                record["events"] if "events" in record else await self.project(record)
            )
            await self.emit(
                {
                    "type": "log:record",
                    "log_seq": seq,
                    "payload": {
                        "events": events,
                        "kind": record.get("kind"),
                        **(
                            {"epoch": record["epoch"]}
                            if record.get("kind") == "truncate"
                            else {}
                        ),
                    },
                }
            )
            # Advance only after a successful socket delivery. Never use run_id
            # or the UI projection's sequence as the continuation cursor.
            self.log_seq = seq
            if record.get("kind") in {"step_end", "run_end", "truncate"}:
                self.closed_before = seq
            self.delta_seq = {
                step: delta
                for step, delta in self.delta_seq.items()
                if step > self.closed_before
            }
