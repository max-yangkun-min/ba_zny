"""Isolated subscription tests; no production handler or Redis worker is started."""

from typing import Any

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError

from blade_agent.server.log_subscription import LogSubscription, RedisEventStream


class Stream:
    def __init__(self) -> None:
        self.calls: list[str] = []
        self.rows: list[tuple[str, dict[str, Any]]] = []
        self.failed = False

    async def position(self, session_id: str) -> str:
        self.calls.append("position")
        if self.failed:
            raise RedisConnectionError()
        return "10-0"

    async def read(
        self, session_id: str, position: str
    ) -> list[tuple[str, dict[str, Any]]]:
        self.calls.append(f"read:{position}")
        if self.failed:
            raise RedisConnectionError()
        rows, self.rows = self.rows, []
        return rows


@pytest.mark.asyncio
async def test_log_boundary_dedup_and_independent_deltas() -> None:
    stream = Stream()
    records: list[dict[str, Any]] = [{"log_seq": 1, "kind": "step_start"}]
    emitted: list[dict[str, Any]] = []
    read_count = 0

    async def read_log(sid: str, after: int) -> list[dict[str, Any]]:
        nonlocal read_count
        stream.calls.append(f"log:{after}")
        read_count += 1
        if read_count == 2:
            records.append({"log_seq": 2, "kind": "context"})
        return [
            {
                **record,
                "events": record["events"]
                if "events" in record
                else await project(record),
            }
            for record in records
            if record["log_seq"] > after
        ]

    async def project(record: dict[str, Any]) -> list[dict[str, Any]]:
        return [{"type": record["kind"], "payload": {}}]

    async def emit(event: dict[str, Any]) -> None:
        emitted.append(event)

    stream.rows = [
        ("11-0", {"session_id": "s1", "log_seq": 2}),
        (
            "12-0",
            {
                "session_id": "s1",
                "kind": "llm_delta",
                "step_log_seq": 1,
                "delta_seq": 1,
            },
        ),
        (
            "13-0",
            {
                "session_id": "s1",
                "kind": "llm_delta",
                "step_log_seq": 1,
                "delta_seq": 1,
            },
        ),
        ("14-0", {"session_id": "s1", "kind": "llm_reset", "step_log_seq": 1}),
        (
            "15-0",
            {
                "session_id": "s1",
                "kind": "llm_delta",
                "step_log_seq": 1,
                "delta_seq": 1,
            },
        ),
    ]
    sub = LogSubscription("s1", stream, read_log, project, emit)
    assert await sub.poll()
    assert stream.calls == ["position", "log:0", "read:10-0", "log:1"]
    assert [
        event.get("log_seq") for event in emitted if event["type"] == "log:record"
    ] == [1, 2]
    assert len([event for event in emitted if event["type"] == "log:delta"]) == 2
    assert sub.log_seq == 2


@pytest.mark.asyncio
async def test_redis_recovery_after_run_end_without_browser_reconnect() -> None:
    stream = Stream()
    records: list[dict[str, Any]] = [
        {"log_seq": 1, "kind": "run_start", "run_id": "r1"}
    ]
    emitted: list[dict[str, Any]] = []

    async def read_log(sid: str, after: int) -> list[dict[str, Any]]:
        return [
            {
                **record,
                "events": record["events"]
                if "events" in record
                else await project(record),
            }
            for record in records
            if record["log_seq"] > after
        ]

    async def project(record: dict[str, Any]) -> list[dict[str, Any]]:
        return [{"type": record["kind"], "payload": {}}]

    async def emit(event: dict[str, Any]) -> None:
        emitted.append(event)

    sub = LogSubscription("s1", stream, read_log, project, emit)
    assert await sub.poll()
    stream.failed = True
    assert not await sub.poll()
    records.extend(
        [
            {"log_seq": 2, "kind": "run_end", "run_id": "r1"},
            {"log_seq": 3, "kind": "run_start", "run_id": "r2"},
            {"log_seq": 4, "kind": "run_end", "run_id": "r2"},
        ]
    )
    stream.failed = False
    # Redis is empty/trimmed and there will never be another live event.
    assert await sub.poll()
    assert [event["log_seq"] for event in emitted if "log_seq" in event] == [1, 2, 3, 4]
    assert len([event for event in emitted if event["type"] == "log:retract"]) == 2
    # A restarted server/new subscription receives the same durable suffix.
    emitted.clear()
    fresh = LogSubscription("s1", stream, read_log, project, emit, after_log_seq=2)
    assert await fresh.poll()
    assert [event["log_seq"] for event in emitted if "log_seq" in event] == [3, 4]


