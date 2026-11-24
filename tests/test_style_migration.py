"""Styles preserve existing users once, through the actual Alembic startup path."""

import os
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic import command

from blade_agent.host.db import _alembic_config


def seed(connection):
    connection.exec_driver_sql("CREATE TABLE app_analytics_apps(app_id TEXT PRIMARY KEY, short_id TEXT)")
    connection.exec_driver_sql("CREATE TABLE agent_board_task(id TEXT PRIMARY KEY, status TEXT)")
    connection.exec_driver_sql("CREATE TABLE users(id TEXT PRIMARY KEY)")
    connection.exec_driver_sql("CREATE TABLE sessions(id TEXT PRIMARY KEY)")
    connection.exec_driver_sql(
        'CREATE TABLE user_preferences(user_id TEXT, "key" TEXT, value TEXT, '
        'updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id,"key"))'
    )
    connection.exec_driver_sql("INSERT INTO users VALUES ('existing'), ('chosen')")
    connection.exec_driver_sql(
        "INSERT INTO user_preferences(user_id, \"key\", value, updated_at) "
        "VALUES ('chosen', 'style.current', 'clean', '2020-01-01 00:00:00')"
    )


def assert_choices(connection):
    rows = connection.exec_driver_sql(
        'SELECT user_id, value FROM user_preferences WHERE "key"=\'style.current\' ORDER BY user_id'
    ).fetchall()
    assert rows == [("chosen", "clean"), ("existing", "full")]
    assert str(connection.exec_driver_sql(
        "SELECT updated_at FROM user_preferences WHERE user_id='chosen'"
    ).scalar_one()).startswith("2020-01-01")


def test_style_migration_sqlite(tmp_path):
    url = f"sqlite:///{tmp_path / 'styles.db'}"
    engine = sa.create_engine(url)
    with engine.begin() as connection:
        seed(connection)
        cfg = _alembic_config(url)
        cfg.attributes["connection"] = connection
        command.stamp(cfg, "f3d21c8a9b57")
        command.upgrade(cfg, "head")
        assert_choices(connection)
        connection.exec_driver_sql("INSERT INTO users VALUES ('new')")
        command.upgrade(cfg, "head")
        assert_choices(connection)
    engine.dispose()


@pytest.mark.e2e
@pytest.mark.process
def test_style_migration_postgres_concurrent_startup():
    url = os.environ.get("PACK_TEST_POSTGRES", "")
    if not url:
        pytest.skip("set PACK_TEST_POSTGRES")
    url = url.replace("postgres://", "postgresql+psycopg://").replace(
        "postgresql://", "postgresql+psycopg://"
    )
    admin = sa.create_engine(url)
    schema = "style_" + uuid4().hex
    scoped_url = sa.engine.make_url(url).update_query_dict({"options": f"-csearch_path={schema}"})
    engine = sa.create_engine(scoped_url)
    try:
        with admin.begin() as connection:
            connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
        with engine.begin() as connection:
            seed(connection)
            connection.exec_driver_sql(
                "INSERT INTO users SELECT 'old-' || n FROM generate_series(1, 200) AS n"
            )
            cfg = _alembic_config(str(scoped_url))
            cfg.attributes["connection"] = connection
            command.stamp(cfg, "f3d21c8a9b57")
            before = connection.exec_driver_sql(
                "SELECT xmin::text FROM user_preferences WHERE user_id='chosen'"
            ).scalar_one()
        script = "from blade_agent.host.db import _run_alembic_upgrade; import sys; _run_alembic_upgrade(sys.argv[1])"
        def start_workers():
            workers = [subprocess.Popen(
                [sys.executable, "-c", script, scoped_url.render_as_string(hide_password=False)],
                cwd=Path(__file__).parents[1], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            ) for _ in range(5)]
            try:
                for worker in workers:
                    output, _ = worker.communicate(timeout=25)
                    assert worker.returncode == 0, output.decode()
            finally:
                for worker in workers:
                    if worker.poll() is None:
                        worker.kill()
                        worker.wait()
        start_workers()
        with engine.begin() as connection:
            assert connection.exec_driver_sql(
                "SELECT count(*) FROM user_preferences WHERE value='full'"
            ).scalar_one() == 201
            assert connection.exec_driver_sql(
                "SELECT xmin::text FROM user_preferences WHERE user_id='chosen'"
            ).scalar_one() == before
            connection.exec_driver_sql("INSERT INTO users VALUES ('new')")
        start_workers()
        with engine.connect() as connection:
            assert connection.exec_driver_sql(
                "SELECT count(*) FROM user_preferences WHERE user_id='new'"
            ).scalar_one() == 0
            assert connection.exec_driver_sql(
                "SELECT count(*) FROM user_preferences"
            ).scalar_one() == 202
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        admin.dispose()
