"""Verify the hook credential schema using the actual migration on both databases."""
import importlib.util
import os
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations


@pytest.mark.parametrize("postgres", [False, pytest.param(True, marks=pytest.mark.e2e)], ids=["sqlite", "postgres"])
def test_hook_key_migration(tmp_path, postgres):
    url = f"sqlite:///{tmp_path / 'hooks.db'}"
    if postgres:
        url = os.environ.get("PACK_TEST_POSTGRES", "")
        if not url:
            pytest.skip("set PACK_TEST_POSTGRES")
        url = url.replace("postgres://", "postgresql+psycopg://").replace("postgresql://", "postgresql+psycopg://")
    engine = sa.create_engine(url)
    path = Path(__file__).parents[1] / "server/alembic/versions/c4464b0a1b2c_pack_hook_keys.py"
    spec = importlib.util.spec_from_file_location("pack_hook_migration", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    try:
        with engine.connect() as conn, conn.begin():
            schema = "hook_" + uuid4().hex
            if postgres:
                conn.exec_driver_sql(f"CREATE SCHEMA {schema}")
                conn.exec_driver_sql(f"SET LOCAL search_path TO {schema}")
            with Operations.context(MigrationContext.configure(conn)):
                module.upgrade()
                conn.execute(sa.text("INSERT INTO pack_hook_key(user_id,pack,key_hash) VALUES ('u','case-desk',:hash)"), {"hash": "a" * 64})
                assert conn.exec_driver_sql("SELECT minute,requests FROM pack_hook_key").one() == (0, 0)
                # Legacy bootstrap may already have created ORM tables. Re-running
                # this revision must preserve credentials and their counters.
                conn.exec_driver_sql("UPDATE pack_hook_key SET minute=100, requests=7")
                module.upgrade()
                assert conn.exec_driver_sql("SELECT key_hash,minute,requests FROM pack_hook_key").one() == ("a" * 64, 100, 7)
                columns = {c["name"] for c in sa.inspect(conn).get_columns("pack_hook_key", schema=schema if postgres else None)}
                assert columns == {"user_id", "pack", "key_hash", "minute", "requests"}
                module.downgrade()
            if postgres:
                conn.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
    finally:
        engine.dispose()