@pytest.mark.asyncio
async def test_delivery_failure_retry_truncate_and_closed_step() -> None:
    stream = Stream()
    records = [{"log_seq": 20, "kind": "truncate", "epoch": 2, "events": []}]
    emitted: list[dict[str, Any]] = []
    fail = True

    async def read_log(sid: str, after: int) -> list[dict[str, Any]]:
        return [
            {
                **record,
                "events": record["events"]
                if "events" in record
                else await project(record),
            }
            for record in records
            if record["log_seq"] > after
        ]

    async def project(record: dict[str, Any]) -> list[dict[str, Any]]:
        return [{"type": record["kind"], "payload": {}}]

    async def emit(event: dict[str, Any]) -> None:
        if fail and event.get("log_seq") == 20:
            raise RuntimeError("delivery failed")
        emitted.append(event)

    sub = LogSubscription("s1", stream, read_log, project, emit, after_log_seq=10)
    with pytest.raises(RuntimeError, match="delivery failed"):
        await sub.poll()
    assert sub.log_seq == 10
    fail = False
    stream.rows = [
        (
            "12-0",
            {
                "session_id": "s1",
                "kind": "llm_delta",
                "step_log_seq": 9,
                "delta_seq": 1,
            },
        )
    ]
    assert await sub.poll()
    assert emitted[-1] == {
        "type": "log:record",
        "log_seq": 20,
        "payload": {"events": [], "kind": "truncate", "epoch": 2},
    }
    assert sub.log_seq == 20


@pytest.mark.asyncio
async def test_redis_adapter_captures_explicit_id_and_bytes() -> None:
    class Redis:
        async def xrevrange(self, key: str, count: int) -> list[Any]:
            assert key == "sess:{s1}:evt"
            return [(b"5-0", {})]

        async def xread(self, streams: dict[str, str], count: int) -> list[Any]:
            assert streams == {"sess:{s1}:evt": "5-0"}
            return [
                (
                    b"sess:{s1}:evt",
                    [(b"6-0", {b"payload": b'{"session_id":"s1","log_seq":2}'})],
                )
            ]

    stream = RedisEventStream(Redis())
    assert await stream.position("s1") == "5-0"
    assert await stream.read("s1", "5-0") == [
        ("6-0", {"session_id": "s1", "log_seq": 2})
    ]


@pytest.mark.asyncio
async def test_registry_status_cursor_isolation_and_cleanup() -> None:
    import asyncio
    from blade_agent.server.log_subscription import RunnerLogSubscriptions

    class Redis:
        async def xrevrange(self, *args, **kwargs):
            return []

        async def xread(self, *args, **kwargs):
            return []

    class Client:
        def __init__(self):
            self.calls = []

        async def request(self, operation, payload, **kwargs):
            self.calls.append((operation, payload))
            if operation == "log-read":
                records = [
                    {
                        "log_seq": 2,
                        "kind": "message",
                        "events": [{"type": "turn:snapshot", "payload": {}}],
                    },
                    {
                        "log_seq": 3,
                        "kind": "run_end",
                        "events": [
                            {"type": "chat:end", "payload": {"status": "completed"}}
                        ],
                    },
                ]
                return {
                    "records": [
                        r for r in records if r["log_seq"] > payload["after_log_seq"]
                    ]
                }
            return {"ok": True}

    class Socket:
        def __init__(self):
            self.events = []
            self.done = asyncio.Event()

        async def emit(self, name, payload, *, to):
            self.events.append((to, payload))
            if sum(p["events"][0].get("log_seq") == 3 for _, p in self.events) == 2:
                self.done.set()

    client, sio = Client(), Socket()
    registry = RunnerLogSubscriptions(sio, client, Redis(), poll_interval=100)
    await registry.subscribe(
        "owner", "session01", after_log_seq=1, include_context=True, mode="status"
    )
    await registry.subscribe(
        "viewer", "session01", after_log_seq=2, include_context=False
    )
    await asyncio.wait_for(sio.done.wait(), 1)
    owner_records = [
        p["events"][0]
        for sid, p in sio.events
        if sid == "owner" and "log_seq" in p["events"][0]
    ]
    assert [r["log_seq"] for r in owner_records] == [2, 3]
    assert owner_records[0]["payload"]["events"] == []
    assert owner_records[1]["payload"]["events"][0]["type"] == "chat:end"
    reads = [payload for operation, payload in client.calls if operation == "log-read"]
    assert len({p["subscription_id"] for p in reads}) == 2
    assert {p["include_context"] for p in reads} == {True, False}
    await registry.disconnect("owner")
    assert list(registry.tasks) == [("viewer", "session01")]
    await registry.close()
    assert not registry.tasks and not registry.generations
    assert len([c for c in client.calls if c[0] == "log-close"]) == 2


