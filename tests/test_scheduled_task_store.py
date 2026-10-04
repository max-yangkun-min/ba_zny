from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

import pytest

from blade_agent.server.scheduled_tasks import (
    ScheduledTaskNotFound,
    ScheduledTaskStore,
    compute_next_run,
    validate_cron,
)


@pytest.fixture
def store(tmp_path: Path) -> ScheduledTaskStore:
    return ScheduledTaskStore(tmp_path / "store.sqlite")


def _now() -> datetime:
    return datetime(2026, 5, 22, 0, 0, tzinfo=timezone.utc)


def test_create_get_list_and_update_task(store: ScheduledTaskStore) -> None:
    task = store.create(
        "u1",
        title="  Morning report  ",
        prompt="  summarize invoices  ",
        cron="30 8 * * *",
        timezone_name="Asia/Shanghai",
        skip_confirmations=True,
        model="gpt-test",
        now=_now(),
    )

    assert task.title == "Morning report"
    assert task.prompt == "summarize invoices"
    assert task.enabled is True
    assert task.skip_confirmations is True
    assert task.model == "gpt-test"
    assert task.next_run_at == datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc)
    assert store.get("u1", task.id) == task
    assert store.list("u1") == [task]

    updated = store.update(
        "u1",
        task.id,
        title="Weekly report",
        cron="0 9 * * 1",
        enabled=False,
        now=_now(),
    )
    assert updated.title == "Weekly report"
    assert updated.cron == "0 9 * * 1"
    assert updated.enabled is False
    assert updated.next_run_at is None


def test_metadata_update_preserves_next_run_at_without_schedule_change(
    store: ScheduledTaskStore,
) -> None:
    task = store.create("u1", title="A", prompt="run", cron="* * * * *", now=_now())
    original_next_run_at = task.next_run_at

    updated = store.update(
        "u1",
        task.id,
        title="Updated",
        prompt="updated prompt",
        skip_confirmations=True,
        model="gpt-test",
        now=datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc),
    )

    assert updated.title == "Updated"
    assert updated.prompt == "updated prompt"
    assert updated.next_run_at == original_next_run_at


@pytest.mark.parametrize("field", ["title", "prompt"])
def test_update_rejects_null_text_fields(store: ScheduledTaskStore, field: str) -> None:
    task = store.create("u1", title="A", prompt="run", cron="* * * * *", now=_now())

    with pytest.raises(ValueError, match=f"{field} must not be null"):
        store.update("u1", task.id, **{field: None})


@pytest.mark.parametrize("field", ["enabled", "skip_confirmations"])
def test_update_rejects_null_bool_fields(store: ScheduledTaskStore, field: str) -> None:
    task = store.create("u1", title="A", prompt="run", cron="* * * * *", now=_now())

    with pytest.raises(ValueError, match=f"{field} must not be null"):
        store.update("u1", task.id, **{field: None})


def test_expires_at_update_recomputes_next_run_at(store: ScheduledTaskStore) -> None:
    task = store.create(
        "u1",
        title="A",
        prompt="run",
        cron="* * * * *",
        expires_at=datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc),
        now=_now(),
    )

    updated = store.update(
        "u1",
        task.id,
        expires_at=datetime(2026, 5, 23, 0, 0, tzinfo=timezone.utc),
        now=datetime(2026, 5, 22, 0, 45, tzinfo=timezone.utc),
    )

    assert updated.expires_at == datetime(2026, 5, 23, 0, 0, tzinfo=timezone.utc)
    assert updated.next_run_at == datetime(2026, 5, 22, 0, 46, tzinfo=timezone.utc)


def test_schedule_update_recomputes_next_run_at(store: ScheduledTaskStore) -> None:
    task = store.create(
        "u1",
        title="A",
        prompt="run",
        cron="* * * * *",
        enabled=False,
        now=_now(),
    )

    updated = store.update(
        "u1",
        task.id,
        enabled=True,
        now=datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc),
    )

    assert updated.enabled is True
    assert updated.next_run_at == datetime(2026, 5, 22, 0, 31, tzinfo=timezone.utc)


def test_user_isolation_for_tasks_and_runs(store: ScheduledTaskStore) -> None:
    task = store.create("u1", title="A", prompt="run", cron="* * * * *", now=_now())
    run = store.create_run(task.id, "u1", session_id="s1", triggered_at=_now())

    assert store.get("u2", task.id) is None
    assert store.list("u2") == []
    assert store.get_run("u2", run.id) is None
    assert store.list_runs("u2", task.id) == []

    with pytest.raises(ScheduledTaskNotFound):
        store.delete("u2", task.id)


