"""Replay playback publishes temporary overlays to the Go-owned stream."""

import asyncio
import json
import logging
import uuid
from typing import Any

Wire = dict[str, Any]

log = logging.getLogger(__name__)


def _event_key(session_id: str) -> str:
    return f"sess:{{{session_id}}}:evt"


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
                    await self.redis.publish("runner:events", self.session_id)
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
