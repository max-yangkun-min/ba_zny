"""Socket.IO chat iterator behavior."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from blade_agent_kit._socket import SocketClient
from blade_agent_kit.client import BladeAgentClient
from blade_agent_kit.errors import BladeChatError


class FakeSocket:
    connected = True

    def __init__(self) -> None:
        self.handlers: dict[str, dict[str, Any]] = {"/": {}}
        self.emits: list[tuple[str, dict[str, Any]]] = []
        self.connect_auth: dict[str, str] | None = None
        self.send_reply: dict[str, Any] | None = None

    async def connect(
        self,
        base_url: str,
        *,
        auth: dict[str, str],
        wait: bool = True,
        wait_timeout: float = 10,
    ) -> None:
        del base_url, wait, wait_timeout
        self.connect_auth = auth
        self.connected = True

    async def disconnect(self) -> None:
        self.connected = False

    def on(self, event_name: str, handler: Any) -> None:
        self.handlers["/"][event_name] = handler

    async def emit(self, event_name: str, payload: dict[str, Any], callback=None) -> None:
        self.emits.append((event_name, payload))
        if callback is not None:
            response = {"ok": True}
            if event_name == "chat:send":
                response = self.send_reply or {"status": "accepted", "chat_run_id": "run-" + payload["session_id"]}
            elif event_name == "chat:stop":
                response = {"status": "stopping", "chat_run_id": payload["chat_run_id"]}
            callback(response)

    def trigger(self, event_name: str, payload: dict[str, Any]) -> None:
        if event_name in {"chat:end", "system:error"} and "session_id" in payload:
            payload = {"chat_run_id": "run-" + payload["session_id"], **payload}
        self.handlers["/"][event_name](payload)


def make_socket_client(fake: FakeSocket) -> SocketClient:
    client = SocketClient("http://test", token="sk-blade-test")
    client._sio = fake
    client._reconnect_grace_seconds = 0
    return client


@pytest.mark.asyncio
async def test_socket_declares_python_sdk_identity() -> None:
    fake = FakeSocket()
    fake.connected = False
    client = make_socket_client(fake)

    await client.connect()

    assert fake.connect_auth == {
        "token": "sk-blade-test",
        "sdk": "blade-agent-python",
        "sdk_version": "0.1.0",
    }


@pytest.mark.asyncio
async def test_chat_iterator_yields_until_chat_end() -> None:
    fake = FakeSocket()
    client = make_socket_client(fake)
    events = []

    async def collect() -> None:
        async for event in client.chat("s1", {"session_id": "s1", "message": "hi"}):
            events.append(event)

    task = asyncio.create_task(collect())
    await asyncio.sleep(0)
    fake.trigger("turn:events", {"session_id": "s1", "events": [{"type": "loop:turn", "payload": {}}]})
    fake.trigger("chat:end", {"session_id": "s1", "status": "completed"})
    await task

    assert [event.kind for event in events] == ["loop:turn", "chat:end"]
    assert (
        "session:subscribe",
        {"session_id": "s1", "event_format": "raw", "after_sequence": 0},
    ) in fake.emits
    assert ("chat:send", {"session_id": "s1", "message": "hi"}) in fake.emits
    assert not any(name == "chat:stop" for name, _ in fake.emits)
    # 共享 dispatcher 常驻；订阅完成后只需从路由表移除即可
    assert "s1" not in client._subs
    assert set(fake.handlers["/"]) == {
        "turn:events", "chat:end",
        "system:error", "chat:error", "disconnect", "connect_error", "connect",
    }


@pytest.mark.asyncio
async def test_chat_iterator_sends_thinking_override() -> None:
    fake = FakeSocket()
    client = make_socket_client(fake)

    async def collect() -> None:
        async for _ in client.chat(
            "s1",
            {"session_id": "s1", "message": "hi", "thinking_override": False},
        ):
            pass

    task = asyncio.create_task(collect())
    await asyncio.sleep(0)
    fake.trigger("chat:end", {"session_id": "s1", "status": "completed"})
    await task

    assert (
        "chat:send",
        {"session_id": "s1", "message": "hi", "thinking_override": False},
    ) in fake.emits


@pytest.mark.asyncio
async def test_chat_iterator_raises_after_system_error() -> None:
    fake = FakeSocket()
    client = make_socket_client(fake)
    events = []

    async def collect() -> None:
        async for event in client.chat("s1", {"session_id": "s1", "message": "hi"}):
            events.append(event)

    task = asyncio.create_task(collect())
    await asyncio.sleep(0)
    fake.trigger("system:error", {"session_id": "s1", "message": "boom"})

    with pytest.raises(BladeChatError, match="boom"):
        await task
    assert [event.kind for event in events] == ["system:error"]


@pytest.mark.asyncio
async def test_rejected_chat_does_not_emit_stop() -> None:
    """chat:send 被 server ACK 拒绝时，
    不应在 finally 阶段误发 chat:stop，避免误杀同 session 上别人的活跃 chat。"""
    fake = FakeSocket()
    fake.send_reply = {"status": "error", "message": "Session already has an active chat"}
    client = make_socket_client(fake)

    async def collect() -> None:
        async for _ in client.chat("s1", {"session_id": "s1", "message": "hi"}):
            pass

    task = asyncio.create_task(collect())
    await asyncio.sleep(0)

    with pytest.raises(BladeChatError):
        await task

    assert not any(name == "chat:stop" for name, _ in fake.emits)


@pytest.mark.asyncio
async def test_disconnect_then_close_does_not_mask_error() -> None:
    """传输断开后 finally 阶段的 emit 失败不能反向抹掉 BladeChatError。"""

    class DropOnEmitSocket(FakeSocket):
        def __init__(self) -> None:
            super().__init__()
            self._dropped = False

        async def emit(self, event_name: str, payload: dict[str, Any], callback=None) -> None:
            if self._dropped:
                raise RuntimeError("connection closed")
            await super().emit(event_name, payload, callback=callback)

    fake = DropOnEmitSocket()
    client = make_socket_client(fake)

    async def collect() -> None:
        async for _ in client.chat("s1", {"session_id": "s1", "message": "hi"}):
            pass

    task = asyncio.create_task(collect())
    await asyncio.sleep(0)
    # 触发传输断开 + 后续 close 阶段任何 emit 都炸
    fake._dropped = True
    fake.trigger("disconnect", {})

    # 调用方必须看到 BladeChatError("socket disconnected")，而不是 RuntimeError
    with pytest.raises(BladeChatError, match="socket disconnected"):
        await task


@pytest.mark.asyncio
async def test_transport_disconnect_wakes_all_streams() -> None:
    """传输层 disconnect 必须把所有阻塞的迭代器都唤醒，否则永久 hang。"""
    fake = FakeSocket()
    client = make_socket_client(fake)

    async def collect(session_id: str) -> str:
        try:
            async for _ in client.chat(session_id, {"session_id": session_id, "message": "hi"}):
                pass
        except BladeChatError as exc:
            return str(exc)
        return ""

    task_a = asyncio.create_task(collect("a"))
    task_b = asyncio.create_task(collect("b"))
    await asyncio.sleep(0)
    fake.trigger("disconnect", {})

    msg_a, msg_b = await asyncio.gather(task_a, task_b)
    assert "socket disconnected" in msg_a
    assert "socket disconnected" in msg_b


@pytest.mark.asyncio
async def test_transport_reconnect_resubscribes_and_deduplicates_replay() -> None:
    fake = FakeSocket()
    client = make_socket_client(fake)
    client._reconnect_grace_seconds = 1
    kinds: list[str] = []

    async def collect() -> None:
        async for event in client.chat("s1", {"session_id": "s1", "message": "hi"}):
            kinds.append(event.kind)

    task = asyncio.create_task(collect())
    await asyncio.sleep(0)
    fake.trigger("turn:events", {"session_id": "s1", "events": [{"type": "loop:turn", "payload": {}, "stream_sequence": 1}]})

    fake.connected = False
    fake.trigger("disconnect", {})
    fake.connected = True
    fake.trigger("connect", {})
    await asyncio.sleep(0)
    await asyncio.sleep(0)

    assert (
        "session:subscribe",
        {
            "session_id": "s1",
            "event_format": "raw",
            "after_sequence": 1,
            "resume": True,
        },
    ) in fake.emits

    # Server replay may overlap the last delivered event. The SDK must drop it.
    fake.trigger("turn:events", {"session_id": "s1", "events": [
        {"type": "loop:turn", "payload": {}, "stream_sequence": 1},
        {"type": "llm:content:delta", "payload": {"content": "hi"}, "stream_sequence": 2},
    ]})
    fake.trigger(
        "chat:end",
        {"session_id": "s1", "status": "completed", "stream_sequence": 3},
    )
    await task

    assert kinds == ["loop:turn", "llm:content:delta", "chat:end"]
    assert not any(name == "chat:stop" for name, _ in fake.emits)


@pytest.mark.asyncio
async def test_cancel_before_turn_start_still_emits_stop() -> None:
    """chat:send 已发但 turn:start 尚未到达时取消，应发 chat:stop 让 server 终止后台任务。"""
    fake = FakeSocket()
    client = make_socket_client(fake)

    async def collect() -> None:
        async for _ in client.chat("s1", {"session_id": "s1", "message": "hi"}):
            pass

    task = asyncio.create_task(collect())
    await asyncio.sleep(0)
    # 模拟用户取消（在 turn:start 到达之前）
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass
    # 必须发了 chat:stop（server 端任务可能已经在跑）
    assert ("chat:stop", {"session_id": "s1", "chat_run_id": "run-s1"}) in fake.emits


@pytest.mark.asyncio
async def test_external_close_wakes_blocked_iterator() -> None:
    """外部 close() 时必须唤醒阻塞在 queue.get() 的迭代器，否则永久 hang。"""
    fake = FakeSocket()
    client = make_socket_client(fake)
    events: list[str] = []

    async def collect() -> None:
        async for event in client.subscribe("s1"):
            events.append(event.kind)

    task = asyncio.create_task(collect())
    await asyncio.sleep(0)
    # 主动关 client（模拟 BladeAgentClient.close() 或用户 break）
    await client.close()
    # 不应永久挂起
    await asyncio.wait_for(task, timeout=1.0)


@pytest.mark.asyncio
async def test_start_failure_rolls_back_tracking() -> None:
    """_start() emit 抛异常时必须把订阅从路由表撤掉，不留 orphan。"""

    class FailingSocket(FakeSocket):
        async def emit(self, event_name: str, payload: dict[str, Any], callback=None) -> None:
            raise RuntimeError("transport drop")

    fake = FailingSocket()
    client = make_socket_client(fake)

    with pytest.raises(RuntimeError, match="transport drop"):
        async for _ in client.chat("s1", {"session_id": "s1", "message": "hi"}):
            pass

    assert "s1" not in client._subs


@pytest.mark.asyncio
async def test_send_ack_rejection_identifies_request_without_session_event() -> None:
    """请求校验失败直接通过对应 ACK 返回，不依赖无 session_id 的广播错误。"""
    fake = FakeSocket()
    fake.send_reply = {"status": "error", "message": "Missing session_id or message"}
    client = make_socket_client(fake)
    events: list[str] = []

    async def collect() -> None:
        async for event in client.chat("s1", {"session_id": "s1", "message": ""}):
            events.append(event.kind)

    task = asyncio.create_task(collect())
    await asyncio.sleep(0)

    with pytest.raises(BladeChatError, match="Missing"):
        await task


@pytest.mark.asyncio
async def test_sessionless_error_dropped_with_multiple_streams() -> None:
    """多流并发下，归属不明的错误必须丢弃，避免误杀无关流。"""
    fake = FakeSocket()
    client = make_socket_client(fake)

    async def collect(session_id: str) -> list[str]:
        kinds: list[str] = []
        async for event in client.chat(session_id, {"session_id": session_id, "message": "hi"}):
            kinds.append(event.kind)
        return kinds

    task_a = asyncio.create_task(collect("a"))
    task_b = asyncio.create_task(collect("b"))
    await asyncio.sleep(0)
    fake.trigger("system:error", {"message": "ambiguous"})
    # 仍能各自正常结束，没被错误杀掉
    fake.trigger("chat:end", {"session_id": "a", "status": "completed"})
    fake.trigger("chat:end", {"session_id": "b", "status": "completed"})

    assert await task_a == ["chat:end"]
    assert await task_b == ["chat:end"]


@pytest.mark.asyncio
async def test_concurrent_streams_route_by_session_id() -> None:
    """两路 chat 并发在同一个 client 上，事件按 session_id 路由不串台。"""
    fake = FakeSocket()
    client = make_socket_client(fake)
    events_a: list[str] = []
    events_b: list[str] = []

    async def collect(session_id: str, sink: list[str]) -> None:
        async for event in client.chat(session_id, {"session_id": session_id, "message": "hi"}):
            sink.append(event.kind)

    task_a = asyncio.create_task(collect("a", events_a))
    task_b = asyncio.create_task(collect("b", events_b))
    await asyncio.sleep(0)

    fake.trigger("turn:events", {"session_id": "a", "events": [{"type": "loop:turn", "payload": {}}]})
    fake.trigger("turn:events", {"session_id": "b", "events": [{"type": "loop:turn", "payload": {}}]})
    fake.trigger("chat:end", {"session_id": "a", "status": "completed"})
    fake.trigger("chat:end", {"session_id": "b", "status": "completed"})

    await asyncio.gather(task_a, task_b)
    assert events_a == ["loop:turn", "chat:end"]
    assert events_b == ["loop:turn", "chat:end"]


def test_socket_reconnect_grace_can_be_configured_explicitly(monkeypatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_SOCKET_RECONNECT_GRACE_SECS", "99")

    explicit = SocketClient(
        "http://test", token="sk-blade-test", reconnect_grace_seconds=12
    )
    from_env = SocketClient("http://test", token="sk-blade-test")

    assert explicit._reconnect_grace_seconds == 12
    assert from_env._reconnect_grace_seconds == 99


def test_public_client_forwards_reconnect_grace() -> None:
    client = BladeAgentClient(
        "http://test", token="sk-blade-test", reconnect_grace_seconds=17
    )

    assert client._socket._reconnect_grace_seconds == 17


@pytest.mark.asyncio
async def test_batched_raw_events_preserve_order_and_session_routing() -> None:
    fake = FakeSocket()
    client = make_socket_client(fake)
    events_a: list[tuple[str, dict[str, Any]]] = []
    events_b: list[tuple[str, dict[str, Any]]] = []

    async def collect(session_id: str, sink: list[tuple[str, dict[str, Any]]]) -> None:
        async for event in client.chat(session_id, {"session_id": session_id, "message": "hi"}):
            payload = getattr(event, "payload", {})
            sink.append((event.kind, payload))

    task_a = asyncio.create_task(collect("a", events_a))
    task_b = asyncio.create_task(collect("b", events_b))
    await asyncio.sleep(0)

    fake.trigger(
        "turn:events",
        {
            "session_id": "a",
            "events": [
                {"type": "chat:start", "payload": {"sequence": 1, "chat_run_id": "run-a"}},
                {"type": "llm:response:delta", "payload": {"content": "hi"}},
            ],
        },
    )
    fake.trigger(
        "turn:events",
        {
            "session_id": "b",
            "events": [{"type": "tool:result:done", "payload": {"content": "ok"}}],
        },
    )
    fake.trigger("chat:end", {"session_id": "a", "status": "completed"})
    fake.trigger("chat:end", {"session_id": "b", "status": "completed"})

    await asyncio.gather(task_a, task_b)
    assert events_a == [
        ("chat:start", {"sequence": 1, "chat_run_id": "run-a"}),
        ("llm:response:delta", {"content": "hi"}),
        ("chat:end", {}),
    ]
    assert events_b == [
        ("tool:result:done", {"content": "ok"}),
        ("chat:end", {}),
    ]


@pytest.mark.asyncio
async def test_batched_raw_events_deduplicate_replayed_stream_sequence() -> None:
    fake = FakeSocket()
    client = make_socket_client(fake)
    kinds: list[str] = []

    async def collect() -> None:
        async for event in client.chat("s1", {"session_id": "s1", "message": "hi"}):
            kinds.append(event.kind)

    task = asyncio.create_task(collect())
    await asyncio.sleep(0)
    first = {
        "type": "loop:turn",
        "payload": {"loop_name": "root", "turn": 1},
        "stream_sequence": 1,
    }
    fake.trigger("turn:events", {"session_id": "s1", "events": [first]})
    fake.trigger(
        "turn:events",
        {
            "session_id": "s1",
            "events": [
                first,
                {
                    "type": "llm:content:delta",
                    "payload": {"loop_name": "root", "content": "hi"},
                    "stream_sequence": 2,
                },
            ],
        },
    )
    fake.trigger("chat:end", {"session_id": "s1", "status": "completed"})
    await task

    assert kinds == ["loop:turn", "llm:content:delta", "chat:end"]
