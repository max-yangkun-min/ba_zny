"""First owner Socket ACK -> canonical R2 turn_timing, never provider latency."""

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio

from blade_agent.server import log_subscription as logs


def event(turn="turn1", origin=1_000.0, *, reset=False):
    return {
        "session_id": "session01", "kind": "llm_reset" if reset else "llm_delta",
        "produced_at": datetime.fromtimestamp(origin, timezone.utc).isoformat(),
        "step_log_seq": 1 if turn == "turn1" else 3,
        **({} if reset else {"delta_seq": 1}),
        "payload": {"turn_id": turn, "loop_name": "root", "content": "first",
                    "started_at": datetime.fromtimestamp(origin - 0.01, timezone.utc).isoformat()},
    }


class TimingClient:
    def __init__(self):
        self.records = []
        self.writes = []
        self.written = asyncio.Event()

    async def request(self, operation, payload, **kwargs):
        if operation == "log-read":
            return {"records": [r for r in self.records if r["log_seq"] > payload["after_log_seq"]]}
        if operation == "log-project":
            source = payload["event"]
            kind = "llm:stream:reset" if source["kind"] == "llm_reset" else "llm:content:delta"
            return {"events": [{"type": kind, "payload": source["payload"]}]}
        if operation == "history/write":
            self.writes.append(payload)
            self.written.set()
        return {"ok": True, "source": "runner"}

    def persist(self, turn="turn1", seq=2, origin=1_000.0):
        self.records.append({"log_seq": seq, "kind": "message", "events": [
            {"type": "turn:snapshot", "payload": {"turn": {"turn_id": turn,
                "started_at": event(turn, origin)["payload"]["started_at"]}}},
        ]})


class TimingStream:
    def __init__(self):
        self.rows = asyncio.Queue()
        self.ready = asyncio.Event()

    async def position(self, session):
        return "0-0"

    async def read(self, session, position):
        self.ready.set()
        return await self.rows.get()


@pytest_asyncio.fixture
async def timing_registry(monkeypatch):
    client = TimingClient()
    emitted = asyncio.Queue()
    streams = []

    def stream_factory(redis):
        stream = TimingStream()
        streams.append(stream)
        return stream

    async def emit(name, payload, **kwargs):
        await emitted.put((kwargs, payload["events"][0]))

    monkeypatch.setattr(logs, "RedisEventStream", stream_factory)
    registry = logs.RunnerLogSubscriptions(
        SimpleNamespace(emit=emit), client, object(), poll_interval=0,
        authorize=AsyncMock(side_effect=lambda sid, session: "viewer" if sid == "viewer" else "owner"),
    )
    yield registry, client, streams, emitted
    await registry.close()
    assert not registry._timing_tasks


async def next_output(emitted, sid, event_type):
    while True:
        kwargs, wire = await asyncio.wait_for(emitted.get(), 1)
        if kwargs["to"] == sid and wire["type"] == event_type:
            return kwargs


async def drain_timing(registry):
    while pending := [task for task in registry._timing_tasks if not task.done()]:
        await asyncio.gather(*pending)


@pytest.mark.asyncio
async def test_first_owner_ack_wins_and_viewer_has_no_callback(timing_registry, monkeypatch):
    from blade_agent.server import observability

    counters = [observability._chat_active, observability._llm_delta_chars_total,
                observability._llm_delta_events_total,
                observability._chat_started_total.labels(source="internal"),
                observability._chat_completed_total.labels(status="completed")]
    before = [metric._value.get() for metric in counters]
    registry, client, streams, emitted = timing_registry
    for sid in ("owner1", "owner2", "viewer"):
        await registry.subscribe(sid, "session01", include_context=sid != "viewer")
    await asyncio.gather(*(s.ready.wait() for s in streams))
    callbacks = {}
    for sid, stream in zip(("owner1", "owner2", "viewer"), streams, strict=True):
        await stream.rows.put([("1-0", event())])
        callbacks[sid] = (await next_output(emitted, sid, "log:delta")).get("callback")
    assert callbacks["viewer"] is None
    callbacks["owner1"]({"delivered": False})
    checking, release = asyncio.Event(), asyncio.Event()

    async def authorize_ack(sid, session):
        if sid == "owner2":
            checking.set()
            await release.wait()
        return "viewer" if sid == "viewer" else "owner"

    registry.authorize.side_effect = authorize_ack
    monkeypatch.setattr(logs.time, "time", lambda: 1_001.0)
    callbacks["owner2"]()
    await asyncio.wait_for(checking.wait(), 1)
    monkeypatch.setattr(logs.time, "time", lambda: 1_002.0)
    callbacks["owner1"]()
    release.set()
    await drain_timing(registry)
    assert client.writes == []  # No record until the actual assistant is durable.
    client.persist()
    for stream in streams:
        await stream.rows.put([])
    await asyncio.wait_for(client.written.wait(), 1)
    await drain_timing(registry)
    assert len(client.writes) == 1
    # Multiple real subscriptions deliver the same runner token and snapshot;
    # the Python transport must not count those again as native run metrics.
    assert [metric._value.get() for metric in counters] == before
    write = client.writes[0]
    assert write["command_id"] == "turn_timing:turn1"
    assert write["kind"] == "AppendRecord"
    assert write["write"] == {
        "target_id": "turn1",
        "record": {"kind": "turn_timing", "loop_name": "root", "data": {
            "turn_id": "turn1", "first_token_delivery_ms": 1_000.0,
        }},
    }


