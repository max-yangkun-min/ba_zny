"""Protect direct upgrades from the production prompt-schedule schema."""
from datetime import datetime, timezone
import os
import uuid

from alembic import command
import pytest
import sqlalchemy as sa

from blade_agent.host.db import _alembic_config


@pytest.fixture(params=["sqlite", "postgres"])
def migration_engine(request, tmp_path):
    if request.param == "postgres":
        url = os.environ.get("BLADE_AGENT_TEST_PG_URL")
        if not url:
            pytest.skip("requires isolated PostgreSQL test database")
    else:
        url = f"sqlite:///{tmp_path / 'schedules.db'}"
    admin = None
    schema = None
    if request.param == "postgres":
        admin = sa.create_engine(url)
        schema = "cron_" + uuid.uuid4().hex
        with admin.begin() as conn:
            conn.execute(sa.text(f"CREATE SCHEMA {schema}"))
        url = sa.engine.make_url(url).update_query_dict({"options": f"-csearch_path={schema}"})
    engine = sa.create_engine(url)
    try:
        yield engine
    finally:
        engine.dispose()
        if admin is not None:
            with admin.begin() as conn:
                conn.execute(sa.text(f"DROP SCHEMA {schema} CASCADE"))
            admin.dispose()


def upgrade(engine, revision):
    cfg = _alembic_config(engine.url.render_as_string(hide_password=False))
    cfg.attributes["configure_logger"] = False
    with engine.begin() as conn:
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, revision)


def test_production_prompt_schedule_survives_upgrade(migration_engine):
    engine = migration_engine
    upgrade(engine, "a2c5e8f1b403")
    with engine.begin() as conn:
        conn.execute(sa.text("""
            INSERT INTO scheduled_tasks
              (id,user_id,title,prompt,cron,timezone,enabled,expires_at,skip_confirmations,model,next_run_at,created_at,updated_at)
            VALUES ('prod-task','owner','日报','整理日报','0 9 * * *','Asia/Shanghai',true,NULL,true,'saved-model',:next,:now,:now)
        """), {"next": "2026-11-05T01:00:00+00:00", "now": "2026-11-04T01:00:00+00:00"})
    upgrade(engine, "head")
    with engine.connect() as conn:
        task = conn.execute(sa.text("SELECT * FROM scheduled_tasks WHERE id='prod-task'")).mappings().one()
        assert task["enabled"]
        assert task["expires_at"] is None
        assert task["script"] is None
        assert task["model"] == "saved-model"
        assert task["skip_confirmations"]
        assert task["next_run_at"] == "2026-11-05T01:00:00+00:00"
    # Exercise actual store reads and compare-and-swap claims on the migrated schema.
    from sqlalchemy.orm import sessionmaker
    from blade_agent.server.scheduled_tasks import ScheduledTaskStore
    store = object.__new__(ScheduledTaskStore)
    import threading
    store._lock = threading.Lock()
    store._sessionmaker = sessionmaker(engine)
    due = datetime(2026, 11, 5, 1, tzinfo=timezone.utc)
    assert store.list_due(due)[0].id == "prod-task"
    assert store.claim_due("prod-task", due).id == "prod-task"
    assert store.claim_due("prod-task", due) is None
    assert store.get("owner", "prod-task").next_run_at > due


def test_schedules_are_restored_after_retirement(migration_engine):
    engine = migration_engine
    upgrade(engine, "c4a6d2f81b37")
    # Simulate a deployment that already ran the former destructive retirement.
    with engine.begin() as conn:
        for name in ("scheduled_task_sessions", "scheduled_task_runs", "scheduled_tasks"):
            conn.execute(sa.text(f"DROP TABLE {name}"))
    upgrade(engine, "head")
    with engine.connect() as conn:
        for name in ("scheduled_tasks", "scheduled_task_runs", "scheduled_task_sessions"):
            assert conn.execute(sa.text(f"SELECT count(*) FROM {name}")).scalar_one() == 0
