"""Keep benchmark first-token IDs aligned without changing the load."""

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent_kit._socket import SocketClient

from llm_pressure_test import hit_service as bench


class FakeClient:
    def __init__(self, clock, chats=(), *, create_error=False):
        self.clock = clock
        self.chats = iter(chats)
        self.create_error = create_error

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass

    async def create_session(self, **kwargs):
        if self.create_error:
            raise RuntimeError("creation failed")
        return SimpleNamespace(id="session-1")

    def subscribe(self, session_id):
        return self

    async def chat(self, session_id, prompt, **kwargs):
        for now, event in next(self.chats):
            self.clock.now = now
            yield event


def raw_event(kind, **payload):
    return bench.RawEvent.from_wire(
        "session-1", {"type": kind, "payload": payload}
    )


def content(*, loop_name="root", **payload):
    return raw_event("llm:content:delta", loop_name=loop_name, **payload)


def turn(turn_id, *, loop_name="root"):
    return raw_event("loop:turn", loop_name=loop_name, turn_id=turn_id)


def decode_wire_batch(wires):
    socket = SocketClient("http://unused", token="unused")
    stream = socket.subscribe("session-1")
    socket._track(stream)
    socket._dispatch_raw_events({"session_id": "session-1", "events": wires})
    return [stream._queue.get_nowait() for _ in range(stream._queue.qsize())]


def finished():
    return bench.ChatEnd.from_payload({"session_id": "session-1", "status": "completed"})


def install_client(monkeypatch, chats=(), *, create_error=False):
    clock = SimpleNamespace(now=0.0)
    monkeypatch.setattr(bench, "time", SimpleNamespace(monotonic=lambda: clock.now))
    client = FakeClient(clock, chats, create_error=create_error)
    monkeypatch.setattr(bench, "BladeAgentClient", lambda *args, **kwargs: client)
    return client


async def run_worker(*, measure_start, deadline):
    return await bench._worker_chat_existing(
        worker_id=0, session_id="session-1", create_ms=1.0,
        base_url="http://unused", token="unused", model="mock", prompt="load",
        deadline=deadline, measure_start=measure_start,
    )


def serialized_worker(result):
    payload = bench._build_round_payload(
        round_index=1, workers=[result], probe_samples=[], resource_samples=[],
        container_samples=[], expected_first_token_ms=50.0,
    )
    return json.loads(json.dumps(payload))["workers"][0]


