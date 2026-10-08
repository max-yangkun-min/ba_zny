import pytest

@pytest.mark.asyncio
async def test_replay_observer_only_publishes_ordered_temporary_playback() -> None:
    from blade_agent.core.events import Event
    from blade_agent.server.log_subscription import ReplayPlaybackObserver
    from unittest.mock import AsyncMock
    import json

    redis = type("Redis", (), {"xadd": AsyncMock(), "publish": AsyncMock()})()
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
