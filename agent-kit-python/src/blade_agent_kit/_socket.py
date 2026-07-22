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
from .payloads import ChatSendPayload

logger = logging.getLogger(__name__)
_SOCKET_TRACE_ENABLED = os.environ.get("BLADE_AGENT_SOCKET_TRACE", "1") not in {"0", "false", "False"}
_SDK_NAME = "blade-agent-python"
_SDK_VERSION = "0.1.0"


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

    async def connect(self) -> Any:
        async with self._connect_lock:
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
        # 走 send_stop=True：未完成的 chat 流应该通知 server 停止后台任务，
        # 否则 session 会留在 "active chat" 状态，阻塞下次 chat:send。
        for subs in list(self._subs.values()):
            for stream in list(subs):
                await stream.close(send_stop=True)
        if self._disconnect_task is not None:
            self._disconnect_task.cancel()
            self._disconnect_task = None
        if self._sio is not None and self._sio.connected:
            await self._sio.disconnect()

    def subscribe(self, session_id: str) -> EventSubscription:
        return EventSubscription(self, session_id, send_payload=None)

    def chat(self, session_id: str, send_payload: ChatSendPayload) -> AsyncIterator[Event]:
        return EventSubscription(self, session_id, send_payload=send_payload)

    async def stop(self, session_id: str) -> dict[str, Any]:
        sio = await self.connect()
        response = await sio.call("chat:stop", {"session_id": session_id}, timeout=35)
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
                for stream in list(subs):
                    await self._sio.emit(
                        "session:subscribe", stream._subscribe_payload(resume=True)
                    )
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
        events = [
            event
            for item in raw_events
            if isinstance(item, dict)
            if (event := RawEvent.from_wire(session_id, item)) is not None
            # chat:end also has a dedicated typed event that terminates the
            # iterator. Keep the raw copy for browser projection consumers,
            # but do not yield it twice from the Python SDK.
            if event.kind != "chat:end"
        ]
        for stream in bucket:
            for event in events:
                stream._enqueue(event)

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
        # server 端 chat:send / session:subscribe 校验失败的 system:error 不带
        # session_id（如 "Missing session_id or message"、"Access denied"）。
        # 折中策略：只有一个活跃订阅时归属唯一，路由给它避免 async for 永远阻塞；
        # 多个并发订阅时无法分辨归属，广播会让无关流被一起杀掉，只能 logger.warning
        # 记日志，由调用方靠超时感知。
        active = [s for subs in self._subs.values() for s in subs]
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
        # 仅当我们被 server 明确拒绝（收到 system:error）时为 True。close 时
        # 用它判断是否需要发 chat:stop：未被拒绝 = server 可能已起后台任务
        # （含 chat:send 已被接受但 turn:start 还没回的竞态窗口），需要 stop；
        # 被拒绝 = 没有属于我们的后台任务，发 stop 反而会把同 session 上别的
        # 正在跑的 chat 杀掉。
        self._rejected = False
        self._sio: Any | None = None
        self._last_stream_sequence = 0

    def _subscribe_payload(self, *, resume: bool = False) -> dict[str, Any]:
        payload = {
            "session_id": self.session_id,
            "event_format": "raw",
            "after_sequence": self._last_stream_sequence,
        }
        if resume:
            payload["resume"] = True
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
        if self._closed:
            return
        self._closed = True
        # 先从路由表摘出去，dispatcher 不再投递；再唤醒阻塞中的 _iterate()；
        # 最后发 unsubscribe / stop。
        self._client._untrack(self)
        # 推入终止哨兵，让正在 await queue.get() 的 _iterate() 能退出。
        # 已经停止迭代的场景（自然结束或异常退出）这条 sentinel 没有消费者，
        # 一直留在队列里也无害。
        self._queue.put_nowait(_CLOSED)
        if self._sio is not None:
            # 只要不是被 server 明确拒绝的流（_rejected=False），就要发 chat:stop。
            # 这覆盖两类必须 stop 的场景：(a) 已收到 turn:start 的正常运行流；
            # (b) chat:send 已被 server 接受但 turn:start 还没回到客户端时被
            # 取消的竞态窗口——server 后台任务实际上已经在跑。
            # 注意：close 走的是 finally 收尾路径，emit 失败（如传输已断）不应
            # 反向抹掉调用方关心的真实退出原因（BladeChatError("socket disconnected")
            # 或用户 cancel）。整段 emit 都做 best-effort，异常吞掉只记日志。
            try:
                if (
                    send_stop
                    and self._send_payload is not None
                    and not self._rejected
                    and not self._finished
                ):
                    await self._sio.emit("chat:stop", {"session_id": self.session_id})
                await self._sio.emit("session:unsubscribe", {"session_id": self.session_id})
            except Exception as exc:
                logger.debug("ignore emit failure during close for session %s: %s", self.session_id, exc)

    async def _iterate(self) -> AsyncIterator[Event]:
        await self._start()
        try:
            while True:
                item = await self._queue.get()
                if isinstance(item, _ClosedSentinel):
                    return
                if isinstance(item, _ErrorItem):
                    self._rejected = True
                    yield item.event
                    raise BladeChatError(item.event.message)
                yield item
                if isinstance(item, ChatEnd):
                    self._finished = True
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
            await self._sio.emit(
                "session:subscribe",
                self._subscribe_payload(),
            )
            _socket_trace(
                "socket client subscribe session=%s subscribe_ms=%.3f",
                self.session_id,
                (time.monotonic() - subscribe_started) * 1000.0,
            )
            if self._send_payload is not None:
                send_started = time.monotonic()
                await self._sio.emit("chat:send", dict(self._send_payload))
                _socket_trace(
                    "socket client chat_send session=%s emit_ms=%.3f total_start_ms=%.3f",
                    self.session_id,
                    (time.monotonic() - send_started) * 1000.0,
                    (time.monotonic() - started) * 1000.0,
                )
        except Exception:
            self._client._untrack(self)
            self._closed = True
            raise

    def _enqueue(self, event: Event) -> None:
        if self._closed:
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
        self._queue.put_nowait(_ErrorItem(event))

    def _enqueue_disconnect(self) -> None:
        if self._closed:
            return
        # 把传输层断开当作 SystemError 投递，迭代器抛 BladeChatError 退出；
        # 走 _ErrorItem 路径会自动标记 _rejected=True，close() 不再尝试发
        # chat:stop（连接已断，emit 也会失败）。
        self._queue.put_nowait(
            _ErrorItem(
                SystemError(
                    message="socket disconnected",
                    session_id=self.session_id,
                    raw={"message": "socket disconnected", "session_id": self.session_id},
                )
            )
        )
