"""Internal Socket.IO streaming support."""

from __future__ import annotations

import asyncio
import logging
import os
import time
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from typing import Any

import socketio  # type: ignore[import-untyped]

from .errors import BladeChatError
from .events import ChatEnd, Event, RawEvent, SystemError
from ._log_cursor import LogCursor
from .payloads import ChatSendPayload

logger = logging.getLogger(__name__)
_SOCKET_TRACE_ENABLED = os.environ.get("BLADE_AGENT_SOCKET_TRACE", "1") not in {"0", "false", "False"}
_SDK_NAME = "blade-agent-python"
_SDK_VERSION = "0.1.0"
_ACK_TIMEOUT_SECONDS = 35.0
_STOP_ACK_STATUSES = {"stopping", "stopped", "idle", "done", "interrupted"}


def _socket_trace(message: str, *args: object) -> None:
    if _SOCKET_TRACE_ENABLED:
        logger.info(message, *args)

_EVENT_FACTORIES: dict[str, Callable[[dict[str, Any]], Event]] = {
    "chat:end": ChatEnd.from_payload,
}


@dataclass(frozen=True)
class _ErrorItem:
    event: SystemError


@dataclass(frozen=True)
class _ClosedSentinel:
    """外部 close 时投递的终止信号，唤醒阻塞中的 _iterate()。"""


class _SubscriptionClosed(Exception):
    """Wake startup without manufacturing a successful server ACK."""


_CLOSED = _ClosedSentinel()
_QueueItem = Event | _ErrorItem | _ClosedSentinel