@pytest.mark.asyncio
async def test_measured_first_tokens_keep_aligned_turn_ids(monkeypatch):
    install_client(monkeypatch, [
        # This chat starts in warmup, even though its token arrives afterward.
        [(1.0, turn("warmup")), (11.0, content(content="warmup")), (12.0, finished())],
        [(12.25, turn("turn-1")), (12.5, content(content="")),
         (13.0, content(content="first")),
         (14.0, content(content="later")), (15.0, finished())],
        [(16.0, turn("turn-2")), (17.0, content(content="first")), (30.0, finished())],
    ])

    result = await run_worker(measure_start=10.0, deadline=30.0)

    assert result.chats_started == result.chats_completed == 2
    assert result.first_token_samples_ms == [1000.0, 2000.0]
    assert result.first_token_turn_ids == ["turn-1", "turn-2"]
    stored = serialized_worker(result)
    assert list(zip(stored["first_token_turn_ids"], stored["first_token_samples_ms"], strict=True)) == [
        ("turn-1", 1000.0), ("turn-2", 2000.0),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("turn_id", [None, "", 42], ids=["missing", "empty", "non-string"])
async def test_missing_first_token_id_stays_null(monkeypatch, turn_id):
    payload = {"loop_name": "root"}
    if turn_id is not None:
        payload["turn_id"] = turn_id
    install_client(monkeypatch, [[
        (0.1, turn("must-not-reuse")),
        (0.2, raw_event("loop:turn", **payload)),
        (1.0, content(content="first")),
        (2.0, turn("must-not-backfill")),
        (3.0, content(content="later")),
        (10.0, finished()),
    ]])

    result = await run_worker(measure_start=0.0, deadline=10.0)

    assert result.first_token_samples_ms == [1000.0]
    assert result.first_token_turn_ids == [None]
    assert serialized_worker(result)["first_token_turn_ids"] == [None]


@pytest.mark.asyncio
async def test_go_producer_fixture_and_sdk_preserve_turn_association(monkeypatch):
    # Verified by Go's TestStreamPresentationMatchesSharedWire and
    # TestRunnerStreamPresentationMatchesFixtureAndREST producer tests.
    fixture_path = Path(__file__).resolve().parents[1] / "ba/internal/runner/testdata/stream_presentation.json"
    fixture = json.loads(fixture_path.read_text())
    wires = fixture["wire"]
    assert wires[0]["type"] == "loop:turn"
    expected_id = wires[0]["payload"]["turn_id"]
    # The first projected delta includes loop:turn; later deltas stand alone.
    batches = [wires[:2], *[[wire] for wire in wires[2:]]]
    envelopes = [{
        "type": "log:delta", "step_log_seq": 1, "delta_seq": index,
        "payload": {"events": batch},
    } for index, batch in enumerate(batches, 1)]
    decoded = decode_wire_batch([*envelopes, *envelopes])
    assert [event.raw for event in decoded] == wires
    install_client(monkeypatch, [[
        *[(float(index), event) for index, event in enumerate(decoded, 1)],
        (10.0, finished()),
    ]])

    result = await run_worker(measure_start=0.0, deadline=10.0)

    assert result.first_token_samples_ms == [4000.0]
    assert result.first_token_turn_ids == [expected_id]


@pytest.mark.asyncio
@pytest.mark.parametrize("first_loop,expected", [
    ("root", "root-turn"), ("agent:child", "child-turn"), ("unseen", None),
], ids=["root", "child", "unknown-loop"])
async def test_interleaved_loops_do_not_share_turn_ids(monkeypatch, first_loop, expected):
    install_client(monkeypatch, [[
        (0.1, turn("root-turn")),
        (0.2, turn("child-turn", loop_name="agent:child")),
        (1.0, content(content="first", loop_name=first_loop)),
        (10.0, finished()),
    ]])

    result = await run_worker(measure_start=0.0, deadline=10.0)

    assert result.first_token_samples_ms == [1000.0]
    assert result.first_token_turn_ids == [expected]


@pytest.mark.asyncio
async def test_turn_ids_reset_for_each_chat(monkeypatch):
    install_client(monkeypatch, [
        [(0.1, turn("first-chat")), (1.0, content(content="first")), (2.0, finished())],
        [(3.0, content(content="no-turn-event")), (10.0, finished())],
    ])

    result = await run_worker(measure_start=0.0, deadline=10.0)

    assert result.first_token_samples_ms == [1000.0, 1000.0]
    assert result.first_token_turn_ids == ["first-chat", None]


@pytest.mark.asyncio
async def test_latest_turn_and_stream_reset_keep_canonical_loop_id(monkeypatch):
    install_client(monkeypatch, [[
        (0.1, turn("previous-turn")),
        (0.2, turn("current-turn")),
        (0.3, raw_event("llm:stream:reset", loop_name="root")),
        (1.0, content(content="first")),
        (10.0, finished()),
    ]])

    result = await run_worker(measure_start=0.0, deadline=10.0)

    assert result.first_token_turn_ids == ["current-turn"]


@pytest.mark.asyncio
async def test_create_error_serializes_empty_cohort(monkeypatch):
    install_client(monkeypatch, create_error=True)

    result = await bench._prepare_worker(
        worker_id=0, base_url="http://unused", token="unused", model="mock",
        request_timeout_secs=1.0, idle_count=0,
    )

    assert result.status == "create_error"
    stored = serialized_worker(result)
    assert stored["first_token_samples_ms"] == stored["first_token_turn_ids"] == []


@pytest.mark.asyncio
async def test_idle_worker_serializes_empty_cohort(monkeypatch):
    install_client(monkeypatch)

    result = await bench._worker_idle(
        item=bench.PreparedWorker(worker_id=0, session_id="session-1", create_ms=1.0),
        base_url="http://unused", token="unused", deadline=0.0,
    )

    assert result.role == "idle"
    stored = serialized_worker(result)
    assert stored["first_token_samples_ms"] == stored["first_token_turn_ids"] == []
