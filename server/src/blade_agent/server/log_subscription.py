"""Runner log subscriptions owned by authorized Socket.IO connections.

The caller authorizes the session first and supplies the Go log reader/projector.
Neither importing this module nor constructing a subscription starts a worker.
"""

import asyncio
import json
import logging
import time
import uuid
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol

from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

Wire = dict[str, Any]
ReadLog = Callable[[str, int], Awaitable[list[Wire]]]
Project = Callable[[Wire], Awaitable[list[Wire]]]
Emit = Callable[[Wire], Awaitable[None]]

log = logging.getLogger(__name__)


class _SubscriptionAccessRevoked(Exception):
    """Stop a subscription without advancing its delivery cursor."""


@dataclass
class _FirstTokenDelivery:
    turn_id: str
    loop_name: str
    produced_at: float
    request_started_at: str | None = None
    first_token_ms: float | None = None
    claimed: bool = False
    duration_ms: float | None = None
    durable: bool = False
    submitted: bool = False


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
        streams = await self.redis.xread({_event_key(session_id): position}, count=200)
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
        self.replay_turns: set[str] = set()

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
                self.replay_turns.clear()
            await self._catch_up()
            rows = await self.stream.read(self.session_id, self.position)
            # Read again before processing stream rows: appends during the
            # first read must precede their temporary deltas. Empty polls need
            # one log query only; the next poll still catches unpublished facts.
            if rows:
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
                    replay_turn = ""
                    if event.get("kind") == "replay:playback":
                        replay_payload = event.get("payload", {}).get("payload", {})
                        replay_turn = str(replay_payload.get("turn_id") or "")
                    events = await self.project(
                        {
                            **event,
                            "start_step": step not in self.delta_seq,
                            "start_turn": bool(
                                replay_turn and replay_turn not in self.replay_turns
                            ),
                        }
                    )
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
                    if replay_turn and events:
                        self.replay_turns.add(replay_turn)
                    if any(wire.get("type") == "replay:end" for wire in events):
                        self.replay_turns.clear()
                    if isinstance(step, int) and isinstance(delta, int):
                        self.delta_seq[step] = delta
                self.position = position
            return True
        except (RedisConnectionError, RedisTimeoutError):
            self.position = None
            # Redis is a wake-up channel, never the durable source. Catch up
            # even while it is down, including terminal records with no publish.
            await self._catch_up()
            return False

    async def _catch_up(self) -> None:
        for record in await self.read_log(self.session_id, self.log_seq):
            seq = record.get("log_seq")
            if isinstance(seq, bool) or not isinstance(seq, int) or seq <= self.log_seq:
                raise ValueError("log reader must return increasing positive log_seq")
            events = record["events"]
            if not isinstance(events, list):
                raise ValueError("log reader must return Go-projected events")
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


