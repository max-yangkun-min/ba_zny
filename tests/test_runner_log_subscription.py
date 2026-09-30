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
