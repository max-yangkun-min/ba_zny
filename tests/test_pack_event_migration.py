"""Run the actual event migration with both supported SQL dialects."""
import importlib.util
import os
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations


@pytest.mark.parametrize("postgres", [False, True], ids=["sqlite", "postgres"])
def test_event_migration_creates_durable_tables(monkeypatch, tmp_path, postgres):
    url = f"sqlite:///{tmp_path / 'events.db'}"
    if postgres:
        url = os.environ.get("PACK_TEST_POSTGRES", "")
        if not url:
            pytest.skip("set PACK_TEST_POSTGRES")
        url = url.replace("postgres://", "postgresql+psycopg://").replace("postgresql://", "postgresql+psycopg://")
    engine = sa.create_engine(url)
    path = Path(__file__).parents[1] / "server/alembic/versions/f4327a1b2c3d_pack_events.py"
    spec = importlib.util.spec_from_file_location("pack_event_migration", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    try:
        with engine.connect() as conn, conn.begin():
            schema = "pe_" + uuid4().hex
            if postgres:
                conn.exec_driver_sql(f"CREATE SCHEMA {schema}")
                conn.exec_driver_sql(f"SET LOCAL search_path TO {schema}")
            with Operations.context(MigrationContext.configure(conn)):
                module.upgrade()
                module.upgrade()  # process restart does not erase delivery identity
            tables = sa.inspect(conn).get_table_names(schema=schema if postgres else None)
            assert set(tables) == {"pack_event", "pack_route", "pack_delivery", "pack_daily_limit", "pack_tag_limit"}
            if postgres:
                conn.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
    finally:
        engine.dispose()