class RunnerLogSubscriptions:
    """Own polls and Go reader caches for this HTTP worker's socket sessions.

    Authorization is a prerequisite to subscribe. Both projection scope and
    cursor are private to one subscription; reconnects never reuse a viewer's
    cache for an owner or another socket. Closing observes only, never stops a run.
    """

    def __init__(
        self,
        sio: Any,
        client: Any,
        redis: Any,
        *,
        poll_interval: float = 0.25,
        authorize: Callable[[str, str], Awaitable[str | None]] | None = None,
    ) -> None:
        self.sio, self.client, self.redis = sio, client, redis
        self.poll_interval = poll_interval
        self.authorize = authorize
        self._deliveries: OrderedDict[tuple[str, str], _FirstTokenDelivery] = OrderedDict()
        self._timing_tasks: set[asyncio.Task[None]] = set()
        self._pending_delivery_acks: dict[str, object] = {}
        self.tasks: dict[tuple[str, str], asyncio.Task[None]] = {}
        self.closed = False
        self.generations: dict[tuple[str, str], object] = {}

    async def subscribe(
        self,
        sid: str,
        session_id: str,
        *,
        after_log_seq: int = 0,
        include_context: bool = False,
        mode: str = "full",
        stream_tokens: bool = True,
    ) -> None:
        if self.closed:
            return
        key = (sid, session_id)
        generation = object()
        self.generations[key] = generation
        await self._cancel(key)
        if self.closed or self.generations.get(key) is not generation:
            return
        scope = {
            "subscription_id": uuid.uuid4().hex,
            "session_id": session_id,
            "include_context": include_context,
            "mode": mode,
        }
        delivery: _FirstTokenDelivery | None = None

        async def read_log(_session_id: str, after: int) -> list[Wire]:
            result = await self.client.request(
                "log-read", {**scope, "after_log_seq": after}
            )
            for record in result["records"]:
                for wire in record.get("events", []):
                    if wire.get("type") == "turn:snapshot":
                        turn = wire.get("payload", {}).get("turn", {})
                        timing = self._deliveries.get((session_id, turn.get("turn_id")))
                        if timing is not None:
                            if (timing.request_started_at and turn.get("started_at") != timing.request_started_at) or (timing.first_token_ms is not None and turn.get("first_token_ms") != timing.first_token_ms):
                                # Durable catch-up can overtake a Redis reset.
                                # The saved answer must belong to this attempt.
                                self._deliveries.pop((session_id, timing.turn_id), None)
                                continue
                            timing.durable = True
                            self._persist_delivery(session_id, timing)
            return result["records"]

        async def project(event: Wire) -> list[Wire]:
            nonlocal delivery
            delivery = None
            playback_type = (
                (event.get("payload") or {}).get("type")
                if event.get("kind") == "replay:playback"
                else None
            )
            if mode == "status" and playback_type not in {
                "replay:start",
                "replay:end",
                "replay:state",
            }:
                return []
            if not stream_tokens and (
                event.get("kind") in {"llm_delta", "llm_reset"}
                or playback_type
                in {
                    "llm:content:delta",
                    "llm:thinking:delta",
                    "llm:tool_call:arguments:delta",
                }
            ):
                return []
            result = await self.client.request("log-project", {**scope, "event": event})
            if include_context and mode == "full" and stream_tokens:
                delivery = self._observe_delivery(session_id, event, result["events"])
            return result["events"]

        replaying = True
        poll_access_checked = False

        async def emit(event: Wire) -> None:
            nonlocal poll_access_checked
            if event["type"] == "log:record" and mode == "status":
                # Empty envelopes still carry every durable cursor. Mode changes
                # and reconnects must not replay an already observed run end.
                event = {
                    **event,
                    "payload": {
                        **event["payload"],
                        "events": [
                            wire
                            for wire in event["payload"]["events"]
                            if wire.get("type")
                            in {
                                "chat:start",
                                "chat:end",
                                "session:updated",
                                "system:error",
                            }
                        ],
                    },
                }
            elif (
                mode == "status"
                and event["type"]
                not in {
                    "log:record",
                    "log:retract",
                    "replay:start",
                    "replay:end",
                    "replay:state",
                }
            ) or (
                not stream_tokens and event["type"] in {"log:delta", "llm:stream:reset"}
            ):
                return
            # Authorize once at this poll's first actual output, including a
            # recovery retract. Idle polls never query permissions. All records
            # in this batch share the same request-style authorization boundary.
            if not poll_access_checked and self.authorize is not None:
                try:
                    access = await self.authorize(sid, session_id)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    raise _SubscriptionAccessRevoked() from exc
                if access != ("owner" if include_context else "viewer"):
                    raise _SubscriptionAccessRevoked()
                poll_access_checked = True
            callback = (
                self._delivery_ack(sid, session_id, generation, delivery)
                if event["type"] == "log:delta" and delivery is not None
                else None
            )
            await self.sio.emit(
                "turn:events",
                {"session_id": session_id, "events": [event], "replayed": replaying},
                to=sid,
                **({"callback": callback} if callback is not None else {}),
            )
            if event["type"] == "log:retract":
                # Replay lifecycle is temporary. After Redis recovery a final
                # playback event may be gone, so reconcile from the existing
                # authoritative replay metadata, never invent a root run_end.
                state = await self.client.request(
                    "state", {"session_id": session_id}, timeout=5
                )
                if state.get("source") == "replay":
                    await emit(
                        {
                            "type": "replay:state",
                            "payload": {
                                "status": state.get("status"),
                                "replayed": True,
                                "reconciled": True,
                            },
                        }
                    )

        subscription = LogSubscription(
            session_id,
            RedisEventStream(self.redis),
            read_log,
            project,
            emit,
            after_log_seq=after_log_seq,
        )

        async def run() -> None:
            nonlocal replaying, poll_access_checked
            try:
                while True:
                    poll_access_checked = False
                    try:
                        await subscription.poll()
                        replaying = False
                    except _SubscriptionAccessRevoked:
                        break
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        # A transport or emit failure leaves the cursor unchanged;
                        # retry without tearing down an otherwise live browser.
                        log.warning(
                            "runner log subscription retry: session=%s",
                            session_id,
                            exc_info=True,
                        )
                    await asyncio.sleep(self.poll_interval)
            finally:
                try:
                    await self.client.request("log-close", scope, timeout=5)
                except Exception:
                    # Go also expires caches after a worker crash/failed close.
                    log.debug("runner log cache close failed", exc_info=True)
                finally:
                    if self.tasks.get(key) is asyncio.current_task():
                        self.tasks.pop(key, None)
                        self.generations.pop(key, None)

        self.tasks[sid, session_id] = asyncio.create_task(
            run(), name=f"runner-log:{session_id}"
        )

    async def _cancel(self, key: tuple[str, str]) -> None:
        task = self.tasks.pop(key, None)
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def unsubscribe(self, sid: str, session_id: str) -> None:
        self.generations.pop((sid, session_id), None)
        await self._cancel((sid, session_id))
        if not any(key[1] == session_id for key in self.generations):
            for key in tuple(self._deliveries):
                if key[0] == session_id:
                    self._deliveries.pop(key, None)

    async def disconnect(self, sid: str) -> None:
        await asyncio.gather(
            *(
                self.unsubscribe(*key)
                for key in tuple(self.generations)
                if key[0] == sid
            )
        )
        self._pending_delivery_acks.pop(sid, None)

    async def close(self) -> None:
        self.closed = True
        await asyncio.gather(
            *(self.unsubscribe(*key) for key in tuple(self.generations))
        )
        tasks = tuple(self._timing_tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._timing_tasks.clear()
        self._pending_delivery_acks.clear()

    def _observe_delivery(
        self, session_id: str, event: Wire, wires: list[Wire]
    ) -> _FirstTokenDelivery | None:
        """Track only real first-output frames; no replay/history timing guess."""
        if event.get("kind") not in {"llm_delta", "llm_reset"} or not wires:
            return None
        if event.get("kind") == "llm_delta" and event.get("delta_seq") != 1:
            return None
        try:
            produced = datetime.fromisoformat(event["produced_at"])
            if produced.tzinfo is None:
                return None
            origin = produced.timestamp()
        except (KeyError, TypeError, ValueError, OverflowError):
            return None
        payload = wires[-1].get("payload", {})
        turn_id = payload.get("turn_id")
        if not isinstance(turn_id, str) or not turn_id:
            return None
        key = (session_id, turn_id)
        timing = self._deliveries.get(key)
        if timing is not None and origin < timing.produced_at:
            return None
        if timing is None or origin > timing.produced_at:
            timing = _FirstTokenDelivery(
                turn_id, str(payload.get("loop_name") or "root"), origin,
                request_started_at=payload.get("started_at"),
                first_token_ms=payload.get("first_token_ms"),
            )
            self._deliveries[key] = timing
            self._deliveries.move_to_end(key)
            # Telemetry is best effort; abandoned ACKs cannot grow this cache.
            while len(self._deliveries) > 512:
                self._deliveries.popitem(last=False)
        # A reset replaces the candidate and invalidates outstanding old ACKs.
        return timing if event.get("kind") == "llm_delta" else None

    def _start_timing_task(self, operation: Callable[[], Awaitable[None]]) -> None:
        if self.closed or len(self._timing_tasks) >= 128:
            return

        async def run() -> None:
            try:
                async with asyncio.timeout(5):
                    await operation()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.debug("runner delivery timing unavailable", exc_info=True)

        task = asyncio.create_task(run(), name="runner-delivery-timing")
        self._timing_tasks.add(task)
        task.add_done_callback(self._timing_tasks.discard)

    def _delivery_ack(
        self, sid: str, session_id: str, generation: object,
        timing: _FirstTokenDelivery,
    ) -> Callable[..., None] | None:
        # Socket.IO keeps callbacks until ACK/disconnect. An unresponsive
        # client gets at most one outstanding telemetry callback, not one/turn.
        if sid in self._pending_delivery_acks or timing.claimed:
            return None
        pending = object()
        self._pending_delivery_acks[sid] = pending
        acknowledged = False

        def received(*args: Any) -> None:
            nonlocal acknowledged
            if self._pending_delivery_acks.get(sid) is pending:
                self._pending_delivery_acks.pop(sid, None)
            if args and isinstance(args[0], dict) and args[0].get("delivered") is False:
                return
            key = (session_id, timing.turn_id)
            if acknowledged or timing.claimed or self.closed or self.generations.get((sid, session_id)) is not generation or self._deliveries.get(key) is not timing:
                return
            acknowledged = True
            # ProducedAt and this ACK are wall clocks in different processes.
            # Negative values reveal clock skew; never clamp or invent a value.
            duration = (time.time() - timing.produced_at) * 1000
            if duration < 0:
                return
            timing.claimed = True

            async def accept() -> None:
                if self.authorize is not None and await self.authorize(sid, session_id) != "owner":
                    return
                if self.generations.get((sid, session_id)) is not generation or self._deliveries.get(key) is not timing or timing.duration_ms is not None:
                    return
                timing.duration_ms = duration
                self._persist_delivery(session_id, timing)

            self._start_timing_task(accept)

        return received

    def _persist_delivery(self, session_id: str, timing: _FirstTokenDelivery) -> None:
        if not timing.durable or timing.duration_ms is None or timing.submitted:
            return
        timing.submitted = True

        async def persist() -> None:
            if self._deliveries.get((session_id, timing.turn_id)) is not timing:
                return
            await self.client.request("history/write", {
                "session_id": session_id,
                # R2 serializes duplicate owner ACKs across HTTP workers and
                # retains the first persisted value under this stable command.
                "command_id": f"turn_timing:{timing.turn_id}",
                "kind": "AppendRecord",
                "write": {
                    "target_id": timing.turn_id,
                    "record": {
                        "kind": "turn_timing", "loop_name": timing.loop_name,
                        "data": {"turn_id": timing.turn_id, "first_token_delivery_ms": timing.duration_ms},
                    },
                },
            }, timeout=5)

        self._start_timing_task(persist)


class ReplayPlaybackObserver:
    """Best-effort replay overlays, never a durable writer or business run.

    One FIFO keeps paced tokens and playback lifecycle ordered across workers.
    The caller closes it inside the real replay operation's lock ownership.
    """

    _LIFECYCLE = {
        "chat:start": "replay:start",
        "chat:end": "replay:end",
        "session:updated": "replay:state",
    }
    _OVERLAYS = {
        "loop:turn",
        "llm:content:delta",
        "llm:thinking:delta",
        "llm:tool_call:created",
        "llm:tool_call:arguments:delta",
        "llm:response:done",
        "tool:result:done",
        "workspace:changed",
    }

    def __init__(self, redis: Any, client: Any, session_id: str) -> None:
        self.redis, self.client, self.session_id = redis, client, session_id
        self.playback_id = uuid.uuid4().hex
        self._queue: asyncio.Queue[Wire | None] = asyncio.Queue()
        self._worker: asyncio.Task[None] | None = None
        self._closed = False

    def on_event(self, event: Any) -> None:
        if self._closed or event.session_id != self.session_id:
            return
        kind = self._LIFECYCLE.get(event.type)
        if kind is None:
            if event.type not in self._OVERLAYS:
                return  # durable annotations are delivered only by the log
            kind = event.type
        self._queue.put_nowait(
            {
                "type": kind,
                "payload": {
                    **event.payload,
                    "replayed": True,
                    "playback_id": self.playback_id,
                },
            }
        )
        if self._worker is None:
            self._worker = asyncio.create_task(
                self._publish(), name=f"replay-events:{self.session_id}"
            )

    async def _publish(self) -> None:
        try:
            # Read-only and safe while Go owns the replay writer. This is a
            # fence against a later ordinary run, not a fabricated log record.
            state = await self.client.request(
                "state", {"session_id": self.session_id}, timeout=5
            )
            boundary = int(state.get("log_seq") or 0)
            while (wire := await self._queue.get()) is not None:
                record = {
                    "session_id": self.session_id,
                    "kind": "replay:playback",
                    "payload": {**wire, "after_run_log_seq": boundary},
                }
                encoded = await asyncio.to_thread(
                    json.dumps, record, ensure_ascii=False, separators=(",", ":")
                )
                async with asyncio.timeout(5):
                    await self.redis.xadd(
                        _event_key(self.session_id),
                        {"payload": encoded},
                        maxlen=2000,
                        approximate=True,
                    )
        except asyncio.CancelledError:
            raise
        except Exception:
            # Redis is optional for playback overlays just as for runner deltas.
            # History receipts and replay execution must still complete.
            self._closed = True
            log.warning(
                "replay temporary delivery unavailable: session=%s",
                self.session_id,
                exc_info=True,
            )
        finally:
            while not self._queue.empty():
                self._queue.get_nowait()

    async def close(self) -> None:
        self._closed = True
        if self._worker is None:
            return
        self._queue.put_nowait(None)
        try:
            async with asyncio.timeout(5):
                await asyncio.shield(self._worker)
        except TimeoutError:
            self._worker.cancel()
            await asyncio.gather(self._worker, return_exceptions=True)
        except asyncio.CancelledError:
            self._worker.cancel()
            await asyncio.gather(self._worker, return_exceptions=True)
            raise


def make_replay_event_handler(session_id: str) -> ReplayPlaybackObserver:
    from .deps import get_runner_internal_client, get_runner_redis

    return ReplayPlaybackObserver(
        get_runner_redis(), get_runner_internal_client(), session_id
    )
