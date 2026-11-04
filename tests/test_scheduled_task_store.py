from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import sqlalchemy as sa

from blade_agent.server.db_models import ScheduledTaskRow
from blade_agent.server.scheduled_tasks import ScheduledTaskNotFound, ScheduledTaskStore, compute_next_run

NOW = datetime(2026, 5, 22, 0, 0, tzinfo=timezone.utc)


@pytest.fixture
def store(tmp_path: Path) -> ScheduledTaskStore:
    return ScheduledTaskStore(tmp_path / "store.sqlite")


def create(store: ScheduledTaskStore, **kwargs):
    return store.create("u1", title="检查发票", script="exit 1", prompt="处理新增发票", cron=kwargs.pop("cron", "*/30 * * * *"), now=kwargs.pop("now", NOW), **kwargs)


@pytest.mark.parametrize("cron", ["* * * * *", "*/20 * * * *", "0,40 * * * *", "0,29 8 * * *"], ids=["minute", "twenty", "hour-boundary", "minute-list"])
def test_reject_short_intervals_on_create_and_update(store, cron):
    with pytest.raises(ValueError, match="30分钟"):
        create(store, cron=cron)
    task = create(store)
    with pytest.raises(ValueError, match="30分钟"):
        store.update("u1", task.id, cron=cron, now=NOW)
    assert store.get("u1", task.id).cron == "*/30 * * * *"


def test_expiry_resume_renew_and_metadata_edits(store):
    task = create(store)
    assert task.expires_at == NOW + timedelta(days=7)
    later = NOW + timedelta(days=1)
    updated = store.update("u1", task.id, title="新标题", now=later)
    assert updated.next_run_at == task.next_run_at
    assert updated.expires_at == task.expires_at
    store.update("u1", task.id, enabled=False, now=later)
    resumed = store.update("u1", task.id, enabled=True, now=later)
    assert resumed.expires_at == task.expires_at
    assert resumed.next_run_at == later + timedelta(minutes=30)
    assert store.list_due(task.expires_at) == []
    assert store.claim_due(task.id, task.expires_at) is None
    with pytest.raises(ValueError, match="续开"):
        store.update("u1", task.id, enabled=True, now=task.expires_at)
    renewed = store.update("u1", task.id, renew=True, now=task.expires_at)
    assert renewed.expires_at == task.expires_at + timedelta(days=7)


def test_schedule_has_real_occurrence_within_lifetime_and_timezone(store):
    assert compute_next_run("30 8 * * *", "Asia/Shanghai", NOW) == NOW + timedelta(minutes=30)
    with pytest.raises(ValueError, match="没有执行时间"):
        create(store, cron="0 9 1 6 *")
    task = create(store, cron="0 15 23 5 *")
    assert task.next_run_at == datetime(2026, 5, 23, 7, 0, tzinfo=timezone.utc)


def test_multiple_stores_claim_once_without_process_lock(store):
    task = create(store)
    stores = [ScheduledTaskStore(store._db_path) for _ in range(4)]
    due = NOW + timedelta(minutes=30)
    with ThreadPoolExecutor(max_workers=4) as executor:
        claimed = list(executor.map(lambda other: other.claim_due(task.id, due), stores))
    assert sum(item is not None for item in claimed) == 1
    assert store.get("u1", task.id).next_run_at == NOW + timedelta(hours=1)


def test_stopping_and_deleting_preserve_inflight_runs_and_history(store):
    task = create(store)
    run = store.create_run(task.id, "u1", session_id="s1", triggered_at=NOW)
    store.update("u1", task.id, enabled=False, now=NOW)
    assert store.get_run("u1", run.id).status == "running"
    store.delete("u1", task.id)
    assert store.get("u1", task.id).deleted
    assert store.list_runs("u1", task.id) == [run]
    assert store.claim_due(task.id, NOW + timedelta(minutes=30)) is None
    assert store.finish_run("u1", run.id, status="completed").status == "completed"
    with pytest.raises(ValueError, match="已删除"):
        store.update("u1", task.id, enabled=True, now=NOW)


def test_user_isolation_for_tasks_and_runs(store):
    task = create(store)
    run = store.create_run(task.id, "u1", triggered_at=NOW)
    assert store.get("u2", task.id) is None
    assert store.list("u2") == []
    assert store.get_run("u2", run.id) is None
    assert store.list_runs("u2", task.id) == []
    with pytest.raises(ScheduledTaskNotFound):
        store.delete("u2", task.id)
    with pytest.raises(ScheduledTaskNotFound):
        store.update("u2", task.id, enabled=False)


def test_prompt_tasks_keep_running_and_can_pause_resume(store):
    task = create(store)
    with store._sessionmaker.begin() as session:
        session.execute(sa.update(ScheduledTaskRow).where(ScheduledTaskRow.id == task.id).values(script=None, expires_at=None))
    due = NOW + timedelta(minutes=30)
    assert store.list_due(due)[0].id == task.id
    assert store.claim_due(task.id, due).id == task.id
    assert store.get("u1", task.id).next_run_at == NOW + timedelta(hours=1)
    store.update("u1", task.id, enabled=False, now=due)
    resumed = store.update("u1", task.id, enabled=True, now=due)
    assert resumed.expires_at is None
    assert resumed.next_run_at == NOW + timedelta(hours=1)