@pytest.mark.asyncio
async def test_redis_outage_still_delivers_durable_terminal() -> None:
    stream = Stream()
    stream.failed = True
    emitted = []

    async def read_log(sid, after):
        return [] if after else [{"log_seq": 1, "kind": "run_end", "events": []}]

    async def project(event):
        raise AssertionError("durable facts must not go through temporary projector")

    async def emit(event):
        emitted.append(event)

    sub = LogSubscription("s1", stream, read_log, project, emit)
    assert not await sub.poll()
    assert sub.log_seq == 1
    assert emitted[0]["type"] == "log:record"


@pytest.mark.asyncio
async def test_overlapping_resubscribe_keeps_latest_poll_and_closes_old_cache() -> None:
    import asyncio
    from blade_agent.server.log_subscription import RunnerLogSubscriptions

    ready, closing, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    calls = []

    class Redis:
        async def xrevrange(self, *args, **kwargs):
            return []

        async def xread(self, *args, **kwargs):
            return []

    class Client:
        async def request(self, operation, payload, **kwargs):
            calls.append((operation, payload))
            if operation == "log-read":
                ready.set()
                return {"records": []}
            if operation == "log-close":
                closing.set()
                await release.wait()
            return {}

    class Socket:
        async def emit(self, *args, **kwargs):
            pass

    registry = RunnerLogSubscriptions(Socket(), Client(), Redis(), poll_interval=100)
    await registry.subscribe("socket", "s1")
    original = registry.tasks["socket", "s1"]
    await asyncio.wait_for(ready.wait(), 1)
    older = asyncio.create_task(registry.subscribe("socket", "s1", mode="status"))
    await asyncio.wait_for(closing.wait(), 1)
    await registry.subscribe(
        "socket", "s1", mode="full", stream_tokens=False, after_log_seq=99
    )
    latest = registry.tasks["socket", "s1"]
    release.set()
    await older
    assert registry.tasks["socket", "s1"] is latest
    assert original.done() and latest is not original
    await registry.close()
    assert not registry.tasks and not registry.generations
    assert all(
        operation in {"log-read", "log-close", "state"} for operation, _ in calls
    )
    # The new reader is independently scoped, and its supplied cursor survives.
    assert any(
        operation == "log-read" and payload["after_log_seq"] == 99
        for operation, payload in calls
    )
    assert (
        len(
            {
                payload["subscription_id"]
                for operation, payload in calls
                if operation != "state"
            }
        )
        == 2
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "initial_access, next_access",
    [
        ("viewer", None),
        ("owner", "viewer"),
        ("viewer", RuntimeError("permission lookup failed")),
    ],
    ids=["revoked", "owner-downgrade", "lookup-failed"],
)
async def test_changed_access_stops_polling_and_releases_reader(
    initial_access, next_access
) -> None:
    import asyncio
    from blade_agent.server.log_subscription import RunnerLogSubscriptions

    access = initial_access
    calls = []
    closed = asyncio.Event()

    async def authorize(sid, session_id):
        if isinstance(access, Exception):
            raise access
        return access

    class Redis:
        async def xrevrange(self, *args, **kwargs):
            return []

        async def xread(self, *args, **kwargs):
            return []

    class Client:
        async def request(self, operation, payload, **kwargs):
            nonlocal access
            calls.append(operation)
            if operation == "log-read":
                access = next_access
                return {
                    "records": [
                        {
                            "log_seq": payload["after_log_seq"] + 1,
                            "kind": "message",
                            "events": [],
                        }
                    ]
                }
            if operation == "log-close":
                closed.set()
            return {}

    class Socket:
        async def emit(self, *args, **kwargs):
            pass

    registry = RunnerLogSubscriptions(
        Socket(), Client(), Redis(), poll_interval=0, authorize=authorize
    )
    await registry.subscribe("socket", "s1", include_context=initial_access == "owner")
    await asyncio.wait_for(closed.wait(), 1)
    assert calls == ["state", "log-read", "log-read", "log-close"]
    assert not registry.tasks and not registry.generations
    await registry.close()


