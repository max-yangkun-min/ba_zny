"""The record table keeps its account/pack/collection key on both databases."""

import importlib.util
import os
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations


@pytest.mark.parametrize("postgres", [False, True], ids=["sqlite", "postgres"])
def test_record_migration_has_isolated_key(tmp_path, postgres):
    url = f"sqlite:///{tmp_path / 'records.db'}"
    if postgres:
        url = os.environ.get("PACK_TEST_POSTGRES", "")
        if not url:
            pytest.skip("set PACK_TEST_POSTGRES")
        url = url.replace("postgres://", "postgresql+psycopg://").replace(
            "postgresql://", "postgresql+psycopg://"
        )
    engine = sa.create_engine(url)
    path = (
        Path(__file__).parents[1]
        / "server/alembic/versions/f4328a1b2c3d_pack_records.py"
    )
    spec = importlib.util.spec_from_file_location("pack_record_migration", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    try:
        with engine.connect() as conn, conn.begin():
            schema = "pr_" + uuid4().hex
            if postgres:
                conn.exec_driver_sql(f"CREATE SCHEMA {schema}")
                conn.exec_driver_sql(f"SET LOCAL search_path TO {schema}")
            with Operations.context(MigrationContext.configure(conn)):
                module.upgrade()
                module.upgrade()
            key = sa.inspect(conn).get_pk_constraint(
                "pack_record", schema=schema if postgres else None
            )
            assert key["constrained_columns"] == ["user_id", "pack", "collection", "id"]
            if postgres:
                conn.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
    finally:
        engine.dispose()