@pytest.mark.asyncio
async def test_retry_invalidates_old_ack_and_late_ack_keeps_its_turn(timing_registry, monkeypatch):
    registry, client, streams, emitted = timing_registry
    await registry.subscribe("owner", "session01", include_context=True)
    stream = streams[0]
    await stream.ready.wait()
    await stream.rows.put([("1-0", event())])
    old_ack = (await next_output(emitted, "owner", "log:delta"))["callback"]
    await stream.rows.put([("2-0", event(origin=1_000.1, reset=True))])
    await next_output(emitted, "owner", "llm:stream:reset")
    old_ack()
    await drain_timing(registry)
    assert client.writes == []
    await stream.rows.put([("3-0", event(origin=1_000.2))])
    new_ack = (await next_output(emitted, "owner", "log:delta"))["callback"]
    client.persist(origin=1_000.2)
    await stream.rows.put([("4-0", event("turn2", origin=1_000.5))])
    await next_output(emitted, "owner", "log:delta")
    monkeypatch.setattr(logs.time, "time", lambda: 1_001.0)
    new_ack()  # Delayed until the next turn started; still belongs to turn1.
    await asyncio.wait_for(client.written.wait(), 1)
    await drain_timing(registry)
    assert len(client.writes) == 1
    assert client.writes[0]["write"]["target_id"] == "turn1"
    assert client.writes[0]["write"]["record"]["data"]["first_token_delivery_ms"] == pytest.approx(800)


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["missing-time", "clock-skew", "disconnect", "revoked", "no-ack"])
async def test_unmeasured_delivery_stays_null(timing_registry, monkeypatch, reason):
    registry, client, streams, emitted = timing_registry
    await registry.subscribe("owner", "session01", include_context=True)
    stream = streams[0]
    await stream.ready.wait()
    source = event()
    if reason == "missing-time":
        source.pop("produced_at")
    await stream.rows.put([("1-0", source)])
    callback = (await next_output(emitted, "owner", "log:delta")).get("callback")
    client.persist()
    await stream.rows.put([])
    await next_output(emitted, "owner", "log:record")
    monkeypatch.setattr(logs.time, "time", lambda: 999.0 if reason == "clock-skew" else 1_001.0)
    if reason == "disconnect":
        await registry.disconnect("owner")
    if reason == "revoked":
        registry.authorize.return_value = "viewer"
        registry.authorize.side_effect = None
    if reason == "missing-time":
        assert callback is None
    elif reason != "no-ack":
        callback()
    await drain_timing(registry)
    assert client.writes == []


@pytest.mark.asyncio
@pytest.mark.parametrize("same_start", [False, True], ids=["new-request", "internal-retry"])
async def test_durable_retry_overtaking_redis_reset_discards_old_timing(timing_registry, monkeypatch, same_start):
    registry, client, streams, emitted = timing_registry
    await registry.subscribe("owner", "session01", include_context=True)
    stream = streams[0]
    await stream.ready.wait()
    source = event()
    source["payload"]["first_token_ms"] = 17
    await stream.rows.put([("1-0", source)])
    callback = (await next_output(emitted, "owner", "log:delta"))["callback"]
    monkeypatch.setattr(logs.time, "time", lambda: 1_001.0)
    callback()
    await drain_timing(registry)
    # The new attempt completed while this subscriber missed its Redis reset.
    client.persist(origin=1_000.0 if same_start else 1_000.2)
    client.records[-1]["events"][0]["payload"]["turn"]["first_token_ms"] = 217
    await stream.rows.put([])
    await next_output(emitted, "owner", "log:record")
    await drain_timing(registry)
    assert client.writes == []


@pytest.mark.asyncio
async def test_missing_ack_does_not_accumulate_socket_callbacks(timing_registry):
    registry, client, streams, emitted = timing_registry
    await registry.subscribe("owner", "session01", include_context=True)
    stream = streams[0]
    await stream.ready.wait()
    await stream.rows.put([("1-0", event())])
    assert callable((await next_output(emitted, "owner", "log:delta"))["callback"])
    await stream.rows.put([("2-0", event("turn2", origin=1_001.0))])
    assert "callback" not in await next_output(emitted, "owner", "log:delta")
    assert len(registry._pending_delivery_acks) == 1
    assert client.writes == []


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["error", "timeout", "shutdown"])
async def test_timing_write_failure_never_blocks_chat_or_shutdown(timing_registry, monkeypatch, failure):
    registry, client, streams, emitted = timing_registry
    request = client.request
    entered = asyncio.Event()

    async def failing(operation, payload, **kwargs):
        if operation == "history/write":
            entered.set()
            if failure == "error":
                raise RuntimeError("annotation transport unavailable")
            await asyncio.Event().wait()
        return await request(operation, payload, **kwargs)

    client.request = failing
    if failure == "timeout":
        timeout = asyncio.timeout
        monkeypatch.setattr(logs.asyncio, "timeout", lambda seconds: timeout(0.05))
    await registry.subscribe("owner", "session01", include_context=True)
    stream = streams[0]
    await stream.ready.wait()
    await stream.rows.put([("1-0", event())])
    callback = (await next_output(emitted, "owner", "log:delta"))["callback"]
    monkeypatch.setattr(logs.time, "time", lambda: 1_001.0)
    callback()
    await drain_timing(registry)
    client.persist()
    await stream.rows.put([])
    await asyncio.wait_for(entered.wait(), 1)
    if failure == "shutdown":
        await asyncio.wait_for(registry.close(), 1)
        assert not registry.tasks and not registry._timing_tasks
    else:
        await drain_timing(registry)
        await stream.rows.put([("2-0", event("turn2", origin=1_002.0))])
        await next_output(emitted, "owner", "log:delta")
        assert not registry.tasks["owner", "session01"].done()
    assert client.writes == []