@pytest.mark.asyncio
async def test_idle_polls_skip_permission_queries_and_next_output_is_blocked() -> None:
    import asyncio
    from blade_agent.server.log_subscription import RunnerLogSubscriptions

    idle, release, closed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    access, checks, reads = "viewer", 0, 0
    emitted = []

    async def authorize(sid, session_id):
        nonlocal checks
        checks += 1
        return access

    class Redis:
        async def xrevrange(self, *args, **kwargs):
            return []

        async def xread(self, *args, **kwargs):
            return []

    class Client:
        async def request(self, operation, payload, **kwargs):
            nonlocal reads
            if operation == "log-read":
                reads += 1
                if reads == 5:
                    idle.set()
                    await release.wait()
                    return {
                        "records": [{"log_seq": 1, "kind": "run_end", "events": []}]
                    }
                return {"records": []}
            if operation == "log-close":
                closed.set()
            return {}

    class Socket:
        async def emit(self, name, payload, **kwargs):
            emitted.extend(payload["events"])

    registry = RunnerLogSubscriptions(
        Socket(), Client(), Redis(), poll_interval=0, authorize=authorize
    )
    await registry.subscribe("socket", "s1", include_context=False)
    await asyncio.wait_for(idle.wait(), 1)
    assert checks == 1  # only the initial retract, not the four empty polls
    access = None
    release.set()
    await asyncio.wait_for(closed.wait(), 1)
    assert checks == 2
    assert [event["type"] for event in emitted] == ["log:retract"]
    assert not registry.tasks
    await registry.close()


@pytest.mark.asyncio
async def test_replay_observer_only_publishes_ordered_temporary_playback() -> None:
    from blade_agent.core.events import Event
    from blade_agent.server.log_subscription import ReplayPlaybackObserver
    from unittest.mock import AsyncMock
    import json

    redis = type("Redis", (), {"xadd": AsyncMock()})()
    client = type("Client", (), {"request": AsyncMock(return_value={"log_seq": 7})})()
    observer = ReplayPlaybackObserver(redis, client, "s1")
    for kind, payload in [
        ("chat:start", {}),
        ("loop:turn", {"turn_id": "replay-turn"}),
        ("llm:content:delta", {"turn_id": "replay-turn", "content": "hello"}),
        ("context:entry", {"secret": "must not publish"}),
        ("plan:status:update", {"plan_yaml": "durable only"}),
        ("session:updated", {"replay_state": {"status": "autonomous"}}),
        ("chat:end", {"status": "completed"}),
    ]:
        observer.on_event(Event(type=kind, session_id="s1", payload=payload))
    await observer.close()
    records = [
        json.loads(call.args[1]["payload"]) for call in redis.xadd.await_args_list
    ]
    assert [record["payload"]["type"] for record in records] == [
        "replay:start",
        "loop:turn",
        "llm:content:delta",
        "replay:state",
        "replay:end",
    ]
    assert all(
        record["kind"] == "replay:playback" and "log_seq" not in record
        for record in records
    )
    assert all(record["payload"]["after_run_log_seq"] == 7 for record in records)
    assert len({record["payload"]["payload"]["playback_id"] for record in records}) == 1
    assert all(call.args[0] == "sess:{s1}:evt" for call in redis.xadd.await_args_list)
    client.request.assert_awaited_once_with("state", {"session_id": "s1"}, timeout=5)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["full", "status"])