class SocketClient:
    """共享一个 AsyncClient + 全局事件 dispatcher，按 session_id 路由到订阅。

    socketio.AsyncClient.on() 的语义是单 handler 覆盖注册；如果让每个
    EventSubscription 各自注册，多个并发流会互相覆盖、cleanup 时还会误删
    别人的 handler。这里改用 "注册一次共享 dispatcher，dispatcher 按
    session_id 路由" 的模式，让并发 chat/subscribe 在同一个客户端上能各
    自独立工作。
    """

    def __init__(
        self,
        base_url: str,
        *,
        token: str,
        reconnect_grace_seconds: float | None = None,
    ) -> None:
        self._base_url = base_url
        self._token = token
        self._connect_wait_timeout = float(
            os.environ.get("BLADE_AGENT_SOCKET_WAIT_TIMEOUT_SECS", "10")
        )
        self._sio: Any | None = None
        # session_id -> 该 session 上活跃的订阅集合
        self._subs: dict[str, set[EventSubscription]] = {}
        self._connect_lock = asyncio.Lock()
        self._handlers_registered = False
        self._reconnect_grace_seconds = (
            float(reconnect_grace_seconds)
            if reconnect_grace_seconds is not None
            else float(os.environ.get("BLADE_AGENT_SOCKET_RECONNECT_GRACE_SECS", "30"))
        )
        self._disconnect_task: asyncio.Task[None] | None = None
        self._pending_stops: set[asyncio.Task[None]] = set()
        self._pending_chat_acks: set[EventSubscription] = set()
        self._close_task: asyncio.Task[None] | None = None

    async def connect(self) -> Any:
        async with self._connect_lock:
            if self._close_task is not None and not self._close_task.done():
                raise BladeChatError("socket client is closing")
            started = time.monotonic()
            if self._sio is None:
                self._sio = socketio.AsyncClient()
            if not self._handlers_registered:
                self._register_dispatcher(self._sio)
                self._handlers_registered = True
            if not self._sio.connected:
                await self._sio.connect(
                    self._base_url,
                    auth={
                        "token": self._token,
                        "sdk": _SDK_NAME,
                        "sdk_version": _SDK_VERSION,
                    },
                    wait=True,
                    wait_timeout=self._connect_wait_timeout,
                )
                _socket_trace(
                    "socket client connect base_url=%s connect_ms=%.3f timeout_secs=%s",
                    self._base_url,
                    (time.monotonic() - started) * 1000.0,
                    self._connect_wait_timeout,
                )
        return self._sio

    async def close(self) -> None:
        if self._close_task is None or self._close_task.done():
            self._close_task = asyncio.create_task(self._close_transport())
        # A cancelled caller must not tear down the transport while cleanup is
        # still waiting for its bounded, real server acknowledgment.
        await asyncio.shield(self._close_task)

    async def _close_transport(self) -> None:
        try:
            async with asyncio.timeout(_ACK_TIMEOUT_SECONDS):
                # Start all closes together: one slow ACK must not prevent a
                # different accepted run from receiving its targeted stop.
                await asyncio.gather(*(stream.close(send_stop=True)
                                       for subs in list(self._subs.values()) for stream in list(subs)))
                while self._pending_stops:
                    await asyncio.gather(*self._pending_stops)
        except TimeoutError:
            logger.warning("socket close deadline expired; pending run stops are unconfirmed")
        finally:
            pending = list(self._pending_stops)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            self._pending_chat_acks.clear()
            if self._disconnect_task is not None:
                self._disconnect_task.cancel()
                self._disconnect_task = None
            if self._sio is not None and self._sio.connected:
                await self._sio.disconnect()

    def subscribe(self, session_id: str) -> EventSubscription:
        return EventSubscription(self, session_id, send_payload=None)

    def chat(self, session_id: str, send_payload: ChatSendPayload) -> AsyncIterator[Event]:
        return EventSubscription(self, session_id, send_payload=send_payload)

    async def stop(self, session_id: str, *, chat_run_id: str | None = None) -> dict[str, Any]:
        sio = await self.connect()
        payload = {"session_id": session_id}
        if chat_run_id is not None:
            payload["chat_run_id"] = chat_run_id
        response = await sio.call("chat:stop", payload, timeout=35)
        return response if isinstance(response, dict) else {}

    def _track(self, stream: EventSubscription) -> None:
        self._subs.setdefault(stream.session_id, set()).add(stream)

    def _untrack(self, stream: EventSubscription) -> None:
        bucket = self._subs.get(stream.session_id)
        if bucket is None:
            return
        bucket.discard(stream)
        if not bucket:
            self._subs.pop(stream.session_id, None)

    def _register_dispatcher(self, sio: Any) -> None:
        for event_name, factory in _EVENT_FACTORIES.items():
            sio.on(event_name, self._make_dispatcher(event_name, factory))
        sio.on("turn:events", self._dispatch_raw_events)
        sio.on("system:error", self._dispatch_error)
        sio.on("chat:error", self._dispatch_error)
        # 传输层断开（server 重启、网络中断等）必须唤醒所有挂在 queue.get() 上的
        # 迭代器，否则 async for 会永久阻塞——server 不会再发任何 chat:end，
        # routing 表里的订阅也不会自然消化。
        sio.on("disconnect", self._dispatch_disconnect)
        sio.on("connect_error", self._dispatch_disconnect)
        sio.on("connect", self._dispatch_connect)

    def _dispatch_disconnect(self, *_args: Any) -> None:
        if not self._subs or self._disconnect_task is not None:
            return
        self._disconnect_task = asyncio.create_task(self._fail_after_reconnect_grace())

    def _dispatch_connect(self, *_args: Any) -> None:
        if self._subs:
            asyncio.create_task(self._restore_subscriptions())

    async def _restore_subscriptions(self) -> None:
        if self._sio is None or not self._sio.connected:
            return
        try:
            for subs in list(self._subs.values()):
                streams = [stream for stream in subs if not stream._closed]
                if not streams:
                    continue
                # The server has one subscription per socket/session. Resume
                # from the oldest local cursor; every stream deduplicates its
                # own overlap, so a newer observer cannot skip a peer's gap.
                stream = min(streams, key=lambda item: item._cursor.sequence)
                payload = stream._subscribe_payload(resume=True)
                payload["after_sequence"] = min(item._last_stream_sequence for item in streams)
                await stream._emit_ack("session:subscribe", payload)
        except Exception:
            logger.warning("socket reconnect subscription restore failed", exc_info=True)
            return
        if self._disconnect_task is not None:
            self._disconnect_task.cancel()
            self._disconnect_task = None

    async def _fail_after_reconnect_grace(self) -> None:
        try:
            await asyncio.sleep(self._reconnect_grace_seconds)
            for subs in list(self._subs.values()):
                for stream in list(subs):
                    stream._enqueue_disconnect()
        except asyncio.CancelledError:
            return
        finally:
            self._disconnect_task = None

    def _make_dispatcher(
        self, event_name: str, factory: Callable[[dict[str, Any]], Event]
    ) -> Callable[[Any], None]:
        def dispatch(data: Any) -> None:
            if not isinstance(data, dict):
                return
            session_id = data.get("session_id")
            if not isinstance(session_id, str):
                return
            bucket = self._subs.get(session_id)
            if not bucket:
                return
            event = factory(data)
            for stream in bucket:
                stream._enqueue(event)

        return dispatch

    def _dispatch_raw_events(self, data: Any) -> None:
        if not isinstance(data, dict):
            return
        session_id = data.get("session_id")
        raw_events = data.get("events")
        if not isinstance(session_id, str) or not isinstance(raw_events, list):
            return
        bucket = self._subs.get(session_id)
        if not bucket:
            return
        for stream in list(bucket):
            stream._enqueue_wire(raw_events)

    def _dispatch_error(self, data: Any) -> None:
        if not isinstance(data, dict):
            return
        event = SystemError.from_payload(data)
        session_id = data.get("session_id")
        if isinstance(session_id, str):
            bucket = self._subs.get(session_id, set())
            for stream in bucket:
                stream._enqueue_error(event)
            return
        # Observer-only subscriptions can still receive a session-less error.
        # Chat sends use their ACK for validation failures and a run ID for
        # asynchronous failures; an unscoped error cannot terminate that run.
        active = [s for subs in self._subs.values() for s in subs if not s._closed]
        if len(active) == 1:
            active[0]._enqueue_error(event)
            return
        logger.warning("dropping ambiguous session-less system:error: %s", event.message)


