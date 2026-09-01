from datetime import datetime, timedelta, timezone

from blade_agent.host.db_models import OpsSessionAnalysis, OpsTag
from blade_agent.host.operations_analytics import OperationsAnalyticsStore, parse_analysis_yaml
from blade_agent.server.operations_analytics_scheduler import OperationsAnalyticsScheduler


def test_lease_is_atomic_and_expired_lease_can_be_taken_over(tmp_path):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db", lease_seconds=10)
    now = datetime(2026, 9, 1, tzinfo=timezone.utc)
    first = store.acquire_batch("manual", "one", now=now)
    assert first is not None
    assert store.acquire_batch("manual", "two", now=now) is None
    recovered = store.acquire_batch("manual", "two", now=now + timedelta(seconds=11))
    assert recovered is not None
    assert store.release_lease(recovered.id, "one") is False
    assert store.release_lease(recovered.id, "two") is True


def test_results_are_keyed_by_batch_and_session_and_tags_reused(tmp_path):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    first = store.acquire_batch("manual", "owner")
    assert first is not None
    store.ingest_yaml(first.id, "会话:\n- id: s1\n  任务标签: [报表]\n")
    store.release_lease(first.id, "owner")
    second = store.acquire_batch("manual", "owner")
    assert second is not None
    store.ingest_yaml(second.id, "会话:\n- id: s1\n  任务标签: [报表]\n")
    with store._sessionmaker() as session:
        assert session.query(OpsSessionAnalysis).count() == 2
        assert session.query(OpsTag).filter(OpsTag.name == "报表").count() == 1


def test_yaml_parser_keeps_usable_fields_and_raw_on_fatal_error(tmp_path):
    parsed = parse_analysis_yaml("会话:\n- id: s1\n  任务标签: wrong\n  绕弯: maybe\n")
    assert parsed.sessions[0]["id"] == "s1"
    assert parsed.sessions[0]["task_labels"] == ["wrong"]
    assert parsed.errors

    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    batch = store.acquire_batch("manual", "owner")
    assert batch is not None
    broken = "会话: ["
    result = store.ingest_yaml(batch.id, broken)
    assert result.fatal_error
    with store._sessionmaker() as session:
        row = session.get(type(batch), batch.id)
        assert row.result_yaml == broken
        assert row.parse_error


def test_scheduler_uses_same_trigger_and_finishes_owned_batch(tmp_path):
    store = OperationsAnalyticsStore(tmp_path / "sessions.db")
    seen: list[str] = []

    async def runner(batch_id: str, owner: str) -> None:
        seen.append(batch_id)
        assert owner == "instance-a"

    import asyncio

    async def scenario() -> None:
        scheduler = OperationsAnalyticsScheduler(store, owner="instance-a", runner=runner)
        batch_id = await scheduler.trigger("manual")
        assert batch_id is not None
        await asyncio.sleep(0)
        await scheduler.shutdown()

    asyncio.run(scenario())
    assert seen
    assert store.latest_successful_batch() is not None