async def test_replay_terminal_state_recovers_after_redis_loses_lifecycle(mode) -> None:
    import asyncio
    from blade_agent.server.log_subscription import RunnerLogSubscriptions

    started, fail_stream, completed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    status = "running"
    sent = []

    class Redis:
        first = True

        async def xrevrange(self, *args, **kwargs):
            return []

        async def xread(self, *args, **kwargs):
            if self.first:
                self.first = False
                await fail_stream.wait()
                raise RedisConnectionError()
            await asyncio.Event().wait()

    class Client:
        async def request(self, operation, payload, **kwargs):
            if operation == "state":
                return {"source": "replay", "run_id": "replay", "status": status}
            return {"records": []}

    class Socket:
        async def emit(self, event, payload, **kwargs):
            sent.extend(payload["events"])
            for wire in payload["events"]:
                if wire["type"] == "replay:state":
                    (
                        started if wire["payload"]["status"] == "running" else completed
                    ).set()

    registry = RunnerLogSubscriptions(Socket(), Client(), Redis(), poll_interval=0)
    await registry.subscribe("socket", "s1", mode=mode)
    await asyncio.wait_for(started.wait(), 1)
    # The durable writes and authoritative metadata complete during the outage,
    # but no replay:end remains in Redis after recovery.
    status = "completed"
    fail_stream.set()
    await asyncio.wait_for(completed.wait(), 1)
    await registry.close()
    assert [wire["type"] for wire in sent] == [
        "log:retract",
        "replay:state",
        "log:retract",
        "replay:state",
    ]
    assert sent[-1]["payload"] == {
        "status": "completed",
        "replayed": True,
        "reconciled": True,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode, stream_tokens, expected",
    [
        (
            "full",
            True,
            ["log:retract", "replay:start", "llm:content:delta", "replay:end"],
        ),
        ("status", True, ["log:retract", "replay:start", "replay:end"]),
        ("full", False, ["log:retract", "replay:start", "replay:end"]),
    ],
)
async def test_replay_lifecycle_survives_status_and_token_filters(
    mode, stream_tokens, expected
) -> None:
    import asyncio
    import json
    from blade_agent.server.log_subscription import RunnerLogSubscriptions

    done = asyncio.Event()
    received = []

    class Redis:
        async def xrevrange(self, *args, **kwargs):
            return []

        async def xread(self, *args, **kwargs):
            names = ["replay:start", "llm:content:delta", "replay:end"]
            return [
                (
                    "sess:{s1}:evt",
                    [
                        (
                            f"{index + 1}-0",
                            {
                                "payload": json.dumps(
                                    {
                                        "session_id": "s1",
                                        "kind": "replay:playback",
                                        "payload": {
                                            "type": name,
                                            "payload": {
                                                "playback_id": "p1",
                                                "turn_id": "t1",
                                                "content": "hello",
                                            },
                                        },
                                    }
                                )
                            },
                        )
                        for index, name in enumerate(names)
                    ],
                )
            ]

    class Client:
        async def request(self, operation, payload, **kwargs):
            if operation == "state":
                return {"source": "runner"}
            if operation == "log-read":
                return {"records": []}
            if operation == "log-project":
                return {"events": [payload["event"]["payload"]]}
            return {}

    class Socket:
        async def emit(self, event, payload, **kwargs):
            for wire in payload["events"]:
                received.append(wire["type"])
                if wire["type"] == "replay:end":
                    done.set()

    registry = RunnerLogSubscriptions(Socket(), Client(), Redis(), poll_interval=100)
    await registry.subscribe("socket", "s1", mode=mode, stream_tokens=stream_tokens)
    await asyncio.wait_for(done.wait(), 1)
    await registry.close()
    assert received == expected