class EventSubscription:
    def __init__(
        self,
        socket_client: SocketClient,
        session_id: str,
        *,
        send_payload: ChatSendPayload | None,
    ) -> None:
        self._client = socket_client
        self.session_id = session_id
        self._send_payload = send_payload
        self._queue: asyncio.Queue[_QueueItem] = asyncio.Queue()
        self._closed = False
        self._started = False
        self._finished = False
        self._iterator: AsyncIterator[Event] | None = None
        # Only a rejected chat:send ACK means no run was accepted. Runtime
        # errors remain scoped to the accepted run and can be stopped safely.
        self._rejected = False
        self._sio: Any | None = None
        self._last_stream_sequence = 0
        self._cursor = LogCursor()
        self._chat_run_id: str | None = None
        self._send_ack_pending = send_payload is not None
        self._pending_lifecycle: list[Event | _ErrorItem] = []
        self._stop_requested = False
        self._stop_task: asyncio.Task[None] | None = None
        self._close_task: asyncio.Task[None] | None = None
        self._close_deadline = 0.0
        self._ack_waiter: asyncio.Future[dict[str, Any]] | None = None
        self._send_ack_received = asyncio.Event()
        self._send_ack_deadline = 0.0

    def _subscribe_payload(self, *, resume: bool = False) -> dict[str, Any]:
        payload = {
            "session_id": self.session_id,
            "event_format": "raw",
            "after_sequence": self._last_stream_sequence,
        }
        if resume:
            payload["resume"] = True
        if self._cursor.sequence:
            payload["after_log_seq"] = self._cursor.sequence
        return payload

    async def __aenter__(self) -> EventSubscription:
        await self._start()
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.close(send_stop=False)

    def __aiter__(self) -> EventSubscription:
        return self

    async def __anext__(self) -> Event:
        if self._iterator is None:
            self._iterator = self._iterate()
        return await self._iterator.__anext__()

    async def close(self, *, send_stop: bool = True) -> None:
        if self._close_task is not None:
            await asyncio.shield(self._close_task)
            return
        self._stop_requested = send_stop and self._send_payload is not None and not self._finished and not self._rejected
        self._closed = True
        if self._ack_waiter is not None and not self._ack_waiter.done():
            self._ack_waiter.set_exception(_SubscriptionClosed())
        # Closed streams reject events but retain subscription ownership until
        # their stop ACK settles. Early unsubscribe destroys the owner proxy.
        # 推入终止哨兵，让正在 await queue.get() 的 _iterate() 能退出。
        # 已经停止迭代的场景（自然结束或异常退出）这条 sentinel 没有消费者，
        # 一直留在队列里也无害。
        self._queue.put_nowait(_CLOSED)
        self._close_deadline = asyncio.get_running_loop().time() + _ACK_TIMEOUT_SECONDS
        self._close_task = asyncio.create_task(self._close_subscription())
        self._client._pending_stops.add(self._close_task)
        self._close_task.add_done_callback(self._client._pending_stops.discard)
        await asyncio.shield(self._close_task)

    async def _close_subscription(self) -> None:
        deadline = self._close_deadline
        try:
            if self._stop_requested:
                if self._sio is not None and not self._sio.connected:
                    logger.warning("transport disconnected for session %s; targeted stop is unconfirmed", self.session_id)
                    return
                # One cleanup budget covers a pending send ACK and then the
                # targeted stop ACK; a late send does not earn a second budget.
                async with asyncio.timeout_at(deadline):
                    await self._wait_send_ack_before_disconnect(deadline=deadline)
        except (TimeoutError, asyncio.CancelledError):
            logger.warning("cleanup deadline expired for session %s; %s", self.session_id,
                           "run acceptance and targeted stop are unconfirmed" if self._chat_run_id is None else "targeted stop is unconfirmed")
        finally:
            # A stop task owns its lease independently, including a genuinely
            # late ticket observed at this cleanup's deadline boundary.
            if self._stop_task is None or self._stop_task.done():
                await self._release_subscription()

    async def _release_subscription(self) -> None:
        if self not in self._client._subs.get(self.session_id, set()):
            return
        self._client._untrack(self)
        if self._sio is not None:
            # Stop delivery is already settled or explicitly unconfirmed.
            # Final unsubscribe must not replace the caller's original error.
            try:
                if self.session_id not in self._client._subs:
                    await self._sio.emit("session:unsubscribe", {"session_id": self.session_id})
            except Exception as exc:
                logger.debug("ignore emit failure during close for session %s: %s", self.session_id, exc)

    async def _iterate(self) -> AsyncIterator[Event]:
        try:
            await self._start()
            while True:
                item = await self._queue.get()
                if isinstance(item, _ClosedSentinel):
                    return
                if isinstance(item, _ErrorItem):
                    yield item.event
                    raise BladeChatError(item.event.message)
                if isinstance(item, ChatEnd):
                    self._finished = True
                yield item
                if isinstance(item, ChatEnd):
                    return
        finally:
            await self.close(send_stop=True)

    async def _start(self) -> None:
        if self._started:
            return
        self._started = True
        started = time.monotonic()
        self._sio = await self._client.connect()
        # 注意：先 track 再发 subscribe，避免在 subscribe 与 track 之间漏掉事件。
        # 若 emit 抛异常（连接中途断开等），必须回滚 track，否则 SocketClient._subs
        # 会留下 orphan 订阅，污染后续路由和"活跃流数"统计。
        self._client._track(self)
        try:
            subscribe_started = time.monotonic()
            await self._emit_ack(
                "session:subscribe",
                self._subscribe_payload(),
            )
            _socket_trace(
                "socket client subscribe session=%s subscribe_ms=%.3f",
                self.session_id,
                (time.monotonic() - subscribe_started) * 1000.0,
            )
            if self._closed:
                return
            if self._send_payload is not None:
                send_started = time.monotonic()
                await self._emit_ack("chat:send", dict(self._send_payload))
                _socket_trace(
                    "socket client chat_send session=%s emit_ms=%.3f total_start_ms=%.3f",
                    self.session_id,
                    (time.monotonic() - send_started) * 1000.0,
                    (time.monotonic() - started) * 1000.0,
                )
        except _SubscriptionClosed:
            return
        except BaseException:
            await self.close(send_stop=True)
            raise

    async def _emit_ack(self, name: str, payload: dict[str, Any]) -> dict[str, Any]:
        assert self._sio is not None
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._ack_waiter = future
        acknowledged = False
        if name == "chat:send":
            self._send_ack_deadline = asyncio.get_running_loop().time() + _ACK_TIMEOUT_SECONDS
            self._client._pending_chat_acks.add(self)

        def received(response: Any = None) -> None:
            nonlocal acknowledged
            if acknowledged:
                return
            acknowledged = True
            result = response if isinstance(response, dict) else {}
            if name == "chat:send":
                self._send_ack_received.set()
                self._client._pending_chat_acks.discard(self)
                run_id = result.get("chat_run_id")
                self._send_ack_pending = False
                pending, self._pending_lifecycle = self._pending_lifecycle, []
                if result.get("status") == "error" or result.get("ok") is False:
                    self._rejected = True
                elif isinstance(run_id, str) and run_id:
                    self._chat_run_id = run_id
                    for item in pending:
                        if isinstance(item, _ErrorItem):
                            self._enqueue_error(item.event)
                        else:
                            self._enqueue(item)
                    if self._stop_requested and self._close_task is not None:
                        # Acquire stop ownership in this callback, not in a
                        # deferred continuation that a peer can unsubscribe.
                        remaining = self._close_deadline - asyncio.get_running_loop().time()
                        self._start_stop_task(timeout=remaining if remaining > 0 else _ACK_TIMEOUT_SECONDS)
                else:
                    self._rejected = True
                    # Pre-run validation can emit a scoped error and return no
                    # ACK payload. Preserve yield-then-raise through the queue;
                    # an error from another accepted run cannot reject this one.
                    rejection = next((item for item in pending
                                      if not result and isinstance(item, _ErrorItem)
                                      and item.event.session_id == self.session_id
                                      and not item.event.raw.get("chat_run_id")), None)
                    if rejection is not None:
                        if not self._closed:
                            self._queue.put_nowait(rejection)
                    else:
                        result = {"status": "error", "message": "chat:send acknowledgment missing chat_run_id"}
                        logger.warning("chat:send acknowledgment missing run ID for session %s; targeted stop is unconfirmed", self.session_id)
            if not future.done():
                future.set_result(result)

        # Keep the callback live after cancellation/timeout so an accepted run
        # whose ACK arrives late can still receive exactly one targeted stop.
        try:
            await self._sio.emit(name, payload, callback=received)
            result = await asyncio.wait_for(asyncio.shield(future), timeout=_ACK_TIMEOUT_SECONDS)
        finally:
            if self._ack_waiter is future:
                self._ack_waiter = None
        if result.get("status") == "error" or result.get("ok") is False:
            raise BladeChatError(str(result.get("message") or result.get("error") or f"{name} rejected"))
        return result

    async def _wait_send_ack_before_disconnect(self, *, deadline: float) -> None:
        remaining = max(0.0, min(self._send_ack_deadline, deadline) - asyncio.get_running_loop().time())
        try:
            if not self._send_ack_received.is_set():
                await asyncio.wait_for(self._send_ack_received.wait(), timeout=remaining)
        except TimeoutError:
            if self._chat_run_id is None:
                logger.warning(
                    "chat:send acknowledgment unavailable for session %s; "
                    "run acceptance and targeted stop are unconfirmed",
                    self.session_id,
                )
                return
        await self._stop_owned_run(timeout=max(0.0, deadline - asyncio.get_running_loop().time()))

    def _start_stop_task(self, *, timeout: float | None = None) -> asyncio.Task[None] | None:
        if not self._stop_requested or self._rejected or self._chat_run_id is None or self._sio is None:
            return None
        if self._stop_task is None:
            # Every attempt owns its lease before yielding, independently of
            # whether local close is waiting, expiring, or already complete.
            self._client._track(self)
            self._stop_task = asyncio.create_task(self._send_targeted_stop(_ACK_TIMEOUT_SECONDS if timeout is None else timeout))
            self._client._pending_stops.add(self._stop_task)
            self._stop_task.add_done_callback(self._client._pending_stops.discard)
        return self._stop_task

    async def _stop_owned_run(self, *, timeout: float) -> None:
        task = self._start_stop_task(timeout=timeout)
        if task is not None:
            await asyncio.shield(task)

    async def _send_targeted_stop(self, timeout: float) -> None:
        assert self._sio is not None and self._chat_run_id is not None
        response: asyncio.Future[Any] = asyncio.get_running_loop().create_future()

        def received(result: Any = None) -> None:
            if not response.done():
                response.set_result(result)

        try:
            if not self._sio.connected:
                logger.warning("transport closed for session %s run %s; targeted stop is unconfirmed", self.session_id, self._chat_run_id)
                return
            async with asyncio.timeout(timeout):
                await self._sio.emit("chat:stop", {"session_id": self.session_id, "chat_run_id": self._chat_run_id}, callback=received)
                result = await response
            if (not isinstance(result, dict) or result.get("status") not in _STOP_ACK_STATUSES
                    or result.get("ok") is False
                    or ("chat_run_id" in result and result["chat_run_id"] != self._chat_run_id)):
                raise BladeChatError(str(result.get("message") or result) if isinstance(result, dict) else "missing or malformed stop ACK")
            # ACK confirms delivery feedback, never durable run termination.
        except asyncio.CancelledError:
            logger.warning("targeted stop ACK wait ended for session %s run %s; stop is unconfirmed", self.session_id, self._chat_run_id)
            return
        except Exception as exc:
            logger.warning("targeted stop unconfirmed for session %s run %s: %s", self.session_id, self._chat_run_id, str(exc) or type(exc).__name__)
        finally:
            await self._release_subscription()

    def _enqueue_wire(self, events: list[Any]) -> None:
        if self._closed:
            return
        for item in self._cursor.consume(events):
            event = RawEvent.from_wire(self.session_id, item)
            if event is None:
                continue
            payload = {**event.payload, "session_id": self.session_id}
            if event.kind == "chat:end":
                self._enqueue(ChatEnd.from_payload(payload))
            elif event.kind in {"system:error", "chat:error"}:
                self._enqueue_error(SystemError.from_payload(payload))
            else:
                self._enqueue(event)

    def _accept_lifecycle(self, event: Event) -> bool:
        if self._send_payload is None:
            return True
        run_id = (event.payload if isinstance(event, RawEvent) else event.raw).get("chat_run_id")
        if self._send_ack_pending:
            self._pending_lifecycle.append(_ErrorItem(event) if isinstance(event, SystemError) else event)
            return False
        return self._chat_run_id is not None and run_id == self._chat_run_id

    def _enqueue(self, event: Event) -> None:
        if self._closed:
            return
        if (isinstance(event, ChatEnd) or event.kind == "chat:start") and not self._accept_lifecycle(event):
            return
        stream_sequence = event.raw.get("stream_sequence")
        if isinstance(stream_sequence, int):
            if stream_sequence <= self._last_stream_sequence:
                return
            self._last_stream_sequence = stream_sequence
        self._queue.put_nowait(event)

    def _enqueue_error(self, event: SystemError) -> None:
        if self._closed:
            return
        if not self._accept_lifecycle(event):
            return
        self._queue.put_nowait(_ErrorItem(event))

    def _enqueue_disconnect(self) -> None:
        if self._closed:
            return
        if self._ack_waiter is not None and not self._ack_waiter.done():
            self._ack_waiter.set_exception(BladeChatError("socket disconnected"))
        # Transport failure bypasses the run filter and wakes every iterator;
        # close still attempts only the accepted run's targeted stop.
        self._queue.put_nowait(
            _ErrorItem(
                SystemError(
                    message="socket disconnected",
                    session_id=self.session_id,
                    raw={"message": "socket disconnected", "session_id": self.session_id},
                )
            )
        )