def test_cron_validation_and_next_run_timezone() -> None:
    with pytest.raises(ValueError):
        validate_cron("not cron")
    with pytest.raises(ValueError):
        validate_cron("*/5 * * * * *")

    next_run = compute_next_run(
        "30 8 * * *",
        "Asia/Shanghai",
        datetime(2026, 5, 22, 0, 0, tzinfo=timezone.utc),
    )
    assert next_run == datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc)


def test_claim_due_atomically_advances_next_run(store: ScheduledTaskStore) -> None:
    task = store.create("u1", title="A", prompt="run", cron="* * * * *", now=_now())

    claimed = store.claim_due(task.id, datetime(2026, 5, 22, 0, 1, tzinfo=timezone.utc))
    assert claimed is not None
    assert claimed.last_run_at == datetime(2026, 5, 22, 0, 1, tzinfo=timezone.utc)
    assert claimed.next_run_at == datetime(2026, 5, 22, 0, 2, tzinfo=timezone.utc)

    duplicate = store.claim_due(task.id, datetime(2026, 5, 22, 0, 1, tzinfo=timezone.utc))
    assert duplicate is None


def test_claim_due_skips_disabled_future_and_expired(store: ScheduledTaskStore) -> None:
    disabled = store.create(
        "u1",
        title="disabled",
        prompt="run",
        cron="* * * * *",
        enabled=False,
        now=_now(),
    )
    future = store.create("u1", title="future", prompt="run", cron="0 1 * * *", now=_now())
    expired = store.create(
        "u1",
        title="expired",
        prompt="run",
        cron="* * * * *",
        expires_at=datetime(2026, 5, 22, 0, 30, tzinfo=timezone.utc),
        now=_now(),
    )

    current = datetime(2026, 5, 22, 0, 31, tzinfo=timezone.utc)
    assert store.claim_due(disabled.id, current) is None
    assert store.claim_due(future.id, current) is None
    assert store.claim_due(expired.id, current) is None
    assert store.list_due(current) == []


def test_run_status_flow_and_explicit_interruption(store: ScheduledTaskStore) -> None:
    task = store.create("u1", title="A", prompt="run", cron="* * * * *", now=_now())
    running = store.create_run(task.id, "u1", session_id="s1", triggered_at=_now())
    skipped = store.create_run(
        task.id,
        "u1",
        status="skipped",
        triggered_at=datetime(2026, 5, 22, 0, 1, tzinfo=timezone.utc),
    )

    assert store.has_running_run(task.id) is True
    assert skipped.finished_at == datetime(2026, 5, 22, 0, 1, tzinfo=timezone.utc)

    completed = store.finish_run(
        "u1",
        running.id,
        status="completed",
        finished_at=datetime(2026, 5, 22, 0, 2, tzinfo=timezone.utc),
    )
    assert completed.status == "completed"
    assert store.has_running_run(task.id) is False

    stale = store.create_run(task.id, "u1", session_id="s2", triggered_at=_now())
    store.finish_run("u1", stale.id, status="interrupted",
                     finished_at=datetime(2026, 5, 22, 0, 3, tzinfo=timezone.utc))
    assert store.get_run("u1", stale.id).status == "interrupted"  # type: ignore[union-attr]


def test_delete_removes_runs(store: ScheduledTaskStore) -> None:
    task = store.create("u1", title="A", prompt="run", cron="* * * * *", now=_now())
    store.create_run(task.id, "u1", session_id="s1", triggered_at=_now())

    store.delete("u1", task.id)

    assert store.get("u1", task.id) is None
    assert store.list_runs("u1", task.id) == []


def test_foreign_key_cascade_removes_runs(store: ScheduledTaskStore) -> None:
    import sqlalchemy as sa

    from blade_agent.server.db_models import ScheduledTaskRow, ScheduledTaskRunRow

    task = store.create("u1", title="A", prompt="run", cron="* * * * *", now=_now())
    store.create_run(task.id, "u1", session_id="s1", triggered_at=_now())

    with store._session() as s:
        s.execute(sa.delete(ScheduledTaskRow).where(ScheduledTaskRow.id == task.id))
        s.commit()

    with store._session() as s:
        count = s.execute(
            sa.select(sa.func.count())
            .select_from(ScheduledTaskRunRow)
            .where(ScheduledTaskRunRow.task_id == task.id)
        ).scalar_one()

    assert count == 0
